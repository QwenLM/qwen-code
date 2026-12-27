// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedSessionsPage } from './ManagedSessionsPage';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { stubMatchMedia } from './managed-right-panel.test-helpers';
import {
  emptyManagedEventStream,
  makeManagedSessionSummary,
  makeManagedSessionTranscript,
} from './managed-sessions-page.test-helpers';

vi.mock('../MessageList', () => ({ MessageList: () => null }));
vi.mock('../ChatEditor', () => ({ ChatEditor: () => null }));

it('requires explicit server support before exposing Managed Git', () => {
  const options = {
    baseUrl: 'https://managed.example',
    enableWorkspaceBinding: true,
    productScope: 'tenant:actor',
  };
  expect(createJavaManagedAgentProvider(options).workspaceGit).toBeUndefined();
  expect(
    createJavaManagedAgentProvider({ ...options, enableWorkspaceGit: true })
      .workspaceGit?.readWorkspaceGit,
  ).toBeTypeOf('function');
});

const cases = [
  'workspace',
  'session',
  'credentials',
  'claimed',
  'unsupported',
  'selected',
  'selected-session',
];
it.each(cases)(
  'respects Git capability, routing and focus: %s',
  async (kind) => {
    stubMatchMedia(true);
    const container = document.body.appendChild(document.createElement('div'));
    const slot = document.body.appendChild(document.createElement('aside'));
    const root = createRoot(container);
    const workspace = { workspaceId: 'ws', cwdRelative: '.' };
    const session = makeManagedSessionSummary('s1', {
      title: 'Task',
      workspace,
    });
    const discovery = kind.startsWith('selected');
    const selectedWorkspace = {
      workspaceId: 'ws',
      displayName: 'Project',
      state: 'active',
      defaultCwdRelative: 'src',
      canCreateSession: true,
    };
    const capabilities = vi.fn().mockResolvedValue({ gitInspect: false });
    const read = vi.fn().mockRejectedValue(new Error('Denied'));
    const provider: ManagedAgentProvider = {
      storageKey: 'git-menu',
      canCancel: false,
      workspaceGit: {
        readWorkspaceGit: vi.fn().mockRejectedValue(new Error('Unavailable')),
        getWorkspaceGitHubCredentialStatus: vi
          .fn()
          .mockResolvedValue({ source: 'none', configured: false }),
        setWorkspaceGitHubCredential: vi.fn(),
      },
      workspaceBinding: {
        agentId: 'agent',
        list: vi.fn().mockResolvedValue({
          data: [{ ...workspace, displayName: 'Project', state: 'active' }],
          defaultWorkspace: discovery ? selectedWorkspace : undefined,
          supported: true,
        }),
        get: vi.fn(),
        createEmpty: vi.fn(),
      },
      listSessions: vi.fn().mockResolvedValue({ sessions: [session] }),
      getSession: vi.fn().mockResolvedValue(session),
      getTranscript: vi.fn().mockResolvedValue(makeManagedSessionTranscript()),
      subscribeEvents: vi.fn().mockImplementation(emptyManagedEventStream),
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
    };
    async function press(el: HTMLElement, key: string) {
      await act(async () => {
        el.focus();
        el.dispatchEvent(
          new KeyboardEvent('keydown', {
            key,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
    }
    try {
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <ManagedSessionsPage
              sessionId={kind === 'selected' ? undefined : 's1'}
              onSelectSession={vi.fn()}
              managedAgentProvider={
                discovery
                  ? {
                      ...provider,
                      workspaceGit: undefined,
                      gitDiscovery: { capabilities, readWorkspaceGit: read },
                    }
                  : kind === 'unsupported'
                    ? { ...provider, workspaceGit: undefined }
                    : provider
              }
              navigationTarget={slot}
            />
          </I18nProvider>,
        ),
      );
      if (kind === 'unsupported') {
        expect(slot.textContent).toContain('Project');
        expect(slot.textContent).toContain('Task');
        expect(slot.querySelector('[aria-label="Git: Project"]')).toBeNull();
        expect(
          slot.querySelector('[aria-label="Session actions: Task"]'),
        ).toBeNull();
        return;
      }
      const label = kind.endsWith('session')
        ? 'Session actions: Task'
        : 'Git: Project';
      const trigger = slot.querySelector<HTMLButtonElement>(
        `[aria-label="${label}"]`,
      )!;
      await press(trigger, 'Enter');
      const item = Array.from(
        document.querySelectorAll<HTMLElement>('[role=menuitem]'),
      ).find(
        (el) =>
          el.textContent ===
          (kind === 'credentials' ? 'Git HTTPS credentials' : 'Git'),
      )!;
      if (discovery) {
        expect(capabilities).toHaveBeenCalledOnce();
        expect(document.body.textContent).not.toContain(
          'Git HTTPS credentials',
        );
        expect(
          slot.querySelector(
            kind === 'selected'
              ? '[aria-label="Session actions: Task"]'
              : '[aria-label="Git: Project"]',
          ),
        ).toBeNull();
        await press(item, 'Enter');
        expect(read).toHaveBeenCalledOnce();
        expect(read).toHaveBeenCalledWith(
          {
            operation: 'status',
            ...(kind === 'selected'
              ? { workspaceId: 'ws', cwdRelative: 'src' }
              : { sessionId: 's1' }),
          },
          expect.any(AbortSignal),
        );
        expect(slot.querySelector(`[aria-label="${label}"]`)).toBeNull();
        return;
      }
      await press(item, 'Enter');
      expect(item.isConnected).toBe(false);
      const git = provider.workspaceGit!;
      if (kind === 'credentials') {
        expect(git.readWorkspaceGit).not.toHaveBeenCalled();
        expect(git.getWorkspaceGitHubCredentialStatus).toHaveBeenCalledWith(
          'ws',
          expect.any(AbortSignal),
        );
      } else {
        expect(git.getWorkspaceGitHubCredentialStatus).not.toHaveBeenCalled();
        expect(git.readWorkspaceGit).toHaveBeenCalledOnce();
        expect(git.readWorkspaceGit).toHaveBeenCalledWith(
          {
            ...(kind === 'session' ? { sessionId: 's1' } : workspace),
            operation: 'status',
          },
          expect.any(AbortSignal),
        );
      }
      expect(document.querySelector('[role=dialog]')).toBeTruthy();
      await act(async () => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(document.querySelector('[role=dialog]')).toBeNull();
      const other = slot.appendChild(document.createElement('button'));
      if (kind === 'claimed') other.focus();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(
        document.activeElement === (kind === 'claimed' ? other : trigger),
      ).toBe(true);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      slot.remove();
      vi.unstubAllGlobals();
    }
  },
);
