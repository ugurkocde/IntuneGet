import { describe, expect, it } from 'vitest';
import {
  canonicalStoreId, isStoreDeployErrorCode, STORE_DEPLOY_ERROR_CODES, STORE_ID_MISMATCH_MESSAGE,
  STORE_REPEAT_BLOCKED_MESSAGE, storeDeployErrorCategory, storeDeployUserMessage, storeFailureAllowsRetry,
  storeJobBlocksRepeat, storeStaleJobFailureFields,
} from './store-deploy-recovery';
import { StoreDeployError, storeDeployFailureFields } from './store-app-deploy';

describe('Store deploy failure recovery (#2237)', () => {
  it('records a category with every Store error code', () => {
    expect(storeDeployErrorCategory('STORE_APP_ASSIGN_FAILED')).toBe('intune_api');
    expect(storeDeployErrorCategory('STORE_APP_CREATE_FAILED')).toBe('intune_api');
    expect(storeDeployErrorCategory('STORE_APP_DEADLINE_EXCEEDED')).toBe('intune_api');
    expect(storeDeployErrorCategory('STORE_DEPLOY_FAILED')).toBe('system');
  });

  it('writes code, category and a fixed message for a failed Store job', () => {
    expect(storeDeployFailureFields(new StoreDeployError('STORE_APP_NOT_PUBLISHED', 'not yet'))).toEqual({
      error_code: 'STORE_APP_NOT_PUBLISHED', error_category: 'intune_api', error_message: storeDeployUserMessage('STORE_APP_NOT_PUBLISHED'),
    });
    expect(storeDeployFailureFields(new Error('boom'))).toEqual({
      error_code: 'STORE_DEPLOY_FAILED', error_category: 'system', error_message: storeDeployUserMessage('STORE_DEPLOY_FAILED'),
    });
    expect(storeDeployFailureFields('x')).toMatchObject({ error_code: 'STORE_DEPLOY_FAILED', error_message: storeDeployUserMessage('STORE_DEPLOY_FAILED') });
  });

  it('has a fixed customer message per code without dashes or upstream detail', () => {
    for (const code of STORE_DEPLOY_ERROR_CODES) {
      const message = storeDeployUserMessage(code);
      expect(message.length).toBeGreaterThan(20);
      expect(message).not.toMatch(new RegExp('[\\u2013\\u2014]'));
      expect(message).toContain('Intune');
    }
    expect(storeDeployUserMessage('STORE_APP_CREATE_FAILED')).not.toBe(storeDeployUserMessage('STORE_APP_ASSIGN_FAILED'));
  });

  it('records a permission category only for a confirmed Graph 401 or 403', () => {
    expect(storeDeployFailureFields(new StoreDeployError('STORE_APP_CREATE_FAILED', 'denied', 403)))
      .toMatchObject({ error_code: 'STORE_APP_CREATE_FAILED', error_category: 'permission' });
    expect(storeDeployFailureFields(new StoreDeployError('STORE_APP_ASSIGN_FAILED', 'expired', 401)))
      .toMatchObject({ error_code: 'STORE_APP_ASSIGN_FAILED', error_category: 'permission' });
    expect(storeDeployFailureFields(new StoreDeployError('STORE_APP_CATEGORY_FAILED', 'boom', 500)))
      .toMatchObject({ error_category: 'intune_api' });
    expect(storeDeployFailureFields(new StoreDeployError('STORE_APP_CREATE_FAILED', 'no response')))
      .toMatchObject({ error_category: 'intune_api' });
    // A 403 text inside a message is not a confirmed status.
    expect(storeDeployFailureFields(new Error('Forbidden 403'))).toMatchObject({ error_category: 'system' });
  });

  it('offers no create-again retry when the Store app may already exist in Intune', () => {
    for (const code of ['STORE_APP_CREATE_FAILED', 'STORE_APP_NOT_PUBLISHED', 'STORE_APP_ASSIGN_FAILED',
      'STORE_APP_CATEGORY_FAILED', 'STORE_APP_DEADLINE_EXCEEDED', 'STORE_DEPLOY_FAILED']) {
      expect(storeFailureAllowsRetry(code)).toBe(false);
    }
    expect(storeFailureAllowsRetry('WORKFLOW_DISPATCH_FAILED')).toBe(true);
    expect(storeFailureAllowsRetry('WORKFLOW_DISPATCH_FAILED', 'win32')).toBe(true);
    // Older Store failures and stale-job cleanup leave no code; the app source still blocks a create-again retry.
    expect(storeFailureAllowsRetry(null, 'store')).toBe(false);
    expect(storeFailureAllowsRetry(undefined, 'store')).toBe(false);
    expect(isStoreDeployErrorCode('STORE_APP_ASSIGN_FAILED')).toBe(true);
    expect(isStoreDeployErrorCode('WORKFLOW_DISPATCH_FAILED')).toBe(false);
    expect(isStoreDeployErrorCode(null)).toBe(false);
    expect(storeFailureAllowsRetry(null)).toBe(true);
    expect(storeFailureAllowsRetry(undefined)).toBe(true);
  });
});

