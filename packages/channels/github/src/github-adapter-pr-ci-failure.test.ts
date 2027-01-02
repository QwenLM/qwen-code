/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Adapter-level regressions for CI-failure notice routing:
 * 1) `dispatchEnvelope` flips `privateOnly` to `true` for verified CI failure
 *    notices when bound delivery is enabled and either a follower exists or the
 *    binding snapshot is incomplete, preventing public-channel leakage.
 * 2) `watchPrComments` in backlog-digest mode carries the verified `ciFailure`
 *    identity through `singleNoticeFields` into `deliverPrompt` so the digest
 *    shares the PR Watch `pr-ci:<sha256>` receipt, while explicit mentions keep
 *    the message-scoped key.
 *
 * Split out of `GithubAdapter.test.ts` so new suites do not grow that file.
 */
import { mkdtempSync, rmSync } from 'node:fs';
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
  type Envelope,
} from '@qwen-code/channel-base';
import { GithubChannel, type NotificationContext } from './GithubAdapter.js';
import {
  ciFailureKey,
  identifyNotice,
  type GithubEnvelope,
} from './pr-ci-failure.js';
import {
  makeBinding,
  makeBridge,
  makeConfig,
} from './__tests__/github-adapter-fixture.js';
import {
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
      issues: { createComment: Mock; listComments: Mock; get: Mock };
      pulls: { listReviewComments: Mock };
      repos: { getCombinedStatusForRef: Mock };
    };
    paginate: Mock;
  };
};
const mockOctokit = octokitModule.__mockOctokit;

const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';
const EXPECTED_FAILURE = {
  headSha: HEAD_SHA,
  runId: 9001,
  runAttempt: 2,
  workflowName: 'CI',
  checkName: 'unit tests',
};
const PATROL_BODY =
  'CI is failing because: unit tests failed\n\n' +
  '<details>\n<summary>中文说明</summary>\n\n' +
  'CI 失败原因：单测失败\n\n' +
  '</details>\n\n' +
  `<!-- qwen-ci-flaky-rerun v=5 pr=42 head=${HEAD_SHA} run=9001 attempt=2 workflow=CI check=unit%20tests action=comment key=check-0123456789abcdef count=1 -->`;

const PATROL_MENTION = PATROL_BODY.replace(
  'unit tests failed',
  '@test-bot unit tests failed',
);

class TestGithubChannel extends GithubChannel {
  protected override startPollLoop(): void {}
}

type InternalChannel = {
  refreshBoundSessions(): Promise<void>;
  dispatchEnvelope(
    envelope: GithubEnvelope,
    issueNumber: number,
    dedupe: Record<string, unknown>,
    privateOnly?: boolean,
  ): Promise<boolean>;
  runInboundTask(
    task: ReturnType<typeof readInboundTasks>[number],
  ): Promise<boolean>;
  readInboundTasks(): ReturnType<typeof readInboundTasks>;
  deliverToBoundSession(
    task: ReturnType<typeof readInboundTasks>[number],
  ): Promise<{ kind: string; reason?: string; sessionId?: string }>;
  processCommentLane(
    ctx: NotificationContext,
    onlyMentioned: boolean,
    directed?: boolean,
  ): Promise<void>;
  processAggregateLane(ctx: NotificationContext): Promise<void>;
  watchPrComments(
    key: string,
    chatId: string,
    number: number,
    budget: { remaining: number },
    digestMode: boolean,
  ): Promise<void>;
  prWatchState: {
    entries: Record<
      string,
      {
        commentBaseline?: string;
        commentSince?: string;
        commentLastFetchAt?: number;
        digestPending?: boolean;
        digestSizeArmed?: boolean;
        digestRendered?: string[];
        digestRetiredCount?: number;
      }
    >;
  };
};

