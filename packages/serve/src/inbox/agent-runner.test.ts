/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  BridgeSessionSummary,
  SessionPrInfo,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  startInboxAgentRunner,
  type InboxAgentWork,
  type InboxRunnerOptions,
} from './agent-runner.js';
import { startInbox } from './collector.js';
import type { InboxEvent } from './events.js';

let root: string;
let runner: ReturnType<typeof startInboxAgentRunner>;
beforeEach(() => {
  vi.useFakeTimers();
  root = mkdtempSync(join(tmpdir(), 'inbox-s2-'));
});
afterEach(() => {
  runner?.stop();
  vi.useRealTimers();
  rmSync(root, { force: true, recursive: true });
});

function event(version: string, id = 'pr', workspaceId = 'a'): InboxEvent {
  return {
    id,
    version,
    workspaceId,
    kind: 'pr_attention',
    summary: 'signal',
    occurredAt: Date.now(),
  };
}
function row(
  key: string,
  phase: InboxAgentWork['phase'] = 'decide',
  workspaceId = 'a',
): InboxAgentWork {
  return {
    key,
    workspaceId,
    phase,
    revision: 1,
    attempts: 0,
    requiredRefs: [{ id: workspaceId, version: 'existing' }],
    changedAt: Date.now() - 5000,
  };
}
function fixture() {
  const settings: ReturnType<InboxRunnerOptions['settings']> = {
    revision: 1,
    mode: 'automatic',
    workspaceIds: ['a', 'b'],
    limits: {
      maxConcurrentDecisions: 2,
      maxConcurrentTasks: 2,
      maxTasksPerWorkspace: 1,
      maxModelCallsPerHour: 60,
      maxNewSessionsPerDay: 10,
      maxAttemptsPerCase: 2,
    },
  };
  const rows = new Map<string, InboxAgentWork>();
  let events: InboxEvent[] = ['a', 'b'].map((id) => event('existing', id, id));
  let notify: (() => void) | undefined;
  const accepted = new Set<string>();
  const options = {
    file: join(root, 'runner.json'),
    settings: () => settings,
    trusted: vi.fn((id: string) => id !== 'untrusted'),
    inbox: {
      current: () => events,
      subscribe: (listener: () => void) => {
        notify = listener;
        return () => {
          notify = undefined;
        };
      },
    },
    work: () => [...rows.values()],
    accept: vi.fn((batch: readonly InboxEvent[]) => {
      for (const e of batch) {
        const ref = JSON.stringify([e.id, e.version]);
        if (accepted.has(ref)) continue;
        accepted.add(ref);
        const key = e.workspaceId!;
        rows.set(key, {
          ...row(key, 'decide', key),
          revision: accepted.size,
          requiredRefs: [e],
          changedAt: Date.now(),
        });
      }
      return true;
    }),
    decide: vi.fn<InboxRunnerOptions['decide']>(async (work) => {
      rows.delete(work.key);
    }),
    execute: vi.fn<InboxRunnerOptions['execute']>(async (work) => {
      rows.delete(work.key);
    }),
  };
  function emit(...next: InboxEvent[]) {
    events = next;
    notify?.();
  }
  function start() {
    runner = startInboxAgentRunner(options);
  }
  return { settings, rows, options, emit, start };
}

