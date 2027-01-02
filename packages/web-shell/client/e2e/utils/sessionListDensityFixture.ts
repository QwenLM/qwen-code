import type { Locator } from '@playwright/test';
import type {
  DaemonSessionPrActivity,
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { FIXED_CAPTURE_TIME } from '../visuals/constants';
import { createWebShellDaemonScenario } from './mockDaemon';

export const LONG_SESSION_TITLE = '优化 iPhone 会话列表标题与拉取请求审阅流程';

const DEFAULT_CAPTURE_TIME = FIXED_CAPTURE_TIME.toISOString();

export function getCompactPrRowContentWidth(row: Locator): Promise<number> {
  return row.evaluate(
    (el) =>
      new Promise<number>((resolve) => {
        const observer = new ResizeObserver((entries) => {
          const entry = entries[0];
          if (!entry) return;
          observer.disconnect();
          resolve(entry.contentRect.width);
        });
        observer.observe(el);
      }),
  );
}

export function createPrAttentionActivity(
  observedAt = DEFAULT_CAPTURE_TIME,
  overrides: Partial<DaemonSessionPrActivity> = {},
): DaemonSessionPrActivity {
  return {
    observedAt,
    checks: 'failing',
    failingChecks: ['CI'],
    reviewDecision: 'changes_requested',
    ...overrides,
  };
}

export function createDensePrActivity(
  observedAt = DEFAULT_CAPTURE_TIME,
  overrides: Partial<DaemonSessionPrActivity> = {},
): DaemonSessionPrActivity {
  return createPrAttentionActivity(observedAt, {
    commentsObservedAt: observedAt,
    mergeable: 'conflicting',
    failingChecksTotal: 1234,
    unresolvedReviewThreads: 10_000,
    unresolvedReviewThreadsTruncated: true,
    ...overrides,
  });
}

export function createPrBinding(
  number: number,
  activity: DaemonSessionPrActivity = createPrAttentionActivity(),
): DaemonSessionPrInfo & { activity: DaemonSessionPrActivity } {
  return {
    number,
    url: `https://github.com/QwenLM/qwen-code/pull/${number}`,
    state: 'open',
    activity,
  };
}

export function createSessionListDensityScenario() {
  const workspaceCwd = '/tmp/qwen-web-shell-mobile-sidebar';
  const sessions: DaemonSessionSummary[] = [
    {
      sessionId: 'density-long-title',
      workspaceCwd,
      createdAt: '2026-07-03T00:00:00.000Z',
      updatedAt: '2026-07-03T00:00:00.000Z',
      displayName: LONG_SESSION_TITLE,
      clientCount: 1,
      hasActivePrompt: false,
      prs: [
        {
          number: 52484,
          state: 'open',
          url: 'https://github.com/QwenLM/qwen-code/pull/52484',
        },
      ],
    },
  ];
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'density-long-title',
    displayName: LONG_SESSION_TITLE,
    sessions,
  });
  scenario.capabilities.features.push(
    'session_organization',
    'session_archive',
    'session_archive_idle_guard',
  );
  return scenario;
}
