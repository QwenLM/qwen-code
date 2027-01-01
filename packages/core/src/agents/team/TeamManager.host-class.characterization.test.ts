/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Characterization test for #13785 (M4): what a real TeamManager does for
 * each class of host once every teammate has reported and terminated.
 *
 * It pins TODAY's behaviour and passes on current main. It is not a
 * statement of intended behaviour. Scope: it builds a TeamManager directly,
 * below tool registration. M4 as specified gates registration
 * (`isAgentTeamEnabled()` behind `registerLazy(TEAM_CREATE)` in config.ts),
 * which is upstream of this harness, so landing M4 flips no row here: the
 * sinkless scenarios become unreachable and those rows get deleted, and the
 * registration gate needs its own test against a Config.
 *
 * Host classes (A4 in the issue):
 *   wired         - leader sink attached (TUI, nonInteractiveCli); the row
 *                   also runs nonInteractiveCli's final drainLeaderInbox()
 *   listener-only - a TEAMMATE_APPROVAL_REQUEST listener, no leader sink
 *   bare          - no listener, no sink: approval requests are void-emitted
 *                   (acp-integration, acp-bridge, serve, web-shell at the
 *                   time of writing)
 *
 * The four observations per class:
 *   delivered  - teammate reports handed to the leader sink. `null` for a
 *                sinkless class: there is no sink to observe, so the cell
 *                has no value to pin (0 would be unfalsifiable there).
 *   displayed  - the sink's second (on-screen) channel, which the TUI
 *                renders as one notification line per batch; `null` when
 *                sinkless
 *   unread     - reports still unread in the leader inbox afterwards
 *   terminated - ALL_TEAMMATES_TERMINATED events a subscribed host saw.
 *                The wired row sees two: the poll emits once, and the final
 *                drain re-enters the terminal branch and emits again.
 *   pollArmed  - whether the 500ms leader poll is still running
 *
 * `terminated` is probed with a subscription in every class. The single
 * emit site sits after the null-sink guard in pollLeaderInbox, so
 * subscribing does not help a sinkless host.
 *
 * Timing: only setInterval/clearInterval are faked, so the two 500ms polls
 * are stepped explicitly and the real file I/O between them is awaited on a
 * settling condition. No assertion depends on a wall-clock margin.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fsPromises from 'node:fs/promises';
import { TeamCoordinationHarness } from './test-utils/coordination-harness.js';
import { Storage } from '../../config/storage.js';
import { AgentStatus } from '../runtime/agent-types.js';
import { TeamEventType } from './team-events.js';
import * as mailbox from './mailbox.js';
import * as tasks from './tasks.js';
import { getInboxesDir } from './teamHelpers.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    rename: (...args: Parameters<typeof original.rename>) =>
      original.rename(...args),
  };
});

vi.mock('../../config/storage.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../../config/storage.js')>();
  let mockGlobalDir = '';
  return {
    ...original,
    Storage: {
      ...original.Storage,
      getGlobalQwenDir: () => mockGlobalDir,
      __setMockGlobalDir: (dir: string) => {
        mockGlobalDir = dir;
      },
    },
  };
});

function setMockDir(dir: string): void {
  (
    Storage as unknown as {
      __setMockGlobalDir: (d: string) => void;
    }
  ).__setMockGlobalDir(dir);
}

/** The leader poll period in TeamManager. */
const POLL_MS = 500;
/** Upper bound for real file I/O to settle; only ever reached on failure. */
const SETTLE_DEADLINE_MS = 10_000;

const REPORTS = ['report one', 'report two'];

interface Observation {
  /** `null` = no sink attached, nothing to observe. */
  delivered: number | null;
  displayed: string[] | null;
  unread: number;
  terminated: number;
  pollArmed: boolean;
}

type HostClass = 'wired' | 'listener-only' | 'bare';

interface Row {
  host: HostClass;
  today: Observation;
}

/** Expectations, one row per host class. */
const ROWS: Row[] = [
  {
    host: 'wired',
    today: {
      delivered: 2,
      displayed: ['**worker** reported back'],
      unread: 0,
      terminated: 2,
      pollArmed: false,
    },
  },
  {
    host: 'listener-only',
    today: {
      delivered: null,
      displayed: null,
      unread: 2,
      terminated: 0,
      pollArmed: true,
    },
  },
  {
    host: 'bare',
    today: {
      delivered: null,
      displayed: null,
      unread: 2,
      terminated: 0,
      pollArmed: true,
    },
  },
];

