'use client';

import { useState } from 'react';
import { Clock3, LoaderCircle, ShieldAlert, ShieldCheck, ShieldX } from 'lucide-react';
import { getStatusToneClasses } from '@/components/ui/status-badge';
import { cn } from '@/lib/utils';
import { deriveQaBadgeState } from '@/lib/qa/status';
import type { QaStatus } from '@/types/qa';
import { QaDetailsDialog } from './QaDetailsDialog';

interface QaBadgeProps {
  wingetId: string;
  catalogVersion: string;
  status?: QaStatus | null;
}

export function QaBadge({ wingetId, catalogVersion, status }: QaBadgeProps) {
  const [open, setOpen] = useState(false);
  const state = deriveQaBadgeState(status, catalogVersion);
  if (!status || state === 'untested') return null;

  if (state === 'queued' || state === 'running') {
    const running = state === 'running';
    const Icon = running ? LoaderCircle : Clock3;
    return (
      <span
        aria-label={`QA ${state} for version ${status.testedVersion}.`}
        className={cn(
          'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium',
          getStatusToneClasses(running ? 'info' : 'neutral')
        )}
      >
        <Icon className={cn('h-3 w-3', running && 'animate-spin')} aria-hidden="true" />
        QA {running ? 'Running' : 'Queued'} v{status.testedVersion}
      </span>
    );
  }

  const stale = state === 'stale_passed' || state === 'stale_failed';
  const blocked = state === 'blocked';
  const failed = state === 'failed' || state === 'stale_failed';
  const flagged = status.virusTotalFlagged;
  const Icon = flagged || stale || blocked ? ShieldAlert : failed ? ShieldX : ShieldCheck;
  const label = flagged ? `VirusTotal flagged v${status.testedVersion}` : blocked ? 'QA Blocked' : stale
    ? `QA ${failed ? 'Failed' : 'Passed'} v${status.testedVersion}`
    : `QA ${failed ? 'Failed' : 'Passed'}`;
  const ariaLabel = flagged ? `Installer flagged by VirusTotal for version ${status.testedVersion}. View test details.`
    : blocked ? `Installer unavailable for deployment. Lifecycle passed on version ${status.testedVersion}. View test details.` : stale
    ? `QA result outdated. Tested version ${status.testedVersion}, catalog version ${catalogVersion}. View test details.`
    : `QA ${failed ? 'failed' : 'passed'} on version ${status.testedVersion}. View test details.`;

  return (
    <>
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          setOpen(true);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
        }}
        aria-label={ariaLabel}
        className={cn(
          'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-cyan focus-visible:ring-offset-2 focus-visible:ring-offset-bg-elevated',
          getStatusToneClasses(flagged ? 'error' : stale || blocked ? 'warning' : failed ? 'error' : 'success')
        )}
      >
        <Icon className="h-3 w-3" aria-hidden="true" />
        {label}
      </button>
      <QaDetailsDialog
        wingetId={wingetId}
        catalogVersion={catalogVersion}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
}
