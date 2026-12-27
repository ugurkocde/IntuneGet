'use client';

import { useId } from 'react';
import { SlidersHorizontal, Zap } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { DetectionRule } from '@/types/intune';
import type { PSADTConfig } from '@/types/psadt';
import { CustomDetectionEditor } from '@/components/CustomDetectionEditor';

type ConfigMode = 'quick' | 'advanced';

export function ConfigModeSwitch({ configMode, setConfigMode }: {
  configMode: ConfigMode;
  setConfigMode: (mode: ConfigMode) => void;
}) {
  return (
    <div className="inline-flex items-center rounded-lg border border-overlay/10 bg-bg-elevated p-0.5">
      <button
        onClick={() => setConfigMode('quick')}
        className={cn(
          'px-3 py-1.5 rounded-md text-sm font-medium transition-colors flex items-center gap-1.5',
          configMode === 'quick'
            ? 'bg-accent-cyan/10 text-accent-cyan border border-accent-cyan/25'
            : 'text-text-secondary hover:text-text-primary'
        )}
      >
        <Zap className="w-3.5 h-3.5" />
        Quick
      </button>
      <button
        onClick={() => setConfigMode('advanced')}
        className={cn(
          'px-3 py-1.5 rounded-md text-sm font-medium transition-colors flex items-center gap-1.5',
          configMode === 'advanced'
            ? 'bg-accent-cyan/10 text-accent-cyan border border-accent-cyan/25'
            : 'text-text-secondary hover:text-text-primary'
        )}
      >
        <SlidersHorizontal className="w-3.5 h-3.5" />
        Advanced
      </button>
    </div>
  );
}

export function DetectionSettings({
  config, customDetectionSupported, customDetectionActive, uninstallDetectionSupported,
  uninstallDetectionActive, uninstallNotice, notice, customDetectionErrors,
  onUninstallChange, setCustomDetection, onRulesChange, onMarkerChange,
}: {
  config: PSADTConfig;
  customDetectionSupported: boolean;
  customDetectionActive: boolean;
  uninstallDetectionSupported: boolean;
  uninstallDetectionActive: boolean;
  uninstallNotice?: boolean;
  notice?: string;
  customDetectionErrors: string[];
  onUninstallChange: (enabled: boolean) => void;
  setCustomDetection: (enabled: boolean) => void;
  onRulesChange: (rules: DetectionRule[]) => void;
  onMarkerChange: (path?: string) => void;
}) {
  return (
    <div className="space-y-3">
      {notice && <p role="status" className="text-sm text-text-secondary">{notice}</p>}
      {uninstallNotice && <p role="status" className="text-sm text-text-secondary">
        Uninstall registry detection was turned off because this installer or version does not support it.
      </p>}
      {uninstallDetectionSupported && !customDetectionActive && (
        <ToggleOption
          label="Detect installed versions in the uninstall registry"
          description="A matching installation counts even if it uses another architecture. A newer version counts only if the registered name still matches apart from a version suffix. If the manifest omits the registered version, IntuneGet uses the version shown here as the minimum."
          checked={uninstallDetectionActive}
          onChange={onUninstallChange}
        />
      )}
      {customDetectionSupported && !uninstallDetectionActive && (
        <ToggleOption
          label="Use my own detection rules"
          description="Your registry, file or MSI rules replace the IntuneGet version marker. They stay fixed, so edit them before you deploy a newer version."
          checked={customDetectionActive}
          onChange={setCustomDetection}
        />
      )}
      {customDetectionActive ? (
        <CustomDetectionEditor
          rules={config.detectionRules}
          onChange={onRulesChange}
          errors={customDetectionErrors}
        />
      ) : <>
        {config.detectionRules.length === 0 ? (
          <p className="text-text-muted text-sm italic">No detection rules configured</p>
        ) : (
          config.detectionRules.map((rule, index) => (
            <div key={index} className="bg-bg-elevated/50 rounded-lg p-3">
              <div className="flex items-center gap-2 mb-2">
                <span className="px-2 py-0.5 bg-accent-cyan/10 text-accent-cyan text-xs font-medium rounded uppercase">
                  {rule.type}
                </span>
              </div>
              <DetectionRuleDisplay rule={rule} />
            </div>
          ))
        )}
        <p className="text-text-muted text-xs">
          Detection rules are auto-generated based on installer type. They determine how Intune verifies the app is installed.
        </p>
      </>}
      <div>
        <label className="block text-sm font-medium text-text-secondary mb-1.5">
          Detection marker registry path
        </label>
        <input
          type="text"
          value={config.registryMarkerPath || ''}
          onChange={(e) => onMarkerChange(e.target.value || undefined)}
          placeholder="SOFTWARE\IntuneGet\Apps"
          className="w-full px-3 py-2 bg-bg-elevated border border-overlay/10 rounded-lg text-sm text-text-primary placeholder:text-text-muted focus:outline-none focus:border-accent-cyan/50"
        />
        <p className="text-text-muted text-xs mt-1.5">
          Registry key under HKLM/HKCU where the detection marker is written. Customize to track deployments under your own key, e.g. SOFTWARE\CompanyName\Apps.
          {uninstallDetectionActive && ' Intune uses the uninstall registry for detection.'}
          {customDetectionActive && ' The marker is still written during install, but Intune uses your own rules for detection.'}
        </p>
      </div>
    </div>
  );
}

