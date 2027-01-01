// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedGitHubPrsDialogs } from './ManagedGitHubPrsDialogs';
import type { ManagedAgentSessionSummary } from './managed-agent-provider';
import type { ManagedGitHubPrsController } from './use-managed-github-prs';

it('keeps snapshots per binding and input per managed target', () => {
  const bind = vi.fn();
  const unbind = vi.fn();
  const refresh = vi.fn();
  const view = (
    sessionId: string,
    prs: ManagedAgentSessionSummary['prs'],
    workspaceId = 'repo',
    removing?: { number: number; url: string },
  ) => (
    <I18nProvider initialLanguage="en">
      <ManagedGitHubPrsDialogs
        sessions={[]}
        controller={
          {
            interactive: true,
            githubPrs: { refreshSessionPrs: refresh },
            bindPrTarget: { sessionId, workspace: { workspaceId }, prs },
            bindPrTriggerRef: { current: null },
            unbindingPrNumber: removing?.number ?? null,
            unbindingPrUrl: removing?.url,
            bindPrBusy: false,
            bind,
            unbind,
            closeBind: vi.fn(),
          } as unknown as ManagedGitHubPrsController
        }
      />
    </I18nProvider>
  );
  const a = { number: 7, url: 'https://github.com/org/a/pull/7' };
  const b = { number: 7, url: 'https://github.com/org/b/pull/7' };
  const observedAt = '2027-01-01T00:00:00Z';
  const commentsObservedAt = '2026-12-31T23:00:00Z';
  const { rerender } = render(view('first', [a, b]));
  const input = () => screen.getByRole<HTMLInputElement>('textbox');
  fireEvent.change(input(), { target: { value: '#123' } });
  rerender(
    view('first', [
      {
        ...a,
        activity: {
          observedAt,
          commentsObservedAt,
          unresolvedReviewThreads: 2,
          unresolvedReviewThreadsTruncated: true,
          checks: 'failing',
          reviewDecision: 'changes_requested',
          headSha: 'abc12345',
        },
      },
      b,
    ]),
  );
  expect(input().value).toBe('#123');
  const row = (repo: string) =>
    screen.getByText(repo).closest('li')!.textContent;
  expect(row('org/a')).toContain('Checks failing');
  expect(row('org/a')).toContain('Changes requested');
  expect(row('org/a')).toContain('abc1234');
  expect(row('org/a')).toContain('Unresolved threads: 2+');
  expect(row('org/a')).toContain(`Observed at: ${observedAt}`);
  expect(row('org/a')).toContain(`Comments observed at: ${commentsObservedAt}`);
  expect(row('org/b')).toContain('Unknown');
  expect(row('org/b')).not.toContain('Checks failing');
  rerender(view('first', [a, b], 'repo', a));
  const remove = (repo: string) =>
    screen.getByRole('button', { name: `Remove PR #7 (${repo})` });
  expect(remove('org/a').getAttribute('aria-busy')).toBe('true');
  expect(remove('org/b').hasAttribute('aria-busy')).toBe(false);
  rerender(
    view('second', [
      {
        ...b,
        activity: {
          observedAt,
          commentsObservedAt: observedAt,
          checks: 'none',
          reviewDecision: null,
          unresolvedReviewThreadsTruncated: true,
        },
      },
    ]),
  );
  expect(input().value).toBe('');
  expect(screen.getByRole('dialog').textContent).toContain('second');
  expect(row('org/b')).toContain('No checks');
  expect(row('org/b')).toContain('Unresolved threads: Unknown (incomplete)');
  expect(row('org/b')).not.toContain('Comments observed at');
  expect(row('org/b')).not.toContain('Approved');
  fireEvent.change(input(), { target: { value: '#456' } });
  rerender(view('second', [], 'other'));
  expect(input().value).toBe('');
  expect(screen.getByRole('dialog').textContent).toContain('other');
  expect(bind).not.toHaveBeenCalled();
  expect(unbind).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
});
