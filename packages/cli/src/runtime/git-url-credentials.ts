/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface GitCloneCredentials {
  username: string;
  password: string;
}

/** Removes credential userinfo before the URL becomes a git argv entry. */
export function extractGitCredentials(raw: string): {
  url: string;
  credentials?: GitCloneCredentials;
} {
  // A hand-pasted userinfo often keeps a literal `%` that is not an escape;
  // git decodes such values literally, so a decode failure must not fall
  // through to returning the credential-bearing URL.
  const safeDecode = (value: string): string => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  };
  try {
    const parsed = new URL(raw);
    const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    if (!parsed.password && !(isHttp && parsed.username)) {
      return { url: raw };
    }
    const credentials = {
      username: safeDecode(parsed.username),
      password: safeDecode(parsed.password),
    };
    parsed.username = '';
    parsed.password = '';
    return { url: parsed.toString(), credentials };
  } catch {
    return { url: raw };
  }
}

export function hasGitUrlCredentials(raw: string): boolean {
  try {
    const url = new URL(raw.trim());
    const permitsUser = url.protocol === 'ssh:' || url.protocol === 'git+ssh:';
    return Boolean(
      url.password ||
        (!permitsUser && url.username) ||
        [...url.searchParams.keys()].some((key) =>
          /token|password|secret|credential|signature|key/i.test(key),
        ),
    );
  } catch {
    // The native clone URL validator handles malformed and scp-style URLs.
    return false;
  }
}
