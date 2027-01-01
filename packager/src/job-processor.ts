/**
 * Job Processor - Orchestrates the packaging and upload steps
 */

import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { spawn } from 'child_process';
import { PackagerConfig } from './config.js';
import { PackagingJob, JobPoller } from './job-poller.js';
import { IntuneUploader, IntuneAppResult, DuplicateAppError, CreateUnconfirmed, NoAppCreatedError, ActivationRejected } from './intune-uploader.js';
import { ApprovalRequired } from './graph-client.js';
import { unknownResult } from './activation-checkpoint.js';
import { createLogger, Logger } from './logger.js';
import {
  psCommentContent,
  psDoubleQuotedContent,
  psSingleQuotedContent,
  UTF8_BOM,
} from './powershell-encoding.js';

// The standalone packager cannot import the web adapters. Claims do not
// refresh stored config, so protect jobs queued before these flags were saved.
// Every retained adapter needs an entry here, as checked by
// lib/qa/psadt-packager-contract.test.ts.
export const legacySharedInstallations: ReadonlySet<string> = new Set([
  'microsoft.windowsappruntime.1.3',
  'microsoft.windowsappruntime.1.8',
  'microsoft.windowsappruntime.2',
  'microsoft.windowsappruntime.2.0',
  'microsoft.edgewebview2runtime',
  'microsoft.dotnet.framework.runtime',
  'microsoft.dotnet.framework.redistributable.1_1',
  'microsoft.dotnet.framework.developerpack_4',
  'abbodi1406.vcredist',
]);

/**
 * True when an uninstall value carries an internal REGISTRY_UNINSTALL or
 * MSIX_UNINSTALL marker that is not one of the exact marker forms, including
 * a marker hidden behind invisible or lookalike characters such as a
 * zero-width space, U+0085 or full-width letters. Such a value names an
 * application and must never run as a command line. Mirrors
 * Test-IntuneGetMalformedUninstallMarker in .github/scripts/Create-PSADTPackage.ps1.
 */
function isMalformedUninstallMarker(value: string): boolean {
  if (/^MSIX_UNINSTALL:/.test(value)) {
    return false;
  }
  const probe = value.normalize('NFKC').replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, '');
  // A following letter or digit is a different word (registry_uninstaller.exe).
  return /(?:REGISTRY|MSIX)_UNINSTALL(?![A-Za-z0-9])/i.test(probe);
}

interface PackagingResult {
  intunewinPath: string;
  // Path to the inner AES-encrypted payload extracted from the .intunewin zip.
  // This (not the outer .intunewin) is what must be uploaded to Azure Storage.
  encryptedContentPath: string;
  // Size of the original unencrypted content (from Detection.xml); Intune's
  // mobileAppContentFile.size must be this value, not the encrypted size.
  unencryptedContentSize: number;
  // Size of the inner encrypted payload file (mobileAppContentFile.sizeEncrypted).
  encryptedContentSize: number;
  encryptionInfo: {
    encryptionKey: string;
    macKey: string;
    initializationVector: string;
    mac: string;
    profileIdentifier: string;
    fileDigest: string;
    fileDigestAlgorithm: string;
  };
}

function getInstallTitle(job: PackagingJob, config: Record<string, unknown> | null): string {
  const pattern = config?.installTitlePattern;
  if (typeof pattern !== 'string' || !pattern || pattern.length > 256) return '';

  const vendor = job.publisher ?? '';
  const name = job.display_name ?? '';
  const omitVendor = config?.omitVendorWhenNamePrefixed === true
    && name.slice(0, vendor.length).toLowerCase() === vendor.toLowerCase()
    && (name.length === vendor.length || /[\s\u0085]/.test(name[vendor.length]));
  const tokens: Record<string, string> = {
    AppVendor: omitVendor ? '' : vendor,
    AppName: name,
    AppVersion: job.version,
    AppArch: job.architecture || 'x64',
    AppLang: 'EN',
  };
  const title = pattern.replace(/\{(AppVendor|AppName|AppVersion|AppArch|AppLang)\}/g, (_, key) => tokens[key])
    .replace(/\u0085/g, ' ').replace(/\p{Cc}/gu, '').replace(/\s+/g, ' ').trim();
  return title.slice(0, 128).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
}

export class JobProcessor {
  private config: PackagerConfig;
  private poller: JobPoller | null;
  private uploader: IntuneUploader;
  private logger: Logger;

  constructor(config: PackagerConfig, poller: JobPoller | null) {
    this.config = config;
    this.poller = poller;
    this.uploader = new IntuneUploader(config);
    this.logger = createLogger('JobProcessor');
  }

  private hostPlatform(): NodeJS.Platform {
    return process.platform;
  }

  private packagingPlatform(): 'linux' | 'win32' {
    const host = this.hostPlatform();
    if (host !== 'linux' && host !== 'win32') {
      throw new Error('Unsupported packaging host; use Linux or Windows');
    }
    return host;
  }

  /**
   * Process a packaging job
   * @throws Error if poller is not provided (null)
   */
  async processJob(job: PackagingJob): Promise<void> {
    if (!this.poller) {
      throw new Error('JobProcessor requires a JobPoller instance to process jobs');
    }
    const poller = this.poller;
    const beginConfiguration = async (appId: string, version: string) => {
      if (!job.claimed_at) throw new Error('Missing worker claim');
      await poller.updateJobStatus(job.id, 'uploading', {
        intune_app_id: appId, claimedAt: job.claimed_at,
        configurationClaim: { version, token: crypto.randomUUID() },
      });
    };
    const report = async (app: IntuneAppResult) => {
      await poller.updateJobStatus(job.id, 'deployed', {
        claimedAt: job.claimed_at,
        intune_app_id: app.id, intune_app_url: app.url, progress_percent: 100,
        warnings: app.warnings ?? [],
        progress_message: app.warnings?.length ? 'Deployed with configuration warnings' : 'Deployment complete',
      });
    };
    const reportProtectedFailure = async (error: ApprovalRequired | CreateUnconfirmed, app?: IntuneAppResult) => {
      const approval = error instanceof ApprovalRequired;
      const id = app?.id ?? job.intune_app_id;
      const retained = id && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) ? id : undefined;
      await poller.updateJobStatus(job.id, 'failed', {
        claimedAt: job.claimed_at,
        error_code: approval ? 'INTUNE_APPROVAL_REQUIRED' : unknownResult,
        ...(approval && { error_category: 'approval' }),
        error_message: error.message,
        error_details: retained
          ? { intuneResourceState: 'retained_existing_app', intuneAppId: retained }
          : { intuneResourceState: 'reconciliation_failed' },
        ...(retained && { intune_app_id: retained, intune_app_url: app?.url }),
      });
    };
    if (job.error_code === 'INTUNE_APPROVAL_REQUIRED' || job.error_category === 'approval') {
      // A stale claim must never resume a protected upload or replace its evidence.
      throw new ApprovalRequired();
    }
    if (job.intune_app_id || job.error_code === unknownResult || (job.package_config as { localConfigurationRepair?: unknown } | null)?.localConfigurationRepair === true) {
      try {
        const published = await this.uploader.resumePublished(job, undefined, beginConfiguration);
        if (published) return report(published);
      } catch (error) {
        if (error instanceof ApprovalRequired) return reportProtectedFailure(error);
        throw error;
      }
    }
    const host = this.packagingPlatform();
    let jobWorkDir: string;
    if (host === 'linux') {
      // Reject external job fields before callbacks, downloads, or cleanup scope.
      if (typeof job.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(job.id)) throw new Error('Unsafe Linux job directory identifier');
      const config = job.package_config && typeof job.package_config === 'object' ? job.package_config : {};
      if (!['msi','wix','exe','inno','nullsoft','burn','portable'].includes(job.installer_type.toLowerCase()) ||
          'nestedInstallerType' in config || 'nestedInstallerPath' in config) {
        throw new Error('This installer requires a Windows packager; Linux supports direct installers without nested extraction');
      }
      const { validateArchivePath } = await import('./intunewin-writer.js');
      validateArchivePath('Files/' + this.getInstallerFileName(job));
      await fs.promises.mkdir(this.config.paths.work, { recursive: true });
      // Only operator-configured roots are canonicalized. Never reuse a job tree.
      const root = await fs.promises.realpath(this.config.paths.work);
      jobWorkDir = await fs.promises.mkdtemp(path.join(root, job.id + '-'));
    } else {
      jobWorkDir = path.join(this.config.paths.work, job.id);
    }

