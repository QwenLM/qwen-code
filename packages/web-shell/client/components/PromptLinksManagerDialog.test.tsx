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

  it('hides the current-session target when the active session has no workspace cwd', async () => {
    const createdAny: DaemonPromptLinkRecord = {
      id: 'anyLinkId123456789012',
      text: 'General check',
      createdAt: 1_700_000_100_000,
      maxUses: 1,
      createdBy: { kind: 'local' },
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
        links: [],
        currentActor: { kind: 'local' },
      })),
      create: vi.fn(async () => ({ link: createdAny })),
      get: vi.fn(),
      recordEvent: vi.fn(),
      revoke: vi.fn(),
      remove: vi.fn(),
    };

    act(() =>
      root.render(
        <I18nProvider language="en">
          <PromptLinksManagerDialog
            open
            onOpenChange={() => {}}
            transport={transport}
            initialDraft="General check"
            sessionId="standalone-sess-1"
            cwd={undefined}
            workspaceId={undefined}
          />
        </I18nProvider>,
      ),
    );
    await act(async () => {
      await Promise.resolve();
    });

    const scopeSelect = document.body.querySelector(
      '[data-testid="prompt-links-scope-select"]',
    ) as HTMLSelectElement | null;
    expect(scopeSelect).toBeTruthy();
    const optionValues = Array.from(scopeSelect!.options).map((o) => o.value);
    expect(optionValues).not.toContain('session');
    expect(optionValues).not.toContain('workspace');
    expect(scopeSelect!.value).toBe('any');

    clickTestId('prompt-links-create-submit');
    await act(async () => {
      await Promise.resolve();
    });
    expect(transport.create).toHaveBeenCalledTimes(1);
    const createdPayload = (transport.create as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as {
      text: string;
      workspaceId?: string;
      sessionId?: string;
    };
    expect(createdPayload.text).toBe('General check');
    expect(createdPayload.workspaceId).toBeUndefined();
    expect(createdPayload.sessionId).toBeUndefined();
  });

  it('refuses session-scoped creation and resets scope if workspace cwd disappears while open', async () => {
    const transport: PromptLinkTransport = {
      list: vi.fn(async () => ({
        links: [],
        currentActor: { kind: 'local' },
      })),
      create: vi.fn(),
      get: vi.fn(),
      recordEvent: vi.fn(),
      revoke: vi.fn(),
      remove: vi.fn(),
    };

    act(() =>
      root.render(
        <I18nProvider language="en">
          <PromptLinksManagerDialog
            open
            onOpenChange={() => {}}
            transport={transport}
            initialDraft="Run workspace audit"
            sessionId="sess-ws-1"
            cwd="/repo/a"
            workspaceId="ws-1"
          />
        </I18nProvider>,
      ),
    );
    await act(async () => {
      await Promise.resolve();
    });

    const scopeSelect = document.body.querySelector(
      '[data-testid="prompt-links-scope-select"]',
    ) as HTMLSelectElement;
    expect(Array.from(scopeSelect.options).map((o) => o.value)).toContain(
      'session',
    );
    act(() => {
      scopeSelect.value = 'session';
      scopeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // Context switches to a standalone session without cwd while dialog stays open.
    act(() =>
      root.render(
        <I18nProvider language="en">
          <PromptLinksManagerDialog
            open
            onOpenChange={() => {}}
            transport={transport}
            initialDraft="Run workspace audit"
            sessionId="sess-standalone-2"
            cwd={undefined}
            workspaceId={undefined}
          />
        </I18nProvider>,
      ),
    );
    await act(async () => {
      await Promise.resolve();
    });

    // While still selected, the stale session option stays visible as disabled
    // instead of displaying "Any workspace" while state is still "session".
    expect(scopeSelect.value).toBe('session');
    const staleOption = Array.from(scopeSelect.options).find(
      (o) => o.value === 'session',
    );
    expect(staleOption?.disabled).toBe(true);

    clickTestId('prompt-links-create-submit');
    await act(async () => {
      await Promise.resolve();
    });
    expect(transport.create).not.toHaveBeenCalled();
    expect(
      document.body.querySelector('[role="alert"]')?.textContent,
    ).toContain('cannot receive prompt links');
    expect(scopeSelect.value).toBe('any');
    expect(Array.from(scopeSelect.options).map((o) => o.value)).not.toContain(
      'session',
    );
  });

  it('ignores a manual refresh snapshot that resolves after revoke', async () => {
    const activeLink: DaemonPromptLinkRecord = {
      id: 'raceLinkId12345678901',
      text: 'Audit race',
      workspaceId: 'ws-1',
      createdAt: 1_700_000_100_000,
      maxUses: 1,
      createdBy: { kind: 'local' },
      status: 'active',
      usageStage: 'unused',
      openCount: 0,
      applyCount: 0,
      dismissCount: 0,
      sentCount: 0,
      events: [],
    };
    let resolveRefresh:
      | ((value: {
          links: readonly DaemonPromptLinkRecord[];
          currentActor: { kind: 'local' };
        }) => void)
      | undefined;
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        links: [activeLink],
        currentActor: { kind: 'local' },
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRefresh = resolve;
          }),
      );
    const transport: PromptLinkTransport = {
      list,
      create: vi.fn(),
      get: vi.fn(),
      recordEvent: vi.fn(),
      revoke: vi.fn(async () => ({
        link: {
          ...activeLink,
          status: 'revoked' as const,
          revokedAt: 1_700_000_200_000,
        },
      })),
      remove: vi.fn(),
    };

    act(() =>
      root.render(
        <I18nProvider language="en">
          <PromptLinksManagerDialog
            open
            onOpenChange={() => {}}
            transport={transport}
            initialDraft="Audit race"
            workspaceId="ws-1"
          />
        </I18nProvider>,
      ),
    );
    await act(async () => {
      await Promise.resolve();
    });
    clickTestId('prompt-links-tab-shared');
    clickTestId('prompt-links-refresh');
    clickTestId(`prompt-link-revoke-${activeLink.id}`);
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain('Revoked');

    await act(async () => {
      resolveRefresh?.({
        links: [activeLink],
        currentActor: { kind: 'local' },
      });
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain('Revoked');
    expect(
      document.body.querySelector(
        `[data-testid="prompt-link-revoke-${activeLink.id}"]`,
      ),
    ).toBeNull();
  });

  it('tracks concurrent revoke and delete busy state independently', async () => {
    const makeLink = (id: string, text: string): DaemonPromptLinkRecord => ({
      id,
      text,
      workspaceId: 'ws-1',
      createdAt: 1_700_000_100_000,
      maxUses: 1,
      createdBy: { kind: 'local' },
      status: 'active',
      usageStage: 'unused',
      openCount: 0,
      applyCount: 0,
      dismissCount: 0,
      sentCount: 0,
      events: [],
    });
    const first = makeLink('busyLinkA12345678901', 'First busy link');
    const second = makeLink('busyLinkB12345678902', 'Second busy link');
    let resolveRevoke!: (value: { link: DaemonPromptLinkRecord }) => void;
    let resolveRemove!: (value: { deleted: true }) => void;
    const transport: PromptLinkTransport = {
      list: vi.fn(async () => ({
        links: [first, second],
        currentActor: { kind: 'local' as const },
      })),
      create: vi.fn(),
      get: vi.fn(),
      recordEvent: vi.fn(),
      revoke: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveRevoke = resolve;
          }),
      ),
      remove: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveRemove = resolve;
          }),
      ),
    };

    act(() =>
      root.render(
        <I18nProvider language="en">
          <PromptLinksManagerDialog
            open
            onOpenChange={() => {}}
            transport={transport}
            initialDraft="Audit busy"
            workspaceId="ws-1"
          />
        </I18nProvider>,
      ),
    );
    await act(async () => {
      await Promise.resolve();
    });
    clickTestId('prompt-links-tab-shared');
    clickTestId(`prompt-link-revoke-${first.id}`);
    clickTestId(`prompt-link-delete-${second.id}`);
    expect(
      (
        document.body.querySelector(
          `[data-testid="prompt-link-delete-${second.id}"]`,
        ) as HTMLButtonElement
      ).disabled,
    ).toBe(true);

    await act(async () => {
      resolveRevoke({
        link: { ...first, status: 'revoked', revokedAt: 1_700_000_200_000 },
      });
      await Promise.resolve();
    });
    expect(
      (
        document.body.querySelector(
          `[data-testid="prompt-link-delete-${second.id}"]`,
        ) as HTMLButtonElement
      ).disabled,
    ).toBe(true);

    await act(async () => {
      resolveRemove({ deleted: true });
      await Promise.resolve();
    });
    expect(
      document.body.querySelector(
        `[data-testid="prompt-link-row-${second.id}"]`,
      ),
    ).toBeNull();
  });

  it('falls back to legacy copy when the clipboard API rejects', async () => {
    const originalClipboard = navigator.clipboard;
    const originalExecCommand = Object.getOwnPropertyDescriptor(
      document,
      'execCommand',
    );
    const writeText = vi.fn(async () => {
      throw new Error('clipboard blocked');
    });
    const execCommand = vi.fn(() => true);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: execCommand,
    });
    try {
      const createdLink: DaemonPromptLinkRecord = {
        id: 'copyLinkId12345678901',
        text: 'Copy fallback',
        workspaceId: 'ws-1',
        createdAt: 1_700_000_100_000,
        maxUses: 1,
        createdBy: { kind: 'local' },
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
          links: [],
          currentActor: { kind: 'local' as const },
        })),
        create: vi.fn(async () => ({ link: createdLink })),
        get: vi.fn(),
        recordEvent: vi.fn(),
        revoke: vi.fn(),
        remove: vi.fn(),
      };
      act(() =>
        root.render(
          <I18nProvider language="en">
            <PromptLinksManagerDialog
              open
              onOpenChange={() => {}}
              transport={transport}
              initialDraft="Copy fallback"
              workspaceId="ws-1"
            />
          </I18nProvider>,
        ),
      );
      await act(async () => {
        await Promise.resolve();
      });
      clickTestId('prompt-links-create-submit');
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining('#promptLink=copyLinkId12345678901'),
      );
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(document.body.textContent).toContain('Copied');
    } finally {
      if (originalClipboard === undefined) {
        delete (navigator as unknown as Record<string, unknown>).clipboard;
      } else {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: originalClipboard,
        });
      }
      if (originalExecCommand) {
        Object.defineProperty(document, 'execCommand', originalExecCommand);
      } else {
        delete (document as unknown as Record<string, unknown>).execCommand;
      }
    }
  });
});
