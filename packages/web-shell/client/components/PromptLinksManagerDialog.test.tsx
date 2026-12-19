/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import type {
  DaemonPromptLinkRecord,
  PromptLinkTransport,
} from '../utils/prompt-link-transport';
import { PromptLinksManagerDialog } from './PromptLinksManagerDialog';

let root: Root;

const sampleSentLink: DaemonPromptLinkRecord = {
  id: 'sentLinkId1234567890',
  text: 'Audit auth boundary',
  workspaceId: 'ws-1',
  createdAt: 1_700_000_000_000,
  maxUses: 1,
  createdBy: {
    kind: 'oauth',
    providerId: 'github',
    subject: '101',
    displayName: 'alice',
  },
  status: 'exhausted',
  usageStage: 'sent',
  openCount: 1,
  applyCount: 1,
  dismissCount: 0,
  sentCount: 1,
  lastEventAt: 1_700_000_060_000,
  events: [
    {
      kind: 'opened',
      at: 1_700_000_010_000,
      actor: {
        kind: 'oauth',
        providerId: 'github',
        subject: '202',
        displayName: 'bob',
      },
    },
    {
      kind: 'sent',
      at: 1_700_000_060_000,
      actor: {
        kind: 'oauth',
        providerId: 'github',
        subject: '202',
        displayName: 'bob',
      },
      sessionId: 'sess-77',
      workspaceCwd: '/repo/a',
      edited: true,
    },
  ],
};

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(document.createElement('div'));
  history.replaceState(null, '', '/app');
});

afterEach(() => act(() => root.unmount()));

function clickTestId(testId: string) {
  const el = document.body.querySelector(
    `[data-testid="${testId}"]`,
  ) as HTMLElement | null;
  expect(el, `missing ${testId}`).toBeTruthy();
  act(() => el!.click());
}

describe('PromptLinksManagerDialog', () => {
  it('creates a tracked link from draft and lists shared usage with session jump, revoke, and delete', async () => {
    const activeLink: DaemonPromptLinkRecord = {
      id: 'newLinkId12345678901',
      text: 'Check perf regression',
      workspaceId: 'ws-1',
      createdAt: 1_700_000_100_000,
      maxUses: 1,
      createdBy: {
        kind: 'oauth',
        providerId: 'github',
        subject: '101',
        displayName: 'alice',
      },
      status: 'active',
      usageStage: 'unused',
      openCount: 0,
      applyCount: 0,
      dismissCount: 0,
      sentCount: 0,
      events: [],
    };
    const transport: PromptLinkTransport = {
      list: vi.fn(async () => ({
        links: [sampleSentLink],
        currentActor: sampleSentLink.createdBy,
      })),
      create: vi.fn(async () => ({ link: activeLink })),
      get: vi.fn(),
      recordEvent: vi.fn(),
      revoke: vi.fn(async () => ({
        link: {
          ...activeLink,
          status: 'revoked',
          revokedAt: 1_700_000_200_000,
        },
      })),
      remove: vi.fn(async () => ({ deleted: true as const })),
    };
    const onOpenChange = vi.fn();
    const onOpenSession = vi.fn();

    act(() =>
      root.render(
        <I18nProvider language="zh-CN">
          <PromptLinksManagerDialog
            open
            onOpenChange={onOpenChange}
            transport={transport}
            initialDraft="Check perf regression"
            workspaceId="ws-1"
            onOpenSession={onOpenSession}
          />
        </I18nProvider>,
      ),
    );
    await act(async () => {
      await Promise.resolve();
    });

    // Create from pre-populated draft.
    clickTestId('prompt-links-create-submit');
    await act(async () => {
      await Promise.resolve();
    });
    expect(transport.create).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Check perf regression',
        workspaceId: 'ws-1',
        maxUses: 1,
      }),
    );
    expect(
      document.body.querySelector('[data-testid="prompt-links-created-url"]')
        ?.textContent,
    ).toContain('#promptLink=newLinkId12345678901');

    // Switch to Shared tab and inspect Bob's sent event + edited badge + jump button.
    clickTestId('prompt-links-tab-shared');
    expect(document.body.textContent).toContain('Audit auth boundary');
    expect(document.body.textContent).toContain('bob');
    expect(document.body.textContent).toContain('已发送');
    expect(document.body.textContent).toContain('已编辑');

    clickTestId(`prompt-link-revoke-${activeLink.id}`);
    await act(async () => {
      await Promise.resolve();
    });
    expect(transport.revoke).toHaveBeenCalledWith(activeLink.id);
    expect(document.body.textContent).toContain('已撤回');

    clickTestId(`prompt-link-delete-${activeLink.id}`);
    await act(async () => {
      await Promise.resolve();
    });
    expect(transport.remove).toHaveBeenCalledWith(activeLink.id);

    clickTestId(`prompt-link-open-session-${sampleSentLink.id}`);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onOpenSession).toHaveBeenCalledWith('sess-77', '/repo/a');
  });
});