function collectorHarness(
  pr: SessionPrInfo,
  decideImpl?: InboxRunnerOptions['decide'],
) {
  const summary: BridgeSessionSummary = {
    sessionId: 's',
    workspaceCwd: '/project',
    createdAt: '2026-12-01T01:00:00Z',
    clientCount: 0,
    hasActivePrompt: false,
    hasTurnError: false,
    isWaitingForPermission: false,
    isWaitingForUserQuestion: false,
    prs: [pr],
  };
  const runtime = {
    workspaceId: 'a',
    workspaceCwd: '/project',
    trusted: true,
    bridge: { listWorkspaceSessions: () => [summary] },
  };
  const registry = {
    primary: runtime,
    list: () => [runtime],
    getByWorkspaceId: () => runtime,
  } as unknown as WorkspaceRegistry;
  const rows = new Map<string, InboxAgentWork>();
  const accept = vi.fn<InboxRunnerOptions['accept']>((batch) => {
    for (const event of batch) {
      if (!event.workspaceId) continue;
      rows.set(event.workspaceId, {
        key: event.workspaceId,
        workspaceId: event.workspaceId,
        phase: 'decide',
        revision: rows.size + 1,
        attempts: 0,
        requiredRefs: [event],
        changedAt: Date.now(),
      });
    }
    return true;
  });
  const decide = vi.fn<InboxRunnerOptions['decide']>(
    decideImpl ??
      (async (work) => {
        rows.delete(work.workspaceId);
      }),
  );
  const open = () => startInbox(registry, root, 12345, async () => [], vi.fn());
  const start = (inbox: ReturnType<typeof startInbox>) =>
    startInboxAgentRunner({
      file: join(root, 'runner.json'),
      inbox,
      settings: () => ({
        revision: 1,
        mode: 'automatic',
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
      accept,
      work: () => [...rows.values()],
      decide,
      execute: vi.fn<InboxRunnerOptions['execute']>(async () => {}),
    });
  const observe = (
    inbox: ReturnType<typeof startInbox>,
    prs: SessionPrInfo[],
  ) => inbox.observePrs(runtime as unknown as WorkspaceRuntime, 's', prs);
  return { accept, decide, observe, open, start };
}

const failingPr: SessionPrInfo = {
  url: 'https://example.org/org/repo/pull/1',
  number: 1,
  state: 'open',
  activity: { observedAt: '2026-12-01T01:00:00Z', checks: 'failing' },
};

it('baselines only on enable and coalesces related versions without idle calls', async () => {
  const { settings, options, emit, start } = fixture();
  settings.mode = 'off';
  start();
  emit(event('old'));
  settings.mode = 'automatic';
  runner.refresh();
  await vi.advanceTimersByTimeAsync(10000);
  expect(options.accept).not.toHaveBeenCalled();
  const change = event('new');
  for (let i = 0; i < 1000; i++) emit(change);
  expect(options.accept).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(4000);
  emit(change, event('new', 'review'));
  await vi.advanceTimersByTimeAsync(4999);
  expect(options.decide).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(options.decide).toHaveBeenCalledTimes(1);
  expect(options.decide.mock.calls[0][0].revision).toBe(2);
  runner.stop();
  start();
  emit(event('old'));
  await vi.advanceTimersByTimeAsync(60000);
  expect(options.accept).toHaveBeenCalledTimes(2);
  expect(runner.status()).toEqual({
    mode: 'automatic',
    queued: 0,
    running: 0,
    callsLastHour: 1,
    createdLastDay: 0,
  });
  if (process.platform !== 'win32')
    expect(statSync(options.file).mode & 0o777).toBe(0o600);
});

it.each([
  ['seen', false, false],
  ['baseline', false, false],
  ['seen', true, false],
  ['baseline', true, false],
  ['seen', false, true],
  ['baseline', false, true],
  ['seen', true, true],
  ['baseline', true, true],
] as const)(
  'keeps a newer PR version pending across partial admission and an old snapshot restart (%s, question=%s, delayed=%s)',
  async (origin, question, delayed) => {
    const settings: ReturnType<InboxRunnerOptions['settings']> = {
      revision: 1,
      mode: 'automatic',
      workspaceIds: ['a'],
      limits: {
        maxConcurrentDecisions: 2,
        maxConcurrentTasks: 2,
        maxTasksPerWorkspace: 1,
        maxModelCallsPerHour: 60,
        maxNewSessionsPerDay: 10,
        maxAttemptsPerCase: 2,
      },
    };
    const a = event('A');
    const b = event('B');
    const c = question
      ? {
          ...event('C', 'question'),
          kind: 'permission_requested',
        }
      : event('C', 'review');
    let events: InboxEvent[] = origin === 'baseline' ? [a] : [];
    const fingerprints = new Map<string, string>();
    if (origin === 'baseline') fingerprints.set('pr', 'fp-a');
    const inbox = {
      current: () => events,
      subscribe: (listener: () => void) => {
        notify = listener;
        return () => {
          notify = undefined;
        };
      },
      fingerprint: (id: string) => fingerprints.get(id),
      restored: false,
      durable: () => true,
    };
    let notify: (() => void) | undefined;
    let acceptImpl: (
      batch: readonly InboxEvent[],
    ) => boolean | readonly InboxEvent[] = () => true;
    const accept = vi.fn<InboxRunnerOptions['accept']>((batch) =>
      acceptImpl(batch),
    );
    const options: InboxRunnerOptions = {
      file: join(root, 'runner.json'),
      inbox,
      settings: () => settings,
      trusted: () => true,
      accept,
      work: () => [],
      decide: vi.fn<InboxRunnerOptions['decide']>(async () => {}),
      execute: vi.fn<InboxRunnerOptions['execute']>(async () => {}),
    };
    const read = () =>
      JSON.parse(readFileSync(options.file, 'utf8')) as {
        baseline: string[];
        seen: string[];
        pending: InboxEvent[];
        missing?: string[];
      };
    const start = () => {
      runner = startInboxAgentRunner(options);
    };
    start();
    if (origin === 'seen') {
      events = [a];
      notify?.();
      expect(accept.mock.calls.at(-1)?.[0].map((e) => e.version)).toEqual([
        'A',
      ]);
      expect(read().seen).toEqual([JSON.stringify(['pr', 'A'])]);
    } else {
      expect(read().baseline).toEqual([JSON.stringify(['pr', 'A'])]);
      expect(accept).not.toHaveBeenCalled();
    }

    fingerprints.set('pr', 'fp-b');
    if (delayed) {
      events = [b];
      acceptImpl = () => [];
      notify?.();
      expect(accept.mock.calls.at(-1)?.[0].map((e) => e.version)).toEqual([
        'B',
      ]);
    }
    events = [b, c];
    acceptImpl = (batch) => batch.filter((e) => e.version === c.version);
    notify?.();
    const partial = read();
    expect(partial.pending.map((e) => e.version)).toEqual(['B']);
    expect(partial.seen).toEqual(
      expect.arrayContaining([
        JSON.stringify(['pr', 'A']),
        JSON.stringify([c.id, 'C']),
      ]),
    );
    expect(partial.missing ?? []).not.toContain(JSON.stringify(['pr', 'B']));
    await runner.stop();

    inbox.restored = true;
    fingerprints.set('pr', 'fp-a');
    events = [a];
    acceptImpl = () => [];
    start();
    expect(accept.mock.calls.at(-1)?.[0].map((e) => e.version)).toEqual(['B']);
    const waiting = read();
    expect(waiting.pending.map((e) => e.version)).toEqual(['B']);
    expect(waiting.missing ?? []).not.toContain(JSON.stringify(['pr', 'B']));
    expect(waiting.seen).toContain(JSON.stringify(['pr', 'A']));
    await runner.stop();

    inbox.restored = true;
    fingerprints.set('pr', 'fp-b');
    events = [b];
    acceptImpl = (batch) => batch;
    start();
    expect(read().pending).toEqual([]);
    expect(read().missing ?? []).not.toContain(JSON.stringify(['pr', 'B']));
  },
);

it('replays unacknowledged evidence after replacement and restart', async () => {
  const { options, start, emit } = fixture();
  start();
  options.accept.mockReturnValueOnce(false);
  const first = event('1');
  emit(first);
  expect(runner.status().lastError).toBeTruthy();
  runner.stop();
  const second = event('2');
  emit(second);
  start();
  expect(options.accept).toHaveBeenLastCalledWith([first, second]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(options.decide).toHaveBeenCalledTimes(1);
});

it('does not acknowledge rejected admission or decide from a partial batch', async () => {
  const { options, start, emit } = fixture();
  start();
  options.accept.mockImplementationOnce(() => {
    throw new Error('private');
  });
  emit(event('1'));
  expect(runner.status().lastError).not.toContain('private');
  await vi.advanceTimersByTimeAsync(5000);
  expect(options.accept).toHaveBeenCalledTimes(2);
  expect(options.decide).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5000);
  expect(options.decide).toHaveBeenCalledTimes(1);
});

it('serializes a new revision behind an outstanding decision even if abort is ignored', async () => {
  const { options, start, emit } = fixture();
  start();
  let finish!: () => void;
  options.decide.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  emit(event('1'));
  await vi.advanceTimersByTimeAsync(5000);
  emit(event('2'));
  await vi.advanceTimersByTimeAsync(6000);
  expect(options.decide.mock.calls[0][2].aborted).toBe(true);
  expect(options.decide).toHaveBeenCalledTimes(1);
  expect(runner.status()).toMatchObject({ queued: 1, running: 1 });
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(options.decide.mock.calls.map(([work]) => work.revision)).toEqual([
    1, 2,
  ]);
});

it.each(['pause', 'revoke', 'settings', 'stop'])(
  'cancels in-flight work on %s',
  async (reason) => {
    const { settings, options, start, emit } = fixture();
    start();
    options.decide.mockImplementationOnce(
      (_work, _revision, signal) =>
        new Promise((resolve) =>
          signal.addEventListener('abort', () => resolve()),
        ),
    );
    emit(event('1'));
    await vi.advanceTimersByTimeAsync(5000);
    if (reason === 'pause') settings.mode = 'off';
    if (reason === 'revoke') options.trusted.mockReturnValue(false);
    if (reason === 'settings') settings.revision++;
    if (reason === 'stop') runner.stop();
    runner.refresh();
    expect(options.decide.mock.calls[0][2].aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(10000);
    expect(options.execute).not.toHaveBeenCalled();
    expect(options.decide).toHaveBeenCalledTimes(reason === 'settings' ? 2 : 1);
  },
);

it('reserves rolling budgets across restarts and wakes at expiry without input', async () => {
  const { options, rows, settings, start } = fixture();
  settings.limits.maxModelCallsPerHour =
    settings.limits.maxNewSessionsPerDay = 1;
  rows.set('1', row('1'));
  rows.set('2', row('2', 'create'));
  start();
  await vi.advanceTimersByTimeAsync(100);
  runner.stop();
  rows.set('3', row('3'));
  rows.set('4', row('4', 'create'));
  start();
  expect(runner.status()).toMatchObject({
    queued: 2,
    callsLastHour: 1,
    createdLastDay: 1,
  });
  await vi.advanceTimersByTimeAsync(3600000 - 101);
  expect(options.decide).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(options.decide).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(23 * 3600000 - 1);
  expect(options.execute).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(options.execute).toHaveBeenCalledTimes(2);
});

it('counts recovered tasks and keeps decision slots separate', async () => {
  const { rows, settings, options, start } = fixture();
  settings.limits.maxConcurrentDecisions = 1;
  rows.set('running', row('running', 'running'));
  rows.set('same', row('same', 'execute'));
  rows.set('other', row('other', 'execute', 'b'));
  rows.set('1', row('1'));
  rows.set('2', row('2'));
  let finish!: () => void;
  options.decide.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  start();
  expect(runner.status()).toMatchObject({ queued: 2, running: 3 });
  expect(options.execute.mock.calls.map(([work]) => work.key)).toEqual([
    'other',
  ]);
  await vi.advanceTimersByTimeAsync(6000);
  expect(options.decide).toHaveBeenCalledTimes(1);
  rows.delete('running');
  runner.refresh();
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(options.decide).toHaveBeenCalledTimes(2);
  expect(options.execute.mock.calls.map(([work]) => work.key)).toEqual([
    'other',
    'same',
  ]);
});

it('blocks untrusted, unauthorized, over-attempt and observe execution', () => {
  const { rows, options, start, settings, emit } = fixture();
  settings.workspaceIds = ['a', 'untrusted'];
  settings.mode = 'observe';
  rows.set('action', row('action', 'execute'));
  start();
  emit(
    event('existing', 'a'),
    event('bad', '1', 'untrusted'),
    event('bad', '2', 'b'),
  );
  expect(options.accept).not.toHaveBeenCalled();
  expect(options.execute).not.toHaveBeenCalled();
  settings.mode = 'automatic';
  rows.get('action')!.attempts = 2;
  runner.refresh();
  expect(options.execute).not.toHaveBeenCalled();
});

it('keeps both versions through a failed journal write before admission', () => {
  const { options, start, emit } = fixture();
  start();
  rmSync(root, { recursive: true });
  writeFileSync(root, 'blocked');
  const first = event('1');
  emit(first);
  expect(options.accept).not.toHaveBeenCalled();
  rmSync(root);
  const second = event('2');
  emit(second);
  expect(options.accept).toHaveBeenCalledWith([first, second]);
});

it('blocks work when a reservation cannot be saved', () => {
  const { options, start, rows } = fixture();
  start();
  rmSync(root, { recursive: true });
  writeFileSync(root, 'blocked');
  rows.set('1', row('1'));
  runner.refresh();
  expect(runner.status()).toMatchObject({
    callsLastHour: 0,
    lastError: expect.any(String),
  });
  expect(options.decide).not.toHaveBeenCalled();
});

it('aborts execution before admission but leaves recovered turns alone', async () => {
  const { options, start, rows, settings } = fixture();
  rows.set('1', row('1', 'execute'));
  rows.set('2', row('2', 'running', 'b'));
  options.execute.mockImplementationOnce(
    (_work, _revision, signal) =>
      new Promise((resolve) =>
        signal.addEventListener('abort', () => resolve()),
      ),
  );
  start();
  const budget = options.execute.mock.calls[0][3];
  expect(budget()).toBe(true);
  rows.set('3', row('3', 'running'));
  expect(budget()).toBe(false);
  rows.delete('3');
  expect(budget()).toBe(true);
  settings.workspaceIds = ['b'];
  expect(budget()).toBe(false);
  runner.refresh();
  await vi.advanceTimersByTimeAsync(0);
  expect(options.execute).toHaveBeenCalledTimes(1);
  expect(options.execute.mock.calls[0][2].aborted).toBe(true);
  expect(runner.status().running).toBe(1);
});

it('reports evidence lost inside the window without deciding', async () => {
  const { options, start, emit } = fixture();
  start();
  emit(event('1'));
  emit();
  await vi.advanceTimersByTimeAsync(5000);
  expect(options.decide).not.toHaveBeenCalled();
  expect(runner.status()).toMatchObject({
    queued: 1,
    lastError: 'Inbox evidence no longer visible',
  });
});

it('waits for explicit retry revision after a failed hook', async () => {
  const { options, start, rows } = fixture();
  options.decide.mockRejectedValueOnce(new Error('failed'));
  rows.set('1', row('1'));
  start();
  await vi.advanceTimersByTimeAsync(0);
  runner.refresh();
  expect(options.decide).toHaveBeenCalledTimes(1);
  expect(runner.status()).toMatchObject({
    queued: 0,
    lastError: 'Inbox work failed',
  });
  rows.get('1')!.revision++;
  runner.refresh();
  expect(options.decide).toHaveBeenCalledTimes(2);
});

it('fails closed on corrupt budget data', () => {
  const { options, start, rows } = fixture();
  rows.set('1', row('1'));
  writeFileSync(options.file, '{}', { mode: 0o600 });
  start();
  expect(runner.status().lastError).toBeTruthy();
  expect(options.decide).not.toHaveBeenCalled();
});

it('keeps the initial baseline after restart when the collector snapshot was not saved', async () => {
  const { accept, decide, observe, open, start } = collectorHarness(failingPr);
  let inbox = open();
  runner = start(inbox);
  expect(inbox.current()).toHaveLength(1);
  expect(accept).not.toHaveBeenCalled();
  await inbox.stop();
  runner.stop();
  const inboxDir = join(root, 'serve', 'inbox');
  for (const name of readdirSync(inboxDir))
    rmSync(join(inboxDir, name), { recursive: true, force: true });

  inbox = open();
  expect(inbox.restored).toBe(false);
  runner = start(inbox);
  await vi.advanceTimersByTimeAsync(6000);
  expect(inbox.current()).toHaveLength(1);
  expect(accept).not.toHaveBeenCalled();
  expect(decide).not.toHaveBeenCalled();

  observe(inbox, [{ ...failingPr, state: 'closed' }]);
  observe(inbox, [failingPr]);
  expect(accept).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(6000);
  expect(decide).toHaveBeenCalledTimes(1);
  await inbox.stop();
});

it('accepts a recurring baseline event after a restored snapshot', async () => {
  const { accept, decide, observe, open, start } = collectorHarness(failingPr);
  let inbox = open();
  runner = start(inbox);
  expect(accept).not.toHaveBeenCalled();
  await inbox.stop();
  runner.stop();

  inbox = open();
  expect(inbox.restored).toBe(true);
  runner = start(inbox);
  await vi.advanceTimersByTimeAsync(6000);
  expect(accept).not.toHaveBeenCalled();
  expect(decide).not.toHaveBeenCalled();

  observe(inbox, [{ ...failingPr, state: 'closed' }]);
  observe(inbox, [failingPr]);
  expect(accept).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(6000);
  expect(decide).toHaveBeenCalledTimes(1);
  await inbox.stop();
});

it('replaces a retained snapshot before committing the runner baseline', async () => {
  const prA: SessionPrInfo = {
    ...failingPr,
    activity: { ...failingPr.activity!, headSha: 'a' },
  };
  const prB: SessionPrInfo = {
    ...failingPr,
    activity: { ...failingPr.activity!, headSha: 'b' },
  };
  const first = collectorHarness(prA);
  const seeded = first.open();
  expect(seeded.current()).toHaveLength(1);
  const versionA = seeded.current()[0]!.version;
  await seeded.stop();

  const second = collectorHarness(prB);
  const inboxB = second.open();
  expect(inboxB.restored).toBe(true);
  runner = second.start(inboxB);
  const baselineVersion = inboxB.current()[0]!.version;
  expect(baselineVersion).not.toBe(versionA);
  const dir = join(root, 'serve', 'inbox');
  const [name] = readdirSync(dir);
  const { rows } = JSON.parse(readFileSync(join(dir, name!), 'utf8')) as {
    rows: Array<{ version: string }>;
  };
  expect(rows.map((row) => row.version)).toContain(baselineVersion);
  await inboxB.stop();
  runner.stop();

  const third = collectorHarness(prB);
  const inboxC = third.open();
  expect(inboxC.restored).toBe(true);
  runner = third.start(inboxC);
  await vi.advanceTimersByTimeAsync(6000);
  expect(third.accept).not.toHaveBeenCalled();
  expect(third.decide).not.toHaveBeenCalled();
  await inboxC.stop();
});

it('waits for a durable collector snapshot before persisting a baseline', async () => {
  const { accept, open, start } = collectorHarness(failingPr);
  writeFileSync(join(root, 'serve'), 'blocked');
  const inbox = open();
  expect(inbox.durable()).toBe(false);
  runner = start(inbox);
  expect(() => statSync(join(root, 'runner.json'))).toThrow();
  rmSync(join(root, 'serve'), { force: true });
  await vi.advanceTimersByTimeAsync(3000);
  expect(inbox.durable()).toBe(true);
  expect(statSync(join(root, 'runner.json')).isFile()).toBe(true);
  expect(accept).not.toHaveBeenCalled();
  await inbox.stop();
});

it('aborts an in-flight decision on snapshot write failure and recovers pending work', async () => {
  const signals: AbortSignal[] = [];
  const decideImpl = vi.fn<InboxRunnerOptions['decide']>(
    (_work, _revision, signal) => {
      signals.push(signal);
      return new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
    },
  );
  const { accept, decide, observe, open, start } = collectorHarness(
    failingPr,
    decideImpl,
  );
  const inbox = open();
  runner = start(inbox);
  observe(inbox, [
    {
      ...failingPr,
      activity: { ...failingPr.activity!, headSha: 'c' },
    },
  ]);
  expect(accept).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(5000);
  expect(decide).toHaveBeenCalledTimes(1);
  expect(signals).toHaveLength(1);
  expect(signals[0]!.aborted).toBe(false);

  const inboxPath = join(root, 'serve', 'inbox');
  rmSync(inboxPath, { recursive: true, force: true });
  writeFileSync(inboxPath, 'blocked');
  observe(inbox, [
    {
      ...failingPr,
      activity: { ...failingPr.activity!, headSha: 'd' },
    },
  ]);
  expect(signals[0]!.aborted).toBe(true);
  expect(accept).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(0);

  rmSync(inboxPath, { force: true });
  await vi.advanceTimersByTimeAsync(3000);
  expect(accept).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(5000);
  expect(decide).toHaveBeenCalledTimes(2);
  expect(signals[1]?.aborted).toBe(false);
  await inbox.stop();
});

it('does not re-admit seen evidence across trust gap and intervening accept', async () => {
  const runtimeA = {
    workspaceId: 'a',
    workspaceCwd: '/project',
    trusted: true,
    bridge: { listWorkspaceSessions: () => [] },
  };
  const runtimeB = {
    workspaceId: 'b',
    workspaceCwd: '/project',
    trusted: true,
    bridge: { listWorkspaceSessions: () => [] },
  };
  const registry = {
    primary: runtimeA,
    list: () => [runtimeA, runtimeB],
    getByWorkspaceId: (id: string) => (id === 'a' ? runtimeA : runtimeB),
  } as unknown as WorkspaceRegistry;
  const inbox = startInbox(registry, root, 12345, async () => [], vi.fn());
  const acceptedBatches: InboxEvent[][] = [];
  const accept = vi.fn<InboxRunnerOptions['accept']>((batch) => {
    acceptedBatches.push([...batch]);
    return true;
  });
  runner = startInboxAgentRunner({
    file: join(root, 'runner.json'),
    inbox,
    settings: () => ({
      revision: 1,
      mode: 'automatic',
      workspaceIds: ['a', 'b'],
      limits: {
        maxConcurrentDecisions: 2,
        maxConcurrentTasks: 2,
        maxTasksPerWorkspace: 1,
        maxModelCallsPerHour: 60,
        maxNewSessionsPerDay: 10,
        maxAttemptsPerCase: 2,
      },
    }),
    trusted: (id) =>
      id === 'a' ? runtimeA.trusted : id === 'b' ? runtimeB.trusted : false,
    accept,
    work: () => [],
    decide: vi.fn<InboxRunnerOptions['decide']>(async () => {}),
    execute: vi.fn<InboxRunnerOptions['execute']>(async () => {}),
  });
  inbox.observePrs(runtimeA as unknown as WorkspaceRuntime, 'sA', [failingPr]);
  expect(accept).toHaveBeenCalledTimes(1);
  runtimeA.trusted = false;
  await vi.advanceTimersByTimeAsync(3000);
  expect(inbox.current()).toHaveLength(0);
  expect(inbox.refs()).toHaveLength(1);
  inbox.observePrs(runtimeB as unknown as WorkspaceRuntime, 'sB', [
    { ...failingPr, url: 'https://example.org/org/repo/pull/2', number: 2 },
  ]);
  expect(accept).toHaveBeenCalledTimes(2);
  runtimeA.trusted = true;
  await vi.advanceTimersByTimeAsync(3000);
  expect(accept).toHaveBeenCalledTimes(2);
  const refs = acceptedBatches
    .flat()
    .map((entry) => JSON.stringify([entry.id, entry.version]));
  expect(new Set(refs).size).toBe(refs.length);
  await inbox.stop();
});

it('recovers seen fingerprints after a cold restart without a snapshot', async () => {
  const runtime = {
    workspaceId: 'a',
    workspaceCwd: '/project',
    trusted: true,
    bridge: { listWorkspaceSessions: () => [] },
  };
  const registry = {
    primary: runtime,
    list: () => [runtime],
    getByWorkspaceId: () => runtime,
  } as unknown as WorkspaceRegistry;
  const accept = vi.fn<InboxRunnerOptions['accept']>(() => true);
  const start = (inbox: ReturnType<typeof startInbox>) =>
    startInboxAgentRunner({
      file: join(root, 'runner.json'),
      inbox,
      settings: () => ({
        revision: 1,
        mode: 'automatic',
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
      accept,
      work: () => [],
      decide: vi.fn<InboxRunnerOptions['decide']>(async () => {}),
      execute: vi.fn<InboxRunnerOptions['execute']>(async () => {}),
    });
  let inbox = startInbox(registry, root, 12345, async () => [], vi.fn());
  runner = start(inbox);
  inbox.observePrs(runtime as unknown as WorkspaceRuntime, 's', [failingPr]);
  expect(accept).toHaveBeenCalledTimes(1);
  await inbox.stop();
  runner.stop();
  const inboxDir = join(root, 'serve', 'inbox');
  for (const name of readdirSync(inboxDir))
    rmSync(join(inboxDir, name), { recursive: true, force: true });

  inbox = startInbox(registry, root, 12345, async () => [], vi.fn());
  expect(inbox.restored).toBe(false);
  inbox.observePrs(runtime as unknown as WorkspaceRuntime, 's', [failingPr]);
  runner = start(inbox);
  expect(accept).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(6000);
  expect(accept).toHaveBeenCalledTimes(1);
  await inbox.stop();
});

it('persists a pending recovery before a failing startup recoverRef', () => {
  const file = join(root, 'runner.json');
  const fingerprint = (id: string) => (id === 'pr' ? 'fp-1' : undefined);
  let events: InboxEvent[] = [];
  let notify: (() => void) | undefined;
  const options = (
    restored: boolean,
    recoverRef?: InboxRunnerOptions['recoverRef'],
  ): InboxRunnerOptions => {
    const accept = vi.fn<InboxRunnerOptions['accept']>(() => true);
    return {
      file,
      inbox: {
        current: () => events,
        subscribe(listener) {
          notify = listener;
          return () => {
            notify = undefined;
          };
        },
        fingerprint,
        refs: () => events,
        restored,
      },
      settings: () => ({
        revision: 1,
        mode: 'automatic',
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
      recoverRef,
      accept,
      work: () => [],
      decide: vi.fn<InboxRunnerOptions['decide']>(async () => {}),
      execute: vi.fn<InboxRunnerOptions['execute']>(async () => {}),
    };
  };
  runner = startInboxAgentRunner(options(false));
  events = [event('v1')];
  notify?.();
  expect(JSON.parse(readFileSync(file, 'utf8')).seen).toContain(
    JSON.stringify(['pr', 'v1']),
  );
  runner.stop();

  events = [event('v2')];
  const failed = vi.fn<NonNullable<InboxRunnerOptions['recoverRef']>>(() => {
    throw new Error('write failed');
  });
  runner = startInboxAgentRunner(options(false, failed));
  expect(failed).toHaveBeenCalled();
  const afterFailure = JSON.parse(readFileSync(file, 'utf8'));
  expect(afterFailure.recovering).toEqual(['pr']);
  expect(afterFailure.seen).toContain(JSON.stringify(['pr', 'v1']));
  runner.stop();

  const recovered = vi.fn<NonNullable<InboxRunnerOptions['recoverRef']>>();
  const third = options(true, recovered);
  runner = startInboxAgentRunner(third);
  expect(recovered).toHaveBeenCalledWith(
    { id: 'pr', version: 'v1' },
    { id: 'pr', version: 'v2' },
  );
  expect(third.accept).not.toHaveBeenCalled();
  const afterRestart = JSON.parse(readFileSync(file, 'utf8'));
  expect(afterRestart.seen).toContain(JSON.stringify(['pr', 'v2']));
  expect(afterRestart.recovering).toEqual([]);
});
