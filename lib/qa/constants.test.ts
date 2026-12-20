import { expect, it } from 'vitest';
import * as constants from './constants';

it('ranks customer auto-updates between idle demand and interactive customer demand', () => {
  expect(constants.QA_PRIORITY_AUTO_UPDATE_CUSTOMER).toBe(2050);
  expect(constants.QA_PRIORITY_DEMAND).toBeLessThan(constants.QA_PRIORITY_AUTO_UPDATE_CUSTOMER);
  expect(constants.QA_PRIORITY_AUTO_UPDATE_CUSTOMER).toBeLessThan(constants.QA_PRIORITY_CUSTOMER);
});
