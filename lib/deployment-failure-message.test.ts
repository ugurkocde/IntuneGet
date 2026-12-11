import { describe, expect, it } from 'vitest';
import { describeDeploymentFailure } from './deployment-failure-message';
import { STORE_TOKEN_FAILURE_MESSAGE } from './store-deploy-recovery';

describe('describeDeploymentFailure', () => {
  it('keeps the fixed admin consent guidance for a Store token failure', () => {
    const items = [{ id: 'store-1', wingetId: '9NZVDKPMR9RD', displayName: 'Store App' }];
    const text = describeDeploymentFailure({ errors: [{ wingetId: '9NZVDKPMR9RD', itemId: 'store-1', error: STORE_TOKEN_FAILURE_MESSAGE }] }, items);
    expect(text).toBe(`Store App: ${STORE_TOKEN_FAILURE_MESSAGE}`);
    expect(text).toContain('admin consent');
  });

  it('names the app by cart item id when two items share a winget id', () => {
    const items = [
      { id: 'a', wingetId: 'Same.Id', displayName: 'First' },
      { id: 'b', wingetId: 'Same.Id', displayName: 'Second' },
    ];
    const text = describeDeploymentFailure({ errors: [{ wingetId: 'Same.Id', itemId: 'b', error: 'Packaging pipeline not configured' }] }, items);
    expect(text).toBe('Second: Packaging pipeline not configured');
  });

  it('still hides unknown upstream text', () => {
    const items = [{ id: 'a', wingetId: 'Same.Id', displayName: 'First' }];
    expect(describeDeploymentFailure({ errors: [{ wingetId: 'Same.Id', itemId: 'a', error: 'Bearer secret' }] }, items))
      .toBe('First: Could not be started');
  });
});
