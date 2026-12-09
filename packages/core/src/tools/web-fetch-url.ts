/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * GitHub blob pages wrap the file in HTML. Use this rewrite to match Hook
 * conditions against the same destination as WebFetch permissions and requests.
 */
export function rewriteGitHubBlobUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'github.com' && host !== 'www.github.com') {
      return url;
    }
    const rawPath = parsed.pathname.replace(/^(\/[^/]+\/[^/]+)\/blob\//, '$1/');
    if (rawPath === parsed.pathname) {
      return url;
    }
    parsed.hostname = 'raw.githubusercontent.com';
    parsed.pathname = rawPath;
    return parsed.toString();
  } catch {
    return url;
  }
}
