'use client';

import type { RefObject } from 'react';
import type { RestartBehavior } from '@/types/psadt';

export const restartPromptHelp = 'Shows a countdown and restarts the device when it ends. Not shown in Silent mode. In Non-Interactive mode the device restarts after a few seconds if no user is signed in. Not recommended during Autopilot.';

export function ExistingAppRestartNote() {
  return <p className="text-xs text-text-secondary">The restart behavior of the existing Intune app is not changed. Check it in Intune under Program, Device restart behavior.</p>;
}

type RestartSettings = { restartRequired?: boolean; restartBehavior?: RestartBehavior };

export function RestartOptions<T extends RestartSettings>({ config, onChange, restoreSuppress }: {
  config: T;
  onChange: (next: T) => void;
  // Owned by the editor because collapsing Installation Behavior unmounts these controls.
  restoreSuppress: RefObject<boolean>;
}) {
  const behavior = config.restartBehavior ?? 'Suppress';

  function toggle(required: boolean) {
    const next = { ...config };
    if (required) {
      next.restartRequired = true;
      restoreSuppress.current = behavior === 'Suppress';
      if (restoreSuppress.current) next.restartBehavior = 'Prompt';
    } else {
      delete next.restartRequired;
      if (restoreSuppress.current && behavior === 'Prompt') next.restartBehavior = 'Suppress';
    }
    onChange(next);
  }

  return (
    <div className="space-y-3 text-sm text-text-secondary">
      <label className="flex items-center gap-2 font-medium">
        <input type="checkbox" aria-label="Restart required after installation" checked={config.restartRequired === true}
          onChange={event => toggle(event.target.checked)} />
        Restart required after installation
      </label>
      <p className="text-xs text-text-muted">Reports to Intune that a restart is needed (return code 3010), even if the installer does not. Use it for apps that only work after a restart. This does not restart the device by itself. It applies to every installation, including automatic updates, but not when installation is skipped or during uninstall.</p>
      <label className="block font-medium">
        Restart behavior
        <select aria-label="Restart behavior" value={behavior} onChange={event => {
          restoreSuppress.current = false;
          onChange({ ...config, restartBehavior: event.target.value as RestartBehavior });
        }} className="mt-2 w-full px-3 py-2 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary text-sm">
          <option value="Suppress">Suppress restart (recommended)</option>
          <option value="Prompt">Let Intune act on the return code</option>
          <option value="Force">Force restart</option>
        </select>
      </label>
      <p className="text-xs text-text-muted">With &quot;Let Intune act on the return code&quot;, users are notified when the package reports that a restart is required.</p>
      {config.restartRequired && behavior === 'Suppress' && (
        <p role="status" className="text-xs text-amber-500">Restart behavior is set to Suppress, so users may not be told about the restart. Choose &quot;Let Intune act on the return code&quot; to notify them.</p>
      )}
    </div>
  );
}
