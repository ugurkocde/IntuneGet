/**
 * Intune Uploader - Uploads .intunewin packages to Microsoft Intune
 */

import * as fs from 'fs';
import * as path from 'path';
import { PackagerConfig } from './config.js';
import { PackagingJob } from './job-poller.js';
import { GraphClient } from './graph-client.js';
import { createLogger, Logger } from './logger.js';
import {
  findDuplicateIntuneApp,
  INTUNE_APP_SOURCE_MARKER,
  type DuplicateAppInfo,
} from './duplicate-app.js';

export { INTUNE_APP_SOURCE_MARKER } from './duplicate-app.js';
export type { DuplicateAppInfo } from './duplicate-app.js';

export interface IntuneAppResult {
  id: string;
  displayName: string;
  url: string;
}

export interface EncryptionInfo {
  encryptionKey: string;
  macKey: string;
  initializationVector: string;
  mac: string;
  profileIdentifier: string;
  fileDigest: string;
  fileDigestAlgorithm: string;
}

type ProgressCallback = (percent: number, message: string) => Promise<void>;

interface AzureStorageUploadSession {
  azureStorageUri: string;
  expiresAtMs?: number;
}

interface UploadFileChunksOptions {
  chunkSize?: number;
  concurrency?: number;
  now?: () => number;
  retryBaseDelayMs?: number;
  maxRenewals?: number;
  maxRetriesPerOperation?: number;
}

const DEFAULT_UPLOAD_CHUNK_SIZE_BYTES = 6 * 1024 * 1024; // 6 MiB chunks
const DEFAULT_UPLOAD_CONCURRENCY = 4;
const SAS_RENEWAL_BUFFER_MS = 2 * 60 * 1000; // Renew 2 minutes before SAS expiry
const SAS_FALLBACK_LIFETIME_MS = 7 * 60 * 1000; // Fallback renewal interval when expiry timestamp is absent
const PROACTIVE_RENEWAL_BACKOFF_MS = 30 * 1000; // Back off proactive retries while current SAS is still unexpired
const MAX_SAS_RENEWALS = 30;
const MAX_BLOCK_RETRIES = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 1000;

function parseExpirationMs(value?: string): number | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isSasAuthFailure(status: number, bodyText: string): boolean {
  return (
    status === 401 ||
    status === 403 ||
    /AuthenticationFailed|SAS identifier|Signature did not match|Signed expiry/i.test(bodyText)
  );
}

function isTransientUploadStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function isTransientGraphGetError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith('Graph API GET failed:')) {
    return /^Graph API GET failed:\s*(408|429|5\d\d)\b/.test(message);
  }
  return true;
}

function releaseResponseBody(response: { body?: unknown }): void {
  const body = response.body as { destroy?: () => void; cancel?: () => Promise<unknown> } | null | undefined;
  if (!body) {
    return;
  }
  try {
    if (typeof body.destroy === 'function') {
      body.destroy();
    } else if (typeof body.cancel === 'function') {
      void body.cancel().catch(() => {});
    }
  } catch {
    // ignore cleanup failures
  }
}

