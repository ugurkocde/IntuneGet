/**
 * Intune Uploader - Uploads .intunewin packages to Microsoft Intune
 */

import { withEspLease } from './esp-profile-lease.js';
import { activationCheckpoint, pendingConfiguration, publicationVersion, unknownResult, validContentVersion } from './activation-checkpoint.js';
import { skippedAssignments, storedRepairSteps } from './configuration-repair.js';
import { assertAssignmentFilters } from './assignment-filter.js';
import { hasUpdateOnlyRequirement } from './update-only-requirement.js';
import { isDeepStrictEqual } from 'node:util';
import * as fs from 'fs';
import * as path from 'path';
import { PackagerConfig } from './config.js';
import { PackagingJob } from './job-poller.js';
import { ApprovalRequired, GraphClient, GraphError, GraphTokenError } from './graph-client.js';
import { createLogger, Logger } from './logger.js';
import {
  findDuplicateIntuneApp,
  INTUNE_APP_SOURCE_MARKER,
  type DuplicateAppInfo,
} from './duplicate-app.js';

export { INTUNE_APP_SOURCE_MARKER } from './duplicate-app.js';
export type { DuplicateAppInfo } from './duplicate-app.js';

type BeginConfiguration = (appId: string, version: string) => Promise<void>;
const interruptedConfiguration = 'Configuration may have been interrupted. Review assignments, pending approvals and remaining settings in Intune before making further changes.';
const unconfirmedConfiguration = 'This worker did not start configuration because it could not confirm the checkpoint. Review assignments and remaining settings in Intune before making further changes.';

export interface IntuneAppResult {
  id: string;
  displayName: string;
  url: string;
  warnings?: string[];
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

export class CreateUnconfirmed extends Error {
  constructor() { super('Intune app creation could not be confirmed. Check Intune before redeploying.'); }
}

export class NoAppCreatedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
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
  deviceAndAppManagementAssignmentFilterType?: 'include' | 'exclude' | 'none';
}

interface GraphMobileAppAssignment {
  '@odata.type': '#microsoft.graph.mobileAppAssignment';
  intent: GraphAssignmentIntent;
  target: GraphAssignmentTarget;
  // Omitted for exclusion-group targets: Graph rejects assignment settings on
  // exclusion assignments (it stores settings: null for them).
  settings?: Record<string, unknown>;
}

// Graph may reorder assignments and add null fields or nested type annotations.
function assignmentKeys(items: GraphMobileAppAssignment[]): string[] {
  return items.map(item => JSON.stringify(item, (key, value) => {
    if (value === null || (key === '@odata.type' && value !== item.target['@odata.type'])) return undefined;
    if (typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]));
  })).sort();
}

function sameAssignments(left: GraphMobileAppAssignment[], right: GraphMobileAppAssignment[]): boolean {
  const keys = assignmentKeys(right);
  return left.length === right.length && assignmentKeys(left).every((key, index) => key === keys[index]);
}

class AssignmentReviewRequired extends Error {}
class ConfigurationReviewRequired extends Error {}
class ActivationUnconfirmed extends Error {}

