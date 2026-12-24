import { describe, expect, it } from 'vitest';
import { presetIntentForGroup } from '@/lib/assignment-group-patterns';

const patterns = { required: '-Req', available: '-Avl', uninstall: '-Uni', updateOnly: '-Upd' };

describe('presetIntentForGroup', () => {
  it.each([
    ['Req', 'required'],
    ['Avl', 'available'],
    ['Uni', 'uninstall'],
    ['Upd', 'updateOnly'],
  ])('matches the %s suffix', (suffix, intent) => {
    expect(presetIntentForGroup(`Grp-Win-App-7Zip-${suffix}`, patterns)).toBe(intent);
  });

  it('matches anywhere in the group name regardless of case', () => {
    expect(presetIntentForGroup('grp-win-app-7zip-rEQ-Test', patterns)).toBe('required');
  });

  it('returns null when two intents match', () => {
    expect(presetIntentForGroup('Grp-Win-App-7Zip-Req-Avl', patterns)).toBeNull();
  });

  it('returns null without patterns or matching text', () => {
    expect(presetIntentForGroup('Grp-Win-App-7Zip-Req', null)).toBeNull();
    expect(presetIntentForGroup('Grp-Win-App-7Zip-Req', {})).toBeNull();
    expect(presetIntentForGroup('Grp-Win-App-7Zip', { ...patterns, required: ' ' })).toBeNull();
  });

  it('treats pattern characters literally', () => {
    expect(presetIntentForGroup('Grp-Win-App-7Zip', { required: '.*' })).toBeNull();
    expect(presetIntentForGroup('Grp-Win-App-7Zip.*', { required: '.*' })).toBe('required');
  });
});
