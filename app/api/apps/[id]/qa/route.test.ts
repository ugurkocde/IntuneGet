import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const { getQaResultMock, applyRateLimitMock } = vi.hoisted(() => ({
  getQaResultMock: vi.fn(),
  applyRateLimitMock: vi.fn(),
}));
vi.mock('@/lib/catalog', () => ({
  getCatalogSource: () => ({ getQaResult: getQaResultMock }),
}));
vi.mock('@/lib/rate-limit', () => ({
  applyRateLimit: applyRateLimitMock,
  getIpKey: () => 'ip:test',
  QA_DETAILS_RATE_LIMIT: { limit: 90, windowMs: 60_000 },
}));

import { GET } from './route';

const row = {
  winget_id: 'OpenJS.NodeJS',
  display_name: 'Node.js',
  publisher: 'OpenJS Foundation',
  tested_version: '26.7.0',
  architecture: 'x64',
  outcome: 'Passed',
  tested_at_utc: '2026-08-07T12:00:00Z',
  overall_duration_seconds: 20,
  installer_type: 'msi',
  install_command: 'msiexec /i node.msi /qn',
  uninstall_command: 'msiexec /x {PRODUCT} /qn',
  detection: { type: 'fileVersion', path: 'C:\\Program Files\\nodejs\\node.exe', minimumVersion: '26.7.0' },
  phase_results: {
    install: { exitCode: 0, durationSeconds: 1, timedOut: false },
    detectionAfterInstall: { exitCode: 0, durationSeconds: 1, timedOut: false },
    uninstall: { exitCode: 0, durationSeconds: 1, timedOut: false },
    detectionAfterUninstall: { exitCode: 1, durationSeconds: 1, timedOut: false },
  },
  changes: null,
  relevant_event_count: 0,
  environment: { executionContext: 'LocalSystem' },
  effective_configuration: {
    deployMode: 'Silent',
    vendorSilentArguments: '/qn /norestart',
    restartBehavior: 'Suppress',
    promptConfiguration: {
      closePrompt: false,
      deferral: false,
      progressDialog: false,
      customPromptCount: 0,
      restartPrompt: false,
      balloonTipCount: 0,
    },
    processCloseCount: 0,
    uiEvidenceExpected: false,
  },
};

describe('GET /api/apps/[id]/qa', () => {
  beforeEach(() => {
    getQaResultMock.mockReset();
    applyRateLimitMock.mockReset().mockResolvedValue(null);
  });

  it('reports an interrupted detection check without changing the failed outcome', async () => {
    const id = 'RaspberryPiFoundation.RaspberryPiImager';
    getQaResultMock.mockResolvedValue({
      ...row, winget_id: id, tested_version: '2.1.0', outcome: 'Failed', deployment_blocked: true,
      phase_results: { ...row.phase_results, detectionAfterInstall: { exitCode: -1, durationSeconds: 1, timedOut: true } },
      changes: { afterInstall: { fileSystemItems: { added: 20 } } },
    });
    const response = await GET(new NextRequest(`http://localhost/api/apps/${id}/qa`), {
      params: Promise.resolve({ id }),
    });
    expect(await response.json()).toMatchObject({
      outcome: 'Failed', deploymentBlocked: true,
      classification: { signal: 'detection_timed_out', bucket: 'environment', confidence: 'medium' },
    });
  });

  it('returns commands and compact evidence without private run provenance', async () => {
    getQaResultMock.mockResolvedValue(row);
    const response = await GET(new NextRequest('http://localhost/api/apps/OpenJS.NodeJS/qa'), {
      params: Promise.resolve({ id: 'OpenJS.NodeJS' }),
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.commands.install).toContain('/qn');
    expect(body.environment).toEqual({ executionContext: 'LocalSystem' });
    expect(body.effectiveConfiguration).toEqual(row.effective_configuration);
    expect(JSON.stringify(body)).not.toMatch(/runUrl|runId|runAttempt|testId|computerName|executedAs/);
    expect(JSON.stringify(body)).not.toMatch(/processName|promptMessage|brandingPath/);
    expect(body.classification).toBeNull();
    expect(applyRateLimitMock).toHaveBeenCalledWith(
      'qa-details:ip:test',
      { limit: 90, windowMs: 60_000 }
    );
  });

  it('loads the exact package profile selected in recent results', async () => {
    getQaResultMock.mockResolvedValue(row);
    const profile = 'a'.repeat(64);
    const response = await GET(
      new NextRequest(`http://localhost/api/apps/OpenJS.NodeJS/qa?profile=${profile}`),
      { params: Promise.resolve({ id: 'OpenJS.NodeJS' }) }
    );

    expect(response.status).toBe(200);
    expect(getQaResultMock).toHaveBeenCalledWith('OpenJS.NodeJS', 'A'.repeat(64));
  });

  it('returns 404 for an untested app', async () => {
    getQaResultMock.mockResolvedValue(null);
    const response = await GET(new NextRequest('http://localhost/api/apps/Mozilla.Firefox/qa'), {
      params: Promise.resolve({ id: 'Mozilla.Firefox' }),
    });
    expect(response.status).toBe(404);
  });

  it('returns 400 for malformed percent encoding', async () => {
    const response = await GET(new NextRequest('http://localhost/api/apps/%E0%A4%A/qa'), {
      params: Promise.resolve({ id: '%E0%A4%A' }),
    });
    expect(response.status).toBe(400);
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it('returns 400 for an invalid package profile without querying QA data', async () => {
    const response = await GET(
      new NextRequest('http://localhost/api/apps/OpenJS.NodeJS/qa?profile=not-a-hash'),
      { params: Promise.resolve({ id: 'OpenJS.NodeJS' }) }
    );
    expect(response.status).toBe(400);
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it('returns a retryable service response when the evidence store fails', async () => {
    getQaResultMock.mockRejectedValue(new Error('temporary database failure'));
    const response = await GET(new NextRequest('http://localhost/api/apps/OpenJS.NodeJS/qa'), {
      params: Promise.resolve({ id: 'OpenJS.NodeJS' }),
    });

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('2');
  });
});
