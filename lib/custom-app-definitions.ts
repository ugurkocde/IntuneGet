import { isMsixPackageName } from './custom-msix';
import type { CustomAppInput } from './custom-app';

export type CustomAppDefinition = Omit<CustomAppInput, 'version' | 'installerUrl' | 'sha256'>;
export interface SavedCustomAppDefinition {
  id: string;
  user_id: string;
  tenant_id: string;
  definition: CustomAppDefinition;
  created_at: string;
  updated_at: string;
}

const fields = ['displayName', 'publisher', 'installerType', 'architecture', 'installScope', 'packageName', 'silentSwitches', 'uninstallCommand', 'description', 'iconUrl'] as const;
const optional = new Set<string>(['packageName', 'silentSwitches', 'uninstallCommand', 'description', 'iconUrl']);

/** Validate static metadata only. Version, installer URLs and hashes are never saved. */
export function parseCustomAppDefinition(value: unknown): CustomAppDefinition {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid definition');
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !fields.includes(key as typeof fields[number]))) throw new Error('Unknown definition field');
  const result: Record<string, string> = {};
  for (const key of fields) {
    if (input[key] === undefined && optional.has(key)) continue;
    if (typeof input[key] !== 'string') throw new Error('Invalid definition field');
    const text = input[key].trim();
    if ((!text && !optional.has(key)) || text.includes('\0') || !text.isWellFormed() || text.length > (key === 'description' ? 4000 : 2048)) throw new Error('Invalid definition field');
    result[key] = text;
  }
  if (!['exe', 'msix', 'msi', 'inno', 'nullsoft', 'burn'].includes(result.installerType) || !['x64', 'x86', 'arm64'].includes(result.architecture) || !['user', 'machine'].includes(result.installScope)) throw new Error('Invalid definition options');
  if (result.installerType === 'exe' && !result.silentSwitches) throw new Error('Silent switches are required');
  if (result.installerType === 'msix') {
    if (!isMsixPackageName(result.packageName)) throw new Error('Invalid MSIX package name or package family name');
    delete result.silentSwitches;
    delete result.uninstallCommand;
  } else if (result.packageName !== undefined) {
    throw new Error('Package name is only supported for MSIX');
  }
  if (result.iconUrl) {
    try { if (new URL(result.iconUrl).protocol !== 'https:') throw new Error(); }
    catch { throw new Error('Icon URL must use HTTPS'); }
  }
  return result as unknown as CustomAppDefinition;
}

/** Loading a saved definition always requires fresh version and installer evidence. */
export function customAppVersionInput(definition: CustomAppDefinition): CustomAppInput {
  return { ...parseCustomAppDefinition(definition), version: '', installerUrl: '', sha256: '' };
}