describe('Store repeat guard classification (#2245)', () => {
  it.each([
    [{ status: 'uploading' }, true],
    [{ status: 'failed', error_code: 'STORE_APP_ASSIGN_FAILED', error_category: 'intune_api' }, true],
    // A 403 on the assign call happens after the app was created, so the permission category does not release it.
    [{ status: 'failed', error_code: 'STORE_APP_ASSIGN_FAILED', error_category: 'permission' }, true],
    [{ status: 'failed', error_code: 'STORE_APP_NOT_PUBLISHED', error_category: 'intune_api' }, true],
    [{ status: 'failed', error_code: 'STORE_APP_CATEGORY_FAILED', error_category: 'intune_api' }, true],
    [{ status: 'failed', error_code: 'STORE_APP_DEADLINE_EXCEEDED', error_category: 'intune_api' }, true],
    [{ status: 'failed', error_code: 'STORE_DEPLOY_FAILED', error_category: 'system' }, true],
    // Stale healing and the cleanup cron write this code when a Store request ended without a result.
    [{ status: 'failed', error_code: 'STORE_DEPLOY_OUTCOME_UNKNOWN', error_category: 'intune_api' }, true],
    [{ status: 'failed', error_code: 'STORE_APP_CREATE_FAILED', error_category: 'intune_api' }, true],
    [{ status: 'failed', error_code: 'STORE_APP_CREATE_FAILED', error_category: null }, true],
    // Graph rejected the create call with 401 or 403: nothing was written.
    [{ status: 'failed', error_code: 'STORE_APP_CREATE_FAILED', error_category: 'permission' }, false],
    [{ status: 'deployed' }, false],
    [{ status: 'failed', error_code: 'WORKFLOW_DISPATCH_FAILED' }, false],
    [{ status: 'failed', error_code: null }, false],
  ])('classifies %j as blocking=%s', (job, blocks) => {
    expect(storeJobBlocksRepeat(job)).toBe(blocks);
  });

  it('stops blocking a job once it is older than the 24 hour window', () => {
    const now = Date.parse('2026-12-11T12:00:00Z');
    const job = { status: 'failed', error_code: 'STORE_DEPLOY_OUTCOME_UNKNOWN', error_category: 'intune_api' };
    expect(storeJobBlocksRepeat({ ...job, created_at: '2026-12-10T13:00:00Z' }, now)).toBe(true);
    expect(storeJobBlocksRepeat({ ...job, created_at: '2026-12-10T11:00:00Z' }, now)).toBe(false);
    expect(storeJobBlocksRepeat({ status: 'uploading', created_at: '2026-12-09T00:00:00Z' }, now)).toBe(false);
  });

  it('writes a blocking code only for a Store job that has no terminal code', () => {
    const fields = storeStaleJobFailureFields({ app_source: 'store', error_code: null });
    expect(fields).toMatchObject({ error_code: 'STORE_DEPLOY_OUTCOME_UNKNOWN', error_category: 'intune_api' });
    expect(fields.error_category).not.toBe('permission');
    expect(storeJobBlocksRepeat({ status: 'failed', ...fields })).toBe(true);
    expect(isStoreDeployErrorCode(fields.error_code)).toBe(true);
    expect(storeStaleJobFailureFields({ app_source: 'store', error_code: 'STORE_APP_ASSIGN_FAILED' })).toEqual({});
    expect(storeStaleJobFailureFields({ app_source: 'win32', error_code: null })).toEqual({});
    expect(storeStaleJobFailureFields({ error_code: null })).toEqual({});
  });

  it('derives one Store id only when wingetId and packageIdentifier agree after normalization', () => {
    expect(canonicalStoreId('9NZVDKPMR9RD', '9NZVDKPMR9RD')).toBe('9NZVDKPMR9RD');
    expect(canonicalStoreId(' 9nzvdkpmr9rd ', '9NZVDKPMR9RD')).toBe('9NZVDKPMR9RD');
    expect(canonicalStoreId('9NZVDKPMR9RD', '9OTHERAPP000')).toBeNull();
    expect(canonicalStoreId('', '')).toBeNull();
    expect(canonicalStoreId('9NZVDKPMR9RD', undefined)).toBeNull();
    expect(canonicalStoreId(42, 42)).toBeNull();
    expect(STORE_ID_MISMATCH_MESSAGE).not.toMatch(new RegExp('[\\u2013\\u2014]'));
  });

  it('uses a fixed message without dashes or job detail', () => {
    expect(STORE_REPEAT_BLOCKED_MESSAGE).toContain('Intune');
    expect(STORE_REPEAT_BLOCKED_MESSAGE).not.toMatch(new RegExp('[\\u2013\\u2014]'));
  });
});
