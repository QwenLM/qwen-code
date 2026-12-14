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
 * True for a Playwright project emulating an iOS device, where the native
 * Form Input Accessory Bar owns keyboard dismissal and the composer omits its
 * own Hide keyboard key. Keys off the project's device user agent — the same
 * signal production's `isIosBrowser()` reads — so a renamed or additional
 * iOS-modelling project cannot silently take the Android branch, while a
 * desktop WebKit project still does.
 */
export function isIosMobileProject(info: TestInfo): boolean {
  const userAgent = info.project.use.userAgent ?? '';
  return /\b(?:iPhone|iPad|iPod)\b/i.test(userAgent);
}
