import { describe, expect, it, vi } from 'vitest';
import { buildStoredJobWorkflowInputs, resolveStoredJobInstallCommand } from './stored-job-workflow-inputs';
import { extractSilentSwitches, isExplicitInstallCommandOverride } from '@/lib/msp/silent-switches';
import type { Win32CartItem } from '@/types/upload';
vi.mock('@/lib/db', () => ({ getDatabase: () => ({ jobs: { getById: vi.fn().mockResolvedValue(null) } }) }));

const target = '11111111-1111-4111-8111-111111111111';
const options = { callbackUrl: 'https://example.test/callback', qaOverride: false, sanitizeAssignments: true };
const item = { appSource: 'win32', wingetId: 'Contoso.App', sourceType: 'winget', installerType: 'exe', updateMode: 'sameApp', targetIntuneAppId: target,
  categories: [{ id: 'category', displayName: 'Category' }], espProfiles: [], relationships: [], forceCreate: true, assignments: [{ target: 'allDevices', intent: 'required' }],
  assignmentMigration: { carryOverAssignments: true, removeAssignmentsFromPreviousApp: true } } as unknown as Win32CartItem;
const job = (config: Win32CartItem) => ({ id: 'fixture-job', tenant_id: 'fixture-tenant', winget_id: 'Contoso.App', version: '2', package_config: config,
  is_auto_update: true }) as unknown as Parameters<typeof buildStoredJobWorkflowInputs>[0];

describe('same app stored dispatch binding', () => {
  it('requires a managed gate for a companion carrying over assignments even with no explicit targets', async () => {
    const config = { ...item, updateMode: undefined, targetIntuneAppId: undefined, updateOnlyCompanion: true,
      sourceIntuneAppId: target, displayName: 'Contoso', assignments: [], requirementRules: [] };
    expect(() => buildStoredJobWorkflowInputs(job(config), config, options)).toThrow(/installation check/);
    const { buildCartItemRequirementRules } = await import('@/lib/requirement-rules');
    const valid = { ...config, requirementRules: buildCartItemRequirementRules('Contoso', 'exe', undefined,
      [{ type: 'allDevices', intent: 'updateOnly' }], '2.0') };
    expect(buildStoredJobWorkflowInputs(job(valid), valid, options)).toMatchObject({ updateOnly: true, carryOverAssignments: true });
  });
  it('does not send a same app request to a workflow that still creates new apps', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      const { triggerPackagingWorkflow } = await import('@/lib/github-actions');
      await expect(triggerPackagingWorkflow({ ...item, forceCreate: false, jobId: 'fixture-job', tenantId: 'fixture-tenant', callbackUrl: options.callbackUrl } as unknown as Parameters<typeof triggerPackagingWorkflow>[0], {
        token: 'fixture-token', owner: 'fixture', repo: 'fixture', workflowsRepo: 'fixture-workflows',
      })).rejects.toThrow(/same app.*stored.*binding/i);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });
  it('keeps the persisted target and prevents creation or assignment mutation on retry', () => {
    expect(buildStoredJobWorkflowInputs(job(item), item, options)).toMatchObject({ updateMode: 'sameApp', targetIntuneAppId: target,
      forceCreate: false, carryOverAssignments: false, removeAssignmentsFromPreviousApp: false, autoSupersede: false,
      sourceIntuneAppId: undefined, assignments: undefined, categories: undefined, espProfiles: undefined, relationships: undefined });
  });
  it.each([undefined, '', 'not-an-app-id'])('rejects a stored same app job without a valid binding: %s', targetIntuneAppId => {
    const config = { ...item, targetIntuneAppId } as Win32CartItem;
    expect(() => buildStoredJobWorkflowInputs(job(config), config, options)).toThrow(/target/i);
  });
  it('refuses a supplied item that changes the stored target', () => {
    const supplied = { ...item, targetIntuneAppId: '22222222-2222-4222-8222-222222222222' };
    expect(() => buildStoredJobWorkflowInputs(job(item), supplied, options)).toThrow(/binding/i);
  });
  it('preserves create new defaults for existing queued jobs', () => {
    const config = { ...item, updateMode: undefined, targetIntuneAppId: undefined };
    expect(buildStoredJobWorkflowInputs(job(config), config, options)).toMatchObject({ forceCreate: true });
    expect(buildStoredJobWorkflowInputs(job(config), config, options).updateMode).toBeUndefined();
  });

  it('keeps the same copy inputs on retry and QA resume', () => {
    const config = { ...item, updateMode: undefined, targetIntuneAppId: undefined, sourceIntuneAppId: target, assignments: [] };
    const marked = { ...config, assignmentsSource: 'carryOver' };
    for (const sanitizeAssignments of [false, true]) {
      const inputs = { ...options, sanitizeAssignments };
      const result = buildStoredJobWorkflowInputs(job(marked), marked, inputs);
      expect(result).toEqual(buildStoredJobWorkflowInputs(job(config), config, inputs));
      expect(result).toMatchObject({ assignments: '[]', carryOverAssignments: true, sourceIntuneAppId: target });
    }
  });

  it('carries the saved name and source ID into a retried automatic update', () => {
    const config = {
      ...item, updateMode: undefined, targetIntuneAppId: undefined, sourceIntuneAppId: target,
      displayName: 'Catalog App', intuneDisplayName: 'Update Only - Catalog App',
    };
    expect(buildStoredJobWorkflowInputs(job(config), config, options)).toMatchObject({
      displayName: 'Catalog App',
      intuneDisplayName: 'Update Only - Catalog App',
      sourceIntuneAppId: target,
    });
  });
});

