/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// First char must be alphanumeric: without it the class admits flag-shaped
// values like `--help`/`-x`, which are interpolated into CLI invocations
// downstream and misparsed as options (measured: a tampered plan carrying
// host "--help" turned the welded issue-context call into a help print).
export const HOSTNAME_RE = /^[A-Za-z0-9][A-Za-z0-9.-]*(?::\d+)?$/;

/**
 * The canonical spelling of a GitHub host for URL BUILDING: lowercase, the
 * implicit `:443` dropped (leading zeros included), one trailing dot (FQDN
 * form) dropped, and `www.github.com` folded onto `github.com`. A
 * NON-default port SURVIVES — a GHE instance on :8443 serves its pages
 * there, and stripping it would 404 the link. One home for every PR-page
 * builder (compose-review's comment anchors and the reader's composeUrl),
 * so a host-spelling change lands in one file and one review run can never
 * print two textual spellings of the same PR page.
 */
export function normalizeGhHostForUrl(host: string): string {
  return host
    .toLowerCase()
    .replace(/:0*443$/, '')
    .replace(/\.$/, '')
    .replace(/^www\.github\.com$/, 'github.com');
}
