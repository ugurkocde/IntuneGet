'use client';

import { useState, useId } from 'react';
import { T, Var } from 'gt-next';
import { ShieldAlert, ExternalLink, Loader2, AlertTriangle } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { SkipSecurityUnavailableNote } from '@/components/qa/SkipSecurityUnavailableNote';
import type { CustomerInstallerFindings } from '@/types/customer-qa';

export interface SkipSecurityCheckDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  displayName: string;
  version: string;
  architecture?: string | null;
  findings?: CustomerInstallerFindings;
  isSubmitting?: boolean;
  error?: string | null;
  /** True when skipping cannot be recorded (no audit table yet): show a note, offer no action. */
  unavailable?: boolean;
  onConfirm: () => Promise<void> | void;
}

export function SkipSecurityCheckDialog({
  open,
  onOpenChange,
  displayName,
  version,
  architecture,
  findings,
  isSubmitting = false,
  error = null,
  unavailable = false,
  onConfirm,
}: SkipSecurityCheckDialogProps) {
  const [confirmed, setConfirmed] = useState(false);
  const checkboxId = useId();

  const handleOpenChange = (nextOpen: boolean) => {
    if (isSubmitting) return;
    if (!nextOpen) setConfirmed(false);
    onOpenChange(nextOpen);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="w-[calc(100vw-2rem)] max-w-[calc(100vw-2rem)] sm:max-w-lg max-h-[90vh] overflow-y-auto p-0">
        <DialogHeader className="px-4 sm:px-6 py-4 sm:py-5 border-b border-overlay/10">
          <div className="flex items-start gap-3 pr-6">
            <div className="w-10 h-10 rounded-xl bg-status-warning/15 border border-status-warning/25 flex items-center justify-center flex-shrink-0">
              <ShieldAlert className="w-5 h-5 text-status-warning" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <DialogTitle className="text-base sm:text-lg font-semibold text-text-primary leading-snug">
                <T>Skip security check and continue?</T>
              </DialogTitle>
              <DialogDescription className="text-xs sm:text-sm text-text-secondary mt-1">
                <span className="font-medium text-text-primary">{displayName}</span>{' '}
                <span translate="no">v{version}</span>
                {architecture ? <span translate="no"> ({architecture})</span> : null}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="px-4 sm:px-6 py-4 sm:py-5 space-y-4">
          {findings && (
            <section
              aria-label="VirusTotal findings summary"
              className="rounded-xl border border-overlay/10 bg-overlay/5 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-xs font-semibold uppercase tracking-wide text-text-muted">
                  <T>VirusTotal findings</T>
                </h4>
                <a
                  href={findings.reportUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-xs font-medium text-accent-cyan hover:text-accent-cyan-bright underline underline-offset-2"
                >
                  <T>View VirusTotal report</T>
                  <ExternalLink className="w-3 h-3" aria-hidden="true" />
                </a>
              </div>

              <dl className="mt-3 grid grid-cols-3 gap-3">
                <div className="rounded-lg bg-bg-surface/60 border border-overlay/5 px-3 py-2">
                  <dt className="text-xs text-text-muted"><T>Malicious</T></dt>
                  <dd
                    className={
                      (findings.malicious ?? 0) > 0
                        ? 'mt-0.5 text-lg font-semibold tabular-nums text-status-error'
                        : 'mt-0.5 text-lg font-semibold tabular-nums text-text-primary'
                    }
                  >
                    {findings.malicious ?? <T>Unavailable</T>}
                  </dd>
                </div>
                <div className="rounded-lg bg-bg-surface/60 border border-overlay/5 px-3 py-2">
                  <dt className="text-xs text-text-muted"><T>Suspicious</T></dt>
                  <dd
                    className={
                      (findings.suspicious ?? 0) > 0
                        ? 'mt-0.5 text-lg font-semibold tabular-nums text-status-warning'
                        : 'mt-0.5 text-lg font-semibold tabular-nums text-text-primary'
                    }
                  >
                    {findings.suspicious ?? <T>Unavailable</T>}
                  </dd>
                </div>
                <div className="rounded-lg bg-bg-surface/60 border border-overlay/5 px-3 py-2">
                  <dt className="text-xs text-text-muted"><T>Total engines</T></dt>
                  <dd className="mt-0.5 text-lg font-semibold tabular-nums text-text-primary">
                    {findings.totalEngines ?? <T>Unavailable</T>}
                  </dd>
                </div>
              </dl>

              <p className="mt-3 text-xs text-text-muted">
                {findings.analyzedAt ? (
                  <>
                    <T>Analyzed on</T>{' '}
                    <time dateTime={findings.analyzedAt} translate="no">
                      {new Date(findings.analyzedAt).toLocaleDateString(undefined, { timeZone: 'UTC' })}
                    </time>
                  </>
                ) : (
                  <T>Analysis date unavailable</T>
                )}
              </p>
            </section>
          )}

          {unavailable && <SkipSecurityUnavailableNote />}

          {!unavailable && (
          <div className="rounded-xl border border-status-warning/25 bg-status-warning/10 p-4 text-sm text-text-secondary space-y-2">
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 text-status-warning flex-shrink-0 mt-0.5" aria-hidden="true" />
              <div className="space-y-1.5 text-xs sm:text-sm leading-relaxed">
                <p className="font-medium text-text-primary">
                  <T>Proceed only if you trust this installer for your tenant.</T>
                </p>
                <p>
                  <T>
                    This override applies only to this deployment job, version <Var>{version}</Var>, and its exact installer SHA-256 hash. If the installer file changes, packaging will stop again. Other tenants and future versions remain protected, and your name, timestamp, and current verdict counts are recorded in the deployment audit log.
                  </T>
                </p>
              </div>
            </div>
          </div>
          )}

          {!unavailable && (
          <label
            htmlFor={checkboxId}
            className="flex items-start gap-3 rounded-xl border border-overlay/10 bg-overlay/5 p-3.5 cursor-pointer select-none hover:border-overlay/20 transition-colors"
          >
            <input
              id={checkboxId}
              type="checkbox"
              checked={confirmed}
              onChange={(event) => setConfirmed(event.target.checked)}
              disabled={isSubmitting}
              className="mt-0.5 h-4 w-4 rounded border-overlay/30 bg-bg-surface text-status-warning focus:ring-2 focus:ring-accent-cyan focus:ring-offset-0 flex-shrink-0"
            />
            <span className="text-xs sm:text-sm text-text-primary leading-snug">
              <T>
                I have reviewed the VirusTotal findings and accept responsibility for deploying this exact installer to my tenant.
              </T>
            </span>
          </label>
          )}

          {!unavailable && error && (
            <div
              role="alert"
              className="rounded-lg border border-status-error/30 bg-status-error/10 px-3.5 py-2.5 text-xs sm:text-sm text-status-error"
            >
              {error}
            </div>
          )}
        </div>

        <DialogFooter className="flex-col-reverse sm:flex-row sm:justify-end gap-2.5 px-4 sm:px-6 py-4 border-t border-overlay/10 bg-bg-elevated/50">
          <Button
            type="button"
            variant="outline"
            onClick={() => handleOpenChange(false)}
            disabled={isSubmitting}
            className="w-full sm:w-auto"
          >
            {unavailable ? <T>Close</T> : <T>Cancel</T>}
          </Button>
          {!unavailable && (
            <Button
              type="button"
              onClick={() => { void onConfirm(); }}
              disabled={!confirmed || isSubmitting}
              className="w-full sm:w-auto bg-status-warning text-black hover:bg-status-warning/90 font-semibold disabled:opacity-50"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin mr-2" aria-hidden="true" />
                  <T>Continuing...</T>
                </>
              ) : (
                <T>Skip security check and continue</T>
              )}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
