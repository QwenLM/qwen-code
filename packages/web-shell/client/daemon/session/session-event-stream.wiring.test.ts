/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The interleaving this guard addresses is not reachable through the provider
// harness: an imperative switch re-runs the session effect, whose cleanup aborts
// the runner before the backoff timer can fire, and shortening the delay starves
// the test. Pin the branch at the source instead. This file deliberately runs in
// the node environment so `import.meta.url` is a file URL, matching the other
// source-reading tests in this package.
const providerSource = readFileSync(
  fileURLToPath(new URL('./DaemonSessionProvider.tsx', import.meta.url)),
  'utf8',
);

describe('reconnect superseded wiring', () => {
  it('returns from the post-backoff guard on the superseded predicate', () => {
    // Pins the branch, not the mere presence of a call: a `void` invocation of
    // the predicate with the term dropped from the guard does not match.
    const branch =
      /isReconnectSuperseded\(session, sessionRef\.current\)\s*\)\s*return;/g;
    expect(providerSource.match(branch)).toHaveLength(1);
  });

  it('keeps the pre-existing guard that actually blocks the re-subscribe', () => {
    // The load-bearing check against a second SSE subscription is the older
    // guard that returns from the runner once the metadata reads settle, ahead
    // of the loop's only `activeSession.events(` call. Other occurrences of the
    // same comparison sit inside state updaters and do not return from the
    // runner, so the pin matches the standalone guard's whole shape.
    // `events({` is the call; a prose comment elsewhere mentions `events()`.
    const eventsCall = providerSource.indexOf('activeSession.events({');
    expect(eventsCall).toBeGreaterThan(-1);
    expect(
      providerSource.indexOf('activeSession.events({', eventsCall + 1),
    ).toBe(-1);
    const guard =
      /if \(\s*disposed \|\|\s*abort\.signal\.aborted \|\|\s*sessionRef\.current !== activeSession\s*\) \{\s*return;\s*\}/g;
    const matches = [...providerSource.matchAll(guard)];
    expect(matches).toHaveLength(1);
    expect(matches[0].index).toBeLessThan(eventsCall);
  });
});