describe('stored job install command override', () => {
  const override = '"setup.exe" OMAHA=1';
  const exeItem = (extra: Record<string, unknown> = {}) => ({
    appSource: 'win32', wingetId: 'Contoso.App', sourceType: 'winget', installerType: 'exe',
    psadtConfig: { installCommand: override }, ...extra,
  }) as unknown as Win32CartItem;
  const autoJob = (config: Win32CartItem, installCommand = '"setup.exe" /manifest') => ({
    id: 'fixture-job', tenant_id: 'fixture-tenant', winget_id: 'Contoso.App', version: '2', is_auto_update: true,
    installer_type: 'exe', install_command: installCommand, package_config: config,
  }) as unknown as Parameters<typeof buildStoredJobWorkflowInputs>[0];

  it('keeps a property only override from an auto update job stored in psadtConfig', () => {
    const config = exeItem();
    expect(buildStoredJobWorkflowInputs(autoJob(config), config, options).silentSwitches).toBe('OMAHA=1');
  });

  it('does not treat a manifest property tail as an override', () => {
    const config = exeItem({ psadtConfig: undefined });
    expect(buildStoredJobWorkflowInputs(autoJob(config, '"setup.exe" OMAHA=1'), config, options).silentSwitches).toBe('');
  });

  it('derives custom cart switches from item.installCommand like /api/package', () => {
    const cartCommand = '"setup.exe" /VERYSILENT /NORESTART';
    const config = exeItem({ sourceType: 'custom', installCommand: cartCommand });
    const expected = extractSilentSwitches(cartCommand, 'exe', undefined, {
      explicitOverride: isExplicitInstallCommandOverride(cartCommand, config.psadtConfig),
    });
    const actual = buildStoredJobWorkflowInputs(autoJob(config, '"setup.exe" /stored'), config, options).silentSwitches;
    expect(actual).toBe(expected);
    expect(actual).not.toBe('OMAHA=1');
  });

  it('returns item.installCommand exactly as /api/package uses it', () => {
    const config = exeItem({ psadtConfig: undefined, installCommand: '  "setup.exe" /VERYSILENT  ' });
    expect(resolveStoredJobInstallCommand(autoJob(config), config))
      .toEqual({ command: '  "setup.exe" /VERYSILENT  ', explicitOverride: false });
  });

  it('gives a held custom job with an empty item command the same switches as initial dispatch', () => {
    const config = exeItem({ sourceType: 'custom', installerType: 'msi', installCommand: '  ' });
    const held = { ...autoJob(config, ''), is_auto_update: false } as ReturnType<typeof autoJob>;
    const initial = extractSilentSwitches('  ', 'msi', undefined, {
      explicitOverride: isExplicitInstallCommandOverride('  ', config.psadtConfig),
    });
    expect(initial).toBe('/qn /norestart');
    expect(buildStoredJobWorkflowInputs(held, config, options).silentSwitches).toBe(initial);
  });

  it('agrees with /api/package for a leading whitespace command', () => {
    const cartCommand = '   "setup.exe" /VERYSILENT /NORESTART';
    const config = exeItem({ sourceType: 'custom', psadtConfig: undefined, installCommand: cartCommand });
    const held = { ...autoJob(config, ''), is_auto_update: false } as ReturnType<typeof autoJob>;
    const initial = extractSilentSwitches(cartCommand, 'exe', undefined, {
      explicitOverride: isExplicitInstallCommandOverride(cartCommand, config.psadtConfig),
    });
    expect(initial).toBe('/VERYSILENT /NORESTART');
    expect(buildStoredJobWorkflowInputs(held, config, options).silentSwitches).toBe(initial);
  });

  it('keeps an explicit OMAHA=1 override that has surrounding whitespace', () => {
    const config = exeItem({ psadtConfig: { installCommand: '  "setup.exe" OMAHA=1  ' } });
    expect(buildStoredJobWorkflowInputs(autoJob(config), config, options).silentSwitches).toBe('OMAHA=1');
  });

  it('never marks a curated command as an override', () => {
    const config = exeItem({ sourceType: 'curated' });
    expect(buildStoredJobWorkflowInputs(autoJob(config, '"setup.exe" OMAHA=1'), config, options).silentSwitches).toBe('');
  });
});
