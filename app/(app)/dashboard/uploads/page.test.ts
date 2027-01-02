import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import UploadsPage from './page';

const fixture = vi.hoisted(() => ({ calls: 0, patch: {} as Record<string, unknown>, status: 'awaiting_qa', userId: 'fixture-owner', tenantId: 'fixture-tenant' }));
vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  return { ...actual, useState(initial: unknown) {
    const call = fixture.calls++;
    if (call === 0) return [[{ id: 'fixture-job', user_id: fixture.userId, status: fixture.status, display_name: 'Example app', publisher: 'Example', winget_id: 'Example.App', version: '1', architecture: 'x64', installer_type: 'exe', progress_percent: 0, created_at: '2020-01-01T00:00:00.000Z', qa_requested_at: '2020-01-01T00:00:00.123456+00:00', updated_at: '2020-01-01T00:00:00Z', ...fixture.patch }], vi.fn()];
    if (call === 1) return [false, vi.fn()];
    if (call === 10) return [JSON.stringify(['mine', false, null, 'fixture-owner', 'fixture-tenant']), vi.fn()];
    return actual.useState(initial);
  } };
});
vi.mock('@/hooks/useMicrosoftAuth', () => ({ useMicrosoftAuth: () => ({ user: { id: 'fixture-owner', tenantId: 'fixture-tenant' }, getAccessToken: vi.fn() }) }));
vi.mock('@/hooks/useMspOptional', () => ({ useMspOptional: () => ({ isMspUser: false, selectedTenantId: null }) }));
vi.mock('next/navigation', () => ({ useSearchParams: () => ({ get: () => null }), useRouter: () => ({ push: vi.fn() }) }));
vi.mock('gt-next', () => ({ T: ({ children }: { children: ReactNode }) => children, Var: ({ children }: { children: ReactNode }) => children, useGT: () => (text: string) => text, useLocale: () => 'en' }));
beforeEach(() => { fixture.patch = {}; fixture.calls = 0; fixture.status = 'awaiting_qa'; fixture.userId = 'fixture-owner'; });
it('shows the real held job card options while retaining installation progress', () => {
  const html = renderToStaticMarkup(createElement(UploadsPage));
  expect(html).toContain('Installation validation was requested at least 72 hours ago.');
  expect(html).toContain('Custom installer help');
  expect(html).toContain('Support ID:');
  expect(html).toContain('Installation check');
});
it('removes the panel from the real card on terminal status or another owner', () => {
  fixture.status = 'deployed';
  expect(renderToStaticMarkup(createElement(UploadsPage))).not.toContain('Review your options');
  fixture.calls = 0; fixture.status = 'awaiting_qa'; fixture.userId = 'fixture-other';
  expect(renderToStaticMarkup(createElement(UploadsPage))).not.toContain('Review your options');
});
it.each([
  { error_code: 'WORKFLOW_DISPATCH_UNCONFIRMED' },
  { error_code: 'WORKFLOW_UPLOAD_CALLBACK_TIMEOUT' },
  { upload_started_at: '2026-11-10T10:00:00Z' },
  { error_details: { workflow_dispatch_unconfirmed_at: '2026-11-10T10:00:00Z' } },
])('hides split retries when the result is uncertain %j', evidence => {
  fixture.status = 'failed';
  fixture.patch = { package_config: { separateUpdateOnlyApp: true }, ...evidence };
  const html = renderToStaticMarkup(createElement(UploadsPage));
  expect(html).toContain('Check Intune before deploying it again.');
  expect(html).not.toContain('Retry safely');
});

it('allows retrying a refused split create without an upload checkpoint', () => {
  fixture.status = 'failed';
  fixture.patch = { package_config: { updateOnlyCompanion: true }, upload_started_at: null, packager_id: 'worker' };
  expect(renderToStaticMarkup(createElement(UploadsPage))).toContain('Retry safely');
});

it('directs a deployment with an unavailable installation result to the catalog', () => {
  fixture.status = 'failed';
  const message = 'We could not confirm the installation test for this version, so we ended this deployment and nothing was deployed. Version 2.0 passed validation. Choose the newest version in the app catalog and deploy again.';
  fixture.patch = { error_code: 'QA_RESULT_UNAVAILABLE', error_stage: 'validation', error_category: 'installer',
    error_message: message, qa_status: { category: 'unavailable', reasonCode: 'QA_RESULT_UNAVAILABLE', message, nextEventAt: null } };
  const html = renderToStaticMarkup(createElement(UploadsPage));
  expect(html).toContain(message);
  expect(html).toContain('href="/dashboard/apps?search=Example.App"');
  expect(html).toContain('Choose a newer version');
  expect(html).not.toContain('Retry safely');
  expect(html).not.toContain('unsupported installer format');
});

it('keeps the validation error and replaces retry only with a newer passed version', () => {
  fixture.status = 'qa_failed';
  fixture.patch = { version: '2.7.0', error_message: 'Installation test failed.' };
  const original = renderToStaticMarkup(createElement(UploadsPage));
  expect(original).toContain('Retry safely');
  expect(original).not.toContain('Choose a newer version');
  fixture.calls = 0;
  fixture.patch.newer_passed_version = '2.7.2';
  const html = renderToStaticMarkup(createElement(UploadsPage));
  expect(html).toContain('Installation test failed.');
  expect(html).toContain('Version 2.7.2 passed validation and can be deployed.');
  expect(html).toContain('href="/dashboard/apps?search=Example.App"');
  expect(html).toContain('Choose a newer version');
  expect(html).not.toContain('Retry safely');
});