describe('GithubChannel CI-failure notice routing', () => {
  let channel: TestGithubChannel;
  let boundSessions: { listPrBindings: Mock; deliverPrompt: Mock };
  let bridge: ReturnType<typeof makeBridge>;
  let savedQwenHome: string | undefined;

  beforeEach(() => {
    savedQwenHome = process.env.QWEN_HOME;
    process.env.QWEN_HOME = mkdtempSync(join(tmpdir(), 'qwen-gh-ci-notice-'));
    vi.clearAllMocks();
    bridge = makeBridge();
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
  ): Promise<InternalChannel> {
    channel = new TestGithubChannel(
      'test-github',
      makeConfig(configOverrides),
      bridge,
      options,
    );
    await channel.connect();
    channel.disconnect();
    return channel as unknown as InternalChannel;
  }

  function makeCommentEnvelope(
    messageId: string,
    senderId: string,
    body: string,
  ): GithubEnvelope {
    return {
      channelName: 'test-github',
      senderId,
      senderName: senderId,
      chatId: 'owner/repo',
      threadId: 'pr:42',
      messageId,
      text: body,
      isGroup: true,
      isMentioned: true,
      isExplicitMention: false,
      isReplyToBot: false,
      metadata: 'Trigger: comment.',
    };
  }

  function notificationContext(
    reason: NotificationContext['reason'],
    lastReadAt: string | null = '2026-07-01T00:00:00.000Z',
  ): NotificationContext {
    return {
      chatId: 'owner/repo',
      threadId: 'pr:42',
      issueNumber: 42,
      lastReadAt,
      windowSince: '2026-07-01T00:00:00.000Z',
      boundaryComments: null,
      metaFloor: '2026-07-01T00:00:00.000Z',
      maxUpdatedAt: '2026-07-01T00:10:00.000Z',
      subjectTitle: 'PR 42',
      reason,
    };
  }

  function polledComment(
    id: number,
    body: string,
    type: 'User' | 'Bot' = 'User',
    login = type === 'Bot' ? 'app-account' : 'alice',
  ) {
    return {
      id,
      node_id: `comment-${id}`,
      user: { login, type },
      body,
      created_at: '2026-07-01T00:05:00.000Z',
    };
  }

  async function initBoundChannel(
    trustedCiBotLogin?: string,
  ): Promise<InternalChannel> {
    const internal = await initChannel(
      { deliverToBoundSessions: true, trustedCiBotLogin },
      { boundSessions },
    );
    await internal.refreshBoundSessions();
    return internal;
  }

  it.each([
    ['human mention', polledComment(1, '@test-bot please check'), 'human'],
    [
      'machine mention',
      polledComment(1, '@test-bot please check', 'Bot'),
      undefined,
    ],
    [
      'configured CI account mention',
      polledComment(1, PATROL_MENTION, 'User', 'PaTrOl'),
      undefined,
    ],
    ['unaddressed comment', polledComment(1, 'please check'), undefined],
    [
      'unknown author',
      { ...polledComment(1, '@test-bot please check'), user: undefined },
      undefined,
    ],
  ] as const)(
    'classifies bound input (%s)',
    async (_label, comment, attendance) => {
      const internal = await initBoundChannel('patrol');
      mockOctokit.paginate.mockResolvedValue([comment]);

      await internal.processCommentLane(
        notificationContext('comment'),
        false,
        true,
      );

      expect(boundSessions.deliverPrompt).toHaveBeenCalledOnce();
      expect(boundSessions.deliverPrompt.mock.calls[0]?.slice(2)).toEqual([
        'github:owner/repo:1',
        ...(attendance === undefined ? [] : [attendance]),
      ]);
    },
  );

  it.each([
    ['human', 'starter', 'User', ['human']],
    ['GitHub App bot', 'app-account', 'Bot', []],
    ['configured CI account', 'patrol', 'User', []],
  ] as const)(
    'classifies a bound first-contact body by a %s',
    async (_label, login, type, attendance) => {
      const internal = await initBoundChannel('PaTrOl');
      mockOctokit.paginate.mockResolvedValue([]);
      mockOctokit.rest.issues.get.mockResolvedValue({
        data: {
          title: 'First contact',
          body: '@test-bot please review',
          user: { login, type },
        },
      });

      await internal.processCommentLane(
        notificationContext('mention', null),
        true,
      );

      expect(boundSessions.deliverPrompt).toHaveBeenCalledOnce();
      expect(boundSessions.deliverPrompt.mock.calls[0]?.slice(3)).toEqual(
        attendance,
      );
    },
  );

  it.each([
    [
      'a machine mentions the bot beside an unaddressed human comment',
      'ambient human',
      polledComment(2, '@test-bot red build', 'Bot'),
      0,
      [],
    ],
    [
      'a human mentions the bot beside a machine mention',
      '@test-bot please review',
      polledComment(2, '@test-bot red build', 'Bot'),
      0,
      ['human'],
    ],
    [
      'the configured CI account mentions the bot beside an unaddressed human',
      'ambient human',
      polledComment(2, '@test-bot red build', 'User', 'Patrol'),
      0,
      [],
    ],
    [
      'a human and the configured CI account both mention the bot',
      '@test-bot please review',
      polledComment(2, '@test-bot red build', 'User', 'patrol'),
      0,
      ['human'],
    ],
    [
      'the only human mention is outside the rendered comment cap',
      '@test-bot please review',
      polledComment(2, '@test-bot red build', 'Bot'),
      20,
      [],
    ],
  ] as const)(
    'classifies a bound aggregate when %s',
    async (_label, firstBody, machineComment, trailing, attendance) => {
      const internal = await initBoundChannel('patrol');
      mockOctokit.paginate.mockResolvedValue([
        polledComment(1, firstBody),
        machineComment,
        ...Array.from({ length: trailing }, (_, index) =>
          polledComment(index + 3, 'ordinary update'),
        ),
      ]);

      await internal.processAggregateLane(notificationContext('comment'));

      expect(boundSessions.deliverPrompt).toHaveBeenCalledOnce();
      expect(boundSessions.deliverPrompt.mock.calls[0]?.slice(3)).toEqual(
        attendance,
      );
    },
  );

  it.each([
    ['alice', ['human']],
    ['patrol', []],
  ] as const)(
    'retries an undecided bound admission from %s with the same event and attendance',
    async (login, attendance) => {
      const internal = await initBoundChannel('patrol');
      boundSessions.deliverPrompt.mockRejectedValueOnce(
        new Error('request failed'),
      );
      mockOctokit.paginate.mockResolvedValue([
        polledComment(1, '@test-bot please check', 'User', login),
      ]);

      await internal.processCommentLane(notificationContext('mention'), true);
      const [task] = readInboundTasks();
      expect(task.attempts).toBe(1);
      await internal.runInboundTask(task);

      expect(
        boundSessions.deliverPrompt.mock.calls.map((call) => call.slice(2)),
      ).toEqual([
        ['github:owner/repo:1', ...attendance],
        ['github:owner/repo:1', ...attendance],
      ]);
    },
  );

  it.each([
    ['known legacy automation', { automated: true }, 'automated'],
    ['missing legacy source', {}, undefined],
    [
      'invalid legacy source',
      { automated: 'bad', inputSource: 'bad' },
      'automated',
    ],
    [
      'recognized legacy CI notice',
      { ciFailure: EXPECTED_FAILURE },
      'automated',
    ],
    [
      'stored mention from the configured CI account',
      {
        senderId: 'patrol',
        senderName: 'Patrol',
        inputSource: 'human-mention',
      },
      'automated',
    ],
  ] as const)(
    'keeps a legacy bound replay quiet (%s)',
    async (_label, stored, inputSource) => {
      const internal = await initBoundChannel('PaTrOl');
      const envelope = {
        ...makeCommentEnvelope('old', 'alice', 'please review my patch'),
        isExplicitMention: true,
      };
      writeInboundTasks([
        makeInboundTaskRecord({
          source: {
            chatId: envelope.chatId,
            threadId: 'pr:42',
            messageId: 'old',
          },
          envelope: { ...envelope, ...stored },
          delivery: { kind: 'bound-session', sessionId: 'bound-session' },
        }),
      ]);

      const [task] = internal.readInboundTasks();
      const {
        automated: _legacy,
        inputSource: _storedSource,
        ...legacyExtras
      } = stored as Record<string, unknown>;
      expect(task?.envelope).toEqual({
        ...envelope,
        ...legacyExtras,
        ...(inputSource ? { inputSource } : {}),
      });
      await internal.runInboundTask(task!);

      expect(boundSessions.deliverPrompt).toHaveBeenCalledExactlyOnceWith(
        'bound-session',
        expect.stringContaining('please review my patch'),
        'github:owner/repo:old',
      );
    },
  );

  it.each([
    ['comment', '@test-bot please check'],
    ['aggregate', '@test-bot please check'],
    ['aggregate', PATROL_BODY],
  ] as const)(
    'keeps updates by the configured CI account automated in the public %s lane (%#)',
    async (lane, body) => {
      const internal = await initChannel({
        trustedCiBotLogin: 'patrol',
        deliverToBoundSessions: false,
      });
      const handleInbound = vi
        .spyOn(
          channel as unknown as {
            handleInbound: (env: Envelope) => Promise<void>;
          },
          'handleInbound',
        )
        .mockResolvedValue(undefined);
      const ids = lane === 'comment' ? [1] : [1, 2];
      mockOctokit.paginate.mockResolvedValue(
        ids.map((id) => polledComment(id, body, 'User', 'Patrol')),
      );

      const ctx = notificationContext('comment');
      if (lane === 'comment') {
        await internal.processCommentLane(ctx, false, true);
      } else {
        await internal.processAggregateLane(ctx);
      }
      await channel.whenPublicTasksIdle();

      expect(handleInbound).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ inputSource: 'automated' }),
      );
    },
  );

  it('flips privateOnly to true for CI failure notices on incomplete bindings while leaving plain comments public', async () => {
    boundSessions.listPrBindings.mockResolvedValue({
      bindings: [],
      partial: true,
    });
    const internal = await initChannel(
      {
        deliverToBoundSessions: true,
        trustedCiBotLogin: 'patrol-bot',
      },
      { boundSessions },
    );
    const handleInboundSpy = vi
      .spyOn(
        channel as unknown as {
          handleInbound: (env: Envelope) => Promise<void>;
        },
        'handleInbound',
      )
      .mockResolvedValue(undefined);
    await internal.refreshBoundSessions();

    const notice = makeCommentEnvelope('IC_ci_1', 'patrol-bot', PATROL_BODY);
    notice.inputSource = 'automated';
    identifyNotice(notice, 'patrol-bot', PATROL_BODY, 42, 'https://github.com');
    expect(notice.ciFailure).toBeDefined();

    await internal.dispatchEnvelope(notice, 42, {}, false);
    const plain = makeCommentEnvelope(
      'IC_plain_1',
      'alice',
      'please take a look',
    );
    await internal.dispatchEnvelope(plain, 42, {}, false);

    const tasks = readInboundTasks();
    const noticeTask = tasks.find((t) => t.source.messageId === 'IC_ci_1');
    const plainTask = tasks.find((t) => t.source.messageId === 'IC_plain_1');
    expect(noticeTask?.privateOnly).toBe(true);
    expect(noticeTask?.envelope?.inputSource).toBe('automated');
    expect(plainTask?.privateOnly).toBeFalsy();
    expect(handleInboundSpy).not.toHaveBeenCalled();

    // Once bindings become complete with no followers, the private-only CI
    // notice retires without touching public handleInbound, whereas the plain
    // comment falls through to public delivery.
    boundSessions.listPrBindings.mockResolvedValue({
      bindings: [],
      partial: false,
    });
    await internal.refreshBoundSessions();
    await internal.runInboundTask(noticeTask!);
    expect(handleInboundSpy).not.toHaveBeenCalled();

    await internal.runInboundTask(plainTask!);
    expect(handleInboundSpy).toHaveBeenCalledTimes(1);
    expect(handleInboundSpy).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: 'IC_plain_1' }),
    );
  });

  it('marks followed CI failure notices privateOnly and uses the shared pr-ci receipt on bound delivery', async () => {
    boundSessions.listPrBindings.mockResolvedValue({
      bindings: [
        makeBinding({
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
    boundSessions.deliverPrompt.mockRejectedValue(
      new BoundSessionQueueFullError('bound-session'),
    );
    const internal = await initChannel(
      {
        deliverToBoundSessions: true,
        trustedCiBotLogin: 'patrol-bot',
      },
      { boundSessions },
    );
    await internal.refreshBoundSessions();

    const notice = makeCommentEnvelope('IC_ci_2', 'patrol-bot', PATROL_BODY);
    identifyNotice(notice, 'patrol-bot', PATROL_BODY, 42, 'https://github.com');
    await internal.dispatchEnvelope(notice, 42, {}, false);

    const plain = makeCommentEnvelope('IC_plain_2', 'alice', 'ping');
    await internal.dispatchEnvelope(plain, 42, {}, false);

    const tasks = readInboundTasks();
    const noticeTask = tasks.find((t) => t.source.messageId === 'IC_ci_2');
    const plainTask = tasks.find((t) => t.source.messageId === 'IC_plain_2');
    expect(noticeTask?.privateOnly).toBe(true);
    expect(plainTask?.privateOnly).toBeFalsy();

    expect(boundSessions.deliverPrompt).toHaveBeenCalledWith(
      'bound-session',
      expect.any(String),
      ciFailureKey(
        { host: 'github.com', repo: 'owner/repo', number: 42 },
        EXPECTED_FAILURE,
        'fix',
      ),
    );
    expect(boundSessions.deliverPrompt).toHaveBeenCalledWith(
      'bound-session',
      expect.any(String),
      'github:owner/repo:IC_plain_2',
    );
  });

  it('preserves the shared pr-ci receipt in watchPrComments digest mode unless the comment explicitly mentions the bot', async () => {
    boundSessions.listPrBindings.mockResolvedValue({
      bindings: [
        makeBinding({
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
    const internal = await initChannel(
      {
        deliverToBoundSessions: true,
        prCommentWatch: true,
        trustedCiBotLogin: 'test-bot',
      },
      { boundSessions },
    );
    await internal.refreshBoundSessions();
    internal.prWatchState.entries['owner/repo#42'] = {
      commentBaseline: '2026-07-01T00:00:00.000Z',
      commentSince: '2026-07-01T00:00:00.000Z',
      digestPending: true,
    };

    mockOctokit.paginate.mockImplementation(async (endpoint: unknown) => {
      if (endpoint === mockOctokit.rest.issues.listComments) {
        return [
          {
            id: 101,
            node_id: 'IC_digest_ci_1',
            user: { login: 'test-bot' },
            body: PATROL_BODY,
            created_at: '2026-07-01T00:05:00.000Z',
            html_url: 'https://github.com/owner/repo/pull/42#issuecomment-101',
          },
        ];
      }
      return [];
    });

    await internal.watchPrComments(
      'owner/repo#42',
      'owner/repo',
      42,
      { remaining: 5 },
      true,
    );

    const expectedKey = ciFailureKey(
      { host: 'github.com', repo: 'owner/repo', number: 42 },
      EXPECTED_FAILURE,
      'fix',
    );
    expect(boundSessions.deliverPrompt).toHaveBeenCalledTimes(1);
    expect(boundSessions.deliverPrompt).toHaveBeenCalledWith(
      'bound-session',
      expect.any(String),
      expectedKey,
    );

    // Explicit @test-bot mention must NOT share the pr-ci receipt.
    boundSessions.deliverPrompt.mockClear();
    internal.prWatchState.entries['owner/repo#42'] = {
      commentBaseline: '2026-07-01T00:00:00.000Z',
      commentSince: '2026-07-01T00:05:00.000Z',
      digestPending: true,
    };
    const mentionedBody = PATROL_BODY.replace(
      'unit tests failed',
      '@test-bot unit tests failed',
    );
    mockOctokit.paginate.mockImplementation(async (endpoint: unknown) => {
      if (endpoint === mockOctokit.rest.issues.listComments) {
        return [
          {
            id: 102,
            node_id: 'IC_digest_mention_2',
            user: { login: 'test-bot' },
            body: mentionedBody,
            created_at: '2026-07-01T00:10:00.000Z',
            html_url: 'https://github.com/owner/repo/pull/42#issuecomment-102',
          },
        ];
      }
      return [];
    });

    await internal.watchPrComments(
      'owner/repo#42',
      'owner/repo',
      42,
      { remaining: 5 },
      true,
    );

    expect(boundSessions.deliverPrompt).toHaveBeenCalledTimes(1);
    const secondCallKey = boundSessions.deliverPrompt.mock.calls[0]?.[2];
    expect(boundSessions.deliverPrompt.mock.calls[0]).toHaveLength(3);
    expect(secondCallKey).toMatch(/^github:owner\/repo:comment-digest:42:/);
    expect(secondCallKey).not.toBe(expectedKey);
  });

  it('drives the real notification comment lane to identify a patrol notice without manual identifyNotice injection (R1-16)', async () => {
    boundSessions.listPrBindings.mockResolvedValue({
      bindings: [
        makeBinding({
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
    const internal = await initChannel(
      {
        deliverToBoundSessions: true,
        trustedCiBotLogin: 'patrol',
        groupPolicy: 'open',
        groups: { '*': { senders: 'allowlist', allowedUsers: ['patrol'] } },
      },
      { boundSessions },
    );
    await internal.refreshBoundSessions();
    mockOctokit.rest.issues.get.mockResolvedValue({
      data: {
        number: 42,
        title: 'PR 42',
        body: 'PR description',
        user: { login: 'alice', type: 'User' },
        state: 'open',
      },
    });
    const commentTs = '2026-07-01T00:05:00.000Z';
    const patrolComment = {
      id: 501,
      node_id: 'IC_lane_patrol_501',
      user: { login: 'patrol', type: 'User' },
      body: PATROL_BODY,
      created_at: commentTs,
      html_url: 'https://github.com/owner/repo/pull/42#issuecomment-501',
    };
    mockOctokit.rest.issues.listComments.mockResolvedValue({
      data: [patrolComment],
    });
    mockOctokit.paginate.mockResolvedValue([patrolComment]);

    await internal.processCommentLane(
      {
        chatId: 'owner/repo',
        threadId: 'pr:42',
        issueNumber: 42,
        lastReadAt: null,
        windowSince: '2026-07-01T00:00:00.000Z',
        boundaryComments: null,
        metaFloor: '2026-07-01T00:00:00.000Z',
        maxUpdatedAt: '2026-07-01T00:10:00.000Z',
        subjectTitle: 'PR 42',
        reason: 'comment',
      },
      true,
      false,
    );

    const expectedKey = ciFailureKey(
      { host: 'github.com', repo: 'owner/repo', number: 42 },
      EXPECTED_FAILURE,
      'fix',
    );
    expect(boundSessions.deliverPrompt).toHaveBeenCalledTimes(1);
    expect(boundSessions.deliverPrompt).toHaveBeenCalledWith(
      'bound-session',
      expect.any(String),
      expectedKey,
    );
    expect(mockOctokit.rest.issues.createComment).not.toHaveBeenCalled();
  });

  it('handles a patrol notice landing on the exact windowSince boundary second through NotificationContext.boundaryComments (R2-6)', async () => {
    boundSessions.listPrBindings.mockResolvedValue({
      bindings: [
        makeBinding({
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
    const internal = await initChannel(
      {
        deliverToBoundSessions: true,
        trustedCiBotLogin: 'patrol',
        groupPolicy: 'open',
        groups: { '*': { senders: 'allowlist', allowedUsers: ['patrol'] } },
      },
      { boundSessions },
    );
    await internal.refreshBoundSessions();
    mockOctokit.rest.issues.get.mockResolvedValue({
      data: {
        number: 42,
        title: 'PR 42',
        body: 'PR description',
        user: { login: 'alice', type: 'User' },
        state: 'open',
      },
    });
    const boundaryTs = '2026-07-01T00:05:00.000Z';
    const seenAtBoundary = {
      id: 501,
      node_id: 'IC_lane_seen_501',
      user: { login: 'patrol', type: 'User' },
      body: PATROL_BODY.replace('attempt=2', 'attempt=1'),
      created_at: boundaryTs,
      html_url: 'https://github.com/owner/repo/pull/42#issuecomment-501',
    };
    const unseenAtBoundary = {
      id: 502,
      node_id: 'IC_lane_unseen_502',
      user: { login: 'patrol', type: 'User' },
      body: PATROL_BODY,
      created_at: boundaryTs,
      html_url: 'https://github.com/owner/repo/pull/42#issuecomment-502',
    };
    mockOctokit.rest.issues.listComments.mockResolvedValue({
      data: [seenAtBoundary, unseenAtBoundary],
    });
    mockOctokit.paginate.mockResolvedValue([seenAtBoundary, unseenAtBoundary]);

    // Real NotificationContext with ReadonlySet boundaryComments: startsInWindow
    // calls boundaryComments.has(key), skipping IC_lane_seen_501 and delivering IC_lane_unseen_502.
    await internal.processCommentLane(
      {
        chatId: 'owner/repo',
        threadId: 'pr:42',
        issueNumber: 42,
        lastReadAt: null,
        windowSince: boundaryTs,
        boundaryComments: new Set(['IC_lane_seen_501']),
        metaFloor: boundaryTs,
        maxUpdatedAt: '2026-07-01T00:10:00.000Z',
        subjectTitle: 'PR 42',
        reason: 'comment',
      },
      true,
      false,
    );

    const expectedKey = ciFailureKey(
      { host: 'github.com', repo: 'owner/repo', number: 42 },
      EXPECTED_FAILURE,
      'fix',
    );
    expect(boundSessions.deliverPrompt).toHaveBeenCalledTimes(1);
    expect(boundSessions.deliverPrompt).toHaveBeenCalledWith(
      'bound-session',
      expect.any(String),
      expectedKey,
    );
    expect(mockOctokit.rest.issues.createComment).not.toHaveBeenCalled();
  });

  it('retires an unapproved pairing-mode CI notice privately with diagnostic stderr and no pairing code (R1-16)', async () => {
    boundSessions.listPrBindings.mockResolvedValue({
      bindings: [
        makeBinding({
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
    const internal = await initChannel(
      {
        deliverToBoundSessions: true,
        trustedCiBotLogin: 'patrol-bot',
        groupPolicy: 'pairing',
      },
      { boundSessions },
    );
    await internal.refreshBoundSessions();
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const deliverSpy = vi.spyOn(internal, 'deliverToBoundSession');
    try {
      const notice = makeCommentEnvelope(
        'IC_pair_1',
        'patrol-bot',
        PATROL_BODY,
      );
      identifyNotice(
        notice,
        'patrol-bot',
        PATROL_BODY,
        42,
        'https://github.com',
      );
      await internal.dispatchEnvelope(notice, 42, {}, false);

      expect(deliverSpy).toHaveBeenCalledTimes(1);
      const result = await deliverSpy.mock.results[0]?.value;
      expect(result).toEqual({
        kind: 'retired',
        reason: 'ci_notice_pairing_rejected',
      });
      expect(boundSessions.deliverPrompt).not.toHaveBeenCalled();
      expect(mockOctokit.rest.issues.createComment).not.toHaveBeenCalled();
      expect(
        stderrSpy.mock.calls.some(([line]) =>
          String(line).includes('requires pairing; retiring privately'),
        ),
      ).toBe(true);
    } finally {
      deliverSpy.mockRestore();
      stderrSpy.mockRestore();
    }
  });
});
