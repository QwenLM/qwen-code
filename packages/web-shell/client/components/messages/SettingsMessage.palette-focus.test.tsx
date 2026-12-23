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
    }) => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <SettingsMessage
              settingsState={state}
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

      // Simulate an unrelated rerender (live settings/state tick) while the
      // pending focusRequest object stays unchanged.
      await renderPanel({ focusRequest, chatWidthMode: 'wide' });
      const rerenderedRow = container.querySelector<HTMLElement>(
        '[data-settings-focus-id="setting:model.reasoningEffort"]',
      );
      expect(rerenderedRow?.getAttribute('data-settings-focused')).toBe('true');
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
});
