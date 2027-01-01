/**
 * Shared channel fixture for the GitHub adapter suites: the Octokit mock both
 * suites install, plus the config / bridge / binding builders they were each
 * copying. One copy means a stub added for one suite is available to the other,
 * which is the divergence that made the split-out suite throw on an unstubbed
 * `rest.issues.listEvents`.
 *
 * `vi.mock` factories are hoisted above imports, so a suite installs the mock
 * through an async factory that dynamically imports `createOctokitMock` — the
 * returned object must expose both `Octokit` and `__mockOctokit` because suites
 * read the latter off the mocked module namespace.
 */
import { vi, type Mock } from 'vitest';
import type {
  ChannelAgentBridge,
  ChannelConfig,
  PrBindingSummary,
} from '@qwen-code/channel-base';

export interface OctokitMock {
  rest: {
    users: { getAuthenticated: Mock };
    activity: {
      listNotificationsForAuthenticatedUser: Mock;
      markNotificationsAsRead: Mock;
    };
    issues: {
      listComments: Mock;
      listEvents: Mock;
      createComment: Mock;
      get: Mock;
    };
    reactions: {
      createForIssueComment: Mock;
      deleteForIssueComment: Mock;
    };
    pulls: { get: Mock; listReviewComments: Mock };
    checks: { listForRef: Mock };
    repos: { getCombinedStatusForRef: Mock };
  };
  paginate: Mock;
  hook: { wrap: Mock };
  __requestWrapper?: unknown;
  __requestHookName?: unknown;
}

export function createOctokitMock(): OctokitMock {
  const mock: OctokitMock = {
    rest: {
      users: { getAuthenticated: vi.fn() },
      activity: {
        listNotificationsForAuthenticatedUser: vi.fn(),
        markNotificationsAsRead: vi.fn(),
      },
      issues: {
        listComments: vi.fn(),
        listEvents: vi.fn(),
        createComment: vi.fn(),
        get: vi.fn(),
      },
      reactions: {
        createForIssueComment: vi.fn(),
        deleteForIssueComment: vi.fn(),
      },
      pulls: { get: vi.fn(), listReviewComments: vi.fn() },
      checks: { listForRef: vi.fn() },
      repos: { getCombinedStatusForRef: vi.fn() },
    },
    paginate: vi.fn(),
    // connect() registers a request hook to record the success-path budget.
    // Store the wrapper on a stable property (not the mock call log, which a
    // clearAllMocks wipes) so a test can feed it a response with rate-limit
    // headers.
    hook: {
      wrap: vi.fn((name: string, wrapper: unknown) => {
        mock.__requestWrapper = wrapper;
        mock.__requestHookName = name;
      }),
    },
  };
  return mock;
}

export function makeConfig(
  overrides: Record<string, unknown> = {},
): ChannelConfig & Record<string, unknown> {
  return {
    type: 'github',
    token: 'test-token',
    senderPolicy: 'open',
    allowedUsers: [],
    sessionScope: 'chat_thread',
    cwd: '/tmp/test',
    groupPolicy: 'open',
    dmPolicy: 'open',
    groups: { '*': {} },
    ...overrides,
  };
}

export function makeBridge(): ChannelAgentBridge {
  return {
    newSession: vi.fn().mockResolvedValue('session-1'),
    loadSession: vi.fn(),
    prompt: vi.fn().mockResolvedValue('response'),
    cancelSession: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    emit: vi.fn(),
  } as unknown as ChannelAgentBridge;
}

export function makeBinding(
  overrides: Partial<PrBindingSummary> = {},
): PrBindingSummary {
  return {
    sessionId: 'bound-session',
    workspaceCwd: '/tmp/test',
    updatedAt: '2026-07-02T00:00:00.000Z',
    prs: [
      {
        number: 42,
        url: 'https://github.com/owner/repo/pull/42',
        state: 'open',
      },
    ],
    ...overrides,
  };
}
