'use client';

import Link from 'next/link';
import { T } from 'gt-next';
import { isStoreDeployErrorCode } from '@/lib/store-deploy-recovery';
import {
  AlertCircle,
  Download,
  Package,
  Upload,
  Key,
  CheckCircle,
  Server,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { INTUNE_APPROVAL_PENDING_MESSAGE } from '@/lib/intune-approval';

interface ErrorDetails {
  expectedHash?: string;
  actualHash?: string;
  exitCode?: number;
  statusCode?: number;
  url?: string;
  domain?: string;
  tenantId?: string;
  errorMessage?: string;
  size?: number;
  expected?: number;
  retries?: number;
  mirrorsAttempted?: string[];
  uploadState?: string;
  commitState?: string;
  operation?: string;
  output?: string;
}

interface ErrorDisplayProps {
  errorMessage?: string | null;
  errorStage?: string | null;
  errorCategory?: string | null;
  errorCode?: string | null;
  errorDetails?: ErrorDetails | null;
  securityBlocked?: boolean;
  recordedScannerWait?: boolean;
}

const stageConfig: Record<string, { icon: typeof Download; label: string }> = {
  download: { icon: Download, label: 'Download' },
  package: { icon: Package, label: 'Packaging' },
  upload: { icon: Upload, label: 'Upload' },
  authenticate: { icon: Key, label: 'Authentication' },
  finalize: { icon: CheckCircle, label: 'Finalize' },
  duplicate_check: { icon: CheckCircle, label: 'Duplicate Check' },
  validation: { icon: CheckCircle, label: 'Validation' },
  unknown: { icon: Server, label: 'Unknown' },
};

const categoryHints: Record<string, { message: string; showReVerify?: boolean }> = {
  permission: {
    message: 'This appears to be a permissions issue. Your Global Administrator may need to grant admin consent with Intune permissions.',
    showReVerify: true,
  },
  approval: {
    message: INTUNE_APPROVAL_PENDING_MESSAGE,
  },
  network: {
    message: 'This is a network-related error. The download server may be unavailable or rate-limiting requests. You can try again later or package a different version.',
  },
  validation: {
    message: 'The downloaded file did not pass validation. The installer may have been updated since the manifest was created.',
  },
  installer: {
    message: 'There was an issue creating the .intunewin package. This may be due to an unsupported installer format.',
  },
  intune_api: {
    message: 'The Intune API returned an error. This could be a temporary issue with Microsoft services.',
  },
  tenant_config: {
    message: 'Microsoft Intune does not appear to be set up in this tenant. Confirm the tenant has an Intune license and the MDM authority is set to Intune, then deploy again.',
  },
  system: {
    message: 'An unexpected system error occurred. Please try again or contact support if the issue persists.',
  },
  duplicate: {
    message: 'An app with the same name already exists in your Intune tenant. You can view the existing app or force deploy a new copy.',
  },
};

const errorCodeMessages: Record<string, string> = {
  DOWNLOAD_NOT_FOUND: 'The installer URL returned 404 - the file may have been moved or deleted',
  DOWNLOAD_FAILED: 'Failed to download the installer file',
  DOWNLOAD_TIMEOUT: 'Download timed out - the server may be slow or unavailable',
  DOWNLOAD_RATE_LIMITED: 'Rate limited by the download server - try again later',
  DOWNLOAD_CLOUDFLARE: 'Blocked by Cloudflare protection on the download server',
  DOWNLOAD_SOURCEFORGE_FAILED: 'All SourceForge mirror servers failed to respond',
  DOWNLOAD_TOOLS_FAILED: 'Failed to download required packaging tools',
  TOOL_HASH_MISMATCH: 'Packaging tools failed integrity verification',
  DOWNLOAD_INVALID_RESPONSE: 'Received an invalid response instead of the installer file',
  DOWNLOAD_FILE_TOO_SMALL: 'Downloaded file is suspiciously small and may be corrupted',
  INVALID_EXPECTED_HASH: 'The expected SHA256 hash in the manifest is malformed',
  HASH_MISMATCH: 'SHA256 hash mismatch - the installer has been updated and the manifest is out of date',
  PACKAGE_CREATION_FAILED: 'Failed to create the .intunewin package',
  AUTH_FAILED: 'Failed to acquire authentication token',
  AUTH_INVALID_CREDENTIALS: 'Service principal credentials are invalid',
  AUTH_NO_CONSENT: 'Admin consent has not been granted for the required permissions',
  INTUNE_UNAUTHORIZED: 'Microsoft Graph rejected the service principal credentials (401)',
  INTUNE_FORBIDDEN: 'Access denied (403) - missing DeviceManagementApps.ReadWrite.All permission',
  INTUNE_APPROVAL_REQUIRED: 'Your organization requires administrator approval before Intune can apply this app change.',
  INTUNE_APPROVAL_PENDING: INTUNE_APPROVAL_PENDING_MESSAGE,
  INTUNE_SERVICE_TRANSIENT: 'Intune returned a temporary backend error. A safe retry is recommended.',
  INTUNE_BAD_REQUEST: 'Intune rejected the app or content request. Review the workflow log for the rejected field.',
  INTUNE_API_ERROR: 'The Intune API returned an unexpected error',
  AZURE_STORAGE_URI_FAILED: 'Failed to get Azure Storage URI from Intune',
  AZURE_AUTH_FAILED: 'Azure Storage authentication failed',
  AZURE_UPLOAD_FAILED: 'Failed to upload package to Azure Storage',
  INTUNE_COMMIT_FAILED: 'Failed to commit the uploaded file to Intune',
  WORKFLOW_DISPATCH_FAILED: 'The packaging workflow could not be started. No upload was performed.',
  DUPLICATE_CHECK_FAILED: 'Intune could not confirm whether this app already exists. Retry when Microsoft Graph is available.',
  TENANT_NOT_INTUNE_PROVISIONED: 'This tenant rejected Intune API requests as not applicable. Intune is likely unlicensed here or the MDM authority is not set.',
  STORE_APP_CREATE_FAILED: 'Intune could not confirm that the Microsoft Store app was created. Check Intune for an app that may already exist before deploying it again.',
  STORE_APP_NOT_PUBLISHED: 'Intune created the Microsoft Store app but reported it as not yet published, so the assignments were not applied. Assign the existing app in Intune instead of deploying it again.',
  STORE_APP_ASSIGN_FAILED: 'Intune created the Microsoft Store app but IntuneGet could not confirm that the assignments were applied. Check the existing app and its assignments in Intune before deploying it again.',
  STORE_APP_CATEGORY_FAILED: 'Intune created the Microsoft Store app but IntuneGet could not confirm that its categories were applied. Check the existing app in Intune before deploying it again.',
  STORE_APP_DEADLINE_EXCEEDED: 'The Microsoft Store deployment ran out of time and the assignment outcome could not be confirmed. Check the app and its assignments in Intune before deploying it again.',
  STORE_DEPLOY_FAILED: 'The Microsoft Store deployment failed before it finished. Check Intune for an app that may already exist before deploying it again.',
  UNEXPECTED_ERROR: 'An unexpected error occurred during the pipeline',
};

export function ErrorDisplay({
  errorMessage,
  errorStage,
  errorCategory,
  errorCode,
  errorDetails,
  securityBlocked = false,
  recordedScannerWait = false,
}: ErrorDisplayProps) {
  // Fallback to basic display if no structured error data
  if (!errorCode && !errorStage && !errorCategory) {
    return (
      <div className="mt-4 p-4 bg-status-error/[0.07] border border-status-error/15 rounded-xl">
        <div className="flex items-start gap-2">
          <AlertCircle className="w-5 h-5 text-status-error flex-shrink-0 mt-0.5" />
          <div className="text-sm">
            <p className="text-status-error/90">{errorMessage || 'Unknown error'}</p>
            {/* Fallback hint for permission-related errors detected from message */}
            {errorMessage && (
              errorMessage.toLowerCase().includes('forbidden') ||
              errorMessage.includes('403') ||
              errorMessage.toLowerCase().includes('unauthorized') ||
              errorMessage.toLowerCase().includes('permission') ||
              errorMessage.toLowerCase().includes('access denied')
            ) && (
              <p className="text-status-warning mt-2">
                This may be a permissions issue. Check that your organization&apos;s Global Administrator has granted admin consent with Intune permissions.
                <Link href="/onboarding" className="text-accent-cyan hover:underline ml-1">
                  Re-verify permissions
                </Link>
              </p>
            )}
          </div>
        </div>
      </div>
    );
  }

  const qaFailed = errorCode === 'QA_FAILED_EXECUTION_PROFILE';
  const blockedBeforeTest = qaFailed && securityBlocked;
  const scannerWait = blockedBeforeTest || (qaFailed && recordedScannerWait);
  const displayErrorMessage = blockedBeforeTest
    ? 'A security check stopped this deployment before the installation test ran.' : errorMessage;
  const architectureUnavailable = errorCode === 'ARCHITECTURE_UNAVAILABLE';
  const unavailable = errorCode === 'VERSION_UNAVAILABLE' || errorCode === 'PACKAGE_UNAVAILABLE' || architectureUnavailable;
  const unsupportedDependency = errorCode === 'DEPENDENCY_NOT_SUPPORTED';
  const terminalManifestFailure = ['MANIFEST_UNAVAILABLE', 'INSTALLER_TYPE_UNAVAILABLE', 'INSTALL_SCOPE_UNAVAILABLE', 'SILENT_INSTALL_UNAVAILABLE'].includes(errorCode || '');
  const stage = unavailable ? { ...stageConfig.validation, label: architectureUnavailable ? <T>Architecture not available</T> : 'Not available' } : unsupportedDependency ? { ...stageConfig.validation, label: 'Not supported yet' }
    : qaFailed ? { ...stageConfig.validation, label: <T>Deployment validation</T> } : stageConfig[errorStage || 'unknown'] || stageConfig.unknown;
  const StageIcon = stage.icon;
  // Older QA failures were stored with the installer category, whose hint
  // describes package creation. The QA code alone does not prove a test ran.
  const hint = qaFailed ? {
    message: errorMessage?.includes('MANIFEST_CHANGED')
      ? 'Refresh the app catalog and select the current version. The selected installer no longer matches the trusted manifest, so it was blocked before testing or packaging.'
      : <T>Deployment stopped during validation. Review the details above before trying again.</T>,
    showReVerify: false,
  } : unsupportedDependency ? {
    message: 'This dependency is not supported for automated deployment yet.', showReVerify: false,
  } : unavailable ? {
    message: architectureUnavailable
      ? <T>Automated deployment is not available for this architecture. This request did not run an installation test.</T>
      : errorCode === 'PACKAGE_UNAVAILABLE'
      ? 'This app is not available for automated deployment. This request did not run an installation test.'
      : 'Select an available app version. This request did not run an installation test.',
    showReVerify: false,
  } : terminalManifestFailure ? {
    message: <T>The selected package or installation settings could not be validated. Refresh the app catalog and review your selection before trying again.</T>,
    showReVerify: false,
  } : errorCode === 'QA_SECURITY_FLAGGED_CURRENT_VERSION' ? {
    message: <T>Installer security checks stopped this deployment. Review the security status before trying again.</T>,
    showReVerify: false,
  } : errorCode === 'QA_SUPERSEDED_BY_NEWER_VERSION' || errorCode === 'QA_RESULT_UNAVAILABLE' ? undefined
    : isStoreDeployErrorCode(errorCode)
    // A Store code already explains the failure; only a confirmed Graph 401 or 403 adds the permission guidance.
    ? (errorCategory === 'permission' ? categoryHints.permission : undefined)
    : categoryHints[errorCategory || ''];
  const codeMessage = errorCodeMessages[errorCode || ''];
  const details = errorDetails as ErrorDetails | null;

  return (
    <div className="mt-4 p-4 bg-status-error/[0.07] border border-status-error/15 rounded-xl space-y-3">
      {/* Header with stage and code */}
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2">
          <div className="w-8 h-8 rounded-lg bg-status-error/20 flex items-center justify-center">
            <StageIcon className="w-4 h-4 text-status-error" />
          </div>
          <div>
            <span className="text-status-error font-medium">
              {scannerWait ? <T>Security check</T> : <>Failed at: {stage.label}</>}
            </span>
          </div>
        </div>
        {errorCode && !scannerWait && (
          <span className="px-2 py-1 bg-status-error/20 border border-status-error/10 text-status-error text-xs font-mono rounded">
            {errorCode}
          </span>
        )}
      </div>

      {/* Main error message */}
      <div className="text-sm text-status-error/90">
        <p>{codeMessage || displayErrorMessage || 'An error occurred'}</p>
      </div>

      {/* Hash mismatch details */}
      {errorCode === 'HASH_MISMATCH' && details?.expectedHash && details?.actualHash && (
        <div className="text-xs font-mono bg-black/30 p-2 rounded border border-white/5 space-y-1">
          <p className="text-zinc-400">
            Expected: <span className="text-status-error">{details.expectedHash}</span>
          </p>
          <p className="text-zinc-400">
            Got: <span className="text-accent-cyan">{details.actualHash}</span>
          </p>
        </div>
      )}

      {/* File size details */}
      {errorCode === 'DOWNLOAD_FILE_TOO_SMALL' && details?.size && (
        <div className="text-xs text-zinc-400">
          Downloaded file size: {details.size} bytes
          {details.expected && <span> (expected: {details.expected}+ bytes)</span>}
        </div>
      )}

      {/* SourceForge mirrors attempted */}
      {errorCode === 'DOWNLOAD_SOURCEFORGE_FAILED' && details?.mirrorsAttempted && (
        <div className="text-xs text-zinc-400">
          Attempted mirrors: {details.mirrorsAttempted.join(', ')}
        </div>
      )}

      {/* Upload state details */}
      {(details?.uploadState || details?.commitState) && (
        <div className="text-xs text-zinc-400">
          State: {details.uploadState || details.commitState}
        </div>
      )}

      {/* Category-specific hint */}
      {hint && !scannerWait && (
        <div className={cn(
          'text-sm p-3 rounded-lg border flex items-start gap-2',
          hint.showReVerify
            ? 'bg-status-warning/10 border-status-warning/20 text-status-warning'
            : 'bg-zinc-500/10 border-zinc-500/20 text-zinc-400'
        )}>
          <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
          <div>
            <p>{hint.message}</p>
            {hint.showReVerify && (
              <Link
                href="/onboarding"
                className="inline-block mt-2 text-accent-cyan hover:underline"
              >
                Re-verify permissions
              </Link>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
