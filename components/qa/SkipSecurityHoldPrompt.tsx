'use client';

import { T } from 'gt-next';
import { ShieldAlert } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { SkipSecurityUnavailableNote } from '@/components/qa/SkipSecurityUnavailableNote';

const SKIP_BUTTON_CLASS =
  'w-full sm:w-auto border-status-warning/40 text-status-warning bg-status-warning/10 hover:bg-status-warning/20 hover:border-status-warning/60 font-medium';

export interface SkipSecurityHoldPromptProps {
  /** 'findings' sits inside the VirusTotal findings section; 'standalone' is its own banner. */
  variant: 'findings' | 'standalone';
  /** True when the server cannot record skip audit records, so the action must not be offered. */
  unavailable: boolean;
  onRequest: () => void;
}

export function SkipSecurityHoldPrompt({ variant, unavailable, onRequest }: SkipSecurityHoldPromptProps) {
  if (unavailable) {
    return <SkipSecurityUnavailableNote className="mt-3" />;
  }

  const button = (
    <Button type="button" size="sm" variant="outline" onClick={onRequest} className={SKIP_BUTTON_CLASS}>
      <ShieldAlert className="w-3.5 h-3.5 mr-1.5" aria-hidden="true" />
      <T>Skip security check and continue</T>
    </Button>
  );

  if (variant === 'findings') {
    return (
      <div className="mt-3 pt-3 border-t border-overlay/10 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
        <p className="text-xs text-text-muted">
          <T>You can override this security hold for this deployment in your tenant.</T>
        </p>
        {button}
      </div>
    );
  }

  return (
    <div className="mt-3 rounded-lg border border-status-warning/25 bg-status-warning/10 p-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
      <p className="text-xs text-text-secondary">
        <T>This deployment is waiting on a security check. You can override this hold for your tenant.</T>
      </p>
      {button}
    </div>
  );
}
