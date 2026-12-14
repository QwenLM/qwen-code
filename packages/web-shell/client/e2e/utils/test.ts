import { test as base, type TestInfo } from '@playwright/test';
import { installBootRetry } from './bootRetry';

export * from '@playwright/test';

export const test = base.extend({
  page: async ({ page }, runTest) => {
    await installBootRetry(page);
    await runTest(page);
  },
});

/**
 * True for the Playwright project that models iOS WebKit, where the native
 * Form Input Accessory Bar owns keyboard dismissal and the composer omits its
 * own Hide keyboard key. Every mobile spec branches on this single predicate
 * so a new iOS-modelling project cannot silently take the Android branch.
 */
export function isIosMobileProject(info: TestInfo): boolean {
  return info.project.name === 'mobile-webkit';
}
