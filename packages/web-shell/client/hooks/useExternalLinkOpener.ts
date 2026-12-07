import { useCallback } from 'react';
import type { MouseEvent } from 'react';
import { useI18n } from '../i18n';
import { requestToast } from '../components/ToastHost';
import { useWebShellPortalRoot } from '../portalRoot';
import { extractErrorDetail } from '../utils/errorDetail';
import {
  isDesktopShell,
  isExternalOpenUrl,
  openExternalUrl,
} from '../utils/externalOpen';

/**
 * Opens external links through the shell's explicit desktop opener.
 *
 * The desktop webview's implicit `target="_blank"` handling can silently
 * drop new-window requests, so anchored external URLs should be routed
 * through this handler in the packaged shell; failures surface as error
 * toasts. Returns false when the caller should use its browser behavior.
 */
export function useExternalLinkOpener() {
  const { t } = useI18n();
  // Scope the failure toast to this shell: an unscoped dispatch is dropped
  // when a host page mounts several shells and nothing holds focus.
  const toastScope = useWebShellPortalRoot();
  return useCallback(
    (
      event: MouseEvent<HTMLAnchorElement> | undefined,
      url: string | undefined,
      /**
       * Runs only after the desktop opener actually opened the URL, so a
       * caller can tie a side effect (e.g. acknowledging an attention badge)
       * to a successful open rather than to the click.
       */
      options?: { onOpened?: () => void },
    ) => {
      if (!url || !isExternalOpenUrl(url) || !isDesktopShell()) return false;
      event?.preventDefault();
      openExternalUrl(url)
        .then(() => options?.onOpened?.())
        .catch((error: unknown) => {
          requestToast(
            'error',
            t('common.openFailed', { message: extractErrorDetail(error) }),
            toastScope,
          );
        });
      return true;
    },
    [t, toastScope],
  );
}
