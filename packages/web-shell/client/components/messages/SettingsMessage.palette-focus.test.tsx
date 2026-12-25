// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSettingDescriptor } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import type { UseLiveVoiceSetupResult } from '../../live/useLiveVoiceSetup';
import {
  makeModelManagement,
  makeState,
} from '../../test/settingsMessageHarness';
import { SettingsMessage } from './SettingsMessage';

vi.mock('./LocalControlSettingsCard', () => ({
  LocalControlSettingsCard: () => null,
}));

vi.mock('../../live/LiveVoiceSettingsCard', () => ({
  LiveVoiceSettingsCard: () => null,
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => ({
      baseUrl: 'http://127.0.0.1:8080/',
      token: 'test-token',
    }),
  };
});

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function makeSetting(
  overrides: Partial<DaemonSettingDescriptor> & {
    key: string;
    category: string;
  },
): DaemonSettingDescriptor {
  return {
    type: 'string',
    label: overrides.key,
    description: '',
    default: '',
    values: { effective: '' },
    requiresRestart: false,
    ...overrides,
  } as DaemonSettingDescriptor;
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('SettingsMessage command palette focus', () => {
  it('expands collapsed advanced model rows and keeps the highlight across rerenders', async () => {
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb) => {
        cb(0);
        return 1;
      });
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;

    const settings = [
      makeSetting({
        key: 'serve.newSessionModel',
        category: 'Model',
        label: 'New session model',
        writableScopes: ['workspace', 'user'],
      }),
      makeSetting({
        key: 'model.reasoningEffort',
        category: 'Model',
        type: 'enum',
        label: 'Reasoning effort',
        options: [
          { value: 'low', label: 'Low' },
          { value: 'high', label: 'High' },
        ],
      }),
    ];
    const state = makeState(
      settings,
      vi.fn(async () => ({
        key: 'model.reasoningEffort',
        scope: 'workspace' as const,
        effective: 'high',
        requiresRestart: false,
      })),
    );
    const modelManagement = makeModelManagement();
    const focusRequest = {
      targetId: 'setting:model.reasoningEffort',
      nonce: 1,
    };

    const renderPanel = async (opts: {
      focusRequest?: typeof focusRequest;
      chatWidthMode?: '1000' | 'wide';
      settingsState?: typeof state;
    }) => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <SettingsMessage
              settingsState={opts.settingsState ?? state}
              embedded
              initialCategory="Model"
              focusRequest={opts.focusRequest}
              modelManagementSectionProps={modelManagement}
              chatWidthMode={opts.chatWidthMode ?? '1000'}
              onChatWidthModeChange={vi.fn()}
            />
          </I18nProvider>,
        );
      });
    };

    try {
      await renderPanel({});
      expect(
        container.querySelector(
          '[data-settings-focus-id="setting:model.reasoningEffort"]',
        ),
      ).toBeNull();

      await renderPanel({ focusRequest });
      const targetRow = container.querySelector<HTMLElement>(
        '[data-settings-focus-id="setting:model.reasoningEffort"]',
      );
      expect(targetRow).not.toBeNull();
      expect(targetRow?.getAttribute('data-settings-focused')).toBe('true');
      expect(targetRow?.contains(document.activeElement)).toBe(true);
      expect(scrollIntoView).toHaveBeenCalled();

      // Simulate a settings update that recomputes focus-effect dependencies
      // while the pending focusRequest object stays unchanged.
      const updatedState = makeState(
        [
          ...settings,
          makeSetting({
            key: 'ui.lateSetting',
            category: 'UI',
            label: 'Late setting',
          }),
        ],
        vi.fn(async () => ({
          key: 'model.reasoningEffort',
          scope: 'workspace' as const,
          effective: 'high',
          requiresRestart: false,
        })),
      );
      const scrollCallsBeforeRerender = scrollIntoView.mock.calls.length;
      const activeBeforeRerender = document.activeElement;
      await renderPanel({
        focusRequest,
        chatWidthMode: 'wide',
        settingsState: updatedState,
      });
      const rerenderedRow = container.querySelector<HTMLElement>(
        '[data-settings-focus-id="setting:model.reasoningEffort"]',
      );
      expect(rerenderedRow?.getAttribute('data-settings-focused')).toBe('true');
      expect(scrollIntoView).toHaveBeenCalledTimes(scrollCallsBeforeRerender);
      expect(document.activeElement).toBe(activeBeforeRerender);
    } finally {
      rafSpy.mockRestore();
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it('focuses and highlights local care-mode and section-card focus anchors', async () => {
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb) => {
        cb(0);
        return 1;
      });
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;

    const uiTheme = makeSetting({
      key: 'ui.theme',
      category: 'UI',
      type: 'enum',
      label: 'Theme',
      options: [
        { value: 'light', label: 'Light' },
        { value: 'dark', label: 'Dark' },
      ],
    });
    const modelSetting = makeSetting({
      key: 'model.reasoningEffort',
      category: 'Model',
      label: 'Reasoning effort',
    });
    const cases: Array<{
      name: string;
      targetId: string;
      initialCategory: string;
      settings: DaemonSettingDescriptor[];
      liveSetup?: UseLiveVoiceSetupResult;
      extraProps?: Partial<ComponentProps<typeof SettingsMessage>>;
    }> = [
      {
        name: 'local:careMode',
        targetId: 'local:careMode',
        initialCategory: 'UI',
        settings: [uiTheme],
      },
      {
        name: 'local:chatNoiseMode',
        targetId: 'local:chatNoiseMode',
        initialCategory: 'UI',
        settings: [uiTheme],
      },
      {
        name: 'local:markdownSelectionActions',
        targetId: 'local:markdownSelectionActions',
        initialCategory: 'UI',
        settings: [uiTheme],
      },
      {
        name: 'card:local-control',
        targetId: 'card:local-control',
        initialCategory: 'Daemon',
        settings: [],
      },
      {
        name: 'card:live',
        targetId: 'card:live',
        initialCategory: 'Experimental',
        settings: [],
        liveSetup: {
          supported: true,
        } as unknown as UseLiveVoiceSetupResult,
      },
      {
        name: 'card:model-management',
        targetId: 'card:model-management',
        initialCategory: 'Model',
        settings: [modelSetting],
        extraProps: {
          modelManagementSectionProps: makeModelManagement(),
        },
      },
    ];

    try {
      for (const [index, testCase] of cases.entries()) {
        const state = {
          ...makeState(
            testCase.settings,
            vi.fn(async () => ({
              key: testCase.targetId,
              scope: 'workspace' as const,
              effective: true,
              requiresRestart: false,
            })),
          ),
          ...(testCase.liveSetup ? { liveSetup: testCase.liveSetup } : {}),
        };
        await act(async () =>
          root.render(
            <I18nProvider language="en">
              <SettingsMessage
                key={testCase.name}
                settingsState={state}
                embedded
                initialCategory={testCase.initialCategory}
                focusRequest={{ targetId: testCase.targetId, nonce: index + 1 }}
                chatWidthMode="1000"
                onChatWidthModeChange={vi.fn()}
                {...testCase.extraProps}
              />
            </I18nProvider>,
          ),
        );

        const node = container.querySelector<HTMLElement>(
          `[data-settings-focus-id="${testCase.targetId}"]`,
        );
        expect(
          node,
          `${testCase.targetId} anchor should render`,
        ).not.toBeNull();
        expect(
          node?.getAttribute('data-settings-focused'),
          `${testCase.targetId} should be highlighted`,
        ).toBe('true');
        expect(
          node?.contains(document.activeElement),
          `${testCase.targetId} should receive focus`,
        ).toBe(true);
      }
      expect(scrollIntoView).toHaveBeenCalled();
    } finally {
      rafSpy.mockRestore();
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it('returns to Model and focuses a freshly requested target after the user switched categories while initialCategory stayed unchanged', async () => {
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb) => {
        cb(0);
        return 1;
      });
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;

    const settings = [
      makeSetting({
        key: 'ui.theme',
        category: 'UI',
        type: 'enum',
        label: 'Theme',
        options: [
          { value: 'light', label: 'Light' },
          { value: 'dark', label: 'Dark' },
        ],
      }),
      makeSetting({
        key: 'model.reasoningEffort',
        category: 'Model',
        label: 'Reasoning effort',
      }),
    ];
    const state = makeState(
      settings,
      vi.fn(async () => ({
        key: 'model.reasoningEffort',
        scope: 'workspace' as const,
        effective: 'high',
        requiresRestart: false,
      })),
    );
    const renderSettings = async (focusRequest?: {
      targetId: string;
      nonce: number;
    }) => {
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <SettingsMessage
              settingsState={state}
              embedded
              initialCategory="Model"
              focusRequest={focusRequest}
              chatWidthMode="1000"
              onChatWidthModeChange={vi.fn()}
            />
          </I18nProvider>,
        ),
      );
    };

    try {
      await renderSettings();
      const categoryButton = (label: string) =>
        Array.from(
          container.querySelectorAll<HTMLButtonElement>('nav button'),
        ).find((button) => button.textContent?.startsWith(label));
      const modelButton = categoryButton('Model');
      expect(modelButton?.getAttribute('aria-current')).toBe('page');

      const uiButton = categoryButton('UI');
      expect(uiButton).not.toBeUndefined();
      await act(async () => uiButton!.click());
      expect(uiButton?.getAttribute('aria-current')).toBe('page');
      expect(
        container.querySelector(
          '[data-settings-focus-id="setting:model.reasoningEffort"]',
        ),
      ).toBeNull();

      // initialCategory deliberately stays "Model": a fresh focusRequest must
      // pull the active category back to the requested target's category.
      await renderSettings({
        targetId: 'setting:model.reasoningEffort',
        nonce: 1,
      });

      const modelRow = container.querySelector<HTMLElement>(
        '[data-settings-focus-id="setting:model.reasoningEffort"]',
      );
      expect(modelRow).not.toBeNull();
      expect(modelRow?.getAttribute('data-settings-focused')).toBe('true');
      expect(modelRow?.contains(document.activeElement)).toBe(true);
      expect(scrollIntoView).toHaveBeenCalled();
    } finally {
      rafSpy.mockRestore();
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it('returns to User scope and focuses a fresh target after the user switched scope while initialScope stayed unchanged', async () => {
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb) => {
        cb(0);
        return 1;
      });
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;

    const settings = [
      makeSetting({
        key: 'ui.customUserOnlyFlag',
        category: 'UI',
        type: 'boolean',
        label: 'Custom user-only UI flag',
        scopePolicy: 'user-only',
      }),
    ];
    const state = makeState(
      settings,
      vi.fn(async () => ({
        key: 'ui.customUserOnlyFlag',
        scope: 'user' as const,
        effective: true,
        requiresRestart: false,
      })),
    );
    const focusRequest = {
      targetId: 'setting:ui.customUserOnlyFlag',
      nonce: 1,
    };
    const renderSettings = async (
      request?: { targetId: string; nonce: number },
      initialScope: 'user' | 'workspace' = 'user',
    ) => {
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <SettingsMessage
              settingsState={state}
              embedded
              initialCategory="UI"
              initialScope={initialScope}
              focusRequest={request}
              chatWidthMode="1000"
              onChatWidthModeChange={vi.fn()}
            />
          </I18nProvider>,
        ),
      );
    };

    const scopeTab = (label: string) =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      ).find((tab) => tab.textContent?.startsWith(label));

    try {
      await renderSettings();
      expect(
        container.querySelector(
          '[data-settings-focus-id="setting:ui.customUserOnlyFlag"]',
        ),
      ).not.toBeNull();

      const workspaceTab = scopeTab('Workspace');
      expect(workspaceTab).not.toBeUndefined();
      await act(async () => {
        workspaceTab!.focus();
        workspaceTab!.click();
      });
      expect(workspaceTab?.getAttribute('aria-selected')).toBe('true');
      expect(
        container.querySelector(
          '[data-settings-focus-id="setting:ui.customUserOnlyFlag"]',
        ),
      ).toBeNull();

      // initialScope deliberately stays "user": a fresh focusRequest must
      // restore the User scope before focusing the user-only target.
      await renderSettings(focusRequest);

      const targetRow = container.querySelector<HTMLElement>(
        '[data-settings-focus-id="setting:ui.customUserOnlyFlag"]',
      );
      expect(targetRow).not.toBeNull();
      expect(targetRow?.getAttribute('data-settings-focused')).toBe('true');
      expect(targetRow?.contains(document.activeElement)).toBe(true);
      expect(scrollIntoView).toHaveBeenCalled();

      // A later host navigation update to "workspace" must still be honored
      // (the pending focus reset the applied-scope marker so this is not
      // skipped as already applied).
      await renderSettings(focusRequest, 'workspace');
      expect(scopeTab('Workspace')?.getAttribute('aria-selected')).toBe('true');
      expect(
        container.querySelector(
          '[data-settings-focus-id="setting:ui.customUserOnlyFlag"]',
        ),
      ).toBeNull();
    } finally {
      rafSpy.mockRestore();
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });
});