interface ToggleOptionProps {
  label: string;
  description: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}

export function ToggleOption({ label, description, checked, onChange, disabled }: ToggleOptionProps) {
  const toggleId = useId();

  return (
    <div className="flex items-start gap-3">
      <div className="pt-0.5">
        <button
          type="button"
          role="switch"
          aria-checked={checked}
          aria-labelledby={label ? `${toggleId}-label` : undefined}
          aria-describedby={description ? `${toggleId}-desc` : undefined}
          disabled={disabled}
          onClick={() => { if (!disabled) onChange(!checked); }}
          className={cn(
            disabled ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer',
            'w-10 h-6 rounded-full transition-colors relative focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-cyan focus-visible:ring-offset-2 focus-visible:ring-offset-bg-surface',
            checked ? 'bg-accent-cyan' : 'bg-overlay/15'
          )}
        >
          <div
            className={cn(
              'absolute top-1 w-4 h-4 rounded-full bg-white transition-transform',
              checked ? 'translate-x-5' : 'translate-x-1'
            )}
          />
        </button>
      </div>
      <div className={disabled ? undefined : 'cursor-pointer'} onClick={() => { if (!disabled) onChange(!checked); }}>
        {label && <span id={`${toggleId}-label`} className="text-text-primary text-sm font-medium">{label}</span>}
        {description && <p id={`${toggleId}-desc`} className="text-text-muted text-xs">{description}</p>}
      </div>
    </div>
  );
}

function DetectionRuleDisplay({ rule }: { rule: DetectionRule }) {
  if (rule.type === 'registry') {
    const r = rule as DetectionRule & { keyPath?: string; valueName?: string; detectionValue?: string; operator?: string };
    return (
      <div className="space-y-1 text-xs">
        {r.keyPath && (
          <div className="flex gap-2">
            <span className="text-text-muted font-medium min-w-[4rem]">Path</span>
            <span className="text-text-primary font-mono break-all">{r.keyPath}</span>
          </div>
        )}
        {r.valueName && (
          <div className="flex gap-2">
            <span className="text-text-muted font-medium min-w-[4rem]">Value</span>
            <span className="text-text-primary font-mono">{r.valueName}</span>
          </div>
        )}
        {r.operator && (
          <div className="flex gap-2">
            <span className="text-text-muted font-medium min-w-[4rem]">Operator</span>
            <span className="text-text-primary">{r.operator}</span>
          </div>
        )}
        {r.detectionValue && (
          <div className="flex gap-2">
            <span className="text-text-muted font-medium min-w-[4rem]">Expected</span>
            <span className="text-text-primary font-mono">{r.detectionValue}</span>
          </div>
        )}
      </div>
    );
  }

  if (rule.type === 'file') {
    const f = rule as DetectionRule & { path?: string; fileOrFolderName?: string; detectionValue?: string; operator?: string };
    return (
      <div className="space-y-1 text-xs">
        {f.path && (
          <div className="flex gap-2">
            <span className="text-text-muted font-medium min-w-[4rem]">Path</span>
            <span className="text-text-primary font-mono break-all">{f.path}</span>
          </div>
        )}
        {f.fileOrFolderName && (
          <div className="flex gap-2">
            <span className="text-text-muted font-medium min-w-[4rem]">File</span>
            <span className="text-text-primary font-mono">{f.fileOrFolderName}</span>
          </div>
        )}
        {f.operator && f.detectionValue && (
          <div className="flex gap-2">
            <span className="text-text-muted font-medium min-w-[4rem]">Version</span>
            <span className="text-text-primary">{f.operator} {f.detectionValue}</span>
          </div>
        )}
      </div>
    );
  }

  if (rule.type === 'msi') {
    const m = rule as DetectionRule & { productCode?: string; productVersionOperator?: string; productVersion?: string };
    return (
      <div className="space-y-1 text-xs">
        {m.productCode && (
          <div className="flex gap-2">
            <span className="text-text-muted font-medium min-w-[5.5rem]">Product Code</span>
            <span className="text-text-primary font-mono break-all">{m.productCode}</span>
          </div>
        )}
        {m.productVersionOperator && m.productVersion && (
          <div className="flex gap-2">
            <span className="text-text-muted font-medium min-w-[5.5rem]">Version</span>
            <span className="text-text-primary">{m.productVersionOperator} {m.productVersion}</span>
          </div>
        )}
      </div>
    );
  }

  // Fallback for unknown types
  return (
    <pre className="text-text-muted text-xs font-mono whitespace-pre-wrap break-all">
      {JSON.stringify(rule, null, 2)}
    </pre>
  );
}