    try {
      // Create job work directory
      if (host === 'win32') await fs.promises.mkdir(jobWorkDir, { recursive: true });
      else await fs.promises.chmod(jobWorkDir, 0o700);

      // Step 1: Download tools if needed (5%)
      await poller.updateJobProgress(job.id, 5, 'Checking tools...');
      await this.ensureToolsAvailable();

      // Step 2: Download installer (10-25%)
      await poller.updateJobProgress(job.id, 10, 'Downloading installer...');
      const installerPath = await this.downloadInstaller(job, jobWorkDir);
      await poller.updateJobProgress(job.id, 25, 'Installer downloaded');

      // Step 3: Verify SHA256 (25-30%)
      if (job.installer_sha256) {
        await poller.updateJobProgress(job.id, 25, 'Verifying checksum...');
        await this.verifyChecksum(installerPath, job.installer_sha256);
        await poller.updateJobProgress(job.id, 30, 'Checksum verified');
      }

      // Step 4: Create PSADT package (30-50%)
      await poller.updateJobProgress(job.id, 30, 'Creating PSADT package...');
      const packageDir = await this.createPsadtPackage(job, installerPath, jobWorkDir);
      await poller.updateJobProgress(job.id, 50, 'PSADT package created');

      // Step 5: Create .intunewin package (50-70%)
      await poller.updateJobProgress(job.id, 50, 'Creating .intunewin package...');
      const result = await this.createIntunewinPackage(packageDir, jobWorkDir);
      await poller.updateJobProgress(job.id, 70, '.intunewin package created');

      // Step 6: Update status to uploading
      await poller.updateJobStatus(job.id, 'uploading');

      // Step 7: Upload to Intune (70-95%)
      await poller.updateJobProgress(job.id, 75, 'Uploading to Intune...');
      let intuneApp;
      let checkpoint: IntuneAppResult | undefined;
      let activationVersion: string | undefined;
      try {
        intuneApp = await this.uploader.uploadToIntune(
          job,
          path.basename(result.intunewinPath),
          result.encryptedContentPath,
          result.encryptionInfo,
          {
            unencryptedSize: result.unencryptedContentSize,
            encryptedSize: result.encryptedContentSize,
          },
          async (percent, message) => {
            // Map upload progress (0-100) to overall progress (75-95)
            const overallPercent = 75 + Math.floor(percent * 0.2);
            await poller.updateJobProgress(job.id, overallPercent, message);
          },
          async (app, version) => {
            checkpoint = app;
            await poller.updateJobStatus(job.id, 'uploading', {
              intune_app_id: app.id, intune_app_url: app.url,
              activationVersion: version,
            });
            activationVersion = version;
          },
          beginConfiguration
        );
      } catch (error) {
        if (error instanceof ApprovalRequired || error instanceof CreateUnconfirmed) {
          await reportProtectedFailure(error, checkpoint);
          return;
        }
        if (error instanceof DuplicateAppError) {
          // Same app already deployed to this tenant via IntuneGet (by any
          // user): finish as duplicate_skipped instead of failing the job.
          await poller.updateJobStatus(job.id, 'duplicate_skipped', {
            intune_app_id: error.duplicateInfo.existingAppId,
            intune_app_url: error.duplicateInfo.existingAppUrl,
            duplicate_info: error.duplicateInfo,
            progress_percent: 100,
            progress_message: 'Duplicate app already exists in Intune',
          });
          this.logger.info('Job skipped as duplicate', {
            jobId: job.id,
            existingAppId: error.duplicateInfo.existingAppId,
            displayName: job.display_name,
          });
          return;
        }
        if (checkpoint) {
          await poller.updateJobStatus(job.id, 'failed', {
            intune_app_id: checkpoint.id, intune_app_url: checkpoint.url,
            ...(error instanceof ActivationRejected ? { rejectedActivationVersion: activationVersion } : {}),
            error_message: `App ${checkpoint.id} created. Upload not confirmed. ${error instanceof Error ? error.message : String(error)}`,
          });
          return;
        }
        if (error instanceof NoAppCreatedError && job.claimed_at && !job.intune_app_id && !job.error_code && !job.error_details) {
          await poller.updateJobStatus(job.id, 'failed', {
            noAppCreated: true, claimedAt: job.claimed_at, error_message: error.message,
          });
          return;
        }
        throw error;
      }
      await report(intuneApp);
    } finally {
      // Cleanup job work directory
      try {
        await fs.promises.rm(jobWorkDir, { recursive: true, force: true });
        this.logger.debug('Cleaned up job work directory', { path: jobWorkDir });
      } catch {
        this.logger.warn('Failed to cleanup job work directory', { path: jobWorkDir });
      }
    }
  }

  /**
   * Ensure required tools are downloaded
   * This method is public to allow standalone tool setup without processing jobs
   */
  private toolManifest() {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tool-manifest.json'), 'utf8')) as {
      schemaVersion: number;
      intuneWinAppUtil: {fileName:string;url:string;sha256:string};
      psadtTemplate: {archiveName:string;extractDir:string;url:string;sha256:string};
    };
    if (manifest.schemaVersion !== 1 || manifest.intuneWinAppUtil?.fileName !== 'IntuneWinAppUtil.exe' ||
        manifest.psadtTemplate?.archiveName !== 'PSAppDeployToolkit_Template_v4.zip' ||
        manifest.psadtTemplate?.extractDir !== 'PSAppDeployToolkit' ||
        [manifest.intuneWinAppUtil,manifest.psadtTemplate].some(tool =>
          !/^[A-F0-9]{64}$/.test(tool.sha256) || !tool.url.startsWith('https://github.com/'))) {
      throw new Error('Invalid packaging tool integrity manifest');
    }
    return manifest;
  }

  private async verifyToolFile(file: string, expected: string): Promise<void> {
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Tool integrity requires a regular file');
    const actual = crypto.createHash('sha256').update(await fs.promises.readFile(file)).digest('hex');
    if (actual.toUpperCase() !== expected.toUpperCase()) {
      throw new Error('TOOL_HASH_MISMATCH: cached packaging tool differs from the pinned release; use a fresh tools directory or restore the pinned file');
    }
  }

  async ensureToolsAvailable(): Promise<void> {
    const host = this.packagingPlatform();
    const toolsDir = this.config.paths.tools;
    const manifest = this.toolManifest();
    await fs.promises.mkdir(toolsDir, {recursive:true});
    if (host === 'linux') {
      const archive = path.join(toolsDir, manifest.psadtTemplate.archiveName);
      if (!fs.existsSync(archive)) await this.downloadFile(manifest.psadtTemplate.url, archive, manifest.psadtTemplate.sha256);
      const { readPinnedToolkitArchive } = await import('./toolkit-archive.js');
      await readPinnedToolkitArchive(await this.loadToolkitArchive(archive));
      return;
    }
    const exe = path.join(toolsDir,manifest.intuneWinAppUtil.fileName);
    if (fs.existsSync(exe)) await this.verifyToolFile(exe,manifest.intuneWinAppUtil.sha256);
    const script = path.join(__dirname,'..','scripts','download-tools.ps1');
    if (fs.existsSync(script)) await this.runPowerShell(script,['-ToolsDir',toolsDir]);
    else await this.downloadToolsInline(toolsDir);
    await this.verifyToolFile(exe,manifest.intuneWinAppUtil.sha256);
  }

  /** Bound cached archive reads; trust is established by hashing these same bytes. */
  private async loadToolkitArchive(archive: string): Promise<Buffer> {
    const { TOOLKIT_LIMITS } = await import('./toolkit-archive.js');
    const before = await fs.promises.lstat(archive);
    if (!before.isFile() || before.isSymbolicLink() || before.size > TOOLKIT_LIMITS.archiveBytes) {
      throw new Error('Toolkit archive must be a bounded regular file');
    }
    const file = await fs.promises.open(archive, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await file.stat();
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size || opened.mtimeMs !== before.mtimeMs) {
        throw new Error('Toolkit archive changed before reading');
      }
      const chunks: Buffer[] = [];
      let total = 0;
      while (true) {
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, TOOLKIT_LIMITS.archiveBytes - total + 1));
        const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
        if (!bytesRead) break;
        total += bytesRead;
        if (total > TOOLKIT_LIMITS.archiveBytes || total > opened.size) throw new Error('Toolkit archive grew while reading');
        chunks.push(chunk.subarray(0, bytesRead));
      }
      const after = await file.stat();
      const current = await fs.promises.lstat(archive);
      if (total !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs ||
          current.isSymbolicLink() || current.dev !== opened.dev || current.ino !== opened.ino || current.size !== opened.size || current.mtimeMs !== opened.mtimeMs) {
        throw new Error('Toolkit archive changed while reading');
      }
      return Buffer.concat(chunks, total);
    } finally {
      await file.close();
    }
  }

  /** The inline download path uses the same shipped toolkit verifier. */
  private async downloadToolsInline(toolsDir: string): Promise<void> {
    const manifest = this.toolManifest();
    const verifier = path.join(__dirname,'..','scripts','tool-integrity.ps1');
    if (!fs.existsSync(verifier)) throw new Error('Packaging tool integrity verifier is missing; reinstall the packager');
    const exe = path.join(toolsDir,manifest.intuneWinAppUtil.fileName);
    const archive = path.join(toolsDir,manifest.psadtTemplate.archiveName);
    if (!fs.existsSync(exe)) await this.downloadFile(manifest.intuneWinAppUtil.url,exe,manifest.intuneWinAppUtil.sha256);
    await this.verifyToolFile(exe,manifest.intuneWinAppUtil.sha256);
    if (!fs.existsSync(archive)) await this.downloadFile(manifest.psadtTemplate.url,archive,manifest.psadtTemplate.sha256);
    await this.verifyToolFile(archive,manifest.psadtTemplate.sha256);
    await this.runPowerShell(`$ErrorActionPreference = 'Stop'; . '${psSingleQuotedContent(verifier)}'; $manifest = Get-PackagerToolManifest; Initialize-VerifiedPsadt '${psSingleQuotedContent(toolsDir)}' $manifest`);
  }

  /**
   * Download a file
   * Some vendor CDNs reject the default client identity while accepting a
   * browser User-Agent (and vice versa), so retry once with a browser UA
   * when the server refuses the request outright.
   */
  private async downloadFile(url: string, destPath: string, expectedSha256?: string): Promise<void> {
    const fetch = this.config.proxy?.fetch.bind(this.config.proxy) ?? (await import('node-fetch')).default;
    let response = await fetch(url);

    if (response.status === 403 || response.status === 406) {
      this.logger.warn('Download refused, retrying with browser User-Agent', {
        url,
        status: response.status,
      });
      response = await fetch(url, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        },
      });
    }

    if (!response.ok) {
      throw new Error(`Failed to download ${url}: ${response.statusText}`);
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    if (expectedSha256) {
      const actual = crypto.createHash('sha256').update(buffer).digest('hex');
      if (actual.toUpperCase() !== expectedSha256.toUpperCase()) throw new Error('TOOL_HASH_MISMATCH: downloaded tool does not match the pinned release');
      const temporary = destPath + '.part-' + crypto.randomUUID();
      try {
        await fs.promises.writeFile(temporary,buffer,{flag:'wx'});
        await fs.promises.rename(temporary,destPath);
      } finally { await fs.promises.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
    } else await fs.promises.writeFile(destPath,buffer);
  }

  /**
   * Download the installer
   */
  private async downloadInstaller(job: PackagingJob, workDir: string): Promise<string> {
    const installerFileName = this.getInstallerFileName(job);
    const installerPath = path.join(workDir, installerFileName);

    this.logger.info('Downloading installer', {
      url: job.installer_url,
      destPath: installerPath,
    });

    await this.downloadFile(job.installer_url, installerPath);

    return installerPath;
  }

  /**
   * Get the installer file name from job
   */
  private getInstallerFileName(job: PackagingJob): string {
    // Try to extract filename from URL
    const urlPath = new URL(job.installer_url).pathname;
    let urlFileName = path.basename(urlPath);

    // Store URL-encoded names decoded (Firefox%20Setup.exe -> Firefox Setup.exe),
    // stripping any separators a decoded name could smuggle in
    try {
      urlFileName = path.basename(decodeURIComponent(urlFileName)).replace(/[\\/]/g, '');
    } catch {
      // Malformed escape sequence: keep the encoded name
    }

    if (urlFileName && urlFileName.includes('.')) {
      return urlFileName;
    }

    // Fall back to generating a name based on installer type
    const extension = this.getInstallerExtension(job.installer_type);
    return `installer${extension}`;
  }

  /**
   * Get file extension for installer type
   */
  private getInstallerExtension(installerType: string): string {
    const extensions: Record<string, string> = {
      msi: '.msi',
      exe: '.exe',
      msix: '.msix',
      appx: '.appx',
      inno: '.exe',
      nullsoft: '.exe',
      wix: '.msi',
      burn: '.exe',
      zip: '.zip',
    };
    return extensions[installerType] || '.exe';
  }

  /**
   * Verify file checksum
   */
  private async verifyChecksum(filePath: string, expectedSha256: string): Promise<void> {
    const fileBuffer = await fs.promises.readFile(filePath);
    const hash = crypto.createHash('sha256').update(fileBuffer).digest('hex');

    if (hash.toLowerCase() !== expectedSha256.toLowerCase()) {
      throw new Error(`Checksum mismatch: expected ${expectedSha256}, got ${hash}`);
    }

    this.logger.debug('Checksum verified', { sha256: hash });
  }

  /**
   * Create PSADT package structure
   */
  private async createPsadtPackage(
    job: PackagingJob,
    installerPath: string,
    workDir: string
  ): Promise<string> {
    let templateRoot = path.join(this.config.paths.tools, 'PSAppDeployToolkit');
    if (this.packagingPlatform() === 'linux') {
      const { initializePinnedToolkit } = await import('./toolkit-archive.js');
      const archive = path.join(this.config.paths.tools, this.toolManifest().psadtTemplate.archiveName);
      // processJob owns a fresh private0700 tree; never consume the shared cache.
      templateRoot = await initializePinnedToolkit(await this.loadToolkitArchive(archive), path.join(workDir, 'toolkit'));
    }
    const packageDir = path.join(workDir, 'Package');
    const filesDir = path.join(packageDir, 'Files');
    const toolkitDir = path.join(packageDir, 'PSAppDeployToolkit');

    // Create directory structure
    await fs.promises.mkdir(filesDir, { recursive: true });
    await fs.promises.mkdir(toolkitDir, { recursive: true });

    // Copy PSADT v4.1 toolkit files
    const psadtSource = path.join(templateRoot, 'PSAppDeployToolkit');
    if (!fs.existsSync(psadtSource)) {
      throw new Error(
        `PSAppDeployToolkit module not found at ${psadtSource}. ` +
          'Run "intuneget-packager setup" to download the required tools.'
      );
    }
    await this.copyDirectory(psadtSource, toolkitDir);

    // Copy Config, Strings, and Assets directories for PSADT v4.1
    const configSource = path.join(templateRoot, 'Config');
    if (fs.existsSync(configSource)) {
      await this.copyDirectory(configSource, path.join(packageDir, 'Config'));
    }
    const stringsSource = path.join(templateRoot, 'Strings');
    if (fs.existsSync(stringsSource)) {
      await this.copyDirectory(stringsSource, path.join(packageDir, 'Strings'));
    }
    const assetsSource = path.join(templateRoot, 'Assets');
    if (fs.existsSync(assetsSource)) {
      await this.copyDirectory(assetsSource, path.join(packageDir, 'Assets'));
    }

    // Copy Invoke-AppDeployToolkit.exe for PSADT v4.1
    const deployExeSource = path.join(
      templateRoot,
      'Invoke-AppDeployToolkit.exe'
    );
    if (!fs.existsSync(deployExeSource)) {
      throw new Error(
        `Invoke-AppDeployToolkit.exe not found at ${deployExeSource}. ` +
          'Run "intuneget-packager setup" to download the required tools.'
      );
    }
    await fs.promises.copyFile(deployExeSource, path.join(packageDir, 'Invoke-AppDeployToolkit.exe'));

    // Copy installer to Files directory
    const installerFileName = path.basename(installerPath);
    await fs.promises.copyFile(installerPath, path.join(filesDir, installerFileName));

    // Generate Invoke-AppDeployToolkit.ps1
    const deployScript = this.generateDeployScript(job, installerFileName);
    // Invoke-AppDeployToolkit.exe can host Windows PowerShell 5.1, which reads a
    // script without a byte order mark in the ANSI code page. There, UTF-8 bytes
    // of ordinary non-ASCII text can decode as quote characters.
    await fs.promises.writeFile(
      path.join(packageDir, 'Invoke-AppDeployToolkit.ps1'),
      `${UTF8_BOM}${deployScript}`,
      'utf8'
    );

    this.logger.debug('PSADT package created', { packageDir });
    return packageDir;
  }

  /**
   * Generate Invoke-AppDeployToolkit.ps1 script (PSADT v4)
   */
  private generateDeployScript(job: PackagingJob, installerFileName: string): string {
    // This generator does not yet mirror hosted in-session PowerShell hooks.
    // Refuse rather than silently packaging an application without its hook.
    const hookConfig = this.getPsadtConfig(job);
    const restartRequired = hookConfig?.restartRequired;
    if (restartRequired !== undefined && typeof restartRequired !== 'boolean') {
      throw new Error('PSADT restartRequired must be a boolean.');
    }
    const sessionFailed = '$sessionExitCode -ne 0 -and $sessionExitCode -notin $adtSession.AppRebootExitCodes -and $sessionExitCode -notin $adtSession.AppSuccessExitCodes';
    for (const field of ['postInstallPowerShell', 'postUninstallPowerShell']) {
      const value = hookConfig?.[field];
      if (value !== undefined && (typeof value !== 'string' || value.trim().length > 0)) {
        throw new Error('PowerShell hooks are not supported by the self-hosted packager.');
      }
    }
    const nestedInstaller = this.getNestedInstaller(job);
    // Encoded once for the single-quoted strings getInstallCommand embeds it in.
    const silentSwitches = psSingleQuotedContent(this.extractSilentSwitches(
      job.install_command,
      job.installer_type,
      nestedInstaller.type ?? undefined
    ));
    const successExitCodes = this.getInstallerSuccessCodes(job);
    const psadtVersion = '4.1.8';
    const appVendor = psSingleQuotedContent(job.publisher);
    const appName = psSingleQuotedContent(job.display_name);
    const appArch = psSingleQuotedContent(job.architecture ?? '');
    const processLifecycle = this.getProcessLifecycle(job);
    const currentVersionCheck = this.getCurrentVersionCheck(job, nestedInstaller.type);

    return `<#
.SYNOPSIS
    ${psCommentContent(job.display_name)} Deployment Script
.DESCRIPTION
    Deploys ${psCommentContent(job.display_name)} ${psCommentContent(job.version)} using PSAppDeployToolkit v4
    Generated by IntuneGet self-hosted packager
#>

[CmdletBinding()]
param
(
    [Parameter(Mandatory = $false)]
    [ValidateSet('Install', 'Uninstall', 'Repair')]
    [System.String]$DeploymentType = 'Install',

    [Parameter(Mandatory = $false)]
    [ValidateSet('Auto', 'Interactive', 'NonInteractive', 'Silent')]
    [System.String]$DeployMode = 'Silent',

    [Parameter(Mandatory = $false)]
    [System.Management.Automation.SwitchParameter]$SuppressRebootPassThru,

    [Parameter(Mandatory = $false)]
    [System.Management.Automation.SwitchParameter]$TerminalServerMode,

    [Parameter(Mandatory = $false)]
    [System.Management.Automation.SwitchParameter]$DisableLogging
)

##================================================
## MARK: Variables
##================================================

$adtSession = @{
    AppVendor = '${appVendor}'
    AppName = '${appName}'
    AppVersion = '${psSingleQuotedContent(job.version)}'
    AppArch = '${appArch}'
    AppLang = 'EN'
    AppRevision = '01'
    AppSuccessExitCodes = @(${successExitCodes.join(', ')})
    AppRebootExitCodes = @(1641, 3010)
    AppProcessesToClose = ${processLifecycle.sessionLiteral}
    AppScriptVersion = '1.0.0'
    AppScriptDate = (Get-Date -Format 'yyyy-MM-dd')
    AppScriptAuthor = 'IntuneGet'
    RequireAdmin = $${job.install_scope === 'user' ? 'false' : 'true'}
    InstallName = ''
    InstallTitle = '${psSingleQuotedContent(getInstallTitle(job, this.getPsadtConfig(job)))}'
    DeployAppScriptFriendlyName = $MyInvocation.MyCommand.Name
    DeployAppScriptParameters = $PSBoundParameters
    DeployAppScriptVersion = '${psadtVersion}'
}

function Install-ADTDeployment
{
    [CmdletBinding()]
    param ()
${currentVersionCheck}${processLifecycle.installBlock}
${this.getRegistryInstallSnapshotBlock(job, appName)}
${this.getPreInstallRemovalBlock(job, appName)}
    ## Install the application${restartRequired ? '\n    $shouldInstallPackage = $true' : ''}
    ${this.getInstallCommand(job, installerFileName, silentSwitches)}
${this.getPostInstallVerificationBlock(job, appName, installerFileName)}${restartRequired ? `
    # A later post-install command can overwrite the installer session code.
    $installerInitiatedRestart = $script:InstallRebootExitCode -eq 1641 -or $adtSession.GetExitCode() -eq 1641` : ''}
${this.getPostCommandsBlock(job, 'postInstallCommands', 'Install-ADTDeployment')}${currentVersionCheck ? '\n    }' : ''}
    ## Create IntuneGet detection marker for Intune detection rules
    ${this.getRegistryMarkerCreation(job, !!currentVersionCheck)}${restartRequired ? `
    ${currentVersionCheck ? 'if ($skipInstall) { return }' : ''}
    if ($shouldInstallPackage) {
        $script:InstallRebootExitCode = if ($installerInitiatedRestart) { 1641 } else { 3010 }
    }` : ''}
}

function Uninstall-ADTDeployment
{
    [CmdletBinding()]
    param ()
${processLifecycle.uninstallBlock}
${this.getReviewedUninstallServiceStopBlock(job)}

    ## Uninstall the application
    ${this.getUninstallCommand(job, installerFileName, !!currentVersionCheck)}
${this.getPostCommandsBlock(job, 'postUninstallCommands', 'Uninstall-ADTDeployment')}
    ## Remove IntuneGet detection marker
    ${this.getRegistryMarkerRemoval(job)}
}

function Repair-ADTDeployment
{
    [CmdletBinding()]
    param ()

    Write-ADTLogEntry -Message 'Repair operation is not implemented for this package' -Severity 'Warning' -Source 'Repair-ADTDeployment'
}

##================================================
## MARK: Initialization
##================================================

$ErrorActionPreference = [System.Management.Automation.ActionPreference]::Stop
$ProgressPreference = [System.Management.Automation.ActionPreference]::SilentlyContinue
$script:InstallRebootExitCode = $null
$script:UninstallRebootExitCode = $null
Set-StrictMode -Version 1

try
{
    if (Test-Path -LiteralPath "$PSScriptRoot\\PSAppDeployToolkit\\PSAppDeployToolkit.psd1" -PathType Leaf)
    {
        Get-ChildItem -LiteralPath "$PSScriptRoot\\PSAppDeployToolkit" -Recurse -File | Unblock-File -ErrorAction Ignore
        Import-Module -FullyQualifiedName @{ ModuleName = "$PSScriptRoot\\PSAppDeployToolkit\\PSAppDeployToolkit.psd1"; Guid = '8c3c366b-8606-4576-9f2d-4051144f7ca2'; ModuleVersion = '${psadtVersion}' } -Force
    }
    else
    {
        Import-Module -FullyQualifiedName @{ ModuleName = 'PSAppDeployToolkit'; Guid = '8c3c366b-8606-4576-9f2d-4051144f7ca2'; ModuleVersion = '${psadtVersion}' } -Force
    }

    $iadtParams = Get-ADTBoundParametersAndDefaultValues -Invocation $MyInvocation
    $adtSession = Remove-ADTHashtableNullOrEmptyValues -Hashtable $adtSession
    $adtSession = Open-ADTSession @adtSession @iadtParams -PassThru
}
catch
{
    $Host.UI.WriteErrorLine((Out-String -InputObject $_ -Width ([System.Int32]::MaxValue)))
    exit 60008
}

##================================================
## MARK: Invocation
##================================================

try
{
    & "$($adtSession.DeploymentType)-ADTDeployment"
    $sessionExitCode = $adtSession.GetExitCode()
    if (${sessionFailed}) {
        Close-ADTSession
    } elseif ($script:InstallRebootExitCode) {
        $adtSession.SetExitCode(0)
        Close-ADTSession -ExitCode $script:InstallRebootExitCode
    } elseif ($script:UninstallRebootExitCode) {
        Close-ADTSession -ExitCode $script:UninstallRebootExitCode
    } else {
        Close-ADTSession
    }
}
catch
{
    Write-ADTLogEntry -Message "An error occurred: $(Resolve-ADTErrorRecord -ErrorRecord $_)" -Severity 'Error' -Source 'Main'
    # PSADT retains a stored nonzero exit code even when closing with 60001.
    $sessionExitCode = $adtSession.GetExitCode()
    if (-not (${sessionFailed})) { $adtSession.SetExitCode(60001) }
    Close-ADTSession -ExitCode 60001
}
`;
  }

  /**
   * Get the psadtConfig object from package_config
   * Returns null when package_config or psadtConfig is absent or not an object
   */
  private getPsadtConfig(job: PackagingJob): Record<string, unknown> | null {
    const packageConfig = job.package_config;
    if (typeof packageConfig !== 'object' || packageConfig === null) {
      return null;
    }
    const psadtConfig = (packageConfig as Record<string, unknown>).psadtConfig;
    if (typeof psadtConfig !== 'object' || psadtConfig === null) {
      return null;
    }
    return psadtConfig as Record<string, unknown>;
  }

  private getProcessLifecycle(job: PackagingJob): {
    sessionLiteral: string;
    installBlock: string;
    uninstallBlock: string;
  } {
    const config = this.getPsadtConfig(job);
    const configuredProcesses = config?.processesToClose;
    if (configuredProcesses !== undefined && configuredProcesses !== null &&
        !Array.isArray(configuredProcesses)) {
      throw new Error('PSADT processesToClose must be an array');
    }
    const rawProcesses = Array.isArray(configuredProcesses) ? configuredProcesses : [];
    if (rawProcesses.length > 50) {
      throw new Error('PSADT processesToClose cannot contain more than 50 entries');
    }

    const configuredNames = new Set<string>();
    const processes: Array<{ name: string; description: string }> = [];
    for (const raw of rawProcesses) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Each PSADT process entry must be an object');
      }
      const process = raw as Record<string, unknown>;
      if (typeof process.name !== 'string') {
        throw new Error('Each PSADT process entry must contain a string name');
      }
      const name = process.name.trim().replace(/\.exe$/i, '');
      if (!name || name.length > 260 || /[\x00-\x1F\x7F\\/:*?"<>|]/.test(name)) {
        throw new Error(
          `Invalid PSADT process name [${process.name}]; use an executable name without a path or .exe suffix`
        );
      }
      if (process.description !== undefined && process.description !== null &&
          typeof process.description !== 'string') {
        throw new Error(`The PSADT process description for [${name}] must be a string`);
      }
      const description = typeof process.description === 'string' && process.description.trim()
        ? process.description.replace(/[\x00-\x1F\x7F]+/g, ' ').trim()
        : name;
      if (description.length > 260) {
        throw new Error(`The PSADT process description for [${name}] cannot exceed 260 characters`);
      }
      const normalizedName = name.toLowerCase();
      if (!configuredNames.has(normalizedName)) {
        processes.push({ name, description });
        configuredNames.add(normalizedName);
      }
    }

    const sessionLiteral = processes.length === 0 ? '@()' : `@(${processes
      .map(({ name, description }) =>
        `@{ Name = '${psSingleQuotedContent(name)}'; Description = '${psSingleQuotedContent(description)}' }`
      )
      .join(', ')})`;

    const boundedInteger = (
      value: unknown,
      setting: string,
      fallback: number | null,
      maximum: number
    ): number | null => {
      if (value === undefined || value === null) return fallback;
      if (typeof value === 'string' && !value.trim()) {
        throw new Error(`PSADT ${setting} must be an integer from 0 through ${maximum}`);
      }
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > maximum) {
        throw new Error(`PSADT ${setting} must be an integer from 0 through ${maximum}`);
      }
      return parsed;
    };

    const strictBoolean = (setting: string, fallback = false): boolean => {
      const value = config?.[setting];
      if (value === undefined || value === null) return fallback;
      if (typeof value !== 'boolean') {
        throw new Error(`PSADT ${setting} must be a boolean`);
      }
      return value;
    };

    const showClosePrompt = strictBoolean('showClosePrompt');
    const closeCountdown = boundedInteger(config?.closeCountdown, 'closeCountdown', 60, 86_400)!;
    const forceCloseCountdown = boundedInteger(
      config?.forceCloseProcessesCountdown,
      'forceCloseProcessesCountdown',
      null,
      86_400
    );
    const allowDefer = strictBoolean('allowDefer');
    const deferTimes = boundedInteger(config?.deferTimes, 'deferTimes', 3, 1_000)!;
    const blockExecution = strictBoolean('blockExecution');
    const promptToSave = strictBoolean('promptToSave');
    const persistPrompt = strictBoolean('persistPrompt');
    const minimizeWindows = strictBoolean('minimizeWindows');
    const allowedWindowLocations = new Set([
      'Default', 'Center', 'Top', 'Bottom', 'TopLeft', 'TopRight', 'BottomLeft', 'BottomRight',
    ]);
    const windowLocation = typeof config?.windowLocation === 'string' && config.windowLocation
      ? config.windowLocation
      : 'Default';
    if (!allowedWindowLocations.has(windowLocation)) {
      throw new Error(`Unsupported PSADT windowLocation [${windowLocation}]`);
    }

    let deferDays: number | null = null;
    if (config?.deferDays !== undefined && config.deferDays !== null) {
      deferDays = Number(config.deferDays);
      if (!Number.isFinite(deferDays) || deferDays < 0 || deferDays > 3_650) {
        throw new Error('PSADT deferDays must be a number from 0 through 3650');
      }
      // Zero is IntuneGet's UI/API sentinel for no day-based limit. PSADT
      // v4.1 rejects an explicitly supplied -DeferDays 0 value.
      if (deferDays === 0) deferDays = null;
    }
    let deferDeadline: string | null = null;
    if (config?.deferDeadline !== undefined && config.deferDeadline !== null) {
      if (typeof config.deferDeadline !== 'string') {
        throw new Error('PSADT deferDeadline must be a valid ISO date or date-time string');
      }
      const candidateDeferDeadline = config.deferDeadline.trim();
      if (candidateDeferDeadline && (
          candidateDeferDeadline.length > 64 ||
          !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,7})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/.test(
            candidateDeferDeadline
          ) ||
          Number.isNaN(Date.parse(candidateDeferDeadline)))) {
        throw new Error('PSADT deferDeadline must be a valid ISO date or date-time string');
      }
      deferDeadline = candidateDeferDeadline || null;
    }
    const checkDiskSpace = strictBoolean('checkDiskSpace');
    const requiredDiskSpace = boundedInteger(
      config?.requiredDiskSpace,
      'requiredDiskSpace',
      null,
      0xFFFF_FFFF
    );

    const addInteractiveOptions = (parameters: string[]): void => {
      if (promptToSave && processes.length > 0) parameters.push('-PromptToSave');
      if (persistPrompt) parameters.push('-PersistPrompt');
      if (minimizeWindows) parameters.push('-MinimizeWindows');
      if (windowLocation !== 'Default') parameters.push(`-WindowLocation '${psSingleQuotedContent(windowLocation)}'`);
    };

    const installParameters: string[] = [];
    const interactiveInstall = allowDefer || (processes.length > 0 && showClosePrompt);
    if (processes.length > 0) {
      installParameters.push('-CloseProcesses $adtSession.AppProcessesToClose');
      if (allowDefer) {
        installParameters.push('-AllowDeferCloseProcesses');
        installParameters.push(forceCloseCountdown !== null
          ? `-ForceCloseProcessesCountdown ${forceCloseCountdown}`
          : `-CloseProcessesCountdown ${closeCountdown}`);
        installParameters.push(`-DeferTimes ${deferTimes}`);
        if (deferDeadline) installParameters.push(`-DeferDeadline '${psSingleQuotedContent(deferDeadline)}'`);
        if (deferDays !== null) installParameters.push(`-DeferDays ${deferDays}`);
      } else if (showClosePrompt) {
        installParameters.push(forceCloseCountdown !== null
          ? `-ForceCloseProcessesCountdown ${forceCloseCountdown}`
          : `-CloseProcessesCountdown ${closeCountdown}`);
      } else {
        installParameters.push('-Silent');
      }
      if (blockExecution) installParameters.push('-BlockExecution');
    } else if (allowDefer) {
      installParameters.push('-AllowDefer', `-DeferTimes ${deferTimes}`);
      if (deferDeadline) installParameters.push(`-DeferDeadline '${psSingleQuotedContent(deferDeadline)}'`);
      if (deferDays !== null) installParameters.push(`-DeferDays ${deferDays}`);
    }
    if (interactiveInstall) addInteractiveOptions(installParameters);
    if (checkDiskSpace) {
      installParameters.push('-CheckDiskSpace');
      if (requiredDiskSpace !== null) {
        installParameters.push(`-RequiredDiskSpace ${requiredDiskSpace}`);
      }
    }

    const uninstallParameters: string[] = [];
    if (processes.length > 0) {
      uninstallParameters.push('-CloseProcesses $adtSession.AppProcessesToClose');
      if (showClosePrompt) {
        uninstallParameters.push(forceCloseCountdown !== null
          ? `-ForceCloseProcessesCountdown ${forceCloseCountdown}`
          : `-CloseProcessesCountdown ${closeCountdown}`);
        addInteractiveOptions(uninstallParameters);
      } else {
        uninstallParameters.push('-Silent');
      }
      if (blockExecution) uninstallParameters.push('-BlockExecution');
    }

    const welcomeBlock = (parameters: string[], phase: string): string =>
      parameters.length === 0 ? '' : `
    ## Apply the PSADT v4.1 application process lifecycle for ${phase}
    Show-ADTInstallationWelcome ${parameters.join(' ')}
`;

    return {
      sessionLiteral,
      installBlock: welcomeBlock(installParameters, 'installation'),
      uninstallBlock: welcomeBlock(uninstallParameters, 'uninstallation'),
    };
  }

  /**
   * Get the nested installer metadata from package_config
   * These fields live top-level on the cart item (not inside psadtConfig)
   * Returns null entries when absent, not a string, or empty/whitespace
   */
  private getNestedInstaller(job: PackagingJob): { type: string | null; path: string | null } {
    const packageConfig = job.package_config;
    if (typeof packageConfig !== 'object' || packageConfig === null) {
      return { type: null, path: null };
    }
    const config = packageConfig as Record<string, unknown>;
    const readString = (value: unknown): string | null =>
      typeof value === 'string' && value.trim() ? value.trim() : null;
    return {
      type: readString(config.nestedInstallerType),
      path: readString(config.nestedInstallerPath),
    };
  }

  private isPortableInstaller(job: PackagingJob): boolean {
    if (job.installer_type.toLowerCase() === 'portable') {
      return true;
    }
    const nested = this.getNestedInstaller(job);
    return job.installer_type.toLowerCase() === 'zip' &&
      (!nested.type || nested.type.toLowerCase() === 'portable');
  }

  private normalizeNestedInstallerPath(nestedPath: string): string {
    const normalized = nestedPath.trim().replace(/\//g, '\\');
    const segments = normalized.split('\\');
    if (
      !normalized ||
      /[\x00-\x1f]/.test(normalized) ||
      normalized.includes(':') ||
      path.win32.isAbsolute(normalized) ||
      normalized.startsWith('\\') ||
      segments.includes('..')
    ) {
      throw new Error(`Unsafe nested installer path: ${nestedPath}`);
    }
    return normalized;
  }

  private getPortableFolderName(job: PackagingJob): string {
    const sanitized = job.display_name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().replace(/\.+$/, '');
    if (
      !sanitized ||
      /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i.test(sanitized)
    ) {
      return this.sanitizeWingetId(job.winget_id);
    }
    return sanitized;
  }

  private usesShortEclipseRoot(job: PackagingJob): boolean {
    return job.installer_type.toLowerCase() === 'zip' && this.isPortableInstaller(job) &&
      job.install_scope !== 'user' && job.winget_id.toLowerCase() === 'eclipsefoundation.eclipse.jee' &&
      job.display_name === 'Eclipse IDE for Enterprise Java and Web Developers';
  }

  private getPortableInstallPathLine(job: PackagingJob): string {
    if (this.usesShortEclipseRoot(job)) {
      return `$installPath = Join-Path $env:ProgramFiles 'IntuneGet.Eclipse.JEE'
    if (Test-Path -LiteralPath (Join-Path $env:ProgramFiles 'Eclipse IDE for Enterprise Java and Web Developers') -ErrorAction Stop) {
        throw 'Remove the legacy Eclipse JEE installation before changing folders.'
    }
    if (Test-Path -LiteralPath $installPath -ErrorAction Stop) {
        $root = Get-Item -LiteralPath $installPath -Force -ErrorAction Stop
        if (($root.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            -not (Test-Path -LiteralPath (Join-Path $installPath '.intuneget-eclipse-jee') -PathType Leaf -ErrorAction Stop)) {
            throw 'Refusing to replace or remove an unmanaged Eclipse JEE folder.'
        }
    }`;
    }
    const folderName = psSingleQuotedContent(this.getPortableFolderName(job));
    return job.install_scope === 'user'
      ? `$installPath = Join-Path $env:LOCALAPPDATA 'Programs\\${folderName}'`
      : `$installPath = Join-Path $env:ProgramFiles '${folderName}'`;
  }

  /**
   * Get custom install/uninstall command override from package_config.psadtConfig
   * Returns null when the override is absent, not a string, or empty/whitespace
   */
  private getCommandOverride(job: PackagingJob, key: 'installCommand' | 'uninstallCommand'): string | null {
    const psadtConfig = this.getPsadtConfig(job);
    if (!psadtConfig) {
      return null;
    }
    const value = psadtConfig[key];
    if (typeof value !== 'string' || !value.trim()) {
      return null;
    }
    return value.trim();
  }

  /**
   * An install override that starts with the packaged installer file is the
   * generated install command with edited arguments, for example
   *   "setup.exe" /s REBOOT=0 EXTRA=1
   * Returns those arguments so the installer runs through the same native
   * Start-ADTProcess path as the generated command, or null when the override
   * must run verbatim through cmd.exe, including any override that uses the
   * cmd.exe operators & | < > ^ or a variable only cmd.exe resolves (%CD%,
   * %RANDOM%, the %NAME:~0,3% syntax). Plain %NAME% references are expanded
   * on the native path.
   */
  private getPackagedInstallerOverrideArguments(
    job: PackagingJob,
    fileName: string,
    installOverride: string
  ): string | null {
    if (
      !['exe', 'inno', 'nullsoft', 'burn'].includes(job.installer_type.toLowerCase()) ||
      ['.msi', '.msix', '.msixbundle', '.appx', '.appxbundle', '.zip'].includes(path.extname(fileName).toLowerCase()) ||
      /[\x00-\x1F\x7F\u2018-\u201B\u2028\u2029\uFEFF&|<>^]/.test(installOverride) ||
      /%(?:CD|__CD__|__APPDIR__|DATE|TIME|RANDOM|ERRORLEVEL|CMDEXTVERSION|CMDCMDLINE|HIGHESTNUMANODENUMBER)%|%[^%]*:[^%]*%/i.test(installOverride)
    ) {
      return null;
    }
    const invocation = /^(?:"([^"]+)"|([^\s"]+))\s+(\S.*)$/.exec(installOverride);
    if (!invocation) {
      return null;
    }
    const overrideFile = (invocation[1] ?? invocation[2]).replace(/^\.[\\/]/, '').toLowerCase();
    const packagedNames = [fileName, this.getDisplayedInstallerFileName(job)]
      .filter((name): name is string => Boolean(name))
      .map((name) => name.toLowerCase());
    if (!packagedNames.includes(overrideFile)) {
      return null;
    }
    return invocation[3].trim();
  }

  /**
   * The installer file name IntuneGet shows in the generated install command
   * (lib/installer-filename.ts). It differs from the downloaded file name when
   * the URL has no file extension, for example .../download/AutoDL?BundleId=1,
   * shown as AutoDL.exe but stored here as installer.exe.
   */
  private getDisplayedInstallerFileName(job: PackagingJob): string | null {
    try {
      const rawFileName = new URL(job.installer_url).pathname.split('/').pop();
      const displayed = rawFileName ? decodeURIComponent(rawFileName).trim() : '';
      if (!displayed) {
        return null;
      }
      return /\.(?:exe|msi|msix|msixbundle|appx|appxbundle|zip)$/i.test(displayed)
        ? displayed
        : `${displayed}.exe`;
    } catch {
      return null;
    }
  }

  /**
   * Read the bounded, declarative arguments supplied by a reviewed application
   * adapter. Exact Burn replacements preserve argument order and duplicates.
   */
  private getReviewedUninstallArguments(
    job: PackagingJob,
    field: 'reviewedUninstallArguments' | 'reviewedBurnUninstallArguments' = 'reviewedUninstallArguments'
  ): string[] {
    const raw = this.getPsadtConfig(job)?.[field];
    if (raw === undefined || raw === null) return [];
    const exact = field === 'reviewedBurnUninstallArguments';
    if (!Array.isArray(raw) || raw.length > 20 || (exact && !raw.length)) {
      throw new Error(`PSADT ${field} must be ${exact ? 'a non-empty' : 'an'} array of at most 20 entries`);
    }

    const result: string[] = [];
    const seen = new Set<string>();
    for (const value of raw) {
      if (typeof value !== 'string') {
        throw new Error('Each reviewed uninstall argument must be a string');
      }
      const argument = value.trim();
      if (!argument || argument.length > 256 || /[\x00-\x1f\x7f]/.test(argument)) {
        throw new Error('Each reviewed uninstall argument must be non-empty, bounded, and single-line');
      }
      const key = argument.toLowerCase();
      if (exact || !seen.has(key)) {
        result.push(argument);
        seen.add(key);
      }
    }
    return result;
  }

  /**
   * Stop only exact, adapter-reviewed Windows services before vendor removal.
   * This remains declarative and bounded so it cannot become a free-form
   * customer command surface.
   */
  private getReviewedUninstallServiceStopBlock(job: PackagingJob): string {
    const raw = this.getPsadtConfig(job)?.reviewedUninstallServiceNames;
    if (raw === undefined || raw === null) return '';
    if (!Array.isArray(raw) || raw.length > 10) {
      throw new Error('PSADT reviewedUninstallServiceNames must be an array of at most 10 entries');
    }

    const serviceNames: string[] = [];
    const seen = new Set<string>();
    for (const value of raw) {
      if (typeof value !== 'string') {
        throw new Error('Each reviewed uninstall service name must be a string');
      }
      const serviceName = value.trim();
      if (!/^[A-Za-z0-9_.-]{1,128}$/.test(serviceName)) {
        throw new Error('Each reviewed uninstall service name must be a safe service-name literal');
      }
      const key = serviceName.toLowerCase();
      if (!seen.has(key)) {
        serviceNames.push(serviceName);
        seen.add(key);
      }
    }

    if (serviceNames.length === 0) return '';
    const literals = serviceNames.map((name) => `'${psSingleQuotedContent(name)}'`).join(', ');
    return `
    ## Stop vendor services required by the reviewed uninstall contract
    foreach ($reviewedServiceName in @(${literals})) {
        $reviewedService = Get-Service -Name $reviewedServiceName -ErrorAction SilentlyContinue
        if ($null -ne $reviewedService -and $reviewedService.Status -ne 'Stopped') {
            Write-ADTLogEntry -Message "Stopping reviewed vendor service [$reviewedServiceName] before uninstall." -Source 'Uninstall-ADTDeployment'
            Stop-Service -Name $reviewedServiceName -Force -ErrorAction Stop
            $reviewedService.WaitForStatus([System.ServiceProcess.ServiceControllerStatus]::Stopped, [TimeSpan]::FromSeconds(30))
        }
    }`;
  }

  /**
   * Validate the adapter-only guard for an MSI custom-action helper that can
   * otherwise wait indefinitely. Both the executable leaf name and command
   * line must match before a recently created process is ended after its grace
   * period. The optional bounded lookback covers vendor processes relaunched
   * shortly before MSI removal. This is not a general customer command surface.
   */
  private getReviewedUninstallProcessGuard(job: PackagingJob): {
    processName: string;
    argumentsPattern: string;
    graceSeconds: number;
    creationLookbackSeconds: number;
  } | null {
    const raw = this.getPsadtConfig(job)?.reviewedUninstallProcessGuard;
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('PSADT reviewedUninstallProcessGuard must be an object');
    }

    const record = raw as Record<string, unknown>;
    const processName = typeof record.processName === 'string'
      ? record.processName.trim()
      : '';
    const argumentsPattern = typeof record.argumentsPattern === 'string'
      ? record.argumentsPattern.trim()
      : '';
    const graceSeconds = record.graceSeconds;
    const creationLookbackSeconds = record.creationLookbackSeconds === undefined
      ? 2
      : record.creationLookbackSeconds;
    if (
      !/^[A-Za-z0-9 _().-]+\.exe$/.test(processName) ||
      processName.length > 128
    ) {
      throw new Error(
        'PSADT reviewedUninstallProcessGuard.processName must be a bounded executable leaf name'
      );
    }
    if (
      !argumentsPattern ||
      argumentsPattern.length > 256 ||
      /[\x00-\x1f\x7f]/.test(argumentsPattern)
    ) {
      throw new Error(
        'PSADT reviewedUninstallProcessGuard.argumentsPattern must be bounded and single-line'
      );
    }
    try {
      new RegExp(argumentsPattern);
    } catch {
      throw new Error(
        'PSADT reviewedUninstallProcessGuard.argumentsPattern must be a valid regular expression'
      );
    }
    if (
      !Number.isInteger(graceSeconds) ||
      (graceSeconds as number) < 5 ||
      (graceSeconds as number) > 120
    ) {
      throw new Error(
        'PSADT reviewedUninstallProcessGuard.graceSeconds must be an integer from 5 to 120'
      );
    }
    if (
      !Number.isInteger(creationLookbackSeconds) ||
      (creationLookbackSeconds as number) < 2 ||
      (creationLookbackSeconds as number) > 600
    ) {
      throw new Error(
        'PSADT reviewedUninstallProcessGuard.creationLookbackSeconds must be an integer from 2 to 600'
      );
    }

    return {
      processName,
      argumentsPattern,
      graceSeconds: graceSeconds as number,
      creationLookbackSeconds: creationLookbackSeconds as number,
    };
  }

  /**
   * Bound the registry-aware vendor completion window. Most uninstallers use
   * five minutes; reviewed adapters can extend it for asynchronous vendor
   * engines without turning it into an unbounded customer-controlled wait.
   */
  private getUninstallCompletionTimeoutMinutes(job: PackagingJob): number {
    const raw = this.getPsadtConfig(job)?.uninstallCompletionTimeoutMinutes;
    if (raw === undefined || raw === null) return 5;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 30) {
      throw new Error('PSADT uninstallCompletionTimeoutMinutes must be an integer from 1 to 30');
    }
    return raw;
  }

  private getReviewedInstallCompletionTimeoutMinutes(
    job: PackagingJob
  ): number | null {
    const raw = this.getPsadtConfig(job)?.reviewedInstallCompletionTimeoutMinutes;
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 60) {
      throw new Error(
        'PSADT reviewedInstallCompletionTimeoutMinutes must be an integer from 1 to 60'
      );
    }
    return raw;
  }

  /**
   * Generate PowerShell for additional post-install / post-uninstall commands
   * (issue #118). Each entry runs as its own Start-ADTProcess (cmd.exe /c) step,
   * in order, mirroring the custom-override pattern. Returns '' when none.
   * Kept in sync with .github/scripts/Create-PSADTPackage.ps1.
   */
  private getPostCommandsBlock(
    job: PackagingJob,
    key: 'postInstallCommands' | 'postUninstallCommands',
    source: 'Install-ADTDeployment' | 'Uninstall-ADTDeployment'
  ): string {
    const psadtConfig = this.getPsadtConfig(job);
    const raw = psadtConfig?.[key];
    if (!Array.isArray(raw)) {
      return '';
    }
    const commands = raw
      .filter((c): c is string => typeof c === 'string')
      // Collapse embedded newlines to spaces so a command can never break out of
      // the single-quoted string it is embedded in within the generated script.
      .map((c) => c.replace(/[\r\n]+/g, ' ').trim())
      .filter((c) => c.length > 0);
    if (commands.length === 0) {
      return '';
    }

    const phase = source === 'Install-ADTDeployment' ? 'post-install' : 'post-uninstall';
    const steps = commands
      .map((cmd) => {
        const escaped = psSingleQuotedContent(cmd);
        return `    Write-ADTLogEntry -Message 'Executing ${phase} command: ${escaped}' -Severity 'Info' -Source '${source}'
    Start-ADTProcess -FilePath "$env:SystemRoot\\System32\\cmd.exe" -ArgumentList '/c ${escaped}' -WorkingDirectory $adtSession.DirFiles -WindowStyle Hidden`;
      })
      .join('\n');

    return `
    ## Custom ${phase} commands (user-specified)
${steps}
`;
  }

  /**
   * Generate PowerShell code to remove any existing installation before installing
   * Opt-in via package_config.psadtConfig.removeExistingInstall; returns '' when disabled
   */
  private getPreInstallRemovalBlock(job: PackagingJob, escapedAppName: string): string {
    const psadtConfig = this.getPsadtConfig(job);
    if (psadtConfig?.removeExistingInstall !== true) {
      return '';
    }
    return `
    ## Remove any existing installation before installing
    try {
        $existingApps = Get-ADTApplication -Name '${escapedAppName}' -NameMatch 'Contains' -ErrorAction SilentlyContinue
        if ($existingApps) {
            Write-ADTLogEntry -Message "Found $($existingApps.Count) existing installation(s), removing before install" -Source 'Install-ADTDeployment'
            Uninstall-ADTApplication -InstalledApplication $existingApps -ErrorAction SilentlyContinue${psadtConfig.restartRequired ? `
            # Keep the removal request separate from the new installer's exit code.
            if ($adtSession.GetExitCode() -in @(1641, 3010)) {
                $script:InstallRebootExitCode = 3010
                $adtSession.SetExitCode(0)
            }` : ''}
        }
    }
    catch {
        Write-ADTLogEntry -Message "Pre-install removal failed: $($_.Exception.Message)" -Severity 'Warning' -Source 'Install-ADTDeployment'
    }
`;
  }

  private getApplicationScopeFilter(job: PackagingJob): string {
    const hive = job.install_scope === 'user' ? 'HKEY_CURRENT_USER' : 'HKEY_LOCAL_MACHINE';
    return `[string]$_.PSPath -match '^(?:Microsoft\\.PowerShell\\.Core\\\\Registry::|Registry::)?${hive}\\\\'`;
  }

  private getCurrentVersionCheck(job: PackagingJob, nestedType?: string | null): string {
    const config = this.getPsadtConfig(job);
    if (config?.skipInstallIfCurrentVersionPresent !== true || this.isPortableInstaller(job)
      || config.reviewedMultiProductInstallMinimumCount != null || config.reviewedRegistryInstallEvidence != null) {
      return '';
    }
    const type = (job.installer_type.toLowerCase() === 'zip' ? nestedType : job.installer_type)?.toLowerCase();
    if (!type || ['msix', 'appx'].includes(type) || job.uninstall_command?.startsWith('MSIX_UNINSTALL:')) return '';

    const identity = this.getRegistryUninstallIdentity(job);
    const code = identity?.productCode;
    const name = identity?.displayName || psSingleQuotedContent(job.display_name);
    const applicationType = ['msi', 'wix'].includes(type) ? 'MSI' : 'EXE';
    const byProduct = code && /^\{[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\}$/i.test(code)
      && code !== '{00000000-0000-0000-0000-000000000000}';
    const byName = name.trim() && job.publisher?.trim();
    if (!byProduct && !byName) return '';
    const scope = this.getApplicationScopeFilter(job);
    const keyQuery = byProduct
      ? `Get-ADTApplication -FilterScript { $_.PSChildName -eq '${code}' } -ErrorAction Stop | Where-Object { ${scope} }`
      : '';
    const typeFilter = byProduct ? '' : ` -ApplicationType '${applicationType}'`;
    const architecture = job.architecture?.trim().toLowerCase();
    const view = job.install_scope !== 'user' && (architecture === 'x64' || architecture === 'x86')
      ? ` -and $_.Is64BitApplication -eq $${architecture === 'x64'}` : '';
    const nameLookup = byName ? `
        if ($currentApps.Count -eq 0) {
            $currentApps = @(Get-ADTApplication -Name '${name}' -NameMatch 'Exact'${typeFilter} -ErrorAction Stop | Where-Object {
                ${scope} -and [string]$_.Publisher -eq '${psSingleQuotedContent(job.publisher)}'${view}
            })
        }` : '';

    return `    $skipInstall = $false
    try {
        $currentApps = @(${keyQuery})${nameLookup}
        $installedVersion = $null
        $requestedVersion = $null
        $skipInstall = $currentApps.Count -eq 1 -and
            -not [string]::IsNullOrWhiteSpace($currentApps[0].PSChildName) -and
            [version]::TryParse([string]$currentApps[0].DisplayVersion, [ref]$installedVersion) -and
            [version]::TryParse([string]$adtSession.AppVersion, [ref]$requestedVersion) -and
            $installedVersion -ge $requestedVersion
    } catch { $skipInstall = $false }
    if ($skipInstall) {
        $capturedUninstallKey = [string]$currentApps[0].PSChildName
        $capturedUninstallName = [string]$currentApps[0].DisplayName
        Write-ADTLogEntry -Message "Skipping installation of [$capturedUninstallName]: installed version [$installedVersion] satisfies [$requestedVersion]." -Source 'Install-ADTDeployment'
    } else {
`;
  }

  private getRegistryUninstallIdentity(job: PackagingJob): {
    productCode: string;
    displayName: string;
  } | null {
    if (this.isPortableInstaller(job)) return null;
    // A display name can contain line terminators, which '.' does not match.
    // [\s\S] keeps such a name on the exact identity path below instead of
    // letting the marker fall through to the cmd.exe uninstall fallback.
    // The key forms match lib/detection-rules.ts and the hosted packager: a
    // named ARP key, or an Inno Setup key such as {GUID}_is1.
    const exactRegistryKeyMatch = job.uninstall_command?.match(
      /^REGISTRY_UNINSTALL_KEY:((?:[A-Za-z0-9][A-Za-z0-9 ._{}()+-]{0,255}|\{[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}\}(?:_[A-Za-z0-9._+-]{1,32}|\}_is1))):([\s\S]+)$/
    );
    if (exactRegistryKeyMatch) {
      return {
        // The runtime already compares this field to PSChildName. A reviewed
        // non-MSI registry key is therefore as exact as an MSI product code.
        productCode: exactRegistryKeyMatch[1],
        displayName: psSingleQuotedContent(exactRegistryKeyMatch[2]),
      };
    }

    const exactProductMatch = job.uninstall_command?.match(
      /^REGISTRY_UNINSTALL_PRODUCT:(\{[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}\}):([\s\S]+)$/
    );
    if (exactProductMatch) {
      return {
        productCode: exactProductMatch[1],
        displayName: psSingleQuotedContent(exactProductMatch[2]),
      };
    }

    const webViewKey = job.winget_id.trim().toLowerCase() === 'microsoft.edgewebview2runtime' &&
      (job.package_config as { sourceType?: unknown } | null)?.sourceType !== 'custom'
      ? 'Microsoft EdgeWebView' : '';
    const displayNameMatch = job.uninstall_command?.match(/^REGISTRY_UNINSTALL:([\s\S]+)$/);
    if (displayNameMatch) {
      return {
        productCode: webViewKey,
        displayName: psSingleQuotedContent(displayNameMatch[1]),
      };
    }

    // A malformed uninstall marker supplies no identity, not even a GUID
    // embedded in it. getUninstallCommand refuses it.
    if (isMalformedUninstallMarker(job.uninstall_command || '')) {
      return null;
    }

    const installerType = job.installer_type.toLowerCase();
    if (installerType === 'msi' || installerType === 'wix') {
      const productCodeMatch = job.uninstall_command?.match(
        /\{[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}\}/
      );
      return {
        productCode: productCodeMatch?.[0] || '',
        displayName: psSingleQuotedContent(job.display_name),
      };
    }

    // Older batch jobs have no uninstall marker to supply the WebView2 identity.
    if (webViewKey) {
      return { productCode: webViewKey, displayName: psSingleQuotedContent(job.display_name) };
    }

    return null;
  }

  /**
   * Snapshot ARP before install so the exact entry created or version-updated by
   * an EXE-family installer can be persisted and reused during uninstall.
   */
  private getRegistryInstallSnapshotBlock(job: PackagingJob, escapedAppName: string): string {
    const identity = this.getRegistryUninstallIdentity(job);
    if (!identity) {
      return '';
    }

    const localeHint =
      job.winget_id.match(/\.([a-z]{2,3}(?:-[A-Z]{2})?)$/)?.[1] || '';

    return `
    # Snapshot uninstall entries before install. Manifest identity is a preference,
    # while the observed registry delta remains authoritative when metadata is stale.
    $preInstallApplications = @(Get-ADTApplication -ErrorAction SilentlyContinue)
    $configuredUninstallProductCode = '${psSingleQuotedContent(identity.productCode)}'
    $configuredUninstallDisplayName = '${identity.displayName || escapedAppName}'
    $configuredUninstallLocaleHint = '${psSingleQuotedContent(localeHint)}'
    $capturedUninstallKey = $null
    $capturedUninstallName = $null
`;
  }

  /** Verify portable file identity and inherited machine permissions without requiring ARP. */
  private getPortableVerificationBlock(job: PackagingJob, installerFileName?: string): string {
    const nested = this.getNestedInstaller(job);
    const declaredPath = nested.path
      ? this.normalizeNestedInstallerPath(nested.path)
      : job.installer_type.toLowerCase() === 'portable' && installerFileName &&
        path.extname(installerFileName).toLowerCase() !== '.zip'
        ? path.win32.basename(installerFileName)
        : '';
    return `${this.getPortableInstallPathLine(job)}
    $portableDeclaredRelativePath = '${psSingleQuotedContent(declaredPath)}'
    $portableVerifyMachinePermissions = ${job.install_scope === 'user' ? '$false' : '$true'}
    $portableRoot = Get-Item -LiteralPath $installPath -ErrorAction Stop
    if (-not $portableRoot.PSIsContainer -or ($portableRoot.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
        throw 'Portable install directory must be a real directory.'
    }
    $portableItems = [System.Collections.Generic.List[System.IO.FileSystemInfo]]::new()
    $portableItems.Add($portableRoot)
    $portableDirectories = [System.Collections.Generic.Queue[string]]::new()
    $portableDirectories.Enqueue($portableRoot.FullName)
    while ($portableDirectories.Count -gt 0) {
        foreach ($portableItem in @(Get-ChildItem -LiteralPath $portableDirectories.Dequeue() -Force -ErrorAction Stop)) {
            if ($portableItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
                throw 'Portable installed content must not contain reparse points.'
            }
            $portableItems.Add($portableItem)
            if ($portableItem.PSIsContainer) { $portableDirectories.Enqueue($portableItem.FullName) }
        }
    }
    if ($portableDeclaredRelativePath) {
        $portableRootPrefix = $portableRoot.FullName.TrimEnd([char[]]@('\\', '/')) + [System.IO.Path]::DirectorySeparatorChar
        $portableDeclaredFile = [System.IO.Path]::GetFullPath((Join-Path $portableRoot.FullName $portableDeclaredRelativePath))
        if (-not $portableDeclaredFile.StartsWith($portableRootPrefix, [System.StringComparison]::OrdinalIgnoreCase) -or
            -not (Test-Path -LiteralPath $portableDeclaredFile -PathType Leaf)) {
            throw 'The declared portable executable was not installed inside its application directory.'
        }
    } elseif (@($portableItems | Where-Object { -not $_.PSIsContainer }).Count -eq 0) {
        throw 'The portable archive did not install any files.'
    }
    if ($portableVerifyMachinePermissions) {
        $portableUsersSid = 'S-1-5-32-545'
        $portableBroadSids = @($portableUsersSid, 'S-1-5-11', 'S-1-1-0')
        $portableRequiredRights = [System.Security.AccessControl.FileSystemRights]::ReadAndExecute
        $portableWriteRights = [System.Security.AccessControl.FileSystemRights]'Write,Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership'
        foreach ($portableItem in $portableItems) {
            $portableAcl = Get-Acl -LiteralPath $portableItem.FullName -ErrorAction Stop
            $portableUserRights = [System.Security.AccessControl.FileSystemRights]0
            foreach ($portableRule in $portableAcl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
                if (-not $portableRule.IsInherited) { throw 'Portable content must inherit destination permissions.' }
                $portableRuleSid = $portableRule.IdentityReference.Value
                if ($portableRuleSid -in $portableBroadSids) {
                    if ($portableRule.AccessControlType -eq 'Allow' -and ($portableRule.FileSystemRights -band $portableWriteRights)) {
                        throw 'Portable destination must not grant standard users write access.'
                    }
                    if ($portableRule.AccessControlType -eq 'Deny' -and ($portableRule.FileSystemRights -band $portableRequiredRights)) {
                        throw 'Portable destination denies standard user read or execute access.'
                    }
                    if ($portableRuleSid -eq $portableUsersSid -and $portableRule.AccessControlType -eq 'Allow') {
                        $portableUserRights = $portableUserRights -bor $portableRule.FileSystemRights
                    }
                }
            }
            if (($portableUserRights -band $portableRequiredRights) -ne $portableRequiredRights) {
                throw 'Portable destination must allow standard users read and execute access.'
            }
        }
    }
    Write-ADTLogEntry -Message 'Verified portable installed files and destination permissions.' -Source 'Install-ADTDeployment'
`;
  }

  private getPostInstallVerificationBlock(job: PackagingJob, escapedAppName: string, installerFileName?: string): string {
    if (this.isPortableInstaller(job)) {
      const installOverride = this.getCommandOverride(job, 'installCommand');
      if (installOverride && this.getPackagedInstallerOverrideArguments(job, installerFileName ?? '', installOverride) === null) {
        return '';
      }
      return this.getPortableVerificationBlock(job, installerFileName);
    }
    const appxPackageName = this.getMsixPackageName(job);
    if (appxPackageName && ['exe', 'inno', 'nullsoft', 'burn'].includes(job.installer_type.toLowerCase())) {
      const appxLookup = job.install_scope === 'user'
        ? '        $appxInstalled = Get-AppxPackage -Name $expectedAppxPackageName -ErrorAction Stop'
        : `        $appxInstalled = Get-AppxPackage -Name $expectedAppxPackageName -AllUsers -ErrorAction Stop
        if (-not $appxInstalled) {
            $appxInstalled = Get-AppxProvisionedPackage -Online -ErrorAction Stop | Where-Object { $_.DisplayName -eq $expectedAppxPackageName }
        }`;
      return `
    $expectedAppxPackageName = '${psSingleQuotedContent(appxPackageName)}'
    foreach ($verificationAttempt in 1..30) {
${appxLookup}
        if ($appxInstalled) { break }
        if ($verificationAttempt -lt 30) { Start-Sleep -Seconds 2 }
    }
    if (-not $appxInstalled) {
        throw "AppX bootstrapper verification failed: exact package [$expectedAppxPackageName] was not found after installation."
    }
    Write-ADTLogEntry -Message "Verified AppX bootstrapper package [$expectedAppxPackageName]." -Source 'Install-ADTDeployment'
`;
    }
    const identity = this.getRegistryUninstallIdentity(job);
    // These retained runtimes can install successfully without an ARP delta.
    // Mirror the reviewed catalog evidence even for jobs queued before the adapter.
    const sourceType = (job.package_config as { sourceType?: unknown } | null)?.sourceType;
    const runtimeId = sourceType === 'custom' ? '' : job.winget_id.trim().toLowerCase();
    let runtimeEvidence = '';
    if (runtimeId === 'microsoft.dotnet.framework.runtime') {
      if (job.install_scope === 'user') throw new Error('.NET Framework requires machine-scope verification.');
      runtimeEvidence = `
        try {
            $key = Get-Item -LiteralPath 'Registry::HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\NET Framework Setup\\NDP\\v4\\Full' -ErrorAction Stop
            if ($key.GetValueKind('Release') -eq [Microsoft.Win32.RegistryValueKind]::DWord -and
                [uint64]$key.GetValue('Release', $null) -ge 533320) { $runtimeVerified = $true }
        } catch { $runtimeVerified = $false }`;
    } else if (runtimeId === 'microsoft.dotnet.framework.redistributable.1_1') {
      if (job.install_scope === 'user') throw new Error('.NET Framework requires machine-scope verification.');
      runtimeEvidence = `
        $runtimeMatches = @(Get-ADTApplication -ErrorAction Stop | Where-Object {
            [string]$_.DisplayName -eq 'Microsoft .NET Framework 1.1' -and
                (${this.getApplicationScopeFilter(job)})
        })
        $runtimeVerified = $runtimeMatches.Count -gt 0`;
    } else if (runtimeId === 'abbodi1406.vcredist') {
      runtimeEvidence = `
        $runtimeMatches = @(Get-ADTApplication -ErrorAction Stop | Where-Object {
            $name = [string]$_.DisplayName
            $name.StartsWith('Microsoft Visual C++', [StringComparison]::OrdinalIgnoreCase) -or
                $name.StartsWith('Visual C++', [StringComparison]::OrdinalIgnoreCase)
        })
        $runtimeVerified = $runtimeMatches.Count -ge 10`;
    } else if (runtimeId === 'microsoft.edgewebview2runtime') {
      runtimeEvidence = `
        $runtimeMatches = @(Get-ADTApplication -ErrorAction Stop | Where-Object {
            if ([string]$_.PSChildName -ne $configuredUninstallProductCode -or
                -not (${this.getApplicationScopeFilter(job)})) { return $false }
            $installed = $null
            $requested = $null
            [version]::TryParse([string]$_.DisplayVersion, [ref]$installed) -and
                [version]::TryParse([string]$adtSession.AppVersion, [ref]$requested) -and
                $installed -ge $requested
        })
        if ($runtimeMatches.Count -eq 1) {
            $selectedApplications = $runtimeMatches
            $capturedUninstallKey = [string]$runtimeMatches[0].PSChildName
            $capturedUninstallName = [string]$runtimeMatches[0].DisplayName
            $runtimeVerified = $true
        }`;
    }
    if (runtimeEvidence) {
      return `
    $runtimeVerified = $false
    foreach ($verificationAttempt in 1..30) {${runtimeEvidence}
        if ($runtimeVerified) { break }
        if ($verificationAttempt -lt 30) { Start-Sleep -Seconds 2 }
    }
    if (-not $runtimeVerified) { throw 'Post-install verification failed: shared runtime evidence missing.' }
`;
    }
    if (identity) {
      const escapedPublisher = psSingleQuotedContent(job.publisher);
      const installerType = job.installer_type.toLowerCase();
      const nestedInstaller = this.getNestedInstaller(job);
      const registeredInstallerType = installerType === 'zip' && nestedInstaller.type
        ? nestedInstaller.type.toLowerCase()
        : installerType;
      return `
    ## Capture and verify the exact uninstall identity observed for this installation.
    $selectedApplications = @()
    $changedApplications = @()
    $configuredUninstallComparableName = (($configuredUninstallDisplayName -replace '(?i)(?<![A-Za-z0-9])(x86_64|aarch64|amd64|arm64|x64|x86|win64|win32|64-bit|32-bit)(?![A-Za-z0-9])', '' -replace '\\(\\s*\\)', '' -replace '\\(\\s+', '(' -replace '\\s+\\)', ')' -replace '\\s{2,}', ' ')).Trim()
    $configuredUninstallPublisherName = '${escapedPublisher}'
    $configuredUninstallPublisherAgnosticName = if ($configuredUninstallPublisherName) {
        ($configuredUninstallComparableName -replace ('(?i)^' + [regex]::Escape($configuredUninstallPublisherName) + '(?:\\s+|[._-]+)'), '').Trim()
    } else { $configuredUninstallComparableName }
    $configuredUninstallVersion = [string]$adtSession.AppVersion
    $configuredUninstallVersionedName = if (-not [string]::IsNullOrWhiteSpace($configuredUninstallVersion)) {
        "$configuredUninstallComparableName $configuredUninstallVersion"
    } else { $null }
    # Some language-specific WinGet manifests carry a default-locale ARP name even though
    # the selected installer registers its requested locale (for example en-US versus de).
    # Limit locale-agnostic comparison to locale-suffixed package IDs, the observed install
    # delta, and exactly one result so helper products and parallel editions stay excluded.
    $configuredLocaleSuffixPattern = '\\(\\s*(?:(?:x86_64|aarch64|amd64|arm64|x64|x86|win64|win32|64-bit|32-bit)\\s+)?[a-z]{2,3}(?:-[A-Z]{2})?\\s*\\)$'
    $configuredUninstallLocaleAgnosticName = if ($configuredUninstallLocaleHint -and $configuredUninstallDisplayName -cmatch $configuredLocaleSuffixPattern) {
        ($configuredUninstallDisplayName -creplace $configuredLocaleSuffixPattern, '').Trim()
    } else { $null }
    $candidateLocaleSuffixPattern = if ($configuredUninstallLocaleAgnosticName) {
        '\\(\\s*(?:(?:x86_64|aarch64|amd64|arm64|x64|x86|win64|win32|64-bit|32-bit)\\s+)?' + [regex]::Escape($configuredUninstallLocaleHint) + '\\s*\\)$'
    } else { $null }
    foreach ($verificationAttempt in 1..30) {
        $postInstallApplications = @(Get-ADTApplication -ErrorAction SilentlyContinue)
        $changedApplications = @($postInstallApplications | Where-Object {
            $candidateApplication = $_
            $previousApplication = $preInstallApplications | Where-Object { $_.PSPath -eq $candidateApplication.PSPath } | Select-Object -First 1
            (-not $previousApplication) -or ($previousApplication.DisplayVersion -ne $candidateApplication.DisplayVersion)
        })
        $selectedApplications = @()
        if ($configuredUninstallProductCode) {
            $selectedApplications = @($changedApplications | Where-Object { [string]$_.PSChildName -eq $configuredUninstallProductCode })
        }
        if ($selectedApplications.Count -eq 0) {
            $selectedApplications = @($changedApplications | Where-Object { [string]$_.DisplayName -eq $configuredUninstallDisplayName })
        }
        if ($selectedApplications.Count -eq 0 -and $configuredUninstallComparableName) {
            $architectureAgnosticMatches = @($changedApplications | Where-Object {
                $candidateDisplayName = [string]$_.DisplayName
                $candidateComparableName = (($candidateDisplayName -replace '(?i)(?<![A-Za-z0-9])(x86_64|aarch64|amd64|arm64|x64|x86|win64|win32|64-bit|32-bit)(?![A-Za-z0-9])', '' -replace '\\(\\s*\\)', '' -replace '\\(\\s+', '(' -replace '\\s+\\)', ')' -replace '\\s{2,}', ' ')).Trim()
                $candidateComparableName -eq $configuredUninstallComparableName
            })
            if ($architectureAgnosticMatches.Count -eq 1) { $selectedApplications = $architectureAgnosticMatches }
        }
        if ($selectedApplications.Count -eq 0 -and $configuredUninstallPublisherAgnosticName) {
            $publisherAgnosticMatches = @($changedApplications | Where-Object {
                $candidateComparableName = (([string]$_.DisplayName -replace '(?i)(?<![A-Za-z0-9])(x86_64|aarch64|amd64|arm64|x64|x86|win64|win32|64-bit|32-bit)(?![A-Za-z0-9])', '' -replace '\\(\\s*\\)', '' -replace '\\(\\s+', '(' -replace '\\s+\\)', ')' -replace '\\s{2,}', ' ')).Trim()
                $candidatePublisherAgnosticName = if ($configuredUninstallPublisherName) {
                    ($candidateComparableName -replace ('(?i)^' + [regex]::Escape($configuredUninstallPublisherName) + '(?:\\s+|[._-]+)'), '').Trim()
                } else { $candidateComparableName }
                $candidatePublisherAgnosticName -eq $configuredUninstallPublisherAgnosticName
            })
            if ($publisherAgnosticMatches.Count -eq 1) { $selectedApplications = $publisherAgnosticMatches }
        }
        if ($selectedApplications.Count -eq 0 -and $configuredUninstallVersionedName) {
            # Some MSI packages append their exact package version to the ARP display name.
            # Accept only one observed delta whose normalized name and DisplayVersion both
            # equal the requested package identity; a different version remains rejected.
            $versionSuffixedMatches = @($changedApplications | Where-Object {
                $candidateDisplayName = [string]$_.DisplayName
                $candidateComparableName = (($candidateDisplayName -replace '(?i)(?<![A-Za-z0-9])(x86_64|aarch64|amd64|arm64|x64|x86|win64|win32|64-bit|32-bit)(?![A-Za-z0-9])', '' -replace '\\(\\s*\\)', '' -replace '\\(\\s+', '(' -replace '\\s+\\)', ')' -replace '\\s{2,}', ' ')).Trim()
                $candidateComparableName -eq $configuredUninstallVersionedName -and
                    [string]$_.DisplayVersion -eq $configuredUninstallVersion
            })
            if ($versionSuffixedMatches.Count -eq 1) { $selectedApplications = $versionSuffixedMatches }
        }
        if ($selectedApplications.Count -eq 0 -and $candidateLocaleSuffixPattern) {
            $localeAgnosticMatches = @($changedApplications | Where-Object {
                $candidateDisplayName = [string]$_.DisplayName
                if ($candidateDisplayName -cnotmatch $candidateLocaleSuffixPattern) { return $false }
                $candidateLocaleAgnosticName = ($candidateDisplayName -creplace $candidateLocaleSuffixPattern, '').Trim()
                $candidateLocaleAgnosticName -eq $configuredUninstallLocaleAgnosticName
            })
            if ($localeAgnosticMatches.Count -eq 1) { $selectedApplications = $localeAgnosticMatches }
        }
        if ($selectedApplications.Count -eq 0) {
            $bundleCandidates = @($changedApplications | Where-Object {
                -not $_.WindowsInstaller -and [string]$_.DisplayName -like "$configuredUninstallDisplayName*"
            })
            if ($bundleCandidates.Count -eq 1) { $selectedApplications = $bundleCandidates }
        }
        if ($selectedApplications.Count -gt 1 -and '${psSingleQuotedContent(registeredInstallerType)}' -in @('burn', 'exe')) {
            # A top-level executable wrapper and its chained MSI can intentionally share the same ARP display name.
            # Narrow only the already identity-matched set to its single visible non-MSI wrapper entry.
            $bundleCandidates = @($selectedApplications | Where-Object {
                $systemComponentProperty = $_.PSObject.Properties['SystemComponent']
                $isVisibleApplication = -not $systemComponentProperty -or -not [bool]$systemComponentProperty.Value
                $isVisibleApplication -and -not $_.WindowsInstaller
            })
            if ($bundleCandidates.Count -eq 1) { $selectedApplications = $bundleCandidates }
        }
        if ($selectedApplications.Count -eq 0 -and '${psSingleQuotedContent(registeredInstallerType)}' -in @('burn', 'exe')) {
            $bundleCandidates = @($changedApplications | Where-Object { -not $_.WindowsInstaller })
            if ($bundleCandidates.Count -eq 1) { $selectedApplications = $bundleCandidates }
        }
        if ($selectedApplications.Count -eq 0 -and $configuredUninstallProductCode) {
            $configuredMatches = @($postInstallApplications | Where-Object { [string]$_.PSChildName -eq $configuredUninstallProductCode })
            if ($configuredMatches.Count -eq 1) { $selectedApplications = $configuredMatches }
        }
        if ($selectedApplications.Count -eq 0 -and $changedApplications.Count -eq 1) {
            $selectedApplications = @($changedApplications[0])
        }
        if ($selectedApplications.Count -eq 1) { break }
        if ($verificationAttempt -lt 30) { Start-Sleep -Seconds 2 }
    }
    if ($selectedApplications.Count -ne 1) {
        throw "Post-install verification failed: the installer changed $($changedApplications.Count) uninstall entries and $($selectedApplications.Count) could be selected unambiguously."
    }
    $capturedUninstallKey = [string]$selectedApplications[0].PSChildName
    $capturedUninstallName = [string]$selectedApplications[0].DisplayName
    Write-ADTLogEntry -Message "Captured and verified vendor uninstall entry [$capturedUninstallName] ($capturedUninstallKey)." -Source 'Install-ADTDeployment'
`;
    }
    const psadtConfig = this.getPsadtConfig(job);
    if (psadtConfig?.verifyInstall !== true) {
      return '';
    }
    return `
    ## Verify the application actually installed before writing the detection marker
    $verifyApps = Get-ADTApplication -Name '${escapedAppName}' -NameMatch 'Contains' -ErrorAction SilentlyContinue
    if (-not $verifyApps) {
        throw "Post-install verification failed: '${psDoubleQuotedContent(job.display_name)}' was not found in the installed applications list. The installer exited without error but the application does not appear to be installed."
    }
    Write-ADTLogEntry -Message "Post-install verification passed" -Source 'Install-ADTDeployment'
`;
  }

  /**
   * Get install command based on installer type (PSADT v4 cmdlets)
   * A custom install command override from psadtConfig takes precedence
   */
  private getInstallCommand(job: PackagingJob, fileName: string, silentSwitches: string): string {
    const installerType = job.installer_type;
    const ext = path.extname(fileName).toLowerCase();

    let expandArgumentVariables = false;
    const installOverride = this.getCommandOverride(job, 'installCommand');
    if (installOverride) {
      const overrideArguments = this.getPackagedInstallerOverrideArguments(job, fileName, installOverride);
      if (overrideArguments === null) {
        // PowerShell also ends a single-quoted string at the typographic quotes
        // U+2018 to U+201B. /s with one outer quote pair makes cmd.exe run the
        // override exactly as written instead of stripping its first and last quote.
        const overrideEscaped = psSingleQuotedContent(installOverride.replace(/[\r\n]+/g, ' '));
        return `Start-ADTProcess -FilePath "$env:SystemRoot\\System32\\cmd.exe" -ArgumentList '/s /c "${overrideEscaped}"' -WorkingDirectory $adtSession.DirFiles -WindowStyle Hidden`;
      }
      silentSwitches = psSingleQuotedContent(overrideArguments);
      // cmd.exe expanded %VAR% references in the override; Start-ADTProcess does not.
      expandArgumentVariables = /%[A-Za-z][A-Za-z0-9()_]*%/.test(overrideArguments);
    }
    const argumentLines = expandArgumentVariables
      ? `$effectiveInstallerArguments = [Environment]::ExpandEnvironmentVariables('${silentSwitches}')
    `
      : '';
    const argumentExpression = expandArgumentVariables ? '$effectiveInstallerArguments' : `'${silentSwitches}'`;

    if (ext === '.msi' || installerType === 'msi' || installerType === 'wix') {
      const msiProperties = this.extractMsiProperties(silentSwitches);
      const command = `Start-ADTMsiProcess -Action 'Install' -FilePath '${psSingleQuotedContent(fileName)}'`;
      return this.msiInstallCommand(job, msiProperties ? `${command} -AdditionalArgumentList '${msiProperties}'` : command);
    }

    if (
      ['.msix', '.msixbundle', '.appx', '.appxbundle'].includes(ext) ||
      installerType === 'msix' ||
      installerType === 'appx'
    ) {
      return this.getMsixInstallCommand(job, fileName);
    }

    if (installerType === 'portable') {
      if (ext === '.zip') {
        return this.getPortableZipInstallCommand(job, fileName);
      }
      const fileNameEscaped = psSingleQuotedContent(fileName);
      return `${this.getPortableInstallPathLine(job)}
    $sourcePath = Join-Path $adtSession.DirFiles '${fileNameEscaped}'
    $null = New-Item -Path $installPath -ItemType Directory -Force
    $targetPath = Join-Path $installPath '${fileNameEscaped}'
    Copy-Item -LiteralPath $sourcePath -Destination $targetPath -Force
    Write-ADTLogEntry -Message "Portable app installed to: $installPath" -Severity 'Success' -Source 'Install-ADTDeployment'`;
    }

    // Only a complete nested contract distinguishes a self-extracting ZIP from a native EXE.
    const nested = this.getNestedInstaller(job);
    const selfExtractingZip = installerType.toLowerCase() === 'zip' && ext === '.exe' && nested.type && nested.path;
    if (selfExtractingZip || ext === '.zip' || (installerType === 'zip' && ext !== '.exe' && ext !== '.msi')) {
      return this.getZipInstallCommand(job, fileName, silentSwitches);
    }

    if (installerType === 'inno') {
      const innoSwitches = /(^|\s)\/SP-(\s|$)/i.test(silentSwitches)
        ? silentSwitches
        : `${silentSwitches} /SP-`.trim();
      // innoSwitches is already escaped for a single-quoted string. Concatenate the
      // log path instead of using -f, which would reject braces such as {autopf}.
      const innoArgumentExpression = expandArgumentVariables
        ? `[Environment]::ExpandEnvironmentVariables('${innoSwitches}')`
        : `'${innoSwitches}'`;
      return `$innoLogPath = Join-Path $env:TEMP 'IntuneGet-Inno-Install.log'
    $innoArguments = ${innoArgumentExpression} + ' /LOG="' + $innoLogPath + '"'
    Write-ADTLogEntry -Message "Inno Setup verbose logging enabled" -Severity 'Info' -Source 'Install-ADTDeployment'
    Start-ADTProcess -FilePath "$($adtSession.DirFiles)\\${psDoubleQuotedContent(fileName)}" -ArgumentList $innoArguments -WindowStyle Hidden -WaitForMsiExec`;
    }

    return `${argumentLines}Start-ADTProcess -FilePath "$($adtSession.DirFiles)\\${psDoubleQuotedContent(fileName)}" -ArgumentList ${argumentExpression} -WindowStyle Hidden -WaitForMsiExec`;
  }

  private msiInstallCommand(job: PackagingJob, command: string): string {
    if (this.getPsadtConfig(job)?.restartRequired !== true) return command;
    // PSADT can skip an already installed product without launching msiexec.
    return `$msiResult = ${command} -PassThru
    $shouldInstallPackage = $null -ne $msiResult -and $msiResult.ExitCode -ne 1638`;
  }

  /**
   * Strip msiexec action and quiet flags from silent switches -
   * Start-ADTMsiProcess supplies those itself
   */
  private extractMsiProperties(silentSwitches: string): string {
    return silentSwitches
      .split(/\s+/)
      .filter((token) => token && !/^\/(q[nbrfu]?|quiet|norestart|i|x)$/i.test(token))
      .join(' ')
      .trim();
  }

  private getMsixPackageName(job: PackagingJob): string | null {
    const match = job.uninstall_command?.match(/^MSIX_UNINSTALL:([A-Za-z0-9.-]+)$/);
    return match?.[1] || null;
  }

  private getMsixInstallCommand(
    job: PackagingJob,
    fileName: string,
    resolvedPathExpression?: string
  ): string {
    const packageName = this.getMsixPackageName(job);
    if (!packageName) {
      return 'throw "The MSIX/APPX package identity is missing or unsafe; refusing an ambiguous deployment."';
    }

    const escapedFileName = psSingleQuotedContent(fileName);
    const escapedVersion = psSingleQuotedContent(job.version);
    const msixPathLine = resolvedPathExpression
      ? `$msixPath = ${resolvedPathExpression}`
      : `$msixPath = Join-Path $adtSession.DirFiles '${escapedFileName}'`;
    const common = `${msixPathLine}
    $packageName = '${psSingleQuotedContent(packageName)}'
    $targetVersion = '${escapedVersion}'`;

    if (job.install_scope === 'user') {
      return `${common}
    $existingPackage = Get-AppxPackage -Name $packageName -ErrorAction SilentlyContinue | Sort-Object Version -Descending | Select-Object -First 1
    $shouldInstallPackage = $true
    if ($existingPackage) {
        try { $shouldInstallPackage = [version]$existingPackage.Version -lt [version]$targetVersion }
        catch { $shouldInstallPackage = [string]$existingPackage.Version -ne $targetVersion }
    }
    if ($shouldInstallPackage) {
        Add-AppxPackage -Path $msixPath -ForceApplicationShutdown -ErrorAction Stop
    } else {
        Write-ADTLogEntry -Message "MSIX/APPX package [$packageName] version [$($existingPackage.Version)] already satisfies target [$targetVersion]." -Severity 'Success' -Source 'Install-ADTDeployment'
    }`;
    }

    return `${common}
    $existingPackage = Get-AppxProvisionedPackage -Online | Where-Object { $_.DisplayName -eq $packageName } | Sort-Object Version -Descending | Select-Object -First 1
    $shouldInstallPackage = $true
    if ($existingPackage) {
        try { $shouldInstallPackage = [version]$existingPackage.Version -lt [version]$targetVersion }
        catch { $shouldInstallPackage = [string]$existingPackage.Version -ne $targetVersion }
    }
    if ($shouldInstallPackage) {
        $provisioningJob = Start-Job -ScriptBlock {
            param([string]$packagePath)
            $ErrorActionPreference = 'Stop'
            $regionParams = @{}
            try {
                if ((Get-Command Add-AppxProvisionedPackage).Parameters.ContainsKey('Regions') -and
                    (Get-ItemPropertyValue -LiteralPath 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\ProductOptions' -Name ProductType) -eq 'WinNT') {
                    $regionParams.Regions = 'all'
                }
            } catch { $regionParams = @{} }
            Add-AppxProvisionedPackage -Online -PackagePath $packagePath -SkipLicense @regionParams -ErrorAction Stop | Out-Null
        } -ArgumentList $msixPath
        try {
            while ($provisioningJob.State -eq 'Running') {
                $null = Wait-Job -Job $provisioningJob -Timeout 30
                if ($provisioningJob.State -eq 'Running') {
                    Write-ADTLogEntry -Message "Machine-scoped MSIX/APPX provisioning is still in progress for [$packageName]." -Severity 'Info' -Source 'Install-ADTDeployment'
                }
            }
            if ($provisioningJob.State -ne 'Completed') {
                $provisioningFailure = $provisioningJob.ChildJobs | Select-Object -First 1 -ExpandProperty JobStateInfo | Select-Object -ExpandProperty Reason
                if ($provisioningFailure) { throw $provisioningFailure }
                throw "Machine-scoped MSIX/APPX provisioning failed with job state [$($provisioningJob.State)]."
            }
            Receive-Job -Job $provisioningJob -ErrorAction Stop | Out-Null
        }
        finally {
            if ($provisioningJob.State -eq 'Running') { Stop-Job -Job $provisioningJob -ErrorAction SilentlyContinue }
            Remove-Job -Job $provisioningJob -Force -ErrorAction SilentlyContinue
        }
    } else {
        Write-ADTLogEntry -Message "Provisioned MSIX/APPX package [$packageName] version [$($existingPackage.Version)] already satisfies target [$targetVersion]." -Severity 'Success' -Source 'Install-ADTDeployment'
    }`;
  }

  /**
   * Get install command for zip installers (PSADT v4 cmdlets)
   * Extracts the archive to a unique temp directory and runs the nested
   * installer declared by package_config.nestedInstallerType/nestedInstallerPath
   * Treats archives without a nested installer contract as portable archives
   */
  private getZipInstallCommand(job: PackagingJob, fileName: string, silentSwitches: string): string {
    const nested = this.getNestedInstaller(job);
    if (!nested.path) {
      return this.getPortableZipInstallCommand(job, fileName);
    }

    const normalizedNestedPath = this.normalizeNestedInstallerPath(nested.path);
    const nestedPathEscaped = psSingleQuotedContent(normalizedNestedPath);
    const nestedType = (nested.type ?? '').toLowerCase();

    if (nestedType === 'portable') {
      return this.getPortableZipInstallCommand(job, fileName, normalizedNestedPath);
    }

    let executeLine: string;
    if (nestedType === 'msi' || nestedType === 'wix') {
      const msiProperties = this.extractMsiProperties(silentSwitches);
      executeLine = msiProperties
        ? `Start-ADTMsiProcess -Action 'Install' -FilePath $nestedInstallerPath -AdditionalArgumentList '${msiProperties}'`
        : `Start-ADTMsiProcess -Action 'Install' -FilePath $nestedInstallerPath`;
      executeLine = this.msiInstallCommand(job, executeLine);
    } else if (nestedType === 'msix' || nestedType === 'appx') {
      executeLine = this.getMsixInstallCommand(job, '', '$nestedInstallerPath');
    } else {
      const reviewedTimeout = this.getReviewedInstallCompletionTimeoutMinutes(job);
      if (job.install_scope !== 'user' && reviewedTimeout) {
        executeLine = `$installDeadline = [DateTime]::UtcNow.AddMinutes(${reviewedTimeout})
        $installHandle = Start-ADTProcess -FilePath $nestedInstallerPath -ArgumentList '${silentSwitches}' -WindowStyle Hidden -WaitForMsiExec -NoWait -PassThru
        $nextInstallProgressLog = [DateTime]::UtcNow
        while (-not $installHandle.Task.IsCompleted) {
            if ([DateTime]::UtcNow -ge $installDeadline) {
                throw 'The reviewed nested vendor installer did not complete within ${reviewedTimeout} minutes.'
            }
            if ([DateTime]::UtcNow -ge $nextInstallProgressLog) {
                Write-ADTLogEntry -Message "The reviewed nested vendor installer is still working." -Source 'Install-ADTDeployment'
                $nextInstallProgressLog = [DateTime]::UtcNow.AddSeconds(15)
            }
            Start-Sleep -Seconds 5
        }
        $installProcessExitCode = $installHandle.Task.GetAwaiter().GetResult().ExitCode
        if ($installProcessExitCode -in @(1641, 3010)) {
            $script:InstallRebootExitCode = $installProcessExitCode
            Write-ADTLogEntry -Message "The reviewed nested vendor installer requested a reboot with exit code [$installProcessExitCode]." -Severity 'Warning' -Source 'Install-ADTDeployment'
        } elseif ($installProcessExitCode -ne 0) {
            throw "The reviewed nested vendor installer exited with code [$installProcessExitCode]."
        }`;
      } else {
        executeLine = `Start-ADTProcess -FilePath $nestedInstallerPath -ArgumentList '${silentSwitches}' -WindowStyle Hidden -WaitForMsiExec`;
      }
    }

    return `$zipExtractDir = [System.IO.Path]::Combine($env:TEMP, "IntuneGet_Zip_" + [System.Guid]::NewGuid().ToString("N").Substring(0, 8))
    $null = New-Item -Path $zipExtractDir -ItemType Directory -Force
    try {
${path.extname(fileName).toLowerCase() === '.exe'
      ? this.getZipExtraction(fileName, '$zipExtractDir')
      : `        Expand-Archive -Path "$($adtSession.DirFiles)\\${psDoubleQuotedContent(fileName)}" -DestinationPath $zipExtractDir -Force`}
        $nestedInstallerPath = Join-Path $zipExtractDir '${nestedPathEscaped}'
        if (-not (Test-Path -LiteralPath $nestedInstallerPath)) {
            throw "Nested installer not found in archive: ${psDoubleQuotedContent(normalizedNestedPath)}"
        }
        Write-ADTLogEntry -Message "Running nested installer: $nestedInstallerPath" -Severity 'Info' -Source 'Install-ADTDeployment'
        ${executeLine}
    }
    finally {
        if (Test-Path -LiteralPath $zipExtractDir) {
            Remove-Item -Path $zipExtractDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }`;
  }

  private getZipExtraction(fileName: string, stageDirectory: '$portableStageDir' | '$zipExtractDir'): string {
    const fileNameEscaped = psSingleQuotedContent(fileName);
    // PowerShell 5.1 can hide invalid offsets when accessing the Entries property.
    const selfExtracting = path.extname(fileName).toLowerCase() === '.exe';
    const extraction = `        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $stageRoot = [System.IO.Path]::GetFullPath(${stageDirectory})
        $stageRootPrefix = $stageRoot.TrimEnd([char[]]@('\\', '/')) + [System.IO.Path]::DirectorySeparatorChar
        $archivePath = Join-Path $adtSession.DirFiles '${fileNameEscaped}'
        $archive = [System.IO.Compression.ZipFile]::OpenRead($archivePath)
        try {
            foreach ($entry in ${selfExtracting ? '$archive.get_Entries()' : '$archive.Entries'}) {
                $entryRelativePath = $entry.FullName.Replace('/', [System.IO.Path]::DirectorySeparatorChar)
                if ([string]::IsNullOrWhiteSpace($entryRelativePath)) { continue }
                if ($entryRelativePath.Contains(':')) { throw "Archive entry contains an unsupported path: $($entry.FullName)" }
                $targetPath = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($stageRoot, $entryRelativePath))
                if ($targetPath -ne $stageRoot -and -not $targetPath.StartsWith($stageRootPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
                    throw "Archive entry escapes the portable staging directory: $($entry.FullName)"
                }
                if ([string]::IsNullOrEmpty($entry.Name)) {
                    $null = New-Item -Path $targetPath -ItemType Directory -Force
                    continue
                }
                $targetDirectory = [System.IO.Path]::GetDirectoryName($targetPath)
                if ($targetDirectory) { $null = New-Item -Path $targetDirectory -ItemType Directory -Force }
                [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $targetPath, $true)
            }
        }
        finally {
            if ($archive) { $archive.Dispose() }
        }`;
    if (!selfExtracting) return extraction;
    return `        try {
${extraction.replace(/^/gm, '    ')}
        } catch {
            throw "Cannot extract self-extracting ZIP (invalid archive or unsupported offsets): $_"
        }`;
  }

  private getPortableZipInstallCommand(
    job: PackagingJob,
    fileName: string,
    nestedPath?: string
  ): string {
    return `${this.getPortableInstallPathLine(job)}
    $installParent = [System.IO.Path]::GetDirectoryName($installPath)
    $null = New-Item -Path $installParent -ItemType Directory -Force
    if ((Get-Item -LiteralPath $installParent).Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
        throw 'Portable install parent must not be a reparse point.'
    }
    $portableStageDir = [System.IO.Path]::Combine($installParent, "IntuneGet_Portable_" + [System.Guid]::NewGuid().ToString("N").Substring(0, 8))
    $replacementStarted = $false
    try {
        $null = New-Item -Path $portableStageDir -ItemType Directory -Force
${this.getZipExtraction(fileName, '$portableStageDir')}
${nestedPath ? `        $declaredNestedPath = [System.IO.Path]::GetFullPath((Join-Path $stageRoot '${psSingleQuotedContent(nestedPath)}'))
        if (-not $declaredNestedPath.StartsWith($stageRootPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "Nested installer path escapes the portable staging directory"
        }
        if (-not (Test-Path -LiteralPath $declaredNestedPath -PathType Leaf)) {
            throw "Nested installer not found in archive: ${psDoubleQuotedContent(nestedPath)}"
        }\n` : ''}        if ((Test-Path -LiteralPath $installPath) -and
            ((Get-Item -LiteralPath $installPath).Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
            throw 'Portable install destination must not be a reparse point.'
        }
${this.usesShortEclipseRoot(job) ? `        if (-not (Test-Path -LiteralPath (Join-Path $portableStageDir 'eclipse\\eclipse.exe') -PathType Leaf -ErrorAction Stop)) { throw 'Missing Eclipse JEE launcher.' }
        $null = New-Item -Path (Join-Path $portableStageDir '.intuneget-eclipse-jee') -ItemType File -ErrorAction Stop
` : ''}        $replacementStarted = $true
        if (Test-Path -LiteralPath $installPath) { Remove-Item -LiteralPath $installPath -Recurse -Force -ErrorAction Stop }
        Move-Item -LiteralPath $portableStageDir -Destination $installPath -Force
        Write-ADTLogEntry -Message "Portable archive installed to: $installPath" -Severity 'Success' -Source 'Install-ADTDeployment'
    }
    catch {
        if ($replacementStarted -and (Test-Path -LiteralPath $installPath)) {
            Remove-Item -LiteralPath $installPath -Recurse -Force -ErrorAction SilentlyContinue
        }
        Write-ADTLogEntry -Message "Failed to install portable archive: $_" -Severity 'Error' -Source 'Install-ADTDeployment'
        throw
    }
    finally {
        if (Test-Path -LiteralPath $portableStageDir) {
            Remove-Item -LiteralPath $portableStageDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }`;
  }

  /**
   * Get uninstall command (PSADT v4 cmdlets)
   * Reviewed shared installations take precedence over command overrides.
   */
  private getUninstallCommand(job: PackagingJob, installerFileName: string, checkCurrentVersion = false): string {
    // Custom uploads bypass the catalog adapter and can supply arbitrary config.
    const sourceType = (job.package_config as { sourceType?: unknown } | null)?.sourceType;
    const preserve = this.getPsadtConfig(job)?.preserveVendorInstallationOnUninstall;
    const legacyShared = legacySharedInstallations.has(job.winget_id.trim().toLowerCase());
    if (sourceType !== 'custom' && (preserve === true || legacyShared)) {
      return `Write-ADTLogEntry -Message "Retaining the shared vendor installation and removing only the IntuneGet management marker." -Severity 'Info' -Source 'Uninstall-ADTDeployment'`;
    }

    const uninstallOverride = this.getCommandOverride(job, 'uninstallCommand');
    if (uninstallOverride) {
      const overrideEscaped = psSingleQuotedContent(uninstallOverride);
      return `Start-ADTProcess -FilePath "$env:SystemRoot\\System32\\cmd.exe" -ArgumentList '/c ${overrideEscaped}' -WorkingDirectory $adtSession.DirFiles -WindowStyle Hidden`;
    }

    if (this.isPortableInstaller(job)) {
      return `${this.getPortableInstallPathLine(job)}
    Write-ADTLogEntry -Message "Removing portable app folder: $installPath" -Severity 'Info' -Source 'Uninstall-ADTDeployment'
    if (Test-Path -LiteralPath $installPath) {
        Remove-Item -LiteralPath $installPath -Recurse -Force -ErrorAction Stop
    }`;
    }

    if (/^MSIX_UNINSTALL:/.test(job.uninstall_command || '')) {
      const msixPackageName = this.getMsixPackageName(job);
      if (!msixPackageName) {
        return 'throw "The MSIX/APPX package identity is missing or unsafe; refusing an ambiguous removal."';
      }
      const packageName = psSingleQuotedContent(msixPackageName);
      const packageNameMessage = psDoubleQuotedContent(msixPackageName);
      if (job.install_scope === 'user') {
        return `$packages = Get-AppxPackage -Name '${packageName}' -ErrorAction SilentlyContinue
    foreach ($pkg in @($packages)) {
        Remove-AppxPackage -Package $pkg.PackageFullName -ErrorAction Stop
    }
    $remainingPackages = @(Get-AppxPackage -Name '${packageName}' -ErrorAction SilentlyContinue)
    if ($remainingPackages.Count -gt 0) {
        throw "User-scoped MSIX/APPX removal verification failed for exact package identity [${packageNameMessage}]."
    }`;
      }
      return `$provPackages = Get-AppxProvisionedPackage -Online | Where-Object { $_.DisplayName -eq '${packageName}' }
    foreach ($provPackage in @($provPackages)) {
        Remove-AppxProvisionedPackage -Online -PackageName $provPackage.PackageName -ErrorAction Stop | Out-Null
    }
    $packages = Get-AppxPackage -Name '${packageName}' -AllUsers -ErrorAction SilentlyContinue
    foreach ($pkg in @($packages)) {
        Remove-AppxPackage -Package $pkg.PackageFullName -AllUsers -ErrorAction Stop
    }
    $remainingProvPackages = @(Get-AppxProvisionedPackage -Online | Where-Object { $_.DisplayName -eq '${packageName}' })
    $remainingPackages = @(Get-AppxPackage -Name '${packageName}' -AllUsers -ErrorAction SilentlyContinue)
    if ($remainingProvPackages.Count -gt 0 -or $remainingPackages.Count -gt 0) {
        throw "Machine-scoped MSIX/APPX removal verification failed for exact package identity [${packageNameMessage}]."
    }`;
    }

    const registryIdentity = this.getRegistryUninstallIdentity(job);
    if (registryIdentity) {
      const installerType = job.installer_type.toLowerCase();
      const nestedInstaller = this.getNestedInstaller(job);
      const registeredInstallerType = installerType === 'zip' && nestedInstaller.type
        ? nestedInstaller.type.toLowerCase()
        : installerType;
      const fileNameEscaped = psSingleQuotedContent(installerFileName);
      const silentSwitches = psSingleQuotedContent(this.extractSilentSwitches(
        job.install_command,
        job.installer_type,
        nestedInstaller.type ?? undefined
      ));
      const hiveLongName = job.install_scope === 'user' ? 'HKEY_CURRENT_USER' : 'HKEY_LOCAL_MACHINE';
      const scopeFilter = checkCurrentVersion ? ' -and [string]$_.PSPath -match $uninstallScope' : '';
      const fallbackFilter = checkCurrentVersion ? ' | Where-Object { [string]$_.PSPath -match $uninstallScope }' : '';
      const capturedFilter = checkCurrentVersion
        ? ' -and (-not $recordedHive -or [string]$_.PSPath -match $uninstallScope)' : '';
      const markerLookup = checkCurrentVersion ? `$markerValues = Get-ItemProperty -LiteralPath $markerProviderPath -ErrorAction SilentlyContinue
    $capturedUninstallKey = [string]$markerValues.UninstallRegistryKey
    $recordedPath = [string]$markerValues.UninstallRegistryPath
    $recordedHive = if ($capturedUninstallKey) {
        if ($recordedPath -ieq "HKEY_LOCAL_MACHINE\\$capturedUninstallKey") { 'HKEY_LOCAL_MACHINE' }
        elseif ($recordedPath -ieq "HKEY_CURRENT_USER\\$capturedUninstallKey") { 'HKEY_CURRENT_USER' }
    }
    $uninstallHive = if ($recordedHive) { $recordedHive } else { '${hiveLongName}' }
    $uninstallScope = '^(?:Microsoft\\.PowerShell\\.Core\\\\Registry::|Registry::)?' + $uninstallHive + '\\\\'`
        : '$capturedUninstallKey = (Get-ItemProperty -LiteralPath $markerProviderPath -ErrorAction SilentlyContinue).UninstallRegistryKey';
      const legacyScope = checkCurrentVersion ? `
    if ($capturedUninstallKey -and -not $recordedHive) {
        if ([string]$registeredApplication.PSPath -notmatch '^(?:Microsoft\\.PowerShell\\.Core\\\\Registry::|Registry::)?(HKEY_LOCAL_MACHINE|HKEY_CURRENT_USER)\\\\') { throw 'Unknown uninstall registration hive.' }
        $uninstallScope = '^(?:Microsoft\\.PowerShell\\.Core\\\\Registry::|Registry::)?' + $Matches[1] + '\\\\'
    }` : '';
      const markerProviderPath = `Registry::${hiveLongName}\\${this.getRegistryMarkerPath(job)}\\${this.sanitizeWingetId(job.winget_id)}`;
      const reviewedUninstallArguments = this.getReviewedUninstallArguments(job)
        .map((argument) => `'${psSingleQuotedContent(argument)}'`)
        .join(', ');
      const uninstallCompletionTimeoutMinutes =
        this.getUninstallCompletionTimeoutMinutes(job);
      const reviewedUninstallProcessGuard =
        this.getReviewedUninstallProcessGuard(job);
      const capturedMsiUninstallBlock = reviewedUninstallProcessGuard
        ? `$reviewedGuardProcessName = '${psSingleQuotedContent(reviewedUninstallProcessGuard.processName)}'
        $reviewedGuardArgumentsPattern = '${psSingleQuotedContent(reviewedUninstallProcessGuard.argumentsPattern)}'
        $reviewedGuardGraceSeconds = ${reviewedUninstallProcessGuard.graceSeconds}
        $reviewedGuardCreationLookbackSeconds = ${reviewedUninstallProcessGuard.creationLookbackSeconds}
        $reviewedGuardStartedAt = [DateTime]::UtcNow.AddSeconds(-$reviewedGuardCreationLookbackSeconds)
        $reviewedGuardJob = Start-Job -ScriptBlock {
            param($ProcessName, $ArgumentsPattern, $StartedAt, $GraceSeconds)
            $deadline = [DateTime]::UtcNow.AddMinutes(3)
            do {
                $candidate = Get-CimInstance -ClassName Win32_Process -ErrorAction SilentlyContinue | Where-Object {
                    $_.Name -ieq $ProcessName -and
                    $null -ne $_.CreationDate -and
                    $_.CreationDate.ToUniversalTime() -ge $StartedAt -and
                    [regex]::IsMatch([string]$_.CommandLine, $ArgumentsPattern, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
                } | Select-Object -First 1
                if ($null -ne $candidate) {
                    Start-Sleep -Seconds $GraceSeconds
                    $current = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $($candidate.ProcessId)" -ErrorAction SilentlyContinue
                    if ($null -ne $current -and
                        $current.Name -ieq $ProcessName -and
                        [regex]::IsMatch([string]$current.CommandLine, $ArgumentsPattern, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)) {
                        Stop-Process -Id $current.ProcessId -Force -ErrorAction Stop
                        return "Ended the reviewed vendor uninstall helper after its grace period."
                    }
                    return
                }
                Start-Sleep -Seconds 1
            } while ([DateTime]::UtcNow -lt $deadline)
        } -ArgumentList $reviewedGuardProcessName, $reviewedGuardArgumentsPattern, $reviewedGuardStartedAt, $reviewedGuardGraceSeconds
        try {
            Start-ADTMsiProcess -Action 'Uninstall' -ProductCode $capturedMsiProductCode -SuccessExitCodes @(0, 1605, 1614) -RebootExitCodes @(1641, 3010)
        } finally {
            if ($null -ne $reviewedGuardJob) {
                if ($reviewedGuardJob.State -in @('NotStarted', 'Running')) {
                    Stop-Job -Job $reviewedGuardJob -ErrorAction SilentlyContinue
                }
                foreach ($guardMessage in @(Receive-Job -Job $reviewedGuardJob -ErrorAction SilentlyContinue)) {
                    if (-not [string]::IsNullOrWhiteSpace([string]$guardMessage)) {
                        Write-ADTLogEntry -Message ([string]$guardMessage) -Source 'Uninstall-ADTDeployment'
                    }
                }
                Remove-Job -Job $reviewedGuardJob -Force -ErrorAction SilentlyContinue
            }
        }`
        : `Start-ADTMsiProcess -Action 'Uninstall' -ProductCode $capturedMsiProductCode -SuccessExitCodes @(0, 1605, 1614) -RebootExitCodes @(1641, 3010)`;
      const reviewedUninstallArgumentsBlock = `$reviewedUninstallArguments = @(${reviewedUninstallArguments})
    foreach ($reviewedArgument in $reviewedUninstallArguments) {
        if (@($registeredUninstallArguments | Where-Object { [string]$_ -ieq $reviewedArgument }).Count -eq 0) {
            $registeredUninstallArguments += $reviewedArgument
        }
    }`;
      const selectionBlock = `$configuredProductCode = '${psSingleQuotedContent(registryIdentity.productCode)}'
    $configuredDisplayName = '${registryIdentity.displayName}'
    $markerProviderPath = '${psSingleQuotedContent(markerProviderPath)}'
    $configuredVersion = [string]$adtSession.AppVersion
    $configuredVersionedDisplayName = if (-not [string]::IsNullOrWhiteSpace($configuredVersion)) { "$configuredDisplayName $configuredVersion" } else { $null }
    ${markerLookup}
    $installedApps = if ($capturedUninstallKey) {
        @(Get-ADTApplication -FilterScript { $_.PSChildName -eq $capturedUninstallKey${capturedFilter} })
    } elseif ($configuredProductCode) {
        @(Get-ADTApplication -FilterScript { $_.PSChildName -eq $configuredProductCode }${fallbackFilter})
    } else {
        @(Get-ADTApplication -Name $configuredDisplayName -NameMatch 'Exact'${fallbackFilter})
    }

    if ($installedApps.Count -eq 0 -and -not $capturedUninstallKey -and -not $configuredProductCode) {
        $installedApps = @(Get-ADTApplication -Name $configuredDisplayName -NameMatch 'Exact'${fallbackFilter})
    }
    if ($installedApps.Count -eq 0 -and -not $capturedUninstallKey -and -not $configuredProductCode -and $configuredVersionedDisplayName) {
        $versionedMatches = @(Get-ADTApplication -Name $configuredVersionedDisplayName -NameMatch 'Exact'${fallbackFilter} | Where-Object {
            [string]$_.DisplayVersion -eq $configuredVersion
        })
        if ($versionedMatches.Count -eq 1) { $installedApps = $versionedMatches }
    }
    if ($installedApps.Count -gt 1 -and '${psSingleQuotedContent(registeredInstallerType)}' -in @('burn', 'exe')) {
        # Recover a missing marker only when one exact, visible top-level wrapper is distinguishable
        # from chained MSI registrations with the same display name. Multiple wrappers remain fail-closed.
        $topLevelWrapperMatches = @($installedApps | Where-Object {
            $systemComponentProperty = $_.PSObject.Properties['SystemComponent']
            $isVisibleApplication = -not $systemComponentProperty -or -not [bool]$systemComponentProperty.Value
            $isVisibleApplication -and -not $_.WindowsInstaller
        })
        if ($topLevelWrapperMatches.Count -eq 1) { $installedApps = $topLevelWrapperMatches }
    }
    if ($installedApps.Count -ne 1) {
        throw "Could not find one exact vendor uninstall entry. Found $($installedApps.Count); refusing broad removal."
    }
    $registeredApplication = $installedApps[0]
    $registeredUninstallRegistryKey = [string]$registeredApplication.PSChildName${legacyScope}`;

      if (registeredInstallerType === 'burn') {
        const replacement = this.getReviewedUninstallArguments(job, 'reviewedBurnUninstallArguments');
        const burnArgumentsBlock = replacement.length
          ? `[string[]]$registeredUninstallArguments = @(${replacement.map(arg => `'${psSingleQuotedContent(arg)}'`).join(', ')})`
          : `[string[]]$registeredUninstallArguments = @($registeredApplication."$($registeredUninstallProperty)ArgumentList" | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_) })
    if ($registeredUninstallArguments.Count -eq 0) {
        $registeredUninstallArguments = @('/uninstall', '/quiet', '/norestart')
    }
    ${reviewedUninstallArgumentsBlock}`;
        return `${selectionBlock}
    $registeredUninstallProperty = if (-not [string]::IsNullOrWhiteSpace($registeredApplication.QuietUninstallStringFilePath)) {
        'QuietUninstallString'
    } elseif (-not [string]::IsNullOrWhiteSpace($registeredApplication.UninstallStringFilePath)) {
        'UninstallString'
    } else {
        $null
    }
    $registeredUninstallFile = if ($registeredUninstallProperty) { [string]$registeredApplication."$($registeredUninstallProperty)FilePath" } else { '' }
    $registeredUninstallLeaf = Split-Path -Leaf $registeredUninstallFile
    $capturedMsiProductCode = if ($registeredApplication.WindowsInstaller -and $registeredApplication.ProductCode) {
        $registeredApplication.ProductCode
    } elseif ($registeredApplication.WindowsInstaller -and [string]$registeredApplication.PSChildName -match '^\\{[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}\\}$') {
        [string]$registeredApplication.PSChildName
    } elseif ($registeredUninstallLeaf -in @('msiexec', 'msiexec.exe') -and [string]$registeredApplication.PSChildName -match '^\\{[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}\\}$') {
        # Older chained MSI registrations can omit the WindowsInstaller value.
        # The exact GUID key plus an MsiExec command is still an authoritative MSI identity.
        [string]$registeredApplication.PSChildName
    } else {
        $null
    }
    if ($capturedMsiProductCode) {
        Write-ADTLogEntry -Message "The Burn-labeled package registered MSI product [$capturedMsiProductCode]; executing its exact MSI uninstall." -Source 'Uninstall-ADTDeployment'
        ${capturedMsiUninstallBlock}
    } else {
    if (-not $registeredUninstallProperty) {
        throw "The captured Burn bundle does not provide an uninstall command."
    }
    ${burnArgumentsBlock}
    $bundledUninstaller = Join-Path $adtSession.DirFiles '${fileNameEscaped}'
    if (-not (Test-Path -LiteralPath $bundledUninstaller -PathType Leaf)) {
        throw "The packaged Burn uninstaller was not found: $bundledUninstaller"
    }
    if (-not [string]::IsNullOrWhiteSpace($registeredUninstallFile) -and (Test-Path -LiteralPath $registeredUninstallFile -PathType Leaf)) {
        # Some Burn packages register a purpose-built vendor removal helper
        # rather than the original bootstrapper. Prefer that exact executable
        # while it exists, then retain the packaged bundle as the durable
        # fallback for disposable Package Cache registrations.
        $burnUninstaller = $registeredUninstallFile
        $burnUninstallWorkingDirectory = Split-Path -Parent $registeredUninstallFile
        if ([string]::IsNullOrWhiteSpace($burnUninstallWorkingDirectory) -or -not (Test-Path -LiteralPath $burnUninstallWorkingDirectory -PathType Container)) {
            $burnUninstallWorkingDirectory = $adtSession.DirFiles
        }
        Write-ADTLogEntry -Message "Using the exact registered Burn uninstaller [$registeredUninstallFile]." -Source 'Uninstall-ADTDeployment'
    } else {
        $burnUninstaller = $bundledUninstaller
        $burnUninstallWorkingDirectory = $adtSession.DirFiles
        Write-ADTLogEntry -Message "The registered Burn uninstaller is unavailable; using the hash-verified packaged bundle." -Severity 'Warning' -Source 'Uninstall-ADTDeployment'
    }
    $uninstallProcessParameters = @{
        FilePath = $burnUninstaller
        ArgumentList = $registeredUninstallArguments
        WorkingDirectory = $burnUninstallWorkingDirectory
        WindowStyle = 'Hidden'
        WaitForMsiExec = $true
        NoWait = $true
        PassThru = $true
    }
    $uninstallDeadline = [DateTime]::UtcNow.AddMinutes(${uninstallCompletionTimeoutMinutes})
    $uninstallHandle = Start-ADTProcess @uninstallProcessParameters
    $uninstallProcessExitLogged = $false
    $nextUninstallProgressLog = [DateTime]::UtcNow
    do {
        $remainingApplications = @(Get-ADTApplication -FilterScript { $_.PSChildName -eq $registeredUninstallRegistryKey${scopeFilter} })
        if ($remainingApplications.Count -eq 0) { break }
        $uninstallProcessExited = $false
        try { $uninstallProcessExited = $uninstallHandle.Task.IsCompleted } catch { }
        if ($uninstallProcessExited -and -not $uninstallProcessExitLogged) {
            $uninstallProcessExitLogged = $true
            Write-ADTLogEntry -Message "The Burn uninstall parent process exited; continuing to wait for exact registration [$registeredUninstallRegistryKey] because a child process may still be working." -Severity 'Warning' -Source 'Uninstall-ADTDeployment'
        }
        if ([DateTime]::UtcNow -ge $uninstallDeadline) { break }
        if ([DateTime]::UtcNow -ge $nextUninstallProgressLog) {
            Write-ADTLogEntry -Message "Waiting for Burn uninstall registration [$registeredUninstallRegistryKey] to be removed." -Source 'Uninstall-ADTDeployment'
            $nextUninstallProgressLog = [DateTime]::UtcNow.AddSeconds(15)
        }
        Start-Sleep -Seconds 5
    } while ($true)
    $uninstallProcessExitCode = $null
    try {
        if ($uninstallHandle.Task.IsCompleted) {
            $uninstallProcessExitCode = $uninstallHandle.Task.GetAwaiter().GetResult().ExitCode
        }
    } catch {
        Write-ADTLogEntry -Message "The Burn uninstall task completed without a readable exit code: $_" -Severity 'Warning' -Source 'Uninstall-ADTDeployment'
    }
    if ($uninstallProcessExitCode -in @(1641, 3010)) {
        $script:UninstallRebootExitCode = 3010
    } elseif ($null -ne $uninstallProcessExitCode -and $uninstallProcessExitCode -notin @(0, 1605, 1614)) {
        Write-ADTLogEntry -Message "The Burn uninstall parent process exited with code [$uninstallProcessExitCode]; exact removal verification remains authoritative." -Severity 'Warning' -Source 'Uninstall-ADTDeployment'
    }
    $remainingApplications = @()
    foreach ($verificationAttempt in 1..5) {
        $remainingApplications = @(Get-ADTApplication -FilterScript { $_.PSChildName -eq $registeredUninstallRegistryKey${scopeFilter} })
        if ($remainingApplications.Count -eq 0) { break }
        if ($verificationAttempt -lt 5) { Start-Sleep -Seconds 2 }
    }
    if ($remainingApplications.Count -gt 0 -and $uninstallProcessExitCode -in @(1641, 3010)) {
        Write-ADTLogEntry -Message "The Burn uninstaller returned reboot-required exit code [$uninstallProcessExitCode]; the exact registration remains pending reboot." -Severity 'Warning' -Source 'Uninstall-ADTDeployment'
    } elseif ($remainingApplications.Count -gt 0) {
        throw "The Burn uninstall command did not remove registration [$registeredUninstallRegistryKey] before the completion deadline."
    }
    }`;
      }

      return `${selectionBlock}
    $capturedMsiProductCode = if ($registeredApplication.WindowsInstaller -and $registeredApplication.ProductCode) {
        $registeredApplication.ProductCode
    } elseif ($registeredApplication.WindowsInstaller -and [string]$registeredApplication.PSChildName -match '^\\{[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}\\}$') {
        [string]$registeredApplication.PSChildName
    } else {
        $null
    }
    if ($capturedMsiProductCode) {
        ${capturedMsiUninstallBlock}
    } else {
        $prepareVendorUninstall = {
        $hasQuietUninstall = -not [string]::IsNullOrWhiteSpace($registeredApplication.QuietUninstallStringFilePath)
        $registeredUninstallProperty = if ($hasQuietUninstall) { 'QuietUninstallString' } else { 'UninstallString' }
        $registeredUninstallFile = [string]$registeredApplication."$($registeredUninstallProperty)FilePath"
        [string[]]$registeredUninstallArguments = @($registeredApplication."$($registeredUninstallProperty)ArgumentList" | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_) })
        [string[]]$additionalUninstallArguments = @()
        $isVivaldiUninstall = $false
        $isCutePdfWriterUninstall = $false
        $isAdobeCreativeCloudUninstall = (Split-Path -Leaf $registeredUninstallFile) -ieq 'Creative Cloud Uninstaller.exe'
        $registeredArgumentText = ($registeredUninstallArguments -join ' ').Trim()
        if (-not $hasQuietUninstall) {
            $registeredUninstallLeaf = Split-Path -Leaf $registeredUninstallFile
            # Require the exact captured Wacom driver registration and installed remover.
            $wacomRemover = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Tablet\\Wacom\\32\\Remove.exe'
            if ($registeredUninstallRegistryKey -ieq 'Wacom Tablet Driver' -and
                $registeredUninstallFile -ieq $wacomRemover -and
                $registeredArgumentText -match '(?i)(^|\\s)/u(\\s|$)' -and
                $registeredArgumentText -notmatch '(?i)(^|\\s)/s(\\s|$)') {
                $additionalUninstallArguments += '/s'
            }
            $isCutePdfWriterUninstall = (
                $registeredUninstallRegistryKey -ieq 'CutePDF Writer Installation' -and
                $registeredUninstallLeaf -in @('unInstcpw.exe', 'unInstcpw64.exe') -and
                $registeredArgumentText -match '(?i)(^|\\s)/uninstall(\\s|$)'
            )
            if ($isCutePdfWriterUninstall) {
                # CutePDF's installer is Inno-based, but its registered uninstaller is vendor-specific.
                $registeredUninstallArguments = @('/uninstall', '/s')
                $registeredArgumentText = ($registeredUninstallArguments -join ' ').Trim()
                Write-ADTLogEntry -Message "Using the verified CutePDF Writer silent uninstall command." -Source 'Uninstall-ADTDeployment'
            } elseif ($registeredUninstallLeaf -ieq 'setup.exe' -and $registeredArgumentText -match '(?i)(^|\\s)--vivaldi(\\s|$)') {
                $isVivaldiUninstall = $true
            } elseif ($registeredUninstallLeaf -ine 'msiexec.exe' -and '${psSingleQuotedContent(registeredInstallerType)}' -eq 'nullsoft' -and $registeredArgumentText -notmatch '(?i)(^|\\s)/S(\\s|$)') {
                $additionalUninstallArguments += '/S'
            }
            if (-not $isCutePdfWriterUninstall -and (Split-Path -Leaf $registeredUninstallFile) -ine 'msiexec.exe' -and $registeredArgumentText -match '(?i)(^|\\s)(/uninstall|-uninstall|--uninstall|/x)(\\s|$|\\{)') {
                $safeManifestUninstallArguments = @('${silentSwitches}' -split '\\s+' | Where-Object { $_ -match '^(?i:/q[nbrfu]?|/quiet|/silent|/verysilent|/norestart|/s|--quiet|--silent)$' })
                foreach ($argument in $safeManifestUninstallArguments) {
                    if ($registeredArgumentText -notmatch "(?i)(^|\\s)$([regex]::Escape($argument))(\\s|$)") {
                        $additionalUninstallArguments += $argument
                    }
                }
            }
        }
        if (-not $isVivaldiUninstall -and -not $isCutePdfWriterUninstall -and (Split-Path -Leaf $registeredUninstallFile) -ine 'msiexec.exe' -and '${psSingleQuotedContent(registeredInstallerType)}' -eq 'inno') {
            # Inno's registered QuietUninstallString is not consistently fully unattended.
            # Normalize weak /SILENT registrations to the vendor-documented, message-box-free
            # switches so SYSTEM deployments cannot wait behind an invisible prompt.
            $registeredUninstallArguments = @($registeredUninstallArguments | Where-Object { [string]$_ -notmatch '^(?i:/SILENT)$' })
            $registeredArgumentText = ($registeredUninstallArguments -join ' ').Trim()
            foreach ($argument in @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-')) {
                if ($registeredArgumentText -notmatch "(?i)(^|\\s)$([regex]::Escape($argument))(\\s|$)") {
                    $additionalUninstallArguments += $argument
                }
            }
        }
        if ($isVivaldiUninstall) {
            $registeredUninstallFile = [string]$registeredApplication.UninstallStringFilePath
            $registeredUninstallArguments = @('--uninstall', '--vivaldi', '--force-uninstall')
        } elseif ($isAdobeCreativeCloudUninstall) {
            # Adobe's desktop client registers an interactive uninstaller. Use its unattended
            # desktop-client command and never forward the install-only --mode=stub value.
            $registeredUninstallArguments = @('-u', '--silent')
        }
        ${reviewedUninstallArgumentsBlock}
        $registeredUninstallLeaf = Split-Path -Leaf $registeredUninstallFile
        $isRegisteredMsiExec = $registeredUninstallLeaf -in @('msiexec', 'msiexec.exe')
        $isRegisteredPowerShellHost = $registeredUninstallLeaf -in @('powershell', 'powershell.exe')
        if ($isRegisteredMsiExec) {
            $registeredMsiProductCode = if ($registeredUninstallRegistryKey -match '(?i)^\\{[A-F0-9]{8}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{12}\\}$') {
                $registeredUninstallRegistryKey
            } elseif (($registeredUninstallArguments -join ' ') -match '(?i)(?:^|\\s)[/-](?:x|i)\\s*(\\{[A-F0-9]{8}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{12}\\})(?=\\s|$)') {
                $Matches[1]
            } else {
                throw "The registered msiexec uninstall command does not expose an exact product code; refusing to reuse install or repair arguments."
            }
            $registeredUninstallFile = Join-Path $env:SystemRoot 'System32\\msiexec.exe'
            $registeredUninstallArguments = @('/x', $registeredMsiProductCode, '/qn', '/norestart')
        } elseif ($isRegisteredPowerShellHost) {
            # Some vendors register an inbox PowerShell launcher instead of a literal EXE path.
            # Resolve only a single -File command whose script is an existing .ps1 below the
            # exact captured InstallLocation. Host-side switches are allowlisted so an ARP entry
            # cannot turn this compatibility path into arbitrary -Command execution.
            $powerShellFileSwitchIndexes = @(
                for ($argumentIndex = 0; $argumentIndex -lt $registeredUninstallArguments.Count; $argumentIndex++) {
                    if ([string]$registeredUninstallArguments[$argumentIndex] -ieq '-File') { $argumentIndex }
                }
            )
            if ($powerShellFileSwitchIndexes.Count -ne 1 -or
                $powerShellFileSwitchIndexes[0] + 1 -ge $registeredUninstallArguments.Count) {
                throw "The registered PowerShell uninstall command must contain one exact -File script path."
            }
            $powerShellFileSwitchIndex = [int]$powerShellFileSwitchIndexes[0]
            for ($argumentIndex = 0; $argumentIndex -lt $powerShellFileSwitchIndex; $argumentIndex++) {
                $hostArgument = [string]$registeredUninstallArguments[$argumentIndex]
                if ($hostArgument -in @('-NoProfile', '-NonInteractive', '-NoLogo')) { continue }
                if ($hostArgument -ieq '-ExecutionPolicy') {
                    $argumentIndex++
                    if ($argumentIndex -ge $powerShellFileSwitchIndex -or
                        [string]$registeredUninstallArguments[$argumentIndex] -ine 'Bypass') {
                        throw "The registered PowerShell uninstall command contains an unsupported execution policy."
                    }
                    continue
                }
                if ($hostArgument -ieq '-WindowStyle') {
                    $argumentIndex++
                    if ($argumentIndex -ge $powerShellFileSwitchIndex -or
                        [string]$registeredUninstallArguments[$argumentIndex] -ine 'Hidden') {
                        throw "The registered PowerShell uninstall command contains an unsupported window style."
                    }
                    continue
                }
                throw "The registered PowerShell uninstall command contains an unsupported host switch: $hostArgument"
            }
            $registeredPowerShellScript = [Environment]::ExpandEnvironmentVariables(
                [string]$registeredUninstallArguments[$powerShellFileSwitchIndex + 1]
            )
            $registeredInstallLocation = [Environment]::ExpandEnvironmentVariables(
                [string]$registeredApplication.InstallLocation
            )
            $registeredInstallLocationUri = $null
            if ([string]::IsNullOrWhiteSpace($registeredInstallLocation) -or
                -not [Uri]::TryCreate($registeredInstallLocation, [UriKind]::Absolute, [ref]$registeredInstallLocationUri) -or
                -not $registeredInstallLocationUri.IsFile -or
                -not (Test-Path -LiteralPath $registeredInstallLocation -PathType Container)) {
                throw "The registered PowerShell uninstall command does not expose an exact install location."
            }
            $registeredPowerShellScriptUri = $null
            if ([string]::IsNullOrWhiteSpace($registeredPowerShellScript) -or
                -not [Uri]::TryCreate($registeredPowerShellScript, [UriKind]::Absolute, [ref]$registeredPowerShellScriptUri) -or
                -not $registeredPowerShellScriptUri.IsFile -or
                [IO.Path]::GetExtension($registeredPowerShellScript) -ine '.ps1' -or
                -not (Test-Path -LiteralPath $registeredPowerShellScript -PathType Leaf)) {
                throw "The registered PowerShell uninstall script is missing or invalid."
            }
            $registeredInstallRoot = [IO.Path]::GetFullPath($registeredInstallLocation).TrimEnd([char[]]'\\/')
            $registeredVolumeRoot = [IO.Path]::GetPathRoot($registeredInstallRoot).TrimEnd([char[]]'\\/')
            if ($registeredInstallRoot -ieq $registeredVolumeRoot) {
                throw "The registered PowerShell uninstall command exposes an unsafe volume-root install location."
            }
            $registeredPowerShellScript = [IO.Path]::GetFullPath($registeredPowerShellScript)
            if (-not $registeredPowerShellScript.StartsWith(
                $registeredInstallRoot + [IO.Path]::DirectorySeparatorChar,
                [StringComparison]::OrdinalIgnoreCase
            )) {
                throw "The registered PowerShell uninstall script is outside the captured install location."
            }
            $registeredUninstallArguments[$powerShellFileSwitchIndex + 1] = $registeredPowerShellScript
            $registeredUninstallFile = Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'
            if (-not (Test-Path -LiteralPath $registeredUninstallFile -PathType Leaf)) {
                throw "The inbox Windows PowerShell host was not found."
            }
            Write-ADTLogEntry -Message "Resolved the registered PowerShell -File uninstaller below captured install location [$registeredInstallRoot]." -Source 'Uninstall-ADTDeployment'
        } else {
            if (-not (Test-Path -LiteralPath $registeredUninstallFile -PathType Leaf)) {
                throw "The registered vendor uninstaller was not found: $registeredUninstallFile"
            }
            if (-not $isVivaldiUninstall -and -not $isAdobeCreativeCloudUninstall) {
                $registeredUninstallArguments += $additionalUninstallArguments
            }
        }
        $registeredUninstallWorkingDirectory = Split-Path -Parent $registeredUninstallFile
        $uninstallProcessParameters = @{
            FilePath = $registeredUninstallFile
            WorkingDirectory = $registeredUninstallWorkingDirectory
            WindowStyle = 'Hidden'
            NoWait = $true
            PassThru = $true
        }
        if ($registeredUninstallArguments.Count -gt 0) {
            $uninstallProcessParameters.ArgumentList = $registeredUninstallArguments
        }
        }
        . $prepareVendorUninstall
        # Chromium setup exits 60 when an updater owns the setup singleton.
        $setupPattern = '\\A([A-Z]:\\\\.+)\\\\[0-9]+(?:\\.[0-9]+){3}\\\\Installer\\\\setup\\.exe\\z'
        $setupRoot = $null
        $setupRetries = 0
        $setupRetryAt = $null
        if (-not $isVivaldiUninstall -and
            $registeredUninstallArguments -contains '--uninstall' -and
            $registeredUninstallArguments -notcontains '--vivaldi' -and
            $registeredUninstallFile -match $setupPattern) {
            $setupRoot = $Matches[1]
        }
        $uninstallDeadline = [DateTime]::UtcNow.AddMinutes(${uninstallCompletionTimeoutMinutes})
        $uninstallHandle = Start-ADTProcess @uninstallProcessParameters
        $uninstallProcessExitLogged = $false
        $nextUninstallProgressLog = [DateTime]::UtcNow
        do {
            $remainingApplications = @(Get-ADTApplication -FilterScript { $_.PSChildName -eq $registeredUninstallRegistryKey${scopeFilter} })
            if ($remainingApplications.Count -eq 0) { break }
            $uninstallProcessExited = $false
            try { $uninstallProcessExited = $uninstallHandle.Task.IsCompleted } catch { }
            if ($uninstallProcessExited -and -not $uninstallProcessExitLogged) {
                $uninstallProcessExitLogged = $true
                Write-ADTLogEntry -Message "The vendor uninstall parent process exited; continuing to wait for exact registration [$registeredUninstallRegistryKey] because a child process may still be working." -Severity 'Warning' -Source 'Uninstall-ADTDeployment'
                if ($setupRoot -and $setupRetries -lt 6) {
                    try {
                        if ($uninstallHandle.Task.GetAwaiter().GetResult().ExitCode -eq 60) {
                            $setupRetryAt = [DateTime]::UtcNow.AddSeconds(15)
                        }
                    } catch { }
                }
            }
            if ([DateTime]::UtcNow -ge $uninstallDeadline) { break }
            if ($setupRetryAt -and [DateTime]::UtcNow -ge $setupRetryAt -and $remainingApplications.Count -eq 1) {
                # Use this poll's exact, scope-filtered registration. Only the version may change.
                $retryApplication = $remainingApplications[0]
                $retryProperty = if ([string]::IsNullOrWhiteSpace($retryApplication.QuietUninstallStringFilePath)) { 'UninstallString' } else { 'QuietUninstallString' }
                $retryFile = [string]$retryApplication."$($retryProperty)FilePath"
                $retryArguments = @($retryApplication."$($retryProperty)ArgumentList")
                if ($retryFile -match $setupPattern -and $setupRoot.Equals($Matches[1], [StringComparison]::OrdinalIgnoreCase) -and
                    $retryArguments -contains '--uninstall' -and $retryArguments -notcontains '--vivaldi') {
                    # Keep last-launch evidence intact if setup disappears during the update.
                    $retry = @{}
                    try {
                        & {
                            $registeredApplication = $retryApplication
                            . $prepareVendorUninstall
                            if (-not $isVivaldiUninstall) { $retry.Parameters = $uninstallProcessParameters }
                        }
                    } catch { }
                    if ($retry.Parameters) {
                        if ([DateTime]::UtcNow -ge $uninstallDeadline) { break }
                        $setupRetries++
                        Write-ADTLogEntry -Message "Retrying Chromium uninstall after setup contention (attempt $setupRetries of 6)." -Source 'Uninstall-ADTDeployment'
                        $uninstallProcessParameters = $retry.Parameters
                        $uninstallHandle = Start-ADTProcess @uninstallProcessParameters
                        $registeredApplication = $retryApplication
                        $registeredUninstallFile = $retryFile
                        $uninstallProcessExitLogged = $false
                        $setupRetryAt = $null
                    }
                }
            }
            if ([DateTime]::UtcNow -ge $nextUninstallProgressLog) {
                Write-ADTLogEntry -Message "Waiting for vendor uninstall registration [$registeredUninstallRegistryKey] to be removed." -Source 'Uninstall-ADTDeployment'
                $nextUninstallProgressLog = [DateTime]::UtcNow.AddSeconds(15)
            }
            Start-Sleep -Seconds 5
        } while ($true)
        $uninstallProcessExitCode = $null
        try {
            if ($uninstallHandle.Task.IsCompleted) {
                $uninstallProcessExitCode = $uninstallHandle.Task.GetAwaiter().GetResult().ExitCode
            }
        } catch {
            Write-ADTLogEntry -Message "The vendor uninstall task completed without a readable exit code: $_" -Severity 'Warning' -Source 'Uninstall-ADTDeployment'
        }
        if ($uninstallProcessExitCode -in @(1641, 3010)) {
            $script:UninstallRebootExitCode = 3010
        } elseif ($null -ne $uninstallProcessExitCode -and $uninstallProcessExitCode -notin @(0, 1605, 1614)) {
            Write-ADTLogEntry -Message "The vendor uninstall parent process exited with code [$uninstallProcessExitCode]; exact removal verification remains authoritative." -Severity 'Warning' -Source 'Uninstall-ADTDeployment'
        }
    }
    $remainingApplications = @()
    foreach ($verificationAttempt in 1..5) {
        $remainingApplications = @(Get-ADTApplication -FilterScript { $_.PSChildName -eq $registeredUninstallRegistryKey${scopeFilter} })
        if ($remainingApplications.Count -eq 0) { break }
        if ($verificationAttempt -lt 5) { Start-Sleep -Seconds 2 }
    }
    if ($remainingApplications.Count -gt 0 -and $uninstallProcessExitCode -in @(1641, 3010)) {
        Write-ADTLogEntry -Message "The vendor uninstaller returned reboot-required exit code [$uninstallProcessExitCode]; the exact registration remains pending reboot." -Severity 'Warning' -Source 'Uninstall-ADTDeployment'
    } elseif ($remainingApplications.Count -gt 0) {
        throw "The vendor uninstall command did not remove registration [$registeredUninstallRegistryKey] before the completion deadline."
    }`;
    }

    if (!job.uninstall_command) {
      return "Write-ADTLogEntry -Message 'No uninstall command specified' -Severity 'Warning' -Source 'Uninstall-ADTDeployment'";
    }

    if (/^REGISTRY_UNINSTALL_(?:PRODUCT|KEY):/.test(job.uninstall_command)) {
      return 'throw "The exact vendor uninstall identity is malformed; refusing to interpret any embedded GUID as an MSI product code."';
    }

    // Any other uninstall marker that did not resolve to an identity above is
    // malformed. It names an application and is never a command line, so it
    // must not reach cmd.exe.
    if (isMalformedUninstallMarker(job.uninstall_command)) {
      return 'throw "The registry uninstall identity is malformed; refusing to run it as a command."';
    }

    // MSI uninstall: use the product code with Start-ADTMsiProcess
    const productCodeMatch = job.uninstall_command.match(
      /\{[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}\}/
    );
    if (productCodeMatch) {
      return `Start-ADTMsiProcess -Action 'Uninstall' -ProductCode '${psSingleQuotedContent(productCodeMatch[0])}' -SuccessExitCodes @(0, 1605, 1614, 3010, 1641)`;
    }

    const uninstallCmd = psSingleQuotedContent(job.uninstall_command);
    return `Start-ADTProcess -FilePath "$env:SystemRoot\\System32\\cmd.exe" -ArgumentList '/c ${uninstallCmd}' -WindowStyle Hidden`;
  }

  /**
   * Sanitize wingetId for registry key name
   * Replaces . and - with _ to match detection-rules.ts logic
   */
  private sanitizeWingetId(wingetId: string): string {
    return wingetId.replace(/[\.\-]/g, '_');
  }

  /**
   * Get registry hive based on install scope
   */
  private getRegistryHive(scope: string): string {
    return scope === 'user' ? 'HKCU' : 'HKLM';
  }

  /**
   * Normalize a custom registry marker root into a safe subpath under the
   * hive. Mirrors normalizeMarkerPath in lib/registry-marker.ts (the packager
   * cannot import from lib/) - keep both in sync.
   */
  private normalizeMarkerPath(input: unknown): string {
    const DEFAULT_MARKER_PATH = 'SOFTWARE\\IntuneGet\\Apps';
    if (typeof input !== 'string') {
      return DEFAULT_MARKER_PATH;
    }

    let markerPath = input.trim().replace(/\//g, '\\').replace(/\\+/g, '\\');
    markerPath = markerPath.replace(/^\\+|\\+$/g, '');
    markerPath = markerPath.replace(/^(HKLM|HKCU|HKEY_LOCAL_MACHINE|HKEY_CURRENT_USER):?(\\|$)/i, '');
    markerPath = markerPath.replace(/[*?"'<>|\x00-\x1f]/g, '');

    const segments = markerPath
      .split('\\')
      .map((segment) => segment.trim())
      .filter(Boolean);

    return segments.length > 0 ? segments.join('\\') : DEFAULT_MARKER_PATH;
  }

  /**
   * Get the registry marker root for a job: custom value from
   * package_config.psadtConfig.registryMarkerPath, or the IntuneGet default
   */
  private getRegistryMarkerPath(job: PackagingJob): string {
    return this.normalizeMarkerPath(this.getPsadtConfig(job)?.registryMarkerPath);
  }

  /**
   * Generate PowerShell code to create IntuneGet registry marker
   * This marker is used by Intune detection rules to verify installation
   */
  private getRegistryMarkerCreation(job: PackagingJob, checkCurrentVersion: boolean): string {
    const sanitizedId = this.sanitizeWingetId(job.winget_id);
    const hive = this.getRegistryHive(job.install_scope);
    const markerPath = this.getRegistryMarkerPath(job);
    const regPath = `${hive}\\${markerPath}\\${sanitizedId}`;
    const hiveValue = checkCurrentVersion ? `
            $capturedRegistration = if ($skipInstall) { $currentApps[0] } else { $selectedApplications[0] }
            if ([string]$capturedRegistration.PSPath -match '^(?:Microsoft\\.PowerShell\\.Core\\\\Registry::|Registry::)?(HKEY_LOCAL_MACHINE|HKEY_CURRENT_USER)\\\\') {
                Set-ADTRegistryKey -LiteralPath $regPath -Name 'UninstallRegistryPath' -Value ($Matches[1] + '\\' + $capturedUninstallKey) -Type String
            } else {
                Write-ADTLogEntry -Message 'Unknown uninstall registration hive. Saving the key only.' -Severity 'Warning' -Source 'Install-ADTDeployment'
            }` : '';
    const capturedIdentityValues = this.getRegistryUninstallIdentity(job)
      ? `
        if (-not [string]::IsNullOrWhiteSpace($capturedUninstallKey)) {${hiveValue}
            Set-ADTRegistryKey -LiteralPath $regPath -Name 'UninstallRegistryKey' -Value $capturedUninstallKey -Type String
            Set-ADTRegistryKey -LiteralPath $regPath -Name 'UninstallDisplayName' -Value $capturedUninstallName -Type String
        }`
      : '';

    return `try {
        $regPath = '${psSingleQuotedContent(regPath)}'
        Set-ADTRegistryKey -LiteralPath $regPath -Name 'DisplayName' -Value '${psSingleQuotedContent(job.display_name)}' -Type String
        Set-ADTRegistryKey -LiteralPath $regPath -Name 'Version' -Value '${psSingleQuotedContent(job.version)}' -Type String
        Set-ADTRegistryKey -LiteralPath $regPath -Name 'Publisher' -Value '${psSingleQuotedContent(job.publisher)}' -Type String
        Set-ADTRegistryKey -LiteralPath $regPath -Name 'WingetId' -Value '${psSingleQuotedContent(job.winget_id)}' -Type String
        Set-ADTRegistryKey -LiteralPath $regPath -Name 'InstalledDate' -Value (Get-Date -Format 'o') -Type String
${capturedIdentityValues}
        Write-ADTLogEntry -Message "IntuneGet detection marker written to $regPath" -Severity 'Success' -Source 'Install-ADTDeployment'
    } catch {
        Write-ADTLogEntry -Message "Warning: Could not write detection marker: $_" -Severity 'Warning' -Source 'Install-ADTDeployment'
    }`;
  }

  /**
   * Generate PowerShell code to remove IntuneGet registry marker
   * Called during uninstallation to clean up detection marker
   */
  private getRegistryMarkerRemoval(job: PackagingJob): string {
    const sanitizedId = this.sanitizeWingetId(job.winget_id);
    const hive = this.getRegistryHive(job.install_scope);
    const hiveLongName = job.install_scope === 'user' ? 'HKEY_CURRENT_USER' : 'HKEY_LOCAL_MACHINE';
    const markerPath = this.getRegistryMarkerPath(job);
    const regPath = `${hive}\\${markerPath}\\${sanitizedId}`;

    return `try {
        $regPath = '${psSingleQuotedContent(regPath)}'
        if (Test-Path -LiteralPath '${psSingleQuotedContent(`Registry::${hiveLongName}\\${markerPath}\\${sanitizedId}`)}' -PathType Container) {
            Remove-ADTRegistryKey -LiteralPath $regPath -Recurse
            Write-ADTLogEntry -Message "IntuneGet detection marker removed from $regPath" -Severity 'Success' -Source 'Uninstall-ADTDeployment'
        }
    } catch {
        Write-ADTLogEntry -Message "Warning: Could not remove detection marker: $_" -Severity 'Warning' -Source 'Uninstall-ADTDeployment'
    }`;
  }

  /**
   * Extract silent switches from install command
   */
  private extractSilentSwitches(
    installCommand: string,
    installerType: string,
    nestedInstallerType?: string
  ): string {
    const defaultSwitches: Record<string, string> = {
      msi: '/qn /norestart',
      exe: '/S',
      inno: '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-',
      nullsoft: '/S',
      wix: '/qn /norestart',
      burn: '/q /norestart',
      msix: '',
      portable: '',
      zip: '',
    };

    const sourceType = installerType.toLowerCase();
    const effectiveType = sourceType === 'zip' && nestedInstallerType
      ? nestedInstallerType.toLowerCase()
      : sourceType;
    const hasOuterMsiLauncher = /^(?:"(?:[^"]*[\\/])?msiexec(?:\.exe)?"|(?:[^\s"]*[\\/])?msiexec(?:\.exe)?)\s+/i.test(installCommand);

    if (/\bExpand-Archive\b/i.test(installCommand)) {
      return defaultSwitches[effectiveType] ?? '';
    }

    let cleaned = installCommand
      .replace(/^msiexec(?:\.exe)?\s+/i, '')
      .replace(/^"[^"]+"\s*/, '')
      .replace(/^\S+\.(exe|msi|msix|appx)\s*/i, '');
    // Preserve embedded MSI commands in an EXE vendor argument tail.
    if (hasOuterMsiLauncher || ['msi', 'wix'].includes(effectiveType)) {
      cleaned = cleaned
        .replace(/\/[ixp]\s+"[^"]+"\s*/gi, '')
        .replace(/\/[ixp]\s+\{[^}]+\}\s*/gi, '')
        .replace(/\/[ixp]\s+\S+\.(msi|msp)\s*/gi, '')
        .replace(/\/[ixp]\s+/gi, '');
    }
    cleaned = cleaned.trim();
    if (/^(?:\/\S+|-{1,2}\S+)/.test(cleaned) && cleaned !== '-DeploymentType') {
      return cleaned;
    }

    return defaultSwitches[effectiveType] ?? (sourceType === 'zip' ? '' : '/S');
  }

  private getInstallerSuccessCodes(job: PackagingJob): number[] {
    const config = job.package_config && typeof job.package_config === 'object' && !Array.isArray(job.package_config)
      ? job.package_config as Record<string, unknown>
      : {};
    const raw = Array.isArray(config.installerSuccessCodes) ? config.installerSuccessCodes : [];
    return Array.from(new Set([0, ...raw
      .map((code) => typeof code === 'number' ? code : Number(code))
      .filter((code) => Number.isInteger(code) && code >= 0 && code <= 65535)]))
      .sort((left, right) => left - right);
  }

  /**
   * Create .intunewin package using IntuneWinAppUtil.exe
   */
  private async createIntunewinPackage(
    packageDir: string,
    workDir: string
  ): Promise<PackagingResult> {
    if (this.packagingPlatform() === 'linux') {
      const { writeIntunewinPackage } = await import('./intunewin-writer.js');
      return writeIntunewinPackage(packageDir, 'Invoke-AppDeployToolkit.exe', path.join(workDir, 'Output'));
    }
    const outputDir = path.join(workDir, 'Output');
    await fs.promises.mkdir(outputDir, { recursive: true });

    const cachedTool = path.join(this.config.paths.tools, 'IntuneWinAppUtil.exe');

    const setupFile = 'Invoke-AppDeployToolkit.exe';
    if (!fs.existsSync(path.join(packageDir, setupFile))) {
      throw new Error(
        `${setupFile} is missing from the package folder. ` +
          'Run "intuneget-packager setup" to repair the tools directory.'
      );
    }

    // Run IntuneWinAppUtil.exe. It reports some failures on stdout while still
    // exiting 0, so keep the output for diagnostics.
    const toolDirectory = await fs.promises.mkdtemp(path.join(workDir,'verified-tool-'));
    const intuneWinUtil = path.join(toolDirectory,'IntuneWinAppUtil.exe');
    let toolOutput: string;
    try {
      await fs.promises.copyFile(cachedTool,intuneWinUtil,fs.constants.COPYFILE_EXCL);
      await this.verifyToolFile(intuneWinUtil,this.toolManifest().intuneWinAppUtil.sha256);
      toolOutput = await this.runProcess(intuneWinUtil, [
        '-c', packageDir,
        '-s', setupFile,
        '-o', outputDir,
        '-q',
      ]);
    } finally {
      await fs.promises.unlink(intuneWinUtil).catch(error => { if (error.code !== 'ENOENT') throw error; });
      await fs.promises.rmdir(toolDirectory);
    }

    // Find the generated .intunewin file
    const files = await fs.promises.readdir(outputDir);
    const intunewinFile = files.find(f => f.endsWith('.intunewin'));

    if (!intunewinFile) {
      const detail = toolOutput.trim().slice(-500);
      throw new Error(
        `IntuneWinAppUtil did not generate .intunewin file${detail ? `. Tool output: ${detail}` : ''}`
      );
    }

    const intunewinPath = path.join(outputDir, intunewinFile);

    // Extract encryption info AND the inner encrypted payload from the intunewin
    return await this.extractPackageContents(intunewinPath, outputDir);
  }

  /**
   * Extract encryption info and the inner encrypted content file from a
   * .intunewin package.
   *
   * A .intunewin is a ZIP containing Metadata/Detection.xml (encryption keys,
   * digest, the unencrypted content size, and the encrypted payload's file
   * name) plus Contents/<encrypted-payload>. Intune expects the raw encrypted
   * payload to be uploaded to Azure Storage - never the outer .intunewin zip -
   * with size = UnencryptedContentSize and sizeEncrypted = the payload's size.
   */
  private async extractPackageContents(
    intunewinPath: string,
    outputDir: string
  ): Promise<PackagingResult> {
    const extractDir = path.join(outputDir, 'intunewin-extract');
    const escapedIntunewin = psSingleQuotedContent(intunewinPath);
    const escapedExtractDir = psSingleQuotedContent(extractDir);

    const script = `
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      $extractDir = '${escapedExtractDir}'
      if (Test-Path $extractDir) { Remove-Item $extractDir -Recurse -Force }
      [System.IO.Compression.ZipFile]::ExtractToDirectory('${escapedIntunewin}', $extractDir)

      $detection = Get-ChildItem $extractDir -Filter 'Detection.xml' -Recurse | Select-Object -First 1
      if (-not $detection) { throw 'Detection.xml not found inside .intunewin package' }
      [xml]$xml = Get-Content $detection.FullName

      $encryptedFileName = $xml.ApplicationInfo.FileName
      $encryptedFile = Get-ChildItem $extractDir -Filter $encryptedFileName -Recurse | Select-Object -First 1
      if (-not $encryptedFile) { throw "Encrypted content file '$encryptedFileName' not found inside .intunewin package" }

      @{
        EncryptionKey = $xml.ApplicationInfo.EncryptionInfo.EncryptionKey
        MacKey = $xml.ApplicationInfo.EncryptionInfo.MacKey
        InitializationVector = $xml.ApplicationInfo.EncryptionInfo.InitializationVector
        Mac = $xml.ApplicationInfo.EncryptionInfo.Mac
        ProfileIdentifier = $xml.ApplicationInfo.EncryptionInfo.ProfileIdentifier
        FileDigest = $xml.ApplicationInfo.EncryptionInfo.FileDigest
        FileDigestAlgorithm = $xml.ApplicationInfo.EncryptionInfo.FileDigestAlgorithm
        EncryptedContentPath = $encryptedFile.FullName
        EncryptedContentSize = $encryptedFile.Length
        UnencryptedContentSize = [long]$xml.ApplicationInfo.UnencryptedContentSize
      } | ConvertTo-Json
    `;

    const result = await this.runPowerShell(script);
    const data = JSON.parse(result.trim());

    return {
      intunewinPath,
      encryptedContentPath: data.EncryptedContentPath,
      unencryptedContentSize: Number(data.UnencryptedContentSize),
      encryptedContentSize: Number(data.EncryptedContentSize),
      encryptionInfo: {
        encryptionKey: data.EncryptionKey,
        macKey: data.MacKey,
        initializationVector: data.InitializationVector,
        mac: data.Mac,
        profileIdentifier: data.ProfileIdentifier || 'ProfileVersion1',
        fileDigest: data.FileDigest,
        fileDigestAlgorithm: data.FileDigestAlgorithm,
      },
    };
  }

  /**
   * Copy directory recursively
   */
  private async copyDirectory(src: string, dest: string): Promise<void> {
    await fs.promises.mkdir(dest, { recursive: true });
    const entries = await fs.promises.readdir(src, { withFileTypes: true });

    for (const entry of entries) {
      const srcPath = path.join(src, entry.name);
      const destPath = path.join(dest, entry.name);

      if (entry.isDirectory()) {
        await this.copyDirectory(srcPath, destPath);
      } else {
        await fs.promises.copyFile(srcPath, destPath);
      }
    }
  }

  /**
   * Run a process and wait for completion
   */
  private runProcess(command: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const proc = spawn(command, args);
      let stdout = '';
      let stderr = '';

      proc.stdout.on('data', (data) => {
        stdout += data.toString();
      });

      proc.stderr.on('data', (data) => {
        stderr += data.toString();
      });

      proc.on('close', (code) => {
        if (code === 0) {
          resolve(stdout);
        } else {
          const detail = (stderr.trim() || stdout.trim()).slice(-500);
          reject(new Error(`Process exited with code ${code}${detail ? `: ${detail}` : ''}`));
        }
      });

      proc.on('error', (err) => {
        reject(err);
      });
    });
  }

  /**
   * Run PowerShell script or command
   */
  private runPowerShell(scriptOrPath: string, args?: string[]): Promise<string> {
    const isFile = scriptOrPath.endsWith('.ps1');
    const psArgs = isFile
      ? ['-ExecutionPolicy', 'Bypass', '-File', scriptOrPath, ...(args || [])]
      : ['-ExecutionPolicy', 'Bypass', '-Command', scriptOrPath];

    return this.runProcess('powershell.exe', psArgs);
  }
}
