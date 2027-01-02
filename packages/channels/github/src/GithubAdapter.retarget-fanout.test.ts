/**
 * Bound-session retarget fan-out: which slot the carrier delivers into, and
 * which finished marks survive the rewrite. Split out of GithubAdapter.test.ts
 * so new suites do not grow that oversized file; the on-disk store helpers are
 * shared with it through __tests__/inbound-task-store-harness.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import {
  BoundSessionQueueFullError,
  type ChannelBoundSessions,
} from '@qwen-code/channel-base';
import { GithubChannel } from './GithubAdapter.js';
import {
  makeBinding,
  makeBridge,
  makeConfig,
} from './__tests__/github-adapter-fixture.js';
import {
  boundDeadLetterPath,
  inboundTaskPath,
  makeInboundTaskRecord,
  readInboundTasks,
  writeInboundTasks,
} from './__tests__/inbound-task-store-harness.js';

vi.mock('@octokit/rest', async () => {
  const { createOctokitMock } = await import(
    './__tests__/github-adapter-fixture.js'
  );
  const mockOctokit = createOctokitMock();
  return { Octokit: vi.fn(() => mockOctokit), __mockOctokit: mockOctokit };
});

const octokitModule = (await import('@octokit/rest')) as unknown as {
  __mockOctokit: {
    rest: {
      users: { getAuthenticated: Mock };
      activity: { markNotificationsAsRead: Mock };
      issues: { createComment: Mock };
      repos: { getCombinedStatusForRef: Mock };
    };
    paginate: Mock;
  };
};
const mockOctokit = octokitModule.__mockOctokit as {
  rest: {
    users: { getAuthenticated: Mock };
    activity: { markNotificationsAsRead: Mock };
    issues: { createComment: Mock; listEvents: Mock };
    repos: { getCombinedStatusForRef: Mock };
  };
  paginate: Mock;
  hook: { wrap: Mock };
  __requestHookName?: unknown;
};

/** Poll loop disabled: every case drives recovery explicitly. */
class RetargetTestChannel extends GithubChannel {
  protected override startPollLoop(): void {}
}

