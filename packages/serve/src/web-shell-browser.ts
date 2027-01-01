/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  openBrowserSecurely,
  shouldLaunchBrowser,
} from '@qwen-code/qwen-code-core/utils/secure-browser-launcher.js';
import { writeStderrLine } from './support/utils/stdioHelpers.js';

/**
 * Open the Web Shell in a browser once the daemon is listening, for the
 * `serve` command and the serve fast path. Best-effort:
 *  - gated on `--open` and the UI actually being mounted
 *    (`webShellMounted`); bare `--open` remains a no-op when
 *    `shouldLaunchBrowser()` is false, while `--open-with-auth` prints a
 *    manual URL unless it contains a sensitive token;
 *  - wildcard bind hosts (`0.0.0.0` / `[::]`) are rewritten to loopback so the
 *    URL is client-addressable;
 *  - the token rides in the URL fragment (`#token=`), which is never sent to
 *    the server, and the daemon's already-resolved (trimmed) token is used so
 *    it matches what the server authenticates against;
 *  - any launch failure is logged, never thrown, so it can't take down the
 *    already-listening daemon.
 */
export async function maybeOpenWebShellBrowser(
  handle: {
    url: string;
    webShellMounted: boolean;
    resolvedToken?: string;
    sensitiveUrl?: boolean;
    runtimeReady?: Promise<void>;
  },
  open: boolean,
  manualFallbackWhenIneligible = false,
): Promise<void> {
  if (!open || !handle.webShellMounted) return;
  const shouldLaunch = shouldLaunchBrowser();
  if (!shouldLaunch && !manualFallbackWhenIneligible) return;
  if (!shouldLaunch && handle.sensitiveUrl) {
    writeStderrLine(
      'Browser launch is unavailable. The sign-in URL is hidden.',
    );
    return;
  }
  try {
    await handle.runtimeReady;
  } catch (runtimeErr) {
    writeStderrLine(
      `qwen serve: Web Shell runtime not ready; skipping --open: ${
        runtimeErr instanceof Error ? runtimeErr.message : String(runtimeErr)
      }`,
    );
    return;
  }
  let target: URL | undefined;
  try {
    target = new URL(handle.url);
    // Node's URL returns the IPv6 wildcard as `[::]` (bracketed), never `::`.
    if (target.hostname === '0.0.0.0' || target.hostname === '[::]') {
      target.hostname = '127.0.0.1';
    }
    if (handle.resolvedToken) {
      target.hash = `token=${encodeURIComponent(handle.resolvedToken)}`;
    }
    if (!shouldLaunch) {
      writeStderrLine(
        'Browser launch is not available in this environment. ' +
          `Please open this URL manually: ${target.toString()}`,
      );
      return;
    }
    if (handle.resolvedToken) {
      writeStderrLine(
        'qwen serve: --open passes the token in the browser launch command ' +
          '(visible via `ps` / /proc); on a multi-user host open the URL manually instead.',
      );
    }
    if (handle.sensitiveUrl) {
      await openBrowserSecurely(target.toString(), { sensitiveUrl: true });
    } else {
      await openBrowserSecurely(target.toString());
    }
  } catch (browserErr) {
    if (handle.sensitiveUrl) {
      writeStderrLine('Failed to open the browser. The sign-in URL is hidden.');
      return;
    }
    const manualUrl =
      manualFallbackWhenIneligible && target
        ? `. Please open this URL manually: ${target.toString()}`
        : '';
    writeStderrLine(
      `qwen serve: failed to open browser: ${browserErr instanceof Error ? browserErr.message : String(browserErr)}${manualUrl}`,
    );
  }
}