async function readBoundedErrorBody(
  response: { text: () => Promise<string>; body?: unknown },
  timeoutMs: number = 5000
): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      response.text().catch(() => ''),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => {
          releaseResponseBody(response);
          resolve('');
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function redactUrlQueries(text: string): string {
  return text.replace(/(https?:\/\/[^\s'"`?]+)\?[^\s'"`)]+/gi, '$1?[redacted]');
}

async function readExactSlice(
  fileHandle: fs.promises.FileHandle,
  position: number,
  length: number
): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await fileHandle.read(buffer, offset, length - offset, position + offset);
    if (bytesRead === 0) {
      throw new Error(`Unexpected end of file while reading chunk at offset ${position + offset}`);
    }
    offset += bytesRead;
  }
  return buffer;
}

/**
 * Thrown by uploadToIntune when the same app is already deployed to the tenant
 * via IntuneGet (by any user) and the job does not carry forceCreate.
 */
export class DuplicateAppError extends Error {
  readonly duplicateInfo: DuplicateAppInfo;

  constructor(duplicateInfo: DuplicateAppInfo) {
    super('Duplicate app already exists in Intune');
    this.name = 'DuplicateAppError';
    this.duplicateInfo = duplicateInfo;
  }
}

/**
 * Extract the forceCreate flag from the job's package_config (set by the web
 * app's "Deploy as new app anyway" flow).
 */
export function extractForceCreate(packageConfig: unknown): boolean {
  if (typeof packageConfig === 'object' && packageConfig !== null) {
    return (packageConfig as Record<string, unknown>).forceCreate === true;
  }
  return false;
}

const UUID_REGEX = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Extract the tri-state allowAvailableUninstall flag strictly as a boolean.
 */
export function extractAllowAvailableUninstall(packageConfig: unknown): boolean | undefined {
  if (typeof packageConfig === 'object' && packageConfig !== null && !Array.isArray(packageConfig)) {
    const value = (packageConfig as Record<string, unknown>).allowAvailableUninstall;
    if (typeof value === 'boolean') {
      return value;
    }
  }
  return undefined;
}

/**
 * Opt-in x64-only targeting (#2164): only an explicit boolean true on an x64 app.
 * Intune then gets applicableArchitectures "none" plus allowedArchitectures "x64",
 * which keeps ARM64 devices that run x64 emulation out of scope.
 */
export function extractX64Only(packageConfig: unknown, architecture: string | undefined): boolean {
  return (
    typeof packageConfig === 'object' &&
    packageConfig !== null &&
    !Array.isArray(packageConfig) &&
    (packageConfig as Record<string, unknown>).x64Only === true &&
    typeof architecture === 'string' &&
    architecture.toLowerCase() === 'x64'
  );
}

function extractSourceIntuneAppId(packageConfig: unknown): string | undefined {
  if (typeof packageConfig === 'object' && packageConfig !== null && !Array.isArray(packageConfig)) {
    const value = (packageConfig as Record<string, unknown>).sourceIntuneAppId;
    if (typeof value === 'string' && UUID_REGEX.test(value)) {
      return value;
    }
  }
  return undefined;
}

interface GraphMimeContent {
  '@odata.type': '#microsoft.graph.mimeContent';
  type: string;
  value: string;
}

/**
 * Extract the curated app description from the job's package_config.
 * Falls back to the provided string when absent or empty.
 */
export function extractPackageDescription(packageConfig: unknown, fallback: string): string {
  if (typeof packageConfig === 'object' && packageConfig !== null) {
    const description = (packageConfig as Record<string, unknown>).description;
    if (typeof description === 'string' && description.trim().length > 0) {
      return description.trim();
    }
  }
  return fallback;
}

/**
 * Extract the icon path from the job's package_config.
 */
export function extractPackageIconPath(packageConfig: unknown): string | undefined {
  if (typeof packageConfig === 'object' && packageConfig !== null) {
    const iconPath = (packageConfig as Record<string, unknown>).iconPath;
    if (typeof iconPath === 'string' && iconPath.trim().length > 0) {
      return iconPath.trim();
    }
  }
  return undefined;
}

/**
 * Resolve an icon path to an absolute URL.
 * Absolute http(s) URLs are returned as-is. Relative paths (e.g. /icons/<id>/)
 * are treated as directories: a trailing slash is ensured and icon-256.png is
 * appended (mirrors how the web app's AppIcon component builds icon URLs),
 * then the result is resolved against the given base URL.
 */
export function resolveIconUrl(iconPath: string | undefined, baseUrl: string): string | undefined {
  if (!iconPath) {
    return undefined;
  }
  if (iconPath.startsWith('http://') || iconPath.startsWith('https://')) {
    return iconPath;
  }
  const base = baseUrl.replace(/\/$/, '');
  const directory = iconPath.startsWith('/') ? iconPath : `/${iconPath}`;
  return `${base}${directory.replace(/\/?$/, '/')}icon-256.png`;
}

type AssignmentIntent = 'required' | 'available' | 'uninstall' | 'updateOnly';
type GraphAssignmentIntent = 'required' | 'available' | 'uninstall';

interface PackageAssignment {
  type: 'allUsers' | 'allDevices' | 'group' | 'exclusionGroup';
  intent: AssignmentIntent;
  groupId?: string;
  groupName?: string;
  filterId?: string;
  filterName?: string;
  filterType?: 'include' | 'exclude';
  notifications?: 'showAll' | 'showReboot' | 'hideAll';
  deliveryOptimizationPriority?: 'notConfigured' | 'foreground';
  autoUpdateSupersededApps?: boolean;
}

interface IntuneAppCategorySelection {
  id: string;
  displayName?: string;
}

interface AssignmentMigrationConfig {
  carryOverAssignments: boolean;
  removeAssignmentsFromPreviousApp: boolean;
  sourceIntuneAppId?: string;
}

interface GraphAssignmentTarget {
  '@odata.type': string;
  groupId?: string;
  deviceAndAppManagementAssignmentFilterId?: string;
  deviceAndAppManagementAssignmentFilterType?: 'include' | 'exclude';
}

interface GraphMobileAppAssignment {
  '@odata.type': '#microsoft.graph.mobileAppAssignment';
  intent: GraphAssignmentIntent;
  target: GraphAssignmentTarget;
  // Omitted for exclusion-group targets: Graph rejects assignment settings on
  // exclusion assignments (it stores settings: null for them).
  settings?: {
    '@odata.type': '#microsoft.graph.win32LobAppAssignmentSettings';
    notifications: 'showAll' | 'showReboot' | 'hideAll';
    deliveryOptimizationPriority: 'notConfigured' | 'foreground';
    autoUpdateSettings?: {
      '@odata.type': '#microsoft.graph.win32LobAppAutoUpdateSettings';
      autoUpdateSupersededAppsState: 'enabled';
    };
  };
}

interface GraphAssignmentResponse {
  value?: Array<{
    intent?: string;
    target?: {
      '@odata.type'?: string;
      groupId?: string;
      deviceAndAppManagementAssignmentFilterId?: string;
      deviceAndAppManagementAssignmentFilterType?: string;
    };
  }>;
}

export class IntuneUploader {
  private config: PackagerConfig;
  private logger: Logger;

  constructor(config: PackagerConfig) {
    this.config = config;
    this.logger = createLogger('IntuneUploader');
  }

  private getIntuneDisplayName(job: PackagingJob): string {
    const name = this.asRecord(job.package_config)?.intuneDisplayName;
    return (typeof name === 'string' && name.trim()) || job.display_name;
  }

  /**
   * Upload .intunewin package to Intune
   */
  async uploadToIntune(
    job: PackagingJob,
    packageFileName: string,
    encryptedContentPath: string,
    encryptionInfo: EncryptionInfo,
    sizes: { unencryptedSize: number; encryptedSize: number },
    onProgress?: ProgressCallback
  ): Promise<IntuneAppResult> {
    const graphClient = new GraphClient(this.config, job.tenant_id);

    // Step 0: Tenant-wide duplicate guard. Fail closed on Graph errors so an
    // unavailable check cannot create an unintended second app.
    if (!extractForceCreate(job.package_config)) {
      const duplicate = await findDuplicateIntuneApp(graphClient, job, this.getIntuneDisplayName(job));
      if (duplicate) {
        throw new DuplicateAppError(duplicate);
      }
    }

    // Step 1: Create Win32 LOB App (5%)
    await onProgress?.(5, 'Creating app in Intune...');
    const app = await this.createWin32App(graphClient, job, packageFileName);
    this.logger.info('Created Win32 LOB App', { appId: app.id });

    // Step 2: Create content version (10%)
    await onProgress?.(10, 'Creating content version...');
    const contentVersion = await this.createContentVersion(graphClient, app.id);
    this.logger.info('Created content version', { contentVersionId: contentVersion.id });

    // Step 3: Create content file (15%)
    // Intune's mobileAppContentFile.size is the unencrypted content size and
    // sizeEncrypted is the encrypted payload size; the encrypted payload (not
    // the outer .intunewin) is what gets uploaded to Azure Storage.
    await onProgress?.(15, 'Preparing file upload...');

    const contentFile = await this.createContentFile(
      graphClient,
      app.id,
      contentVersion.id,
      path.basename(encryptedContentPath),
      sizes.unencryptedSize,
      sizes.encryptedSize
    );
    this.logger.info('Created content file', { contentFileId: contentFile.id });

    // Step 4: Wait for Azure Storage URI (20%)
    await onProgress?.(20, 'Waiting for upload location...');
    const uploadInfo = await this.waitForAzureStorageUri(
      graphClient,
      app.id,
      contentVersion.id,
      contentFile.id
    );
    this.logger.info('Got Azure Storage URI');

    // Step 5: Upload file chunks (25-80%)
    await onProgress?.(25, 'Uploading package...');
    await this.uploadFileChunks(
      encryptedContentPath,
      uploadInfo,
      (previousSession) =>
        this.renewAzureStorageUri(
          graphClient,
          app.id,
          contentVersion.id,
          contentFile.id,
          previousSession
        ),
      async (percent) => {
        // Map chunk upload progress (0-100) to overall (25-80)
        const mappedPercent = 25 + Math.floor(percent * 0.55);
        await onProgress?.(mappedPercent, `Uploading package (${percent}%)...`);
      }
    );
    this.logger.info('File chunks uploaded');

    // Step 6: Commit file (85%)
    await onProgress?.(85, 'Committing file...');
    await this.commitFile(
      graphClient,
      app.id,
      contentVersion.id,
      contentFile.id,
      encryptionInfo
    );
    this.logger.info('File committed');

    // Step 7: Wait for processing (90%)
    await onProgress?.(90, 'Processing package...');
    await this.waitForFileProcessing(
      graphClient,
      app.id,
      contentVersion.id,
      contentFile.id
    );
    this.logger.info('File processing complete');

    // Step 8: Commit content version (95%)
    await onProgress?.(95, 'Finalizing deployment...');
    await this.commitContentVersion(graphClient, app.id, contentVersion.id);
    this.logger.info('Content version committed');

    // Step 9: Add requirement rules (98%)
    await onProgress?.(98, 'Adding requirement rules...');
    await this.addRequirementRules(graphClient, app.id, job);

    // Step 10: Apply assignment configuration (99%)
    await onProgress?.(99, 'Applying assignments...');
    await this.applyAssignments(graphClient, app.id, job);

    // Step 11: Apply category configuration (99%)
    await onProgress?.(99, 'Applying categories...');
    await this.applyCategories(graphClient, app.id, job);

    // Step 12: Apply app relationships (99%)
    await onProgress?.(99, 'Applying app relationships...');
    await this.applyRelationships(graphClient, app.id, job);

    await onProgress?.(100, 'Upload complete');

    const appUrl = `https://intune.microsoft.com/#view/Microsoft_Intune_Apps/SettingsMenu/~/0/appId/${app.id}`;

    return {
      id: app.id,
      displayName: job.display_name,
      url: appUrl,
    };
  }

  /**
   * Build install/uninstall command lines based on deploy mode from psadtConfig.
   * When deployMode is absent, defaults to Silent so PSADT v4 does not fall back
   * to Auto mode and show UI to logged-in users. Explicit 'Auto' adds no flag.
   */
  private buildCommandLines(job: PackagingJob): { install: string; uninstall: string } {
    const packageConfig = this.asRecord(job.package_config);
    let deployModeFlag = ' -DeployMode Silent';

    if (packageConfig) {
      const psadtConfig = this.asRecord(packageConfig.psadtConfig);
      const deployMode = psadtConfig?.deployMode;
      if (deployMode === 'NonInteractive') {
        deployModeFlag = ' -DeployMode NonInteractive';
      } else if (deployMode === 'Auto') {
        deployModeFlag = '';
      }
    }

    return {
      install: `Invoke-AppDeployToolkit.exe${deployModeFlag}`,
      uninstall: `Invoke-AppDeployToolkit.exe -DeploymentType Uninstall${deployModeFlag}`,
    };
  }

  private getDeviceRestartBehavior(job: PackagingJob): 'force' | 'basedOnReturnCode' | 'suppress' {
    const packageConfig = this.asRecord(job.package_config);
    const psadtConfig = this.asRecord(packageConfig?.psadtConfig);
    switch (psadtConfig?.restartBehavior) {
      case 'Force':
        return 'force';
      case 'Prompt':
      case 'Defer': // Legacy value
        return 'basedOnReturnCode';
      default:
        return 'suppress';
    }
  }

  /**
   * Create Win32 LOB App in Intune
   */
  private async createWin32App(
    graphClient: GraphClient,
    job: PackagingJob,
    packageFileName: string
  ): Promise<{ id: string }> {
    const commands = this.buildCommandLines(job);
    const baseDescription = extractPackageDescription(
      job.package_config,
      `${job.display_name} ${job.version} - Deployed via IntuneGet from Winget: ${job.winget_id}`
    );
    // Append the source marker (same convention as the web app and hosted
    // workflow) so tenant-wide duplicate detection recognizes this app
    const description = baseDescription
      .toLowerCase()
      .includes(INTUNE_APP_SOURCE_MARKER.toLowerCase())
      ? baseDescription
      : `${baseDescription}\n${INTUNE_APP_SOURCE_MARKER}`;
    const largeIcon = await this.fetchLargeIcon(job);
    const appBody: Record<string, unknown> = {
      '@odata.type': '#microsoft.graph.win32LobApp',
      displayName: this.getIntuneDisplayName(job),
      description,
      publisher: job.publisher,
      displayVersion: job.version,
      installCommandLine: commands.install,
      uninstallCommandLine: commands.uninstall,
      applicableArchitectures: this.mapArchitecture(job.architecture),
      minimumSupportedWindowsRelease: '1903',
      runAs32Bit: false,
      setupFilePath: 'Invoke-AppDeployToolkit.exe',
      fileName: packageFileName,
      installExperience: {
        runAsAccount: job.install_scope === 'user' ? 'user' : 'system',
        deviceRestartBehavior: this.getDeviceRestartBehavior(job),
      },
      returnCodes: [
        { returnCode: 0, type: 'success' },
        { returnCode: 1707, type: 'success' },
        { returnCode: 3010, type: 'softReboot' },
        { returnCode: 1641, type: 'hardReboot' },
        { returnCode: 1618, type: 'retry' },
      ],
      rules: this.buildDetectionRules(job),
    };

    if (largeIcon) {
      appBody.largeIcon = largeIcon;
    }

    // A custom job can be stored without an architecture; mapArchitecture above
    // already treats that as x64, so the opt-in must too.
    if (extractX64Only(job.package_config, job.architecture || 'x64')) {
      appBody.applicableArchitectures = 'none';
      appBody.allowedArchitectures = 'x64';
    }

    const allowAvailableUninstall = await this.resolveAllowAvailableUninstall(graphClient, job);
    if (typeof allowAvailableUninstall === 'boolean') {
      appBody.allowAvailableUninstall = allowAvailableUninstall;
    }

    const response = await graphClient.post<{ id: string }>('/deviceAppManagement/mobileApps', appBody);
    return { id: response.id };
  }

  private async resolveAllowAvailableUninstall(
    graphClient: GraphClient,
    job: PackagingJob
  ): Promise<boolean | undefined> {
    const explicit = extractAllowAvailableUninstall(job.package_config);
    if (explicit !== undefined) {
      this.logger.info('Resolved allowAvailableUninstall setting', {
        jobId: job.id,
        wingetId: job.winget_id,
        allowAvailableUninstall: explicit,
        source: 'explicit_config',
        graphReadStatus: 'not_needed',
      });
      return explicit;
    }

    const sourceIntuneAppId = extractSourceIntuneAppId(job.package_config);
    if (!sourceIntuneAppId) {
      this.logger.info('Resolved allowAvailableUninstall setting', {
        jobId: job.id,
        wingetId: job.winget_id,
        allowAvailableUninstall: null,
        source: 'default_omitted',
        graphReadStatus: 'not_needed',
      });
      return undefined;
    }

    try {
      const sourceApp = await graphClient.get<Record<string, unknown>>(
        `/deviceAppManagement/mobileApps/${sourceIntuneAppId}`
      );
      if (!sourceApp || sourceApp['@odata.type'] !== '#microsoft.graph.win32LobApp') {
        this.logger.info('Resolved allowAvailableUninstall setting', {
          jobId: job.id,
          wingetId: job.winget_id,
          allowAvailableUninstall: null,
          source: 'default_source_missing',
          graphReadStatus: 'not_found',
        });
        return undefined;
      }
      if (typeof sourceApp.allowAvailableUninstall === 'boolean') {
        this.logger.info('Resolved allowAvailableUninstall setting', {
          jobId: job.id,
          wingetId: job.winget_id,
          allowAvailableUninstall: sourceApp.allowAvailableUninstall,
          source: 'inherited_graph',
          graphReadStatus: 'hit',
        });
        return sourceApp.allowAvailableUninstall;
      }
      this.logger.info('Resolved allowAvailableUninstall setting', {
        jobId: job.id,
        wingetId: job.winget_id,
        allowAvailableUninstall: null,
        source: 'default_graph_field_missing',
        graphReadStatus: 'field_missing',
      });
      return undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/^Graph API GET failed:\s*404\b/.test(message)) {
        this.logger.info('Resolved allowAvailableUninstall setting', {
          jobId: job.id,
          wingetId: job.winget_id,
          allowAvailableUninstall: null,
          source: 'default_source_missing',
          graphReadStatus: 'not_found',
        });
        return undefined;
      }
      this.logger.warn('Failed to verify source app allowAvailableUninstall; aborting create', {
        jobId: job.id,
        wingetId: job.winget_id,
        graphReadStatus: 'error',
      });
      throw error;
    }
  }

  /**
   * Fetch the app icon referenced by package_config.iconPath as Graph mimeContent.
   * Non-fatal: returns null (after logging a warning) on any failure so the app
   * is still created without an icon.
   */
  private async fetchLargeIcon(job: PackagingJob): Promise<GraphMimeContent | null> {
    const iconPath = extractPackageIconPath(job.package_config);
    if (!iconPath) {
      return null;
    }

    const baseUrl = this.config.api?.url || 'https://www.intuneget.com';
    const iconUrl = resolveIconUrl(iconPath, baseUrl);
    if (!iconUrl) {
      return null;
    }

    try {
      const fetch = this.config.proxy?.fetch.bind(this.config.proxy) ?? (await import('node-fetch')).default;
      const response = await fetch(iconUrl);

      if (!response.ok) {
        this.logger.warn('Failed to download app icon, creating app without icon', {
          iconUrl,
          status: response.status,
        });
        return null;
      }

      // Graph rejects large icons; skip anything bigger than 1 MB before buffering
      const maxIconBytes = 1_048_576;
      const contentLength = response.headers.get('content-length');
      if (contentLength && parseInt(contentLength, 10) > maxIconBytes) {
        this.logger.warn('App icon too large, creating app without icon', {
          iconUrl,
          bytes: contentLength,
        });
        return null;
      }

      const contentType = response.headers.get('content-type') || 'image/png';
      const arrayBuffer = await response.arrayBuffer();
      if (arrayBuffer.byteLength > maxIconBytes) {
        this.logger.warn('App icon too large, creating app without icon', {
          iconUrl,
          bytes: arrayBuffer.byteLength,
        });
        return null;
      }
      const base64 = Buffer.from(arrayBuffer).toString('base64');

      return {
        '@odata.type': '#microsoft.graph.mimeContent',
        type: contentType.split(';')[0].trim(),
        value: base64,
      };
    } catch (error) {
      this.logger.warn('Failed to fetch app icon, creating app without icon', {
        iconUrl,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /**
   * Create content version
   */
  private async createContentVersion(
    graphClient: GraphClient,
    appId: string
  ): Promise<{ id: string }> {
    const response = await graphClient.post<{ id: string }>(
      `/deviceAppManagement/mobileApps/${appId}/microsoft.graph.win32LobApp/contentVersions`,
      {}
    );
    return { id: response.id };
  }

  /**
   * Create content file
   */
  private async createContentFile(
    graphClient: GraphClient,
    appId: string,
    contentVersionId: string,
    fileName: string,
    size: number,
    sizeEncrypted: number
  ): Promise<{ id: string }> {
    const response = await graphClient.post<{ id: string }>(
      `/deviceAppManagement/mobileApps/${appId}/microsoft.graph.win32LobApp/contentVersions/${contentVersionId}/files`,
      {
        '@odata.type': '#microsoft.graph.mobileAppContentFile',
        name: fileName,
        size: size,
        sizeEncrypted: sizeEncrypted,
        isDependency: false,
      }
    );
    return { id: response.id };
  }

  /**
   * Wait for Azure Storage URI to be available
   */
  private async waitForAzureStorageUri(
    graphClient: GraphClient,
    appId: string,
    contentVersionId: string,
    contentFileId: string
  ): Promise<AzureStorageUploadSession> {
    const maxAttempts = 60;
    const delayMs = 2000;

    interface ContentFileResponse {
      azureStorageUri?: string;
      azureStorageUriExpirationDateTime?: string;
      uploadState?: string;
    }

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const file = await graphClient.get<ContentFileResponse>(
        `/deviceAppManagement/mobileApps/${appId}/microsoft.graph.win32LobApp/contentVersions/${contentVersionId}/files/${contentFileId}`
      );

      if (
        file.uploadState === 'azureStorageUriRequestFailed' ||
        file.uploadState === 'azureStorageUriRequestTimedOut'
      ) {
        throw new Error(`Azure Storage URI request failed (state: ${file.uploadState})`);
      }

      if (file.azureStorageUri && file.uploadState !== 'azureStorageUriRequestPending') {
        return {
          azureStorageUri: file.azureStorageUri,
          expiresAtMs: parseExpirationMs(file.azureStorageUriExpirationDateTime),
        };
      }

      await this.sleep(delayMs);
    }

    throw new Error('Timeout waiting for Azure Storage URI');
  }

  /**
   * Renew an expiring or expired Azure Storage SAS URI on the existing content file.
   * Already-staged Azure Storage blocks remain intact on the same blob.
   */
  private async renewAzureStorageUri(
    graphClient: GraphClient,
    appId: string,
    contentVersionId: string,
    contentFileId: string,
    previousSession: AzureStorageUploadSession
  ): Promise<AzureStorageUploadSession> {
    const maxAttempts = 60;
    const delayMs = 2000;

    interface ContentFileResponse {
      azureStorageUri?: string;
      azureStorageUriExpirationDateTime?: string;
      uploadState?: string;
    }

    const filePath = `/deviceAppManagement/mobileApps/${appId}/microsoft.graph.win32LobApp/contentVersions/${contentVersionId}/files/${contentFileId}`;
    this.logger.info('Renewing Azure Storage SAS URI', { appId, contentFileId });
    await graphClient.post(`${filePath}/renewUpload`);

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let file: ContentFileResponse;
      try {
        file = await graphClient.get<ContentFileResponse>(filePath);
      } catch (error) {
        if (isTransientGraphGetError(error) && attempt < maxAttempts - 1) {
          this.logger.warn('Transient Graph error while polling renewed Azure Storage URI', {
            appId,
            contentFileId,
            attempt: attempt + 1,
          });
          await this.sleep(delayMs);
          continue;
        }
        throw error;
      }

      if (
        file.uploadState === 'azureStorageUriRenewalFailed' ||
        file.uploadState === 'azureStorageUriRenewalTimedOut' ||
        file.uploadState === 'azureStorageUriRequestFailed' ||
        file.uploadState === 'azureStorageUriRequestTimedOut'
      ) {
        throw new Error(`Azure Storage URI renewal failed (state: ${file.uploadState})`);
      }

      if (
        file.uploadState === 'azureStorageUriRenewalPending' ||
        file.uploadState === 'azureStorageUriRequestPending'
      ) {
        await this.sleep(delayMs);
        continue;
      }

      if (file.azureStorageUri) {
        const nextExpiresAtMs = parseExpirationMs(file.azureStorageUriExpirationDateTime);
        const hasRenewed =
          file.azureStorageUri !== previousSession.azureStorageUri ||
          (nextExpiresAtMs !== undefined &&
            previousSession.expiresAtMs !== undefined &&
            nextExpiresAtMs > previousSession.expiresAtMs);

        if (hasRenewed) {
          this.logger.info('Renewed Azure Storage SAS URI', {
            appId,
            contentFileId,
            expiresAt: file.azureStorageUriExpirationDateTime ?? null,
          });
          return {
            azureStorageUri: file.azureStorageUri,
            expiresAtMs: nextExpiresAtMs,
          };
        }
      }

      await this.sleep(delayMs);
    }

    throw new Error('Timeout waiting for renewed Azure Storage URI');
  }

  /**
   * Upload file in chunks to Azure Storage with bounded concurrency,
   * proactive/reactive SAS URI renewal, and transient error retries.
   */
  private async uploadFileChunks(
    filePath: string,
    initialSession: AzureStorageUploadSession,
    renewUri: (previousSession: AzureStorageUploadSession) => Promise<AzureStorageUploadSession>,
    onProgress?: (percent: number) => Promise<void>,
    options?: UploadFileChunksOptions
  ): Promise<void> {
    const fetch = this.config.proxy?.fetch.bind(this.config.proxy) ?? (await import('node-fetch')).default;
    const chunkSize = options?.chunkSize ?? DEFAULT_UPLOAD_CHUNK_SIZE_BYTES;
    const requestedConcurrency = options?.concurrency ?? DEFAULT_UPLOAD_CONCURRENCY;
    const now = options?.now ?? (() => Date.now());
    const retryBaseDelayMs = options?.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    const maxRenewals = options?.maxRenewals ?? MAX_SAS_RENEWALS;
    const maxRetriesPerOperation = options?.maxRetriesPerOperation ?? MAX_BLOCK_RETRIES;

    if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
      throw new Error(`Invalid upload chunk size: ${chunkSize}`);
    }
    if (!Number.isInteger(requestedConcurrency) || requestedConcurrency <= 0) {
      throw new Error(`Invalid upload concurrency: ${requestedConcurrency}`);
    }

    interface TrackedUploadSession {
      session: AzureStorageUploadSession;
      generation: number;
    }

    const fileHandle = await fs.promises.open(filePath, 'r');
    try {
      const stats = await fileHandle.stat();
      const fileSize = stats.size;
      const totalChunks = Math.ceil(fileSize / chunkSize);
      const blockIds: string[] = Array.from({ length: totalChunks }, (_, chunkIndex) =>
        Buffer.from(String(chunkIndex).padStart(6, '0')).toString('base64')
      );

      let currentSession: AzureStorageUploadSession = { ...initialSession };
      let currentGeneration = 0;
      let acquiredAtMs = now();
      let proactiveBackoffUntilMs = 0;
      let renewalCount = 0;
      let inFlightRenewal: Promise<TrackedUploadSession> | null = null;

      const isExpiringSoon = (): boolean => {
        if (now() < proactiveBackoffUntilMs) {
          return false;
        }
        if (currentSession.expiresAtMs !== undefined) {
          return now() >= currentSession.expiresAtMs - SAS_RENEWAL_BUFFER_MS;
        }
        return now() >= acquiredAtMs + SAS_FALLBACK_LIFETIME_MS;
      };

      const ensureFreshSession = async (failedGeneration?: number): Promise<TrackedUploadSession> => {
        if (failedGeneration !== undefined && currentGeneration !== failedGeneration) {
          return { session: currentSession, generation: currentGeneration };
        }
        if (inFlightRenewal) {
          return inFlightRenewal;
        }
        if (failedGeneration === undefined && !isExpiringSoon()) {
          return { session: currentSession, generation: currentGeneration };
        }
        if (renewalCount >= maxRenewals) {
          throw new Error(`Exceeded maximum Azure Storage SAS URI renewals (${maxRenewals})`);
        }

        const isProactive = failedGeneration === undefined;
        const previousSession = currentSession;
        inFlightRenewal = (async () => {
          try {
            const renewed = await renewUri(previousSession);
            renewalCount++;
            currentGeneration++;
            currentSession = renewed;
            acquiredAtMs = now();
            proactiveBackoffUntilMs = 0;
            return { session: currentSession, generation: currentGeneration };
          } catch (error) {
            if (
              isProactive &&
              currentSession.expiresAtMs !== undefined &&
              now() < currentSession.expiresAtMs
            ) {
              proactiveBackoffUntilMs = now() + PROACTIVE_RENEWAL_BACKOFF_MS;
              this.logger.warn('Proactive Azure Storage SAS URI renewal failed; continuing with unexpired SAS');
              return { session: currentSession, generation: currentGeneration };
            }
            throw error;
          }
        })().finally(() => {
          inFlightRenewal = null;
        });

        return inFlightRenewal;
      };

      const executeAzurePut = async (
        label: string,
        buildUrl: (baseUri: string) => string,
        headers: Record<string, string>,
        body: Buffer | string
      ): Promise<void> => {
        let transientAttempt = 0;
        let authRenewalAttempt = 0;

        while (true) {
          const tracked = await ensureFreshSession();
          const requestUrl = buildUrl(tracked.session.azureStorageUri);

          let response: Awaited<ReturnType<typeof fetch>>;
          try {
            response = await fetch(requestUrl, {
              method: 'PUT',
              headers,
              body,
            });
          } catch (error) {
            if (transientAttempt < maxRetriesPerOperation) {
              transientAttempt++;
              const delayMs = retryBaseDelayMs * Math.pow(2, transientAttempt - 1);
              if (delayMs > 0) {
                await this.sleep(delayMs);
              }
              continue;
            }
            const safeMessage = redactUrlQueries(error instanceof Error ? error.message : String(error));
            throw new Error(`Failed to ${label}: ${safeMessage}`);
          }

          if (response.ok) {
            releaseResponseBody(response);
            return;
          }

          // Classify known HTTP status codes before reading the response body so
          // a stalled error body cannot block retries or SAS renewals.
          if (response.status === 401 || response.status === 403) {
            releaseResponseBody(response);
            if (tracked.generation !== currentGeneration) {
              // Response came from a superseded SAS session; retry with the installed session.
              continue;
            }
            if (inFlightRenewal) {
              await inFlightRenewal;
              if (tracked.generation !== currentGeneration) {
                continue;
              }
            }
            if (authRenewalAttempt < 2) {
              authRenewalAttempt++;
              await ensureFreshSession(tracked.generation);
              continue;
            }
            const reason = response.statusText || `HTTP ${response.status}`;
            throw new Error(`Failed to ${label}: ${redactUrlQueries(reason)}`);
          }

          if (isTransientUploadStatus(response.status)) {
            releaseResponseBody(response);
            if (transientAttempt < maxRetriesPerOperation) {
              transientAttempt++;
              const delayMs = retryBaseDelayMs * Math.pow(2, transientAttempt - 1);
              if (delayMs > 0) {
                await this.sleep(delayMs);
              }
              continue;
            }
            const reason = response.statusText || `HTTP ${response.status}`;
            throw new Error(`Failed to ${label}: ${redactUrlQueries(reason)}`);
          }

          const errorBody = await readBoundedErrorBody(response);
          if (isSasAuthFailure(response.status, errorBody)) {
            if (tracked.generation !== currentGeneration) {
              // Response came from a superseded SAS session; retry with the installed session.
              continue;
            }
            if (inFlightRenewal) {
              await inFlightRenewal;
              if (tracked.generation !== currentGeneration) {
                continue;
              }
            }
            if (authRenewalAttempt < 2) {
              authRenewalAttempt++;
              await ensureFreshSession(tracked.generation);
              continue;
            }
          }

          const reason = response.statusText || `HTTP ${response.status}`;
          throw new Error(`Failed to ${label}: ${redactUrlQueries(reason)}`);
        }
      };

      if (totalChunks > 0) {
        let nextChunkIndex = 0;
        let completedChunks = 0;
        let lastReportedPercent = -1;
        let fatalError: unknown = null;
        let progressChain = Promise.resolve();

        const workerCount = Math.min(requestedConcurrency, totalChunks);
        const workers = Array.from({ length: workerCount }, async () => {
          while (!fatalError) {
            const chunkIndex = nextChunkIndex++;
            if (chunkIndex >= totalChunks) {
              return;
            }

            const start = chunkIndex * chunkSize;
            const length = Math.min(chunkSize, fileSize - start);
            const blockId = blockIds[chunkIndex];

            try {
              const chunk = await readExactSlice(fileHandle, start, length);
              await executeAzurePut(
                `upload block ${chunkIndex}`,
                (baseUri) => `${baseUri}&comp=block&blockid=${encodeURIComponent(blockId)}`,
                {
                  'Content-Length': chunk.length.toString(),
                  'x-ms-blob-type': 'BlockBlob',
                },
                chunk
              );

              completedChunks++;
              const percent = Math.floor((completedChunks / totalChunks) * 100);
              if (onProgress && percent > lastReportedPercent) {
                lastReportedPercent = percent;
                progressChain = progressChain.then(() => onProgress(percent));
                await progressChain;
              }
            } catch (error) {
              fatalError ??= error;
              return;
            }
          }
        });

        await Promise.all(workers);
        await progressChain;

        if (fatalError) {
          throw fatalError;
        }
      }

      // Commit blocks
      const blockListXml = this.createBlockListXml(blockIds);
      await executeAzurePut(
        'commit blocks',
        (baseUri) => `${baseUri}&comp=blocklist`,
        {
          'Content-Type': 'application/xml',
        },
        blockListXml
      );
    } finally {
      await fileHandle.close();
    }
  }

  /**
   * Create block list XML for Azure Storage
   */
  private createBlockListXml(blockIds: string[]): string {
    const blocks = blockIds.map((id) => `<Latest>${id}</Latest>`).join('');
    return `<?xml version="1.0" encoding="utf-8"?><BlockList>${blocks}</BlockList>`;
  }

  /**
   * Commit the content file with encryption info
   */
  private async commitFile(
    graphClient: GraphClient,
    appId: string,
    contentVersionId: string,
    contentFileId: string,
    encryptionInfo: EncryptionInfo
  ): Promise<void> {
    await graphClient.post(
      `/deviceAppManagement/mobileApps/${appId}/microsoft.graph.win32LobApp/contentVersions/${contentVersionId}/files/${contentFileId}/commit`,
      {
        fileEncryptionInfo: {
          encryptionKey: encryptionInfo.encryptionKey,
          macKey: encryptionInfo.macKey,
          initializationVector: encryptionInfo.initializationVector,
          mac: encryptionInfo.mac,
          profileIdentifier: encryptionInfo.profileIdentifier,
          fileDigest: encryptionInfo.fileDigest,
          fileDigestAlgorithm: encryptionInfo.fileDigestAlgorithm,
        },
      }
    );
  }

  /**
   * Wait for file processing to complete
   */
  private async waitForFileProcessing(
    graphClient: GraphClient,
    appId: string,
    contentVersionId: string,
    contentFileId: string
  ): Promise<void> {
    const maxAttempts = 120;
    const delayMs = 5000;

    interface ContentFileResponse {
      uploadState?: string;
    }

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const file = await graphClient.get<ContentFileResponse>(
        `/deviceAppManagement/mobileApps/${appId}/microsoft.graph.win32LobApp/contentVersions/${contentVersionId}/files/${contentFileId}`
      );

      if (file.uploadState === 'commitFileSuccess') {
        return;
      }

      if (file.uploadState === 'commitFileFailed') {
        throw new Error('File commit failed');
      }

      await this.sleep(delayMs);
    }

    throw new Error('Timeout waiting for file processing');
  }

  /**
   * Commit the content version
   */
  private async commitContentVersion(
    graphClient: GraphClient,
    appId: string,
    contentVersionId: string
  ): Promise<void> {
    await graphClient.patch(`/deviceAppManagement/mobileApps/${appId}`, {
      '@odata.type': '#microsoft.graph.win32LobApp',
      committedContentVersion: contentVersionId,
    });
  }

  /**
   * Append requirement rules to the detection rules supplied at creation time
   */
  private async addRequirementRules(
    graphClient: GraphClient,
    appId: string,
    job: PackagingJob
  ): Promise<void> {
    const requirementRules = this.extractRequirementRules(job);

    if (requirementRules.length > 0) {
      const app = await graphClient.get<{ rules?: unknown[] }>(
        `/deviceAppManagement/mobileApps/${appId}`
      );
      const currentRules = app.rules || [];
      await graphClient.patch(`/deviceAppManagement/mobileApps/${appId}`, {
        '@odata.type': '#microsoft.graph.win32LobApp',
        rules: [...currentRules, ...requirementRules],
      });
      this.logger.info('Added requirement rules for Update Only mode', {
        appId,
        requirementRuleCount: requirementRules.length,
      });
    }
  }

  /**
   * Apply assignments to the new app and optionally remove assignments from the previous app.
   */
  private async applyAssignments(
    graphClient: GraphClient,
    newAppId: string,
    job: PackagingJob
  ): Promise<void> {
    const explicitAssignments = this.extractExplicitAssignments(job);
    const migrationConfig = this.extractAssignmentMigrationConfig(job);
    let graphAssignments = this.toGraphAssignments(explicitAssignments);

    if (
      graphAssignments.length === 0 &&
      migrationConfig.carryOverAssignments &&
      migrationConfig.sourceIntuneAppId
    ) {
      graphAssignments = await this.getGraphAssignmentsForApp(
        graphClient,
        migrationConfig.sourceIntuneAppId
      );
      this.logger.info('Carried over assignments from previous app', {
        sourceAppId: migrationConfig.sourceIntuneAppId,
        assignmentCount: graphAssignments.length,
      });
    }

    if (graphAssignments.length > 0) {
      await this.assignApp(graphClient, newAppId, graphAssignments);
      this.logger.info('Applied assignments to new app', {
        newAppId,
        assignmentCount: graphAssignments.length,
      });
    } else {
      this.logger.debug('No assignments to apply', { newAppId });
    }

    if (
      migrationConfig.carryOverAssignments &&
      migrationConfig.removeAssignmentsFromPreviousApp &&
      migrationConfig.sourceIntuneAppId
    ) {
      try {
        await this.assignApp(graphClient, migrationConfig.sourceIntuneAppId, []);
        this.logger.info('Removed assignments from previous app', {
          sourceAppId: migrationConfig.sourceIntuneAppId,
        });
      } catch (error) {
        this.logger.warn('Failed to remove assignments from previous app', {
          sourceAppId: migrationConfig.sourceIntuneAppId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private extractCategories(job: PackagingJob): IntuneAppCategorySelection[] {
    const packageConfig = this.asRecord(job.package_config);
    if (!packageConfig) {
      return [];
    }

    const parsed: IntuneAppCategorySelection[] = [];

    if (Array.isArray(packageConfig.categories)) {
      for (const item of packageConfig.categories) {
        const category = this.asRecord(item);
        if (!category || typeof category.id !== 'string' || category.id.length === 0) {
          continue;
        }

        parsed.push({
          id: category.id,
          displayName: typeof category.displayName === 'string' ? category.displayName : undefined,
        });
      }
    }

    // Backward compatibility for payloads that only include IDs
    if (parsed.length === 0 && Array.isArray(packageConfig.categoryIds)) {
      for (const categoryId of packageConfig.categoryIds) {
        if (typeof categoryId !== 'string' || categoryId.length === 0) {
          continue;
        }
        parsed.push({ id: categoryId });
      }
    }

    const seen = new Set<string>();
    return parsed.filter((category) => {
      if (seen.has(category.id)) {
        return false;
      }
      seen.add(category.id);
      return true;
    });
  }

  private async applyCategories(
    graphClient: GraphClient,
    appId: string,
    job: PackagingJob
  ): Promise<void> {
    const categories = this.extractCategories(job);
    if (categories.length === 0) {
      this.logger.debug('No categories to apply', { appId });
      return;
    }

    for (const category of categories) {
      await graphClient.post(`/deviceAppManagement/mobileApps/${appId}/categories/$ref`, {
        '@odata.id': `https://graph.microsoft.com/beta/deviceAppManagement/mobileAppCategories/${category.id}`,
      });
    }

    this.logger.info('Applied categories to app', {
      appId,
      categoryCount: categories.length,
      categoryIds: categories.map((category) => category.id),
    });
  }

  private extractRelationships(
    job: PackagingJob
  ): Array<{
    relationshipType: 'dependency' | 'supersedence';
    targetId: string;
    dependencyType?: string;
    supersedenceType?: string;
  }> {
    const packageConfig = this.asRecord(job.package_config);
    if (!packageConfig || !Array.isArray(packageConfig.relationships)) {
      return [];
    }

    const parsed: Array<{
      relationshipType: 'dependency' | 'supersedence';
      targetId: string;
      dependencyType?: string;
      supersedenceType?: string;
    }> = [];

    for (const item of packageConfig.relationships) {
      const rel = this.asRecord(item);
      if (!rel || typeof rel.targetId !== 'string' || rel.targetId.length === 0) {
        continue;
      }

      const relType = rel.relationshipType;
      if (relType !== 'dependency' && relType !== 'supersedence') {
        continue;
      }

      const depType = rel.dependencyType;
      const supType = rel.supersedenceType;

      parsed.push({
        relationshipType: relType,
        targetId: rel.targetId,
        dependencyType: depType === 'detect' || depType === 'autoInstall' ? depType : undefined,
        supersedenceType: supType === 'update' || supType === 'replace' ? supType : undefined,
      });
    }

    return parsed;
  }

  private async applyRelationships(
    graphClient: GraphClient,
    appId: string,
    job: PackagingJob
  ): Promise<void> {
    const relationships = this.extractRelationships(job);

    const items: Array<Record<string, unknown>> = relationships.map((rel) => {
      if (rel.relationshipType === 'dependency') {
        return {
          '@odata.type': '#microsoft.graph.mobileAppDependency',
          targetId: rel.targetId,
          dependencyType: rel.dependencyType || 'autoInstall',
        };
      }
      return {
        '@odata.type': '#microsoft.graph.mobileAppSupersedence',
        targetId: rel.targetId,
        supersedenceType: rel.supersedenceType || 'update',
      };
    });

    // Auto-supersede the previously deployed app version when requested
    const packageConfig = this.asRecord(job.package_config);
    const sourceIntuneAppId = typeof packageConfig?.sourceIntuneAppId === 'string'
      ? packageConfig.sourceIntuneAppId
      : '';
    if (packageConfig?.autoSupersede === true && sourceIntuneAppId.length > 0) {
      const alreadyTargeted = relationships.some((rel) => rel.targetId === sourceIntuneAppId);
      if (!alreadyTargeted) {
        const supType = packageConfig.supersedenceType;
        items.push({
          '@odata.type': '#microsoft.graph.mobileAppSupersedence',
          targetId: sourceIntuneAppId,
          supersedenceType: supType === 'update' || supType === 'replace' ? supType : 'update',
        });
      }
    }

    if (items.length === 0) {
      this.logger.debug('No relationships to apply', { appId });
      return;
    }

    try {
      // Documented Graph action: replaces the app's relationships in one call
      await graphClient.post(
        `/deviceAppManagement/mobileApps/${appId}/updateRelationships`,
        { relationships: items }
      );
      this.logger.info('Applied relationships to app', {
        appId,
        relationshipCount: items.length,
      });
    } catch (err) {
      // Non-fatal: log warning but don't fail the deployment
      this.logger.warn('Failed to apply relationships', {
        appId,
        relationshipCount: items.length,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private extractExplicitAssignments(job: PackagingJob): PackageAssignment[] {
    const packageConfig = this.asRecord(job.package_config);
    if (!packageConfig) {
      return [];
    }

    const assignments = packageConfig.assignments;
    if (Array.isArray(assignments)) {
      return assignments
        .filter((item): item is PackageAssignment => {
          const assignment = this.asRecord(item);
          if (!assignment) return false;

          const type = assignment.type;
          const intent = assignment.intent;
          if (
            type !== 'allUsers' &&
            type !== 'allDevices' &&
            type !== 'group' &&
            type !== 'exclusionGroup'
          ) {
            return false;
          }

          if (
            intent !== 'required' &&
            intent !== 'available' &&
            intent !== 'uninstall' &&
            intent !== 'updateOnly'
          ) {
            return false;
          }

          if (type === 'group' || type === 'exclusionGroup') {
            return typeof assignment.groupId === 'string' && assignment.groupId.length > 0;
          }

          return true;
        })
        .map((assignment) => ({
          type: assignment.type,
          intent: assignment.intent,
          groupId: assignment.groupId,
          groupName: assignment.groupName,
          filterId: typeof assignment.filterId === 'string' ? assignment.filterId : undefined,
          filterName: typeof assignment.filterName === 'string' ? assignment.filterName : undefined,
          filterType: assignment.filterType === 'include' || assignment.filterType === 'exclude'
            ? assignment.filterType
            : undefined,
          notifications: assignment.notifications === 'showAll'
            || assignment.notifications === 'showReboot'
            || assignment.notifications === 'hideAll'
            ? assignment.notifications
            : undefined,
          deliveryOptimizationPriority: assignment.deliveryOptimizationPriority === 'notConfigured'
            || assignment.deliveryOptimizationPriority === 'foreground'
            ? assignment.deliveryOptimizationPriority
            : undefined,
          autoUpdateSupersededApps: assignment.autoUpdateSupersededApps === true ? true : undefined,
        }));
    }

    const assignedGroups = packageConfig.assignedGroups;
    if (!Array.isArray(assignedGroups)) {
      return [];
    }

    return assignedGroups
      .map((item) => this.asRecord(item))
      .filter((group): group is Record<string, unknown> => Boolean(group))
      .filter((group) => typeof group.groupId === 'string' && group.groupId.length > 0)
      .map((group) => ({
        type: 'group' as const,
        intent: (group.assignmentType as AssignmentIntent) || 'required',
        groupId: group.groupId as string,
        groupName: typeof group.groupName === 'string' ? group.groupName : undefined,
      }));
  }

  private extractAssignmentMigrationConfig(job: PackagingJob): AssignmentMigrationConfig {
    const packageConfig = this.asRecord(job.package_config);
    if (!packageConfig) {
      return {
        carryOverAssignments: false,
        removeAssignmentsFromPreviousApp: false,
      };
    }

    const nested = this.asRecord(packageConfig.assignmentMigration);
    const sourceIntuneAppId = typeof packageConfig.sourceIntuneAppId === 'string'
      ? packageConfig.sourceIntuneAppId
      : undefined;

    const carryOverAssignments = Boolean(
      (nested?.carryOverAssignments as boolean | undefined) ??
        packageConfig.carryOverAssignments
    );
    // Automatic updates copy assignments, including jobs queued by older versions.
    // SQLite returns 1 while hosted storage returns true. Manual moves stay supported.
    const isAutomaticUpdate = job.is_auto_update === true || job.is_auto_update === 1;
    const removeAssignmentsFromPreviousApp = !isAutomaticUpdate && Boolean(
      (nested?.removeAssignmentsFromPreviousApp as boolean | undefined) ??
        packageConfig.removeAssignmentsFromPreviousApp
    );

    return {
      carryOverAssignments,
      removeAssignmentsFromPreviousApp,
      sourceIntuneAppId,
    };
  }

  private toGraphAssignments(assignments: PackageAssignment[]): GraphMobileAppAssignment[] {
    const graphAssignments: GraphMobileAppAssignment[] = [];

    for (const assignment of assignments) {
      let target: GraphAssignmentTarget;

      switch (assignment.type) {
        case 'allUsers':
          target = {
            '@odata.type': '#microsoft.graph.allLicensedUsersAssignmentTarget',
          };
          break;
        case 'allDevices':
          target = {
            '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget',
          };
          break;
        case 'group':
          if (!assignment.groupId) {
            continue;
          }
          target = {
            '@odata.type': '#microsoft.graph.groupAssignmentTarget',
            groupId: assignment.groupId,
          };
          break;
        case 'exclusionGroup':
          if (!assignment.groupId) {
            continue;
          }
          target = {
            '@odata.type': '#microsoft.graph.exclusionGroupAssignmentTarget',
            groupId: assignment.groupId,
          };
          break;
        default:
          continue;
      }

      // Add filter properties if configured
      if (assignment.filterId) {
        target.deviceAndAppManagementAssignmentFilterId = assignment.filterId;
        target.deviceAndAppManagementAssignmentFilterType = assignment.filterType || 'include';
      }

      // Map 'updateOnly' to 'required' for Graph API (requirement rules handle the gating)
      const graphIntent: GraphAssignmentIntent =
        assignment.intent === 'updateOnly' ? 'required' : assignment.intent;

      const graphAssignment: GraphMobileAppAssignment = {
        '@odata.type': '#microsoft.graph.mobileAppAssignment',
        intent: graphIntent,
        target,
      };

      // Exclusion assignments do not support settings (Graph rejects them).
      if (assignment.type !== 'exclusionGroup') {
        graphAssignment.settings = {
          '@odata.type': '#microsoft.graph.win32LobAppAssignmentSettings',
          notifications: assignment.notifications ?? 'showAll',
          deliveryOptimizationPriority: assignment.deliveryOptimizationPriority ?? 'notConfigured',
          ...(assignment.intent === 'available' && assignment.autoUpdateSupersededApps === true ? {
            autoUpdateSettings: {
              '@odata.type': '#microsoft.graph.win32LobAppAutoUpdateSettings' as const,
              autoUpdateSupersededAppsState: 'enabled' as const,
            },
          } : {}),
        };
      }

      graphAssignments.push(graphAssignment);
    }

    return graphAssignments;
  }

  private async getGraphAssignmentsForApp(
    graphClient: GraphClient,
    appId: string
  ): Promise<GraphMobileAppAssignment[]> {
    const response = await graphClient.get<GraphAssignmentResponse>(
      `/deviceAppManagement/mobileApps/${appId}/assignments`
    );

    const assignments = response.value || [];
    const mapped: GraphMobileAppAssignment[] = [];

    for (const assignment of assignments) {
      const targetType = assignment.target?.['@odata.type'];
      if (!targetType) {
        continue;
      }

      let intent: GraphAssignmentIntent;
      if (assignment.intent === 'required') {
        intent = 'required';
      } else if (assignment.intent === 'uninstall') {
        intent = 'uninstall';
      } else {
        intent = 'available';
      }

      const target: GraphAssignmentTarget = {
        '@odata.type': targetType,
      };
      if (assignment.target?.groupId) {
        target.groupId = assignment.target.groupId;
      }
      if (assignment.target?.deviceAndAppManagementAssignmentFilterId) {
        target.deviceAndAppManagementAssignmentFilterId =
          assignment.target.deviceAndAppManagementAssignmentFilterId;
        target.deviceAndAppManagementAssignmentFilterType =
          (assignment.target.deviceAndAppManagementAssignmentFilterType as 'include' | 'exclude') || 'include';
      }

      const mappedAssignment: GraphMobileAppAssignment = {
        '@odata.type': '#microsoft.graph.mobileAppAssignment',
        intent,
        target,
      };

      // Exclusion assignments do not support settings (Graph rejects them and
      // stores settings: null), so only attach settings to non-exclusion targets.
      if (targetType !== '#microsoft.graph.exclusionGroupAssignmentTarget') {
        mappedAssignment.settings = {
          '@odata.type': '#microsoft.graph.win32LobAppAssignmentSettings',
          notifications: 'showAll',
          deliveryOptimizationPriority: 'notConfigured',
        };
      }

      mapped.push(mappedAssignment);
    }

    return mapped;
  }

  private async assignApp(
    graphClient: GraphClient,
    appId: string,
    assignments: GraphMobileAppAssignment[]
  ): Promise<void> {
    await graphClient.post(`/deviceAppManagement/mobileApps/${appId}/assign`, {
      mobileAppAssignments: assignments,
    });
  }

  /**
   * Extract requirement rules from job configuration.
   * Requirement rules are already in Graph API format (ruleType: 'requirement').
   */
  private extractRequirementRules(job: PackagingJob): unknown[] {
    const packageConfig = this.asRecord(job.package_config);
    if (!packageConfig) {
      return [];
    }

    const requirementRules = packageConfig.requirementRules;
    if (!Array.isArray(requirementRules) || requirementRules.length === 0) {
      return [];
    }

    // Requirement rules are already in Graph API format, pass through directly
    return requirementRules;
  }

  /**
   * Build detection rules from job configuration
   */
  private buildDetectionRules(job: PackagingJob): unknown[] {
    const rules: unknown[] = [];

    if (Array.isArray(job.detection_rules)) {
      for (const rule of job.detection_rules) {
        const ruleObj = rule as Record<string, unknown>;

        if (ruleObj.type === 'file') {
          rules.push({
            '@odata.type': '#microsoft.graph.win32LobAppFileSystemRule',
            ruleType: 'detection',
            path: ruleObj.path,
            fileOrFolderName: ruleObj.fileOrFolderName,
            check32BitOn64System: ruleObj.check32BitOn64System || false,
            operationType: this.mapFileDetectionType(String(ruleObj.detectionType || 'exists')),
            operator: ruleObj.operator || 'notConfigured',
            comparisonValue: ruleObj.detectionValue,
          });
        } else if (ruleObj.type === 'registry') {
          rules.push({
            '@odata.type': '#microsoft.graph.win32LobAppRegistryRule',
            ruleType: 'detection',
            keyPath: ruleObj.keyPath,
            valueName: ruleObj.valueName,
            check32BitOn64System: ruleObj.check32BitOn64System || false,
            operationType: this.mapRegistryDetectionType(String(ruleObj.detectionType || 'exists')),
            operator: ruleObj.operator || 'notConfigured',
            comparisonValue: ruleObj.detectionValue,
          });
        } else if (ruleObj.type === 'msi') {
          rules.push({
            '@odata.type': '#microsoft.graph.win32LobAppProductCodeRule',
            ruleType: 'detection',
            productCode: ruleObj.productCode,
            productVersionOperator: ruleObj.productVersionOperator || 'notConfigured',
            productVersion: ruleObj.productVersion,
          });
        } else if (ruleObj.type === 'script') {
          rules.push({
            '@odata.type': '#microsoft.graph.win32LobAppPowerShellScriptRule',
            ruleType: 'detection',
            scriptContent: Buffer.from(ruleObj.scriptContent as string).toString('base64'),
            enforceSignatureCheck: ruleObj.enforceSignatureCheck || false,
            runAs32Bit: ruleObj.runAs32Bit || false,
            operationType: 'notConfigured',
          });
        }
      }
    }

    // Add default detection rule if none specified
    if (rules.length === 0) {
      rules.push({
        '@odata.type': '#microsoft.graph.win32LobAppFileSystemRule',
        ruleType: 'detection',
        path: '%ProgramFiles%',
        fileOrFolderName: job.display_name.replace(/[^a-zA-Z0-9]/g, ''),
        check32BitOn64System: false,
        operationType: 'exists',
        operator: 'notConfigured',
        comparisonValue: undefined,
      });
    }

    return rules;
  }

  // Mirrors the unified detection rule mappings in lib/intune-api.ts.
  private mapFileDetectionType(type: string): string {
    const mapping: Record<string, string> = {
      exists: 'exists',
      notExists: 'doesNotExist',
      version: 'version',
      dateModified: 'modifiedDate',
      dateCreated: 'createdDate',
      string: 'string',
      sizeInMB: 'sizeInMB',
    };
    return mapping[type] || 'exists';
  }

  private mapRegistryDetectionType(type: string): string {
    const mapping: Record<string, string> = {
      exists: 'exists',
      notExists: 'doesNotExist',
      string: 'string',
      integer: 'integer',
      version: 'version',
    };
    return mapping[type] || 'exists';
  }

  /**
   * Map architecture string to Intune format
   */
  private mapArchitecture(arch: string): string {
    const archMap: Record<string, string> = {
      x64: 'x64',
      // x86 binaries run on x64 Windows; restricting to x86 blocks the common case
      x86: 'x86,x64',
      arm64: 'arm64',
      arm: 'arm',
    };
    return archMap[arch?.toLowerCase()] || 'x64';
  }

  /**
   * Sleep for specified milliseconds
   */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private asRecord(value: unknown): Record<string, unknown> | null {
    if (typeof value !== 'object' || value === null) {
      return null;
    }
    return value as Record<string, unknown>;
  }
}
