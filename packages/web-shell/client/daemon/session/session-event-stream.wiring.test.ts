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
    const matches = [...providerSource.matchAll(branch)];
    expect(matches).toHaveLength(1);
    // The clause belongs after the backoff wait. Folding it into the pre-wait
    // guard still matches the branch shape above, but lets a session superseded
    // during the wait run the next iteration's metadata reads.
    const waitAt = providerSource.indexOf(
      'await waitForSessionEventStreamReconnect(',
    );
    expect(waitAt).toBeGreaterThan(-1);
    expect(
      providerSource.indexOf(
        'await waitForSessionEventStreamReconnect(',
        waitAt + 1,
      ),
    ).toBe(-1);
    expect(matches[0].index).toBeGreaterThan(waitAt);
  });

  it('keeps the pre-existing guard that actually blocks the re-subscribe', () => {
    // The load-bearing check against a second SSE subscription is the older
    // guard that returns from the runner once the metadata reads settle, ahead
    // of the loop's only `activeSession.events(` call. Other occurrences of the
    // same comparison sit inside state updaters and do not return from the
    // runner. Anchoring to the preceding statement is what ties the `return`
    // to the runner: the same guard text nested in a helper called at that
    // spot returns from the helper, not from the runner, and would otherwise
    // satisfy a text-only pin.
    // `events({` is the call; a prose comment elsewhere mentions `events()`.
    const eventsCall = providerSource.indexOf('activeSession.events({');
    expect(eventsCall).toBeGreaterThan(-1);
    expect(
      providerSource.indexOf('activeSession.events({', eventsCall + 1),
    ).toBe(-1);
    const guard =
      /\] = await Promise\.all\(\[metadataPromise, goalPromise\]\);\s*if \(\s*disposed \|\|\s*abort\.signal\.aborted \|\|\s*sessionRef\.current !== activeSession\s*\) \{\s*return;\s*\}/g;
    const matches = [...providerSource.matchAll(guard)];
    expect(matches).toHaveLength(1);
    expect(matches[0].index).toBeLessThan(eventsCall);
  });
});
