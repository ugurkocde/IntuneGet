import { describe, expect, it } from 'vitest';
import {
  X64_ONLY_ARCHITECTURE_MESSAGE,
  X64_ONLY_BOOLEAN_MESSAGE,
  isX64Architecture,
  parseX64OnlyFromRecord,
  validateDeploymentConfigX64Only,
  validateX64Only,
} from './x64-only';

describe('x64Only helpers (#2164)', () => {
  it('matches only x64, ignoring case', () => {
    expect(isX64Architecture('x64')).toBe(true);
    expect(isX64Architecture('X64')).toBe(true);
    for (const value of ['x86', 'arm64', '', undefined, null, 64]) expect(isX64Architecture(value)).toBe(false);
  });

  it('validates the value and the architecture', () => {
    expect(validateX64Only(undefined, 'arm64')).toBeNull();
    expect(validateX64Only(false, 'arm64')).toBeNull();
    expect(validateX64Only(true, 'x64')).toBeNull();
    expect(validateX64Only('true', 'x64')).toBe(X64_ONLY_BOOLEAN_MESSAGE);
    expect(validateX64Only(null, 'x64')).toBe(X64_ONLY_BOOLEAN_MESSAGE);
    expect(validateX64Only(true, 'x86')).toBe(X64_ONLY_ARCHITECTURE_MESSAGE);
    expect(validateX64Only(true, 'x64', false)).toBe(X64_ONLY_ARCHITECTURE_MESSAGE);
  });

  it('validates an update policy deployment_config', () => {
    expect(validateDeploymentConfigX64Only(undefined)).toBeNull();
    expect(validateDeploymentConfigX64Only({ architecture: 'x64', x64Only: true })).toBeNull();
    expect(validateDeploymentConfigX64Only({ architecture: 'x64', x64Only: 1 })).toBe(`deployment_config.${X64_ONLY_BOOLEAN_MESSAGE}`);
    expect(validateDeploymentConfigX64Only({ architecture: 'arm64', x64Only: true })).toBe(`deployment_config.${X64_ONLY_ARCHITECTURE_MESSAGE}`);
  });

  it('opts in only for an explicit true on an x64 record', () => {
    expect(parseX64OnlyFromRecord({ x64Only: true, architecture: 'x64' })).toBe(true);
    expect(parseX64OnlyFromRecord({ x64Only: true }, 'x64')).toBe(true);
    expect(parseX64OnlyFromRecord({ x64Only: true }, 'arm64')).toBeUndefined();
    expect(parseX64OnlyFromRecord({ x64Only: 'true', architecture: 'x64' })).toBeUndefined();
    expect(parseX64OnlyFromRecord(null)).toBeUndefined();
    expect(parseX64OnlyFromRecord([])).toBeUndefined();
  });
});
