import { test as base, type TestInfo } from '@playwright/test';
import { isIosMobileDevice } from '../../utils/iosBrowser';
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
 * own Hide keyboard key. Delegates to production's `isIosBrowser()` through
 * `isIosMobileDevice` so a renamed or additional iOS-modelling project cannot
 * silently take the Android branch, while a touchless desktop WebKit project
 * still does.
 */
export function isIosMobileProject(info: TestInfo): boolean {
  return isIosMobileDevice(info.project.use);
}
