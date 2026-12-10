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
    // The wait call is the anchor, so it has to be unambiguous.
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
    // Anchor the whole clause to that wait, the same discipline as the second
    // pin. Matching the branch shape alone is not enough anywhere in the file:
    // folding the term into the pre-wait guard, moving the clause later, or
    // wrapping it in an invoked arrow helper at the same spot all keep a
    // text-only match green while the runner stops returning from the
    // abandoned iteration before its metadata reads.
    // `[^;]` rather than `[\s\S]` for the argument list: a lazy dot-all can
    // slide past the call's own `);` to a later statement's, which would let an
    // intervening statement between the wait and the clause go unnoticed.
    // The other clauses of that guard are not this pin's business, so the
    // condition is matched loosely around the predicate: adding or dropping an
    // unrelated clause must not turn the pin red.
    const postWaitGuard =
      /await waitForSessionEventStreamReconnect\([^;]*?\);\s*if \([^;]*?isReconnectSuperseded\(session, sessionRef\.current\)\s*\)\s*return;/g;
    expect([...providerSource.matchAll(postWaitGuard)]).toHaveLength(1);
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
    // Same looseness around the load-bearing comparison: the guard's other
    // clauses are not this pin's business.
    const guard =
      /\] = await Promise\.all\(\[metadataPromise, goalPromise\]\);\s*if \([^;]*?sessionRef\.current !== activeSession\s*\) \{\s*return;\s*\}/g;
    const matches = [...providerSource.matchAll(guard)];
    expect(matches).toHaveLength(1);
    expect(matches[0].index).toBeLessThan(eventsCall);
  });
});
