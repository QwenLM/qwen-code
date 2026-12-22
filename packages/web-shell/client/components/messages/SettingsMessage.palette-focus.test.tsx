// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSettingDescriptor } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import {
  makeModelManagement,
  makeState,
} from '../../test/settingsMessageHarness';
import { SettingsMessage } from './SettingsMessage';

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
});
