/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { buildManagedSessionLink } from './managed-session-storage';

describe('buildManagedSessionLink', () => {
  it('builds only the Managed route from a credentialed local session URL', () => {
    const source =
      'https://user:pass@example.org:8443/app/session/old?workspace=w&context=live&managed=0&managedSession=other&token=private&code=x&extra=y#secret';
    const page = new URL(source);
    const link = buildManagedSessionLink(page, 'a/b &+#=一');
    expect(link).toBe(
      'https://example.org:8443/app?managed=1&managedSession=a%2Fb+%26%2B%23%3D%E4%B8%80',
    );
    expect(page.href).toBe(source);
  });

  it('uses the navigation base even when the page shows a different route', () => {
    const page = new URL('http://localhost:4170/team/settings?category=ui');
    expect(buildManagedSessionLink(page, 's', '/team/')).toBe(
      'http://localhost:4170/team?managed=1&managedSession=s',
    );
    expect(buildManagedSessionLink(page, 's', '')).toBe(
      'http://localhost:4170/?managed=1&managedSession=s',
    );
  });

  it('rejects non-web origins and non-session targets', () => {
    expect(
      buildManagedSessionLink(new URL('file:///app'), 's'),
    ).toBeUndefined();
    for (const id of ['', ' ', 'new', '\ud800']) {
      expect(
        buildManagedSessionLink(new URL('https://example.org'), id),
      ).toBeUndefined();
    }
  });
});