export class ActivationRejected extends Error {}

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
    onProgress?: ProgressCallback,
    checkpoint?: (app: IntuneAppResult, activationVersion?: string) => Promise<void>,
    beginConfiguration?: BeginConfiguration
  ): Promise<IntuneAppResult> {
    const recovering = job.intune_app_id || job.error_code === unknownResult ||
      this.asRecord(job.package_config)?.localConfigurationRepair === true;
    let graphClient: GraphClient;
    try {
      graphClient = new GraphClient(this.config, job.tenant_id);
      if (recovering) {
        const resumed = await this.resumePublished(job, graphClient, beginConfiguration);
        if (resumed) return resumed;
      } else if (!extractForceCreate(job.package_config)) {
        const duplicate = await findDuplicateIntuneApp(graphClient, job, this.getIntuneDisplayName(job));
        if (duplicate) throw new DuplicateAppError(duplicate);
      }
      await onProgress?.(5, 'Creating app in Intune...');
    } catch (error) {
      if (error instanceof ApprovalRequired) throw error;
      if (recovering || error instanceof DuplicateAppError) throw error;
      throw new NoAppCreatedError(error);
    }

    const app = job.intune_app_id ? { id: job.intune_app_id }
      : await this.createWin32App(graphClient, job, packageFileName);
    if (!app.id) throw new Error('Graph did not return an app ID');
    await checkpoint?.(this.appResult(job, app.id));
    this.logger.info('Using Win32 LOB App', { appId: app.id });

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
    ).catch(async error => {
      if (error instanceof ApprovalRequired) throw error;
      // A dropped commit response does not imply the commit failed.
      const file = await graphClient.get<{ uploadState?: string }>(
        `/deviceAppManagement/mobileApps/${app.id}/microsoft.graph.win32LobApp/contentVersions/${contentVersion.id}/files/${contentFile.id}`
      );
      if (!['commitFilePending', 'commitFileSuccess'].includes(file.uploadState ?? '')) throw error;
    });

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
    if (!validContentVersion(contentVersion.id)) throw new Error('Invalid Intune content version');
    await checkpoint?.(this.appResult(job, app.id), contentVersion.id);
    try {
      await this.commitContentVersion(graphClient, app.id, contentVersion.id, job.id);
    } catch (error) {
      if (error instanceof ApprovalRequired || error instanceof ActivationUnconfirmed) throw error;
      if (error instanceof GraphError && error.status >= 400 && error.status < 500 && error.status !== 408) {
        throw new ActivationRejected(error.message);
      }
      // The response may have been lost. Only this app and version prove
      // success. Never send another PATCH or upload on an inconclusive read.
      const verified = await this.resumePublished({
        ...job, intune_app_id: app.id, ...activationCheckpoint(app.id, contentVersion.id),
      }, graphClient, beginConfiguration);
      if (!verified) throw new Error('Cannot confirm Intune activation');
      return verified;
    }
    return this.configurePublished(graphClient, job, app.id, contentVersion.id, beginConfiguration);
  }

  private appResult(job: PackagingJob, id: string): IntuneAppResult {
    return { id, displayName: job.display_name,
      url: `https://intune.microsoft.com/#view/Microsoft_Intune_Apps/SettingsMenu/~/0/appId/${id}` };
  }

  async resumePublished(
    job: PackagingJob, graph = new GraphClient(this.config, job.tenant_id), beginConfiguration?: BeginConfiguration
  ): Promise<IntuneAppResult | null> {
    const id = job.intune_app_id;
    const repair = this.asRecord(job.package_config)?.localConfigurationRepair === true;
    const expected = publicationVersion(job);
    if (job.error_code === unknownResult && !expected) throw new Error('Invalid activation checkpoint');
    if (!id && repair) throw new Error('Configuration repair requires the original Intune app ID');
    if (!id) return null;
    const app = await graph.get<{ id: string; notes?: string; committedContentVersion?: string; publishingState?: string }>(
      `/deviceAppManagement/mobileApps/${encodeURIComponent(id)}`
    ).catch(error => {
      if (error instanceof GraphError && error.status === 404) {
        throw new Error('The saved Intune app was not found. Check whether it was deleted or access changed before redeploying.');
      }
      throw error;
    });
    if (app.id !== id || app.notes !== `IntuneGet job ${job.id}`) throw new Error('App checkpoint does not match this job');
    if (expected && app.committedContentVersion !== expected) {
      throw new Error('The saved content version could not be confirmed. Check the original app in Intune.');
    }
    if (!app.committedContentVersion && app.publishingState !== 'published') {
      if (repair || app.publishingState !== 'notPublished') throw new Error('Cannot confirm checkpoint publication state');
      return null;
    }
    if (pendingConfiguration(job)) {
      return { ...this.appResult(job, id), warnings: [interruptedConfiguration] };
    }
    return this.configurePublished(graph, job, id, app.committedContentVersion, beginConfiguration);
  }

  private async configurePublished(
    graph: GraphClient, job: PackagingJob, id: string, version?: string, beginConfiguration?: BeginConfiguration
  ): Promise<IntuneAppResult> {
    const config = this.asRecord(job.package_config);
    const repair = config?.localConfigurationRepair === true;
    const steps = repair ? storedRepairSteps(config) : null;
    if (repair && !steps) throw new Error('Cannot identify pending configuration. Check the published app in Intune.');
    if (beginConfiguration) {
      try {
        if (!validContentVersion(version)) throw new Error('Missing published content version');
        await beginConfiguration(id, version);
      } catch {
        // Publication has succeeded. Without durable ownership even the first
        // Graph write could repeat work performed by a different claim.
        return { ...this.appResult(job, id), warnings: [unconfirmedConfiguration] };
      }
    }
    const pending = (step: string) => !steps || steps.includes(step);
    const warnings: string[] = [];
    let configurationStopped = false;
    const attempt = async (label: string, operation: () => Promise<unknown>) => {
      if (configurationStopped) return false;
      try {
        await operation();
        return true;
      } catch (error) {
        if (error instanceof ApprovalRequired) {
          // Publication succeeded. Stop configuration and deliberately use a
          // warning outside repairStepsFromWarnings so a retry cannot replay it.
          configurationStopped = true;
          const step = /^[a-zA-Z0-9 _-]{1,128}$/.test(label) ? label : 'App configuration';
          warnings.push(`${step} requires Intune approval. Review the request and remaining configuration in Intune before making further changes.`);
          return false;
        }
        if (error instanceof ConfigurationReviewRequired) {
          configurationStopped = true;
          warnings.push(error.message);
          return false;
        }
        if (error instanceof AssignmentReviewRequired) {
          // A later repair has no durable snapshot of either assignment list.
          warnings.push(error.message);
          return false;
        }
        const reason = error instanceof GraphError ? ` (Graph HTTP ${error.status})` : '';
        warnings.push(`${label} could not be confirmed${reason}. Check the published app in Intune.`);
        this.logger.warn(label, { appId: id, error: error instanceof Error ? error.message : String(error) });
        return false;
      }
    };
    // Never target devices when the Update Only requirement is missing.
    const ready = !pending('requirements') || await attempt('Requirement rules', () => this.addRequirementRules(graph, id, job, false, version));
    let assigned = !pending('assignments');
    if (!ready) {
      warnings.push(skippedAssignments);
    } else if (!assigned) {
      assigned = await attempt('Assignments', async () => {
        await this.applyAssignments(graph, id, job, !pending('requirements'), version);
      });
    }
    for (const category of this.extractCategories(job)) {
      if (pending(`category:${category.id}`)) {
        await attempt(`Category ${category.id}`, () => this.applyCategory(graph, id, job, category.id));
      }
    }
    if (pending('relationships')) await attempt('Relationships', () => this.applyRelationships(graph, id, job, version));
    const profiles = config?.espProfiles;
    if (Array.isArray(profiles)) {
      const seen = new Set<string>();
      for (const profile of profiles) {
        const profileId = this.asRecord(profile)?.id;
        if (typeof profileId === 'string') {
          if (seen.has(profileId) || !pending(`esp:${profileId}`)) continue;
          seen.add(profileId);
        } else if (repair) continue;
        await attempt(`Enrollment Status Page ${typeof profileId === 'string' ? profileId : ''}`, async () => {
          if (!assigned || !this.hasRequired(await this.getGraphAssignmentsForApp(graph, id))) {
            throw new Error('A confirmed required assignment is needed');
          }
          if (typeof profileId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(profileId)) throw new Error('Invalid ESP profile ID');
          await withEspLease(this.config, job.tenant_id, profileId,
            (deadline, setWritePending) => this.addToEsp(graph, profileId, id, deadline, setWritePending));
        });
      }
    }
    return { ...this.appResult(job, id), warnings };
  }

  private async addToEsp(
    graph: GraphClient, profileId: string, id: string, deadline: number,
    setWritePending: (pending: boolean) => void
  ): Promise<void> {
    const path = `/deviceManagement/deviceEnrollmentConfigurations/${profileId}`;
    const read = async () => {
      const profile = await graph.get<Record<string, unknown>>(path, deadline);
      if (profile['@odata.type'] !== '#microsoft.graph.windows10EnrollmentCompletionPageConfiguration') {
        throw new Error('Unexpected ESP profile type');
      }
      const ids = profile.selectedMobileAppIds === null ? [] : profile.selectedMobileAppIds;
      if (!Array.isArray(ids) || !ids.every(item => typeof item === 'string')) throw new Error('Missing ESP app list');
      return { profile, ids };
    };
    const { profile, ids } = await read();
    if (ids.includes(id) && profile.showInstallationProgress === true) return;
    const body = { ...profile };
    for (const key of ['id', 'createdDateTime', 'lastModifiedDateTime', 'version', 'priority',
      'deviceEnrollmentConfigurationType', '@odata.context', '@odata.etag']) delete body[key];
    const expected = [...new Set([...ids, id])];
    let failure: unknown;
    setWritePending(true);
    try {
      await graph.patch(path, { ...body, selectedMobileAppIds: expected, showInstallationProgress: true }, deadline);
    } catch (error) {
      if (error instanceof ApprovalRequired) throw error;
      if (error instanceof GraphError && error.status >= 400 && error.status < 500 && error.status !== 408) {
        setWritePending(false);
        throw error;
      }
      failure = error;
    }
    const current = await read();
    if (!current.profile.showInstallationProgress || !expected.every(item => current.ids.includes(item))) {
      throw failure ?? new Error('ESP membership verification failed');
    }
    setWritePending(false);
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
   * Prepare the payload before any create request can be sent.
   */
  private async prepareWin32App(
    graphClient: GraphClient,
    job: PackagingJob,
    packageFileName: string
  ): Promise<Record<string, unknown>> {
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
      notes: `IntuneGet job ${job.id}`,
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

    return appBody;
  }

  private async createWin32App(graphClient: GraphClient, job: PackagingJob, packageFileName: string): Promise<{ id: string }> {
    const appBody = await this.prepareWin32App(graphClient, job, packageFileName).catch(error => {
      if (error instanceof ApprovalRequired) throw error;
      throw new NoAppCreatedError(error);
    });
    try {
      const created = await graphClient.post<{ id: string }>('/deviceAppManagement/mobileApps', appBody);
      if (typeof created.id !== 'string' || !created.id.trim()) throw new Error('Graph did not return an app ID');
      return created;
    } catch (error) {
      if (error instanceof ApprovalRequired) throw error;
      if (error instanceof GraphTokenError ||
          (error instanceof GraphError && error.status >= 400 && error.status < 500 && error.status !== 408)) {
        throw new NoAppCreatedError(error);
      }
      // A failure of this reconciliation read says nothing about the POST.
      try {
        const matches = await this.readCollection<{ id: string; notes?: string }>(
          graphClient, '/deviceAppManagement/mobileApps?$select=id,notes'
        );
        const created = matches.filter(app => app.notes === appBody.notes);
        if (created.length === 1 && typeof created[0].id === 'string' && created[0].id.trim()) {
          return { id: created[0].id };
        }
      } catch (readError) {
        if (readError instanceof ApprovalRequired) throw readError;
      }
      throw new CreateUnconfirmed();
    }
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
      if (error instanceof ApprovalRequired) throw error;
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
      const response = await fetch(iconUrl, { signal: AbortSignal.timeout(30000) });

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
        if (error instanceof ApprovalRequired) throw error;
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
            if (error instanceof ApprovalRequired) throw error;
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
              signal: AbortSignal.timeout(120000),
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
              if (error instanceof ApprovalRequired || !fatalError) fatalError = error;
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
    contentVersionId: string,
    jobId: string
  ): Promise<void> {
    const path = `/deviceAppManagement/mobileApps/${appId}`;
    const activate = () => graphClient.patch(path, {
      '@odata.type': '#microsoft.graph.win32LobApp',
      committedContentVersion: contentVersionId,
    });
    for (let attempt = 0; ; attempt++) {
      try {
        await activate();
        return;
      } catch (error) {
        if (!(error instanceof GraphError) || error.status !== 429) throw error;
        const delay = error.retryAfterMs ?? 1000;
        const retry = attempt === 0 && delay <= 30000;
        if (retry) await this.sleep(delay);

        // Even when we cannot retry, verify ownership and publication before
        // allowing the caller to clear this version's activation checkpoint.
        const unconfirmed = new ActivationUnconfirmed('Activation was throttled. Verify the saved version in Intune.');
        const current = await graphClient.get<Record<string, unknown>>(path).catch(cause => {
          if (cause instanceof ApprovalRequired) throw cause;
          throw unconfirmed;
        });
        if (current?.id !== appId || current.notes !== `IntuneGet job ${jobId}`) throw unconfirmed;
        if (current.committedContentVersion === contentVersionId) return;
        if (current.publishingState !== 'notPublished' ||
            (current.committedContentVersion !== null && current.committedContentVersion !== '')) throw unconfirmed;
        if (!retry) throw error;
      }
    }
  }

  private async replaceConfiguration(
    graph: GraphClient, id: string, job: PackagingJob, version: string | undefined,
    write: () => Promise<unknown>, unchanged: (app: Record<string, unknown>) => boolean | Promise<boolean>
  ): Promise<void> {
    try {
      await write();
    } catch (error) {
      if (!(error instanceof GraphError) || error.status !== 429) throw error;
      const delay = error.retryAfterMs ?? 1000;
      try {
        if (delay > 30000 || !validContentVersion(version)) throw error;
        await this.sleep(delay);
        const app = await graph.get<Record<string, unknown>>(`/deviceAppManagement/mobileApps/${id}`);
        if (app.id !== id || app.notes !== `IntuneGet job ${job.id}` ||
            app.committedContentVersion !== version || !(await unchanged(app))) throw error;
      } catch (cause) {
        if (cause instanceof ApprovalRequired) throw cause;
        throw new ConfigurationReviewRequired(
          'Configuration stopped after throttling. Review the published version, rules and relationships in Intune before making further changes.',
          { cause }
        );
      }
      await write();
    }
  }

  private requiresInstalledApp(job: PackagingJob): boolean {
    const config = this.asRecord(job.package_config);
    if (config?.updateOnlyCompanion === true) return true;
    return Array.isArray(config?.assignments)
      ? config.assignments.some(item => item?.intent === 'updateOnly')
      : Array.isArray(config?.assignedGroups) && config.assignedGroups.some(item => item?.assignmentType === 'updateOnly');
  }

  /** Append requirements at publication, or verify them without restoring an administrator's edits. */
  private async addRequirementRules(
    graphClient: GraphClient,
    appId: string,
    job: PackagingJob,
    verifyOnly = false,
    version?: string
  ): Promise<void> {
    const requirementRules = this.extractRequirementRules(job);
    if ((requirementRules.length || verifyOnly) && this.requiresInstalledApp(job)) {
      const msi = job.detection_rules?.map(item => this.asRecord(item)).find(rule => rule?.type === 'msi');
      if (!hasUpdateOnlyRequirement(requirementRules, {
        displayName: job.display_name,
        intuneDisplayName: this.getIntuneDisplayName(job),
        productCode: typeof msi?.productCode === 'string' ? msi.productCode :
          /\bmsiexec(?:\.exe)?"?\s+\/[xi]\s*"?(\{[a-f0-9-]{36}\})/i.exec(job.uninstall_command)?.[1],
        msixName: /^MSIX_UNINSTALL:([A-Za-z0-9.-]{3,50})$/.exec(job.uninstall_command)?.[1],
      })) throw new Error('Update Only requires a managed app installation check');
    }

    if (requirementRules.length > 0) {
      const app = await graphClient.get<{ rules?: unknown[] }>(
        `/deviceAppManagement/mobileApps/${appId}`
      );
      if (!Array.isArray(app.rules)) throw new Error('Missing detection rules');
      const existing = app.rules.filter(rule => this.asRecord(rule)?.ruleType === 'requirement');
      if (existing.length) {
        // Graph fills these defaults on a registry key existence check.
        // Preserve every other field so a changed rule still stops repair.
        const comparable = (value: unknown) => {
          const rule = this.asRecord(value);
          if (rule?.['@odata.type'] !== '#microsoft.graph.win32LobAppRegistryRule' ||
              rule.operationType !== 'exists') return value;
          return { ...rule, valueName: rule.valueName ?? null, comparisonValue: rule.comparisonValue ?? null,
            operator: rule.operator ?? 'notConfigured' };
        };
        if (isDeepStrictEqual(existing.map(comparable), requirementRules.map(comparable))) return;
        throw new Error('The app already has different requirement rules');
      }
      if (verifyOnly) throw new Error('The previously applied requirement rules are missing');
      const original = app.rules;
      await this.replaceConfiguration(graphClient, appId, job, version, () =>
        graphClient.patch(`/deviceAppManagement/mobileApps/${appId}`, {
          '@odata.type': '#microsoft.graph.win32LobApp',
          rules: [...original, ...requirementRules],
        }), current => isDeepStrictEqual(current.rules, original));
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
    job: PackagingJob,
    verifyRequirements = false,
    version?: string
  ): Promise<boolean> {
    const migration = this.extractAssignmentMigrationConfig(job);
    const source = migration.sourceIntuneAppId;
    let desired = this.toGraphAssignments(this.extractExplicitAssignments(job));
    // On a first install, carry-over is a preference for future updates.
    const migrate = migration.carryOverAssignments && source !== undefined;
    const move = migrate && migration.removeAssignmentsFromPreviousApp;
    const copy = migrate && !desired.length;
    let original: GraphMobileAppAssignment[] = [];
    if (copy || move) {
      if (!source || source.toLowerCase() === newAppId.toLowerCase() || !/^[a-zA-Z0-9_-]+$/.test(source)) {
        throw new Error('Invalid assignment source');
      }
      original = await this.getGraphAssignmentsForApp(graphClient, source);
      // The original source snapshot is unavailable after a failed move.
      // Never delete groups that may have been added since that attempt.
      if (move && original.length && this.asRecord(job.package_config)?.localConfigurationRepair === true) {
        throw new Error('Review the previous app assignments before completing the move');
      }
      if (copy) desired = original;
    }

    if (!desired.length) {
      // After a successful move, the source is empty on subsequent attempts.
      if (job.intune_app_id && copy) desired = await this.getGraphAssignmentsForApp(graphClient, newAppId);
      return this.hasRequired(desired);
    }

    const checkRequirements = async (retry: boolean) => {
      if (verifyRequirements || this.requiresInstalledApp(job) || this.extractRequirementRules(job).length) {
        await this.addRequirementRules(graphClient, newAppId, job, true);
      }
      if (retry && !this.extractRequirementRules(job).length) {
        const app = await graphClient.get<{ rules?: unknown[] }>(`/deviceAppManagement/mobileApps/${newAppId}`);
        if (!Array.isArray(app.rules) || app.rules.some(rule => this.asRecord(rule)?.ruleType === 'requirement')) {
          throw new Error('Cannot confirm unchanged requirements');
        }
      }
    };
    const checkSource = async () => {
      if (source && (copy || move) &&
          !sameAssignments(original, await this.getGraphAssignmentsForApp(graphClient, source))) {
        throw new Error('Source changed during migration');
      }
    };
    // /assign replaces the entire list. Only a complete throttle response permits
    // another attempt, and every attempt must validate the original snapshots.
    const replace = async (id: string, rows: GraphMobileAppAssignment[], removing: boolean) => {
      let attempted = false;
      try {
        for (let attempt = 0; ; attempt++) {
          await checkRequirements(attempt > 0);
          if (!removing && attempt) await checkSource();
          const current = await this.getGraphAssignmentsForApp(graphClient, newAppId);
          if (removing) {
            if (!sameAssignments(desired, current)) throw new Error('Replacement assignments differ');
            await checkSource();
          } else {
            if (sameAssignments(desired, current) && !attempt) return;
            if (current.length) throw new Error('The published app already has different assignments');
          }
          // Matching assignments alone cannot identify the publication we
          // are about to target or clear the previous app on behalf of.
          if (removing || attempt > 0) {
            if (!validContentVersion(version)) throw new Error('Missing published content version');
            const app = await graphClient.get<Record<string, unknown>>(`/deviceAppManagement/mobileApps/${newAppId}`);
            if (app.id !== newAppId || app.notes !== `IntuneGet job ${job.id}` ||
                app.committedContentVersion !== version) throw new Error('Published app changed during assignment');
          }
          attempted = true;
          let failure: unknown;
          try {
            await this.assignApp(graphClient, id, rows);
          } catch (error) {
            if (error instanceof ApprovalRequired) throw error;
            if (error instanceof GraphError && error.status === 429) {
              const delay = error.retryAfterMs ?? 1000 * 2 ** attempt;
              if (attempt >= 2 || delay > 30000) throw error;
              await this.sleep(delay);
              continue;
            }
            failure = error;
          }
          const actual = await this.getGraphAssignmentsForApp(graphClient, id);
          if (!sameAssignments(rows, actual)) throw failure ?? new Error('Replacement assignments differ');
          return;
        }
      } catch (error) {
        if (error instanceof ApprovalRequired || (!attempted && !removing)) throw error;
        const step = removing ? 'Removal of previous app assignments' : 'Assignment of the published app';
        throw new AssignmentReviewRequired(
          `${step} could not be confirmed. Review assignments in Intune before making further changes.`,
          { cause: error }
        );
      }
    };
    await replace(newAppId, desired, false);
    if (move && source && original.length) await replace(source, [], true);
    return this.hasRequired(desired);
  }

  private hasRequired(assignments: GraphMobileAppAssignment[]): boolean {
    return assignments.some(item => item.intent === 'required' &&
      item.target['@odata.type'] !== '#microsoft.graph.exclusionGroupAssignmentTarget');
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

  private async applyCategory(
    graphClient: GraphClient,
    appId: string,
    job: PackagingJob,
    categoryId: string
  ): Promise<void> {
    const path = `/deviceAppManagement/mobileApps/${appId}/categories`;
    const existing = job.intune_app_id ? await this.readCollection<{ id: string }>(graphClient, path) : [];
    if (existing.some(item => item.id === categoryId)) return;
    await graphClient.post(`${path}/$ref`, {
      '@odata.id': `https://graph.microsoft.com/beta/deviceAppManagement/mobileAppCategories/${categoryId}`,
    }).catch(async error => {
      if (error instanceof ApprovalRequired) throw error;
      const actual = await this.readCollection<{ id: string }>(graphClient, path);
      if (!actual.some(item => item.id === categoryId)) throw error;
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
    job: PackagingJob,
    version?: string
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

    if (job.intune_app_id) {
      const existing = await this.readCollection<Record<string, unknown>>(graphClient,
        `/deviceAppManagement/mobileApps/${appId}/relationships`);
      if (existing.length) {
        if (items.every(item => existing.some(row => Object.keys(item).every(key => row[key] === item[key])))) return;
        throw new Error('The published app already has different relationships');
      }
    }
    await this.replaceConfiguration(graphClient, appId, job, version, () =>
      graphClient.post(`/deviceAppManagement/mobileApps/${appId}/updateRelationships`, { relationships: items }),
      async () => (await this.readCollection(graphClient, `/deviceAppManagement/mobileApps/${appId}/relationships`)).length === 0);
  }

  private extractExplicitAssignments(job: PackagingJob): PackageAssignment[] {
    const packageConfig = this.asRecord(job.package_config);
    if (!packageConfig) {
      return [];
    }

    const assignments = packageConfig.assignments;
    // Validate the raw stored values before normalization can discard a bad mode or ID.
    assertAssignmentFilters(assignments);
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
    if (carryOverAssignments && packageConfig.sourceIntuneAppId != null && sourceIntuneAppId === undefined) {
      throw new Error('Invalid assignment source');
    }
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
    const rows = await this.readCollection<GraphMobileAppAssignment>(
      graphClient, `/deviceAppManagement/mobileApps/${encodeURIComponent(appId)}/assignments`
    );
    return rows.map(({ intent, target, settings }) => {
      const type = target?.['@odata.type'];
      if (!['required', 'available', 'uninstall'].includes(intent) ||
          !/^#microsoft\.graph\.(group|exclusionGroup|allDevices|allLicensedUsers)AssignmentTarget$/.test(type) ||
          (/groupAssignmentTarget/i.test(type) && !target.groupId)) {
        throw new Error('Unsupported assignment target or intent');
      }
      const mapped: GraphMobileAppAssignment = {
        '@odata.type': '#microsoft.graph.mobileAppAssignment', intent,
        target: { '@odata.type': type },
      };
      if (target.groupId) mapped.target.groupId = target.groupId;
      const filter = target.deviceAndAppManagementAssignmentFilterType;
      const filterId = target.deviceAndAppManagementAssignmentFilterId;
      if (filter === 'include' || filter === 'exclude') {
        if (typeof filterId !== 'string' || !filterId.trim()) throw new Error('Missing assignment filter ID');
        mapped.target.deviceAndAppManagementAssignmentFilterId = filterId;
        mapped.target.deviceAndAppManagementAssignmentFilterType = filter;
      } else if (filterId != null || (filter != null && filter !== 'none')) {
        throw new Error('Invalid assignment filter');
      }
      if (type !== '#microsoft.graph.exclusionGroupAssignmentTarget' && settings != null) {
        if (settings?.['@odata.type'] && settings['@odata.type'] !== '#microsoft.graph.win32LobAppAssignmentSettings') {
          throw new Error('Unsupported assignment settings');
        }
        mapped.settings = {
          '@odata.type': '#microsoft.graph.win32LobAppAssignmentSettings',
        };
        for (const key of ['notifications', 'deliveryOptimizationPriority', 'installTimeSettings', 'restartSettings', 'autoUpdateSettings']) {
          if (settings[key] != null) mapped.settings[key] = settings[key];
        }
      }
      return mapped;
    });
  }

  private async readCollection<T>(graph: GraphClient, path: string): Promise<T[]> {
    const items: T[] = [];
    const seen = new Set<string>();
    const collection = path.split('?')[0];
    while (true) {
      if (seen.has(path) || seen.size >= 100) throw new Error('Graph pagination limit reached');
      seen.add(path);
      const page = await graph.get<{ value: T[]; '@odata.nextLink'?: string }>(path);
      if (!Array.isArray(page.value)) throw new Error('Invalid Graph collection');
      items.push(...page.value);
      const next = page['@odata.nextLink'];
      if (next == null) return items;
      if (typeof next !== 'string' || !next) throw new Error('Invalid Graph next link');
      const url = new URL(next, 'https://graph.microsoft.com');
      if (url.origin !== 'https://graph.microsoft.com' ||
          ![collection, '/beta' + collection].includes(url.pathname)) throw new Error('Unexpected Graph next link');
      path = collection + url.search;
    }
  }

  private async assignApp(
    graphClient: GraphClient,
    appId: string,
    assignments: GraphMobileAppAssignment[]
  ): Promise<void> {
    await graphClient.post(`/deviceAppManagement/mobileApps/${encodeURIComponent(appId)}/assign`, {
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
