'use client';

import { T } from 'gt-next';
import { ShieldAlert } from 'lucide-react';

/** Shown in place of the skip action when skipping a security hold cannot work. */
export function SkipSecurityUnavailableNote({ className = '' }: { className?: string }) {
  return (
    <div
      role="note"
      className={`rounded-lg border border-overlay/10 bg-overlay/5 px-3 py-2 text-xs text-text-secondary flex items-start gap-2 ${className}`}
    >
      <ShieldAlert className="w-3.5 h-3.5 flex-shrink-0 mt-0.5 text-status-warning" aria-hidden="true" />
      <p>
        <T>Skipping a security hold is not available right now. This job stays on hold.</T>
      </p>
    </div>
  );
}
