import { expect, test } from './utils/test';
import { createSessionListDensityScenario } from './utils/sessionListDensityFixture';
import {
  FIXED_CAPTURE_TIME,
  gotoSession,
  installScenario,
  resolveBaseURL,
} from './visuals/harness';

test('a blocked direct upstream keeps its warning visible on phones', async ({
  page,
}, testInfo) => {
  const scenario = createSessionListDensityScenario();
  const current = scenario.sessions[0]!;
  const delivery = {
    number: 52483,
    url: 'https://github.com/QwenLM/qwen-code/pull/52483',
    state: 'open' as const,
    activity: {
      observedAt: FIXED_CAPTURE_TIME.toISOString(),
      checks: 'failing' as const,
    },
  };
  scenario.sessions.push({
    ...current,
    sessionId: 'upstream',
    displayName: 'Upstream',
    prs: [delivery, { ...delivery, role: 'verify' }],
  });
  current.dependsOnSessionIds = ['upstream'];
  const daemon = await installScenario(
    page,
    scenario,
    resolveBaseURL(testInfo),
  );
  await gotoSession(page, scenario, daemon, 'dark');
  const pill = page.getByTestId('chat-header-session-stack');
  await expect(pill).toHaveAccessibleName(/#52483 · Checks failing/);
  await expect(
    pill.locator('[data-web-shell-stack-blocker="ci"]'),
  ).toBeVisible();
});

test('Stacked child rows keep ink breathing room after the position pill', async ({
  page,
}, testInfo) => {
  const scenario = createSessionListDensityScenario();
  const parent = scenario.sessions[0]!;
  parent.displayName = 'stack-parent';
  parent.prs = [];
  parent.worktree = undefined;
  const at = (mins: number) =>
    new Date(FIXED_CAPTURE_TIME.getTime() - mins * 60_000).toISOString();
  const pr = (number: number, head: string, base?: string) => ({
    number,
    state: 'open' as const,
    url: `https://github.com/QwenLM/qwen-code/pull/${number}`,
    headRefName: head,
    ...(base ? { baseRefName: base } : {}),
  });
  scenario.sessions.push(
    {
      ...parent,
      sessionId: 'stack-b',
      displayName: 'stack-b',
      parentSessionId: parent.sessionId,
      updatedAt: at(12),
      prs: [pr(52484, 'feat/stack-b')],
      worktree: { slug: 'wt-b', path: '/tmp/wt-b', branch: 'feat/stack-b' },
    },
    {
      ...parent,
      sessionId: 'stack-c',
      displayName: 'stack-c',
      parentSessionId: parent.sessionId,
      updatedAt: at(20),
      prs: [pr(52485, 'feat/stack-c', 'feat/stack-b')],
      worktree: {
        slug: 'wt-c',
        path: '/tmp/wt-c',
        branch: 'feat/web-shell-sidebar-density-overflow',
      },
    },
    {
      // No PR: the pill's neighbour is the branch badge, which carries no
      // inline padding, so this row is the one that pins the 3px margin.
      ...parent,
      sessionId: 'stack-d',
      displayName: 'stack-d',
      parentSessionId: parent.sessionId,
      updatedAt: at(26),
      prs: [],
      worktree: {
        slug: 'wt-d',
        path: '/tmp/wt-d',
        branch: 'feat/stack-d',
        baseBranch: 'feat/stack-b',
      },
    },
  );
  await page.addInitScript(() =>
    localStorage.setItem('web-shell:session-layout', 'detailed'),
  );
  const daemon = await installScenario(
    page,
    scenario,
    resolveBaseURL(testInfo),
  );
  await gotoSession(page, scenario, daemon, 'dark');
  await page.getByRole('button', { name: 'Toggle menu' }).tap();
  await page.locator('[data-web-shell-session-tree-count]').first().tap();
  const pills = page.locator('[data-web-shell-session-stack]:visible');
  await expect(pills).toHaveCount(3);
  const kinds: string[] = [];
  for (const pill of await pills.all()) {
    const row = pill.locator('..').locator('..');
    await expect(row).toHaveCSS('height', '56px');
    // Ink gap, not box gap: the PR number carries its own inline padding, so
    // measuring to the element edge would overstate the breathing room.
    const measured = await pill.evaluate((el) => {
      const next = el.nextElementSibling!;
      const range = document.createRange();
      range.selectNodeContents(next);
      const rects = Array.from(range.getClientRects()).filter(
        (r) => r.width > 0,
      );
      return {
        kind: next.hasAttribute('data-web-shell-pr-badge') ? 'pr' : 'branch',
        // An empty rect list would make Math.min return Infinity and pass
        // vacuously, so carry the count out and assert on it.
        rectCount: rects.length,
        ink: rects.length
          ? Math.min(...rects.map((r) => r.left)) -
            el.getBoundingClientRect().right
          : null,
      };
    });
    expect(measured.rectCount).toBeGreaterThan(0);
    expect(measured.ink).toBeGreaterThanOrEqual(6);
    kinds.push(measured.kind);
  }
  expect(kinds.sort()).toEqual(['branch', 'pr', 'pr']);
});
