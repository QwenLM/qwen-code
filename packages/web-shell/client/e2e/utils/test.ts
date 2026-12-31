import { test as base } from '@playwright/test';
import { installBootRetry } from './bootRetry';

export * from '@playwright/test';

export const test = base.extend({
  page: async ({ page }, runTest) => {
    await installBootRetry(page);
    await runTest(page);
  },
});
