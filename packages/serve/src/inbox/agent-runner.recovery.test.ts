/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  startInboxAgentRunner,
  type InboxRunnerOptions,
} from './agent-runner.js';
import type { InboxEvent } from './events.js';

let root: string;
let runner: ReturnType<typeof startInboxAgentRunner> | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'inbox-runner-recovery-'));
});
afterEach(() => {
  runner?.stop();
  rmSync(root, { recursive: true, force: true });
});

it('retries persisting recovering when the first journal save fails', () => {
  const file = join(root, 'runner.json');
  const oldRef = JSON.stringify(['pr', 'v1']);
  const journal = JSON.stringify({
    baseline: [],
    initialized: ['a'],
    seen: [oldRef],
    seenFingerprints: { pr: 'fp-1' },
    pending: [],
    calls: [],
    created: [],
  });
  writeFileSync(file, journal, { mode: 0o600 });
  const event = (version: string): InboxEvent => ({
    id: 'pr',
    version,
    workspaceId: 'a',
    kind: 'pr_attention',
    summary: 'signal',
    occurredAt: 1,
  });
  let events: InboxEvent[] = [];
  let notify: (() => void) | undefined;
  let restored = true;
  let mode: 'off' | 'automatic' = 'off';
  let recoverRef = vi.fn<NonNullable<InboxRunnerOptions['recoverRef']>>();
  const options: InboxRunnerOptions = {
    file,
    inbox: {
      current: () => events,
      subscribe(listener) {
        notify = listener;
        return () => {
          notify = undefined;
        };
      },
      fingerprint: (id) => (id === 'pr' ? 'fp-1' : undefined),
      refs: () => events,
      get restored() {
        return restored;
      },
    },
    settings: () => ({
      revision: 1,
      mode,
      workspaceIds: ['a'],
      limits: {
        maxConcurrentDecisions: 2,
        maxConcurrentTasks: 2,
        maxTasksPerWorkspace: 1,
        maxModelCallsPerHour: 60,
        maxNewSessionsPerDay: 10,
        maxAttemptsPerCase: 2,
      },
    }),
    trusted: () => true,
    recoverRef: (from, to) => recoverRef(from, to),
    accept: vi.fn<InboxRunnerOptions['accept']>(() => true),
    work: () => [],
    decide: vi.fn<InboxRunnerOptions['decide']>(async () => {}),
    execute: vi.fn<InboxRunnerOptions['execute']>(async () => {}),
  };
  runner = startInboxAgentRunner(options);
  rmSync(file);
  mkdirSync(file);
  mode = 'automatic';
  restored = false;
  events = [event('v2')];
  notify?.();
  expect(recoverRef).not.toHaveBeenCalled();

  rmSync(file, { recursive: true, force: true });
  writeFileSync(file, journal, { mode: 0o600 });
  recoverRef = vi.fn<NonNullable<InboxRunnerOptions['recoverRef']>>(() => {
    throw new Error('cases write failed');
  });
  notify?.();
  expect(recoverRef).toHaveBeenCalled();
  const afterFailure = JSON.parse(readFileSync(file, 'utf8'));
  expect(afterFailure.seen).toEqual([oldRef]);
  expect(afterFailure.recovering).toEqual(['pr']);
});