describe('GithubChannel bound-session retarget fan-out', () => {
  let channel: RetargetTestChannel;
  let boundSessions: { listPrBindings: Mock; deliverPrompt: Mock };
  let savedQwenHome: string | undefined;

  const commentWatchConfig = {
    deliverToBoundSessions: true,
    prCommentWatch: true,
  };

  beforeEach(() => {
    savedQwenHome = process.env.QWEN_HOME;
    process.env.QWEN_HOME = mkdtempSync(join(tmpdir(), 'qwen-gh-retarget-'));
    vi.clearAllMocks();
    boundSessions = {
      listPrBindings: vi
        .fn()
        .mockResolvedValue({ bindings: [makeBinding()], partial: false }),
      deliverPrompt: vi.fn().mockResolvedValue(undefined),
    };
    mockOctokit.rest.users.getAuthenticated.mockResolvedValue({
      data: { id: 99999, login: 'test-bot' },
    });
    mockOctokit.rest.activity.markNotificationsAsRead.mockResolvedValue({});
    mockOctokit.rest.issues.createComment.mockResolvedValue({});
    mockOctokit.rest.repos.getCombinedStatusForRef.mockResolvedValue({
      data: { state: 'success', total_count: 0 },
    });
  });

  afterEach(() => {
    channel?.disconnect();
    rmSync(process.env.QWEN_HOME!, { recursive: true, force: true });
    if (savedQwenHome === undefined) delete process.env.QWEN_HOME;
    else process.env.QWEN_HOME = savedQwenHome;
  });

  async function initChannel(
    configOverrides: Record<string, unknown>,
    options?: { boundSessions?: ChannelBoundSessions },
  ): Promise<void> {
    channel = new RetargetTestChannel(
      'test-github',
      makeConfig(configOverrides),
      makeBridge(),
      options,
    );
    await channel.connect();
    channel.disconnect();
    (channel as unknown as { cursor: { lastProcessedAt: string } }).cursor = {
      lastProcessedAt: '2026-07-01T00:00:00.000Z',
    };
    vi.clearAllMocks();
    boundSessions.listPrBindings.mockResolvedValue({
      bindings: [makeBinding()],
      partial: false,
    });
    mockOctokit.rest.activity.markNotificationsAsRead.mockResolvedValue({});
    mockOctokit.rest.issues.createComment.mockResolvedValue({});
    mockOctokit.rest.repos.getCombinedStatusForRef.mockResolvedValue({
      data: { state: 'success', total_count: 0 },
    });
  }

  it('carries the carrier completed slot marks through a retarget so a finished role is never re-claimed', async () => {
    await initChannel(
      {
        ...commentWatchConfig,
        boundSessionActions: {
          'fix:comment': 'Fix it.',
          'review:comment': 'Review it.',
        },
      },
      { boundSessions },
    );
    // Hold every delivery queue-full so the retargeted carrier stays on
    // disk and its durable fanout can be inspected.
    boundSessions.deliverPrompt.mockImplementation(async (id: string) => {
      throw new BoundSessionQueueFullError(id);
    });
    const makePr = (role: 'fix' | 'review') => ({
      number: 42,
      url: 'https://github.com/owner/repo/pull/42',
      state: 'open',
      role,
    });
    // The fix slot already accepted on this carrier (markFanoutSlotCompleted
    // wrote it) and its sibling is gone; the bounded ring holds nothing, so
    // only the durable mark can stop reconstruction from re-claiming it.
    writeInboundTasks([
      makeInboundTaskRecord({
        id: 'bp-fanout-completed-slot',
        issueNumber: 42,
        state: 'failed',
        attempts: 0,
        deferCount: 1,
        backpressure: true,
        privateOnly: true,
        fanout: [
          { sessionId: 'old-reviewer', role: 'review' },
          { sessionId: 'old-fixer', role: 'fix', completed: true },
        ],
        source: {
          chatId: 'owner/repo',
          threadId: 'pr:42',
          messageId: 'IC_675',
        },
        envelope: {
          ...makeInboundTaskRecord().envelope,
          threadId: 'pr:42',
          messageId: 'IC_675',
          metadata: 'Trigger: comment.',
        },
        dedupe: { dispatchedComments: ['IC_675'] },
      }),
    ]);
    boundSessions.listPrBindings.mockResolvedValue({
      bindings: [
        makeBinding({
          sessionId: 'reviewer-R',
          updatedAt: '2026-07-03T00:00:00.000Z',
          prs: [makePr('review')],
        }),
        makeBinding({
          sessionId: 'fixer-F',
          updatedAt: '2026-07-02T00:00:00.000Z',
          prs: [makePr('fix')],
        }),
      ],
      partial: false,
    });
    const recovery = channel as unknown as {
      refreshBoundSessions: () => Promise<void>;
      recoverInboundTasks: () => Promise<void>;
    };
    await recovery.refreshBoundSessions();
    await recovery.recoverInboundTasks();

    const persisted = readInboundTasks();
    const carrier = persisted.find(
      (record) => record['id'] === 'bp-fanout-completed-slot',
    )!;
    const fanout = carrier['fanout'] as Array<Record<string, unknown>>;
    expect(fanout).toHaveLength(2);
    expect(fanout.find((slot) => slot['role'] === 'fix')?.['completed']).toBe(
      true,
    );
    // The completed role must never gain a task from this retarget.
    expect(
      persisted.filter(
        (record) =>
          (record['delivery'] as { role?: string } | undefined)?.role === 'fix',
      ),
    ).toHaveLength(0);
  });

  it('never delivers the carrier into a completed slot that resolves first (R1-1)', async () => {
    await initChannel(
      {
        ...commentWatchConfig,
        boundSessionActions: {
          'fix:comment': 'Fix it.',
          'review:comment': 'Review it.',
        },
      },
      { boundSessions },
    );
    boundSessions.deliverPrompt.mockImplementation(async (id: string) => {
      throw new BoundSessionQueueFullError(id);
    });
    const makePr = (role: 'fix' | 'review') => ({
      number: 42,
      url: 'https://github.com/owner/repo/pull/42',
      state: 'open',
      role,
    });
    writeInboundTasks([
      makeInboundTaskRecord({
        id: 'bp-completed-slot-first',
        issueNumber: 42,
        state: 'failed',
        attempts: 0,
        deferCount: 1,
        backpressure: true,
        privateOnly: true,
        fanout: [
          { sessionId: 'old-fixer', role: 'fix', completed: true },
          { sessionId: 'old-reviewer', role: 'review' },
        ],
        source: {
          chatId: 'owner/repo',
          threadId: 'pr:42',
          messageId: 'IC_678',
        },
        envelope: {
          ...makeInboundTaskRecord().envelope,
          threadId: 'pr:42',
          messageId: 'IC_678',
          metadata: 'Trigger: comment.',
        },
        dedupe: { dispatchedComments: ['IC_678'] },
      }),
    ]);
    // The finished role is enumerated FIRST, so targets[0] is the completed
    // slot: picking the carrier's delivery before consulting slot state
    // would inject the comment into fixer-F a second time.
    boundSessions.listPrBindings.mockResolvedValue({
      bindings: [
        makeBinding({
          sessionId: 'fixer-F',
          updatedAt: '2026-07-03T00:00:00.000Z',
          prs: [makePr('fix')],
        }),
        makeBinding({
          sessionId: 'reviewer-R',
          updatedAt: '2026-07-02T00:00:00.000Z',
          prs: [makePr('review')],
        }),
      ],
      partial: false,
    });
    const recovery = channel as unknown as {
      refreshBoundSessions: () => Promise<void>;
      recoverInboundTasks: () => Promise<void>;
    };
    await recovery.refreshBoundSessions();
    await recovery.recoverInboundTasks();

    // Positive half: the comment must be delivered, not dropped. A
    // retire-instead-of-skip over-filter still lets a sibling reach
    // reviewer-R, so the discriminating assertion is that the carrier was
    // NOT retired to the dead-letter file.
    expect(existsSync(boundDeadLetterPath())).toBe(false);
    expect(
      boundSessions.deliverPrompt.mock.calls.map((call) => call[0]),
    ).toContain('reviewer-R');
    expect(
      boundSessions.deliverPrompt.mock.calls.map((call) => call[0]),
    ).not.toContain('fixer-F');
    expect(
      readInboundTasks().filter(
        (record) =>
          (record['delivery'] as { role?: string } | undefined)?.role === 'fix',
      ),
    ).toHaveLength(0);
  });

  it('carries a finished mark for a role absent from this pass and never re-claims it (R1-2)', async () => {
    await initChannel(
      {
        ...commentWatchConfig,
        boundSessionActions: {
          'fix:comment': 'Fix it.',
          'review:comment': 'Review it.',
        },
      },
      { boundSessions },
    );
    boundSessions.deliverPrompt.mockImplementation(async (id: string) => {
      throw new BoundSessionQueueFullError(id);
    });
    const makePr = (role: 'fix' | 'review') => ({
      number: 42,
      url: 'https://github.com/owner/repo/pull/42',
      state: 'open',
      role,
    });
    writeInboundTasks([
      makeInboundTaskRecord({
        id: 'bp-carried-mark',
        issueNumber: 42,
        state: 'failed',
        attempts: 0,
        deferCount: 1,
        backpressure: true,
        privateOnly: true,
        fanout: [
          { sessionId: 'old-fixer', role: 'fix', completed: true },
          { sessionId: 'old-reviewer', role: 'review' },
        ],
        source: {
          chatId: 'owner/repo',
          threadId: 'pr:42',
          messageId: 'IC_679',
        },
        envelope: {
          ...makeInboundTaskRecord().envelope,
          threadId: 'pr:42',
          messageId: 'IC_679',
          metadata: 'Trigger: comment.',
        },
        dedupe: { dispatchedComments: ['IC_679'] },
      }),
    ]);
    const recovery = channel as unknown as {
      refreshBoundSessions: () => Promise<void>;
      recoverInboundTasks: () => Promise<void>;
    };
    // Pass 1: only review resolves, so the finished fix slot is absent from
    // targets. Its durable mark must still be persisted.
    boundSessions.listPrBindings.mockResolvedValue({
      bindings: [
        makeBinding({ sessionId: 'reviewer-R', prs: [makePr('review')] }),
      ],
      partial: false,
    });
    await recovery.refreshBoundSessions();
    await recovery.recoverInboundTasks();
    const carrier = readInboundTasks().find(
      (record) => record['id'] === 'bp-carried-mark',
    )!;
    const kept = carrier['fanout'] as Array<Record<string, unknown>>;
    expect(kept.find((s) => s['role'] === 'fix')?.['completed']).toBe(true);

    // Pass 2: the fix binding returns while the carrier is still parked.
    // The queue-full rollback keeps `delivery`, and the retarget branch is
    // gated on `!task.delivery`, so clear it the way the gone-fallback
    // deferral does — otherwise pass 2 only re-attempts reviewer-R and
    // never reaches mergeFanoutSlots at all.
    const parked = readInboundTasks().find(
      (record) => record['id'] === 'bp-carried-mark',
    )!;
    writeInboundTasks([{ ...parked, delivery: undefined, backpressure: true }]);
    boundSessions.deliverPrompt.mockClear();
    // Enumerate the finished role FIRST: binding order is arbitrary, so a
    // retarget that consults targets[0] instead of the pending list would
    // retire the carrier here rather than skip to the unfinished slot.
    boundSessions.listPrBindings.mockResolvedValue({
      bindings: [
        makeBinding({ sessionId: 'fixer-F', prs: [makePr('fix')] }),
        makeBinding({ sessionId: 'reviewer-R', prs: [makePr('review')] }),
      ],
      partial: false,
    });
    await recovery.refreshBoundSessions();
    await recovery.recoverInboundTasks();
    // Positive half: the retarget ran and the comment was not dropped.
    // The dead-letter check is what distinguishes skip-to-next-pending
    // from retire-instead-of-skip.
    expect(existsSync(boundDeadLetterPath())).toBe(false);
    expect(
      readInboundTasks().find((r) => r['id'] === 'bp-carried-mark'),
    ).toBeDefined();
    expect(
      boundSessions.deliverPrompt.mock.calls.map((call) => call[0]),
    ).toContain('reviewer-R');
    expect(
      boundSessions.deliverPrompt.mock.calls.map((call) => call[0]),
    ).not.toContain('fixer-F');
    expect(
      readInboundTasks().filter(
        (record) =>
          (record['delivery'] as { role?: string } | undefined)?.role === 'fix',
      ),
    ).toHaveLength(0);
  });

  it('retires a carrier whose resolved slots are all settled (R2-4)', async () => {
    await initChannel(
      {
        ...commentWatchConfig,
        boundSessionActions: { 'fix:comment': 'Fix it.' },
      },
      { boundSessions },
    );
    writeInboundTasks([
      makeInboundTaskRecord({
        id: 'bp-all-settled',
        issueNumber: 42,
        state: 'failed',
        attempts: 0,
        deferCount: 1,
        backpressure: true,
        privateOnly: true,
        fanout: [{ sessionId: 'old-fixer', role: 'fix', completed: true }],
        source: {
          chatId: 'owner/repo',
          threadId: 'pr:42',
          messageId: 'IC_680',
        },
        envelope: {
          ...makeInboundTaskRecord().envelope,
          threadId: 'pr:42',
          messageId: 'IC_680',
          metadata: 'Trigger: comment.',
        },
        dedupe: { dispatchedComments: ['IC_680'] },
      }),
    ]);
    boundSessions.listPrBindings.mockResolvedValue({
      bindings: [
        makeBinding({
          sessionId: 'fixer-F',
          prs: [
            {
              number: 42,
              url: 'https://github.com/owner/repo/pull/42',
              state: 'open',
              role: 'fix',
            },
          ],
        }),
      ],
      partial: false,
    });
    const recovery = channel as unknown as {
      refreshBoundSessions: () => Promise<void>;
      recoverInboundTasks: () => Promise<void>;
    };
    await recovery.refreshBoundSessions();
    await recovery.recoverInboundTasks();
    await channel.whenPublicTasksIdle();

    // Every resolved slot is settled: retire privately, never publish.
    expect(boundSessions.deliverPrompt).not.toHaveBeenCalled();
    // Retiring the only task removes the store file entirely.
    expect(existsSync(inboundTaskPath())).toBe(false);
    const lines = readFileSync(boundDeadLetterPath(), 'utf-8')
      .trim()
      .split('\n');
    expect(JSON.parse(lines.at(-1)!)['reason']).toBe(
      'all resolved bound fan-out slots are already settled',
    );
  });

  it('clears a stale multi-target fanout when a retarget resolves a single winner', async () => {
    await initChannel(
      {
        ...commentWatchConfig,
        boundSessionActions: { 'review:comment': 'Review it.' },
      },
      { boundSessions },
    );
    boundSessions.deliverPrompt.mockImplementation(async (id: string) => {
      throw new BoundSessionQueueFullError(id);
    });
    writeInboundTasks([
      makeInboundTaskRecord({
        id: 'bp-fanout-single-winner',
        issueNumber: 42,
        state: 'failed',
        attempts: 0,
        deferCount: 1,
        backpressure: true,
        privateOnly: true,
        fanout: [
          { sessionId: 'old-reviewer', role: 'review' },
          { sessionId: 'old-fixer', role: 'fix' },
        ],
        source: {
          chatId: 'owner/repo',
          threadId: 'pr:42',
          messageId: 'IC_676',
        },
        envelope: {
          ...makeInboundTaskRecord().envelope,
          threadId: 'pr:42',
          messageId: 'IC_676',
          metadata: 'Trigger: comment.',
        },
        dedupe: { dispatchedComments: ['IC_676'] },
      }),
    ]);
    boundSessions.listPrBindings.mockResolvedValue({
      bindings: [
        makeBinding({
          sessionId: 'reviewer-R',
          prs: [
            {
              number: 42,
              url: 'https://github.com/owner/repo/pull/42',
              state: 'open',
              role: 'review',
            },
          ],
        }),
      ],
      partial: false,
    });
    const recovery = channel as unknown as {
      refreshBoundSessions: () => Promise<void>;
      recoverInboundTasks: () => Promise<void>;
    };
    await recovery.refreshBoundSessions();
    await recovery.recoverInboundTasks();

    const carrier = readInboundTasks().find(
      (record) => record['id'] === 'bp-fanout-single-winner',
    )!;
    expect(carrier['fanout']).toBeUndefined();
  });

  it('resolves the legacy author-excluded retarget in one follower scan', async () => {
    await initChannel({ ...commentWatchConfig }, { boundSessions });
    writeInboundTasks([
      makeInboundTaskRecord({
        id: 'bp-legacy-one-scan',
        issueNumber: 42,
        state: 'failed',
        attempts: 0,
        deferCount: 1,
        backpressure: true,
        privateOnly: true,
        authorExclude: ['author-A'],
        source: {
          chatId: 'owner/repo',
          threadId: 'pr:42',
          messageId: 'IC_677',
        },
        envelope: {
          ...makeInboundTaskRecord().envelope,
          threadId: 'pr:42',
          messageId: 'IC_677',
          metadata: 'Trigger: comment.',
        },
        dedupe: { dispatchedComments: ['IC_677'] },
      }),
    ]);
    boundSessions.listPrBindings.mockResolvedValue({
      bindings: [
        makeBinding({
          sessionId: 'author-A',
          prs: [
            {
              number: 42,
              url: 'https://github.com/owner/repo/pull/42',
              state: 'open',
            },
          ],
        }),
      ],
      partial: false,
    });
    const recovery = channel as unknown as {
      refreshBoundSessions: () => Promise<void>;
      recoverInboundTasks: () => Promise<void>;
      boundFollowersOf: (chatId: string, issueNumber: number) => unknown[];
    };
    await recovery.refreshBoundSessions();
    const scanSpy = vi.spyOn(recovery, 'boundFollowersOf');
    let scans = -1;
    try {
      await recovery.recoverInboundTasks();
      // Read the count before mockRestore, which clears the call log.
      scans = scanSpy.mock.calls.length;
    } finally {
      scanSpy.mockRestore();
    }
    expect(scans).toBe(1);
    expect(readFileSync(boundDeadLetterPath(), 'utf-8')).toContain(
      'all matching bound sessions authored this comment (authorExclude)',
    );
  });

  it('derives store paths through the adapter own encoding, including names that need sanitising (R3-1)', async () => {
    await initChannel({ ...commentWatchConfig });
    const productionPath = (
      channel as unknown as { channelFilePath: (suffix: string) => string }
    ).channelFilePath;
    // The adapter sanitises the display segment and cuts it at 200 characters,
    // while hashing the raw name. A channel name outside [A-Za-z0-9_-] is the
    // case where an unencoded copy reads a file nothing ever wrote, which is
    // exactly what makes a negative dead-letter assertion pass vacuously.
    for (const name of ['test-github', 'gh.alpha', 'a/b c']) {
      const receiver = { name, config: { cwd: '/tmp/test' } };
      expect(inboundTaskPath('/tmp/test', name)).toBe(
        productionPath.call(receiver, 'github-inbound-tasks.json'),
      );
      expect(boundDeadLetterPath('/tmp/test', name)).toBe(
        productionPath.call(receiver, 'github-bound-deadletter.jsonl'),
      );
    }
  });

  it('installs the shared Octokit stub, including the surface a trigger lookup needs (R3-2)', () => {
    // Both suites install the same factory, so a stub one suite needs is there
    // for the other. listEvents and the hook.wrap recorder are the two the
    // split-out copy was missing; without them a case reaching the direct
    // trigger lookup throws from the unstubbed mock.
    expect(vi.isMockFunction(mockOctokit.rest.issues.listEvents)).toBe(true);
    expect(vi.isMockFunction(mockOctokit.hook.wrap)).toBe(true);
    mockOctokit.hook.wrap('request', () => {});
    expect(mockOctokit.__requestHookName).toBe('request');
  });
});