describe('host-class characterization of leader delivery and terminal state (#13785)', () => {
  let harness: TeamCoordinationHarness | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await harness?.cleanup();
    harness = undefined;
  });

  /** Let real file I/O finish; true polling on a condition, not a delay. */
  async function settle(condition: () => boolean): Promise<void> {
    const deadline = Date.now() + SETTLE_DEADLINE_MS;
    while (!condition() && Date.now() < deadline) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  async function createHarness(): Promise<TeamCoordinationHarness> {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const h = await TeamCoordinationHarness.create();
    setMockDir(h.tmpDir);
    harness = h;
    // Pin the redirect through the real resolver: if the mailbox root ever
    // stops flowing through the mocked static, fail here instead of
    // reading and draining a real ~/.qwen/teams inbox.
    expect(getInboxesDir(h.teamName).startsWith(h.tmpDir)).toBe(true);
    return h;
  }

  async function observe(host: HostClass): Promise<Observation> {
    const h = await createHarness();
    const manager = h.teamManager;

    const sinkCalls: Array<{ model: string; display: string }> = [];
    if (host === 'wired') {
      manager.setLeaderMessageCallback((model, display) => {
        sinkCalls.push({ model, display });
      });
    }
    if (host === 'listener-only') {
      manager
        .getEventEmitter()
        .on(TeamEventType.TEAMMATE_APPROVAL_REQUEST, () => {});
    }

    let terminated = 0;
    manager.getEventEmitter().on(TeamEventType.ALL_TEAMMATES_TERMINATED, () => {
      terminated += 1;
    });

    const agent = await h.spawnTeammate('worker');
    for (const text of REPORTS) {
      await manager.sendMessage('leader', text, 'worker');
    }
    agent.setStatus(AgentStatus.COMPLETED);

    const deliveredCount = () =>
      REPORTS.filter((text) =>
        sinkCalls.some((call) => call.model.includes(text)),
      ).length;

    // Poll 1 consumes the reports; poll 2 finds an empty inbox and, with
    // every teammate terminated, emits ALL_TEAMMATES_TERMINATED. A sinkless
    // host returns before any I/O, so stepping its ticks needs no settling.
    await vi.advanceTimersByTimeAsync(POLL_MS);
    if (host === 'wired') {
      await settle(() => deliveredCount() === REPORTS.length);
    }
    await vi.advanceTimersByTimeAsync(POLL_MS);
    if (host === 'wired') {
      await settle(() => terminated === 1);
    }
    // One more tick: a sinkless host stays armed, a wired one is already
    // stopped, so this cannot flip any cell in the direction of a pass.
    await vi.advanceTimersByTimeAsync(POLL_MS);
    // nonInteractiveCli awaits a final drain after its termination wait
    // loop (a last report can land between polls). The terminal branch is
    // not guarded by "polling was armed", so this emits a second time.
    if (host === 'wired') {
      await manager.drainLeaderInbox();
    }

    const pollArmed = manager.isLeaderInboxPolling();
    // Draining here is the measurement of "left unread"; do it last.
    const unread = (await manager.getLeaderMessages()).length;

    // Anything else on the sink is extra traffic the substring filter
    // would hide, e.g. a fireAndForget `<team_error>` envelope.
    expect(sinkCalls.filter((c) => c.model.includes('<team_error>'))).toEqual(
      [],
    );

    return {
      delivered: host === 'wired' ? deliveredCount() : null,
      displayed: host === 'wired' ? sinkCalls.map((c) => c.display) : null,
      unread,
      terminated,
      pollArmed,
    };
  }

  it('delivers a final report written after an empty read before releasing the poll', async () => {
    const h = await createHarness();
    const manager = h.teamManager;
    const pollingAtTransitions: boolean[] = [];
    const onTransition = () => {
      pollingAtTransitions.push(manager.isLeaderInboxPolling());
    };
    manager.getEventEmitter().on(TeamEventType.TEAMMATE_JOINED, onTransition);
    manager
      .getEventEmitter()
      .on(TeamEventType.ALL_TEAMMATES_TERMINATED, onTransition);
    const worker = await h.spawnTeammate('worker');
    worker.setStatus(AgentStatus.RUNNING);
    const deliver = vi.fn();
    manager.setLeaderMessageCallback(deliver);

    const readInbox = mailbox.readInbox;
    vi.spyOn(mailbox, 'readInbox').mockImplementationOnce(async (...args) => {
      const empty = await readInbox(...args);
      await manager.sendMessage('leader', 'final report', 'worker');
      worker.setStatus(AgentStatus.COMPLETED);
      return empty;
    });
    await manager.drainLeaderInbox();
    expect(manager.isLeaderInboxPolling()).toBe(true);
    expect(deliver).not.toHaveBeenCalled();

    await manager.drainLeaderInbox();
    expect(deliver.mock.calls[0]?.[0]).toContain('final report');
    expect(manager.isLeaderInboxPolling()).toBe(true);

    await manager.drainLeaderInbox();
    expect(pollingAtTransitions).toEqual([true, false]);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    'releases a settled hold after persistent inbox read failures (canPoll=%s)',
    async (canPoll) => {
      const h = await createHarness();
      const manager = h.teamManager;
      const worker = await h.spawnTeammate('worker');
      const deliver = vi.fn();
      const terminated = vi.fn();
      manager.setLeaderMessageCallback(deliver, () => canPoll);
      manager
        .getEventEmitter()
        .on(TeamEventType.ALL_TEAMMATES_TERMINATED, terminated);
      await manager.sendMessage('leader', 'final report', 'worker');
      vi.spyOn(tasks, 'unassignTeammateTasks').mockResolvedValue(0);
      worker.setStatus(AgentStatus.COMPLETED);
      const read = vi
        .spyOn(mailbox, 'readInbox')
        .mockRejectedValue(
          Object.assign(new Error('inbox unavailable'), { code: 'EIO' }),
        );

      await manager.drainLeaderInbox();
      expect(manager.hasLeaderInboxWork()).toBe(true);
      for (let i = 0; i < 5; i++) await manager.drainLeaderInbox();
      expect(manager.hasLeaderInboxWork()).toBe(false);
      expect(manager.isLeaderInboxPolling()).toBe(false);
      expect(terminated).toHaveBeenCalledOnce();
      expect(deliver).not.toHaveBeenCalled();
      read.mockRestore();
      expect((await mailbox.readInbox(h.teamName, 'leader'))[0]?.read).toBe(
        false,
      );
    },
  );

  it.each([true, false])(
    'releases a settled hold when a corrupt inbox cannot be quarantined (paused=%s)',
    async (paused) => {
      const h = await createHarness();
      const manager = h.teamManager;
      const worker = await h.spawnTeammate('worker');
      const deliver = vi.fn();
      const terminated = vi.fn();
      manager.setLeaderMessageCallback(deliver, () => !paused);
      manager
        .getEventEmitter()
        .on(TeamEventType.ALL_TEAMMATES_TERMINATED, terminated);
      await manager.sendMessage('leader', 'final report', 'worker');
      vi.spyOn(tasks, 'unassignTeammateTasks').mockResolvedValue(0);
      worker.setStatus(AgentStatus.COMPLETED);
      const inbox = mailbox.getInboxPath(h.teamName, 'leader');
      await fsPromises.writeFile(inbox, '{unfinished');
      const rename = fsPromises.rename;
      const quarantine = vi
        .spyOn(fsPromises, 'rename')
        .mockImplementation(async (from, to) => {
          if (from === inbox) {
            throw Object.assign(new Error('quarantine unavailable'), {
              code: 'EACCES',
            });
          }
          await rename(from, to);
        });

      await manager.drainLeaderInbox();
      expect(manager.hasLeaderInboxWork()).toBe(true);
      for (let i = 0; i < 5; i++) await manager.drainLeaderInbox();
      expect(manager.hasLeaderInboxWork()).toBe(false);
      expect(manager.isLeaderInboxPolling()).toBe(false);
      expect(terminated).toHaveBeenCalledOnce();
      expect(deliver).not.toHaveBeenCalled();
      if (paused)
        expect(quarantine).not.toHaveBeenCalledWith(inbox, expect.anything());
      else expect(quarantine).toHaveBeenCalledWith(inbox, expect.anything());
      expect(await fsPromises.readFile(inbox, 'utf8')).toBe('{unfinished');
    },
  );

  it('stops a paused poll once the final report has been drained elsewhere', async () => {
    const h = await createHarness();
    const manager = h.teamManager;
    const worker = await h.spawnTeammate('worker');
    const deliver = vi.fn();
    const terminated = vi.fn();
    manager.setLeaderMessageCallback(deliver, () => false);
    manager
      .getEventEmitter()
      .on(TeamEventType.ALL_TEAMMATES_TERMINATED, terminated);
    await manager.sendMessage('leader', 'final report', 'worker');
    worker.setStatus(AgentStatus.COMPLETED);
    await manager.drainLeaderInbox();
    expect(manager.isLeaderInboxPolling()).toBe(true);
    expect(terminated).not.toHaveBeenCalled();
    expect(await mailbox.consumeUnread(h.teamName, 'leader')).toHaveLength(1);
    await manager.drainLeaderInbox();
    expect(manager.isLeaderInboxPolling()).toBe(false);
    expect(terminated).toHaveBeenCalledOnce();
    expect(deliver).not.toHaveBeenCalled();
  });

  it('keeps polling when a teammate joins during the terminal inbox read', async () => {
    const h = await createHarness();
    const manager = h.teamManager;
    const worker = await h.spawnTeammate('worker');
    worker.setStatus(AgentStatus.COMPLETED);
    manager.setLeaderMessageCallback(() => {});
    const terminated = vi.fn();
    manager
      .getEventEmitter()
      .on(TeamEventType.ALL_TEAMMATES_TERMINATED, terminated);

    const readInbox = mailbox.readInbox;
    vi.spyOn(mailbox, 'readInbox').mockImplementationOnce(async (...args) => {
      const empty = await readInbox(...args);
      await h.spawnTeammate('worker2');
      return empty;
    });
    await manager.drainLeaderInbox();
    expect(manager.isLeaderInboxPolling()).toBe(true);
    expect(terminated).not.toHaveBeenCalled();
  });

  it.each(ROWS)('$host host matches today column', async ({ host, today }) => {
    expect(await observe(host)).toEqual(today);
  });
});
