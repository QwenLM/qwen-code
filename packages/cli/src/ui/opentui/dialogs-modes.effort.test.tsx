/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// Effort-picker persistence, footer preselection and mouse selection. The
// harness mirrors dialogs-modes.test.tsx, plus onMouseUp forwarding.

import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import type { ReasoningEffort } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import { type LoadedSettings, SettingScope } from '../../config/settings.js';

const mocks = vi.hoisted(() => {
  const state = {
    keyboardHandlers: [] as Array<(key: unknown) => void>,
    width: 100,
  };
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: { children?: unknown; key?: React.Key } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      if (type === 'box' || type === 'text') {
        const source = config as Record<string, unknown> | null;
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          {
            ...(key === undefined ? {} : { key }),
            // Mouse parity is observable only if the handler reaches the DOM
            // node; the real renderer gets it as a prop.
            ...(typeof source?.['onMouseUp'] === 'function'
              ? { onMouseUp: source['onMouseUp'] as (event: unknown) => void }
              : {}),
          },
          children,
        );
      }
      return React.createElement(
        type as React.ElementType,
        config as Record<string, unknown>,
        children,
      );
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }
  return { state, buildJsxRuntime };
});

vi.mock('@opentui/react', async () => {
  const React = await import('react');
  return {
    useAppContext: (
      await import('../../test-utils/opentui-catalog.js')
    ).catalogAppContext(mocks.state.keyboardHandlers),
    useKeyboard: (handler: (key: unknown) => void) => {
      const latest = React.useRef(handler);
      latest.current = handler;
      const stable = React.useRef<((key: unknown) => void) | undefined>(
        undefined,
      );
      if (!stable.current) {
        stable.current = (key: unknown) => latest.current(key);
        mocks.state.keyboardHandlers.push(stable.current);
      }
    },
    useTerminalDimensions: () => ({ width: mocks.state.width }),
  };
});
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));
vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
vi.mock('./key-map.js', () => ({
  toOriginalKey: (key: {
    name?: string;
    shift?: boolean;
    sequence?: string;
  }) => ({
    name: key.name ?? '',
    shift: key.shift ?? false,
    sequence: key.sequence ?? '',
  }),
}));
vi.mock('./theme.js', () => ({
  C: new Proxy({}, { get: () => '#ffffff' }),
}));

import { OpenTuiEffortDialog } from './dialogs-modes.js';

function press(name: string) {
  act(() => {
    for (const handler of [...mocks.state.keyboardHandlers]) {
      handler({ name, shift: false, sequence: '' });
    }
  });
}

function isSelected(labelPrefix: string): boolean {
  const label = screen.getByText((content) =>
    content.startsWith(labelPrefix),
  ) as HTMLElement;
  return (label.parentElement?.parentElement?.textContent ?? '')
    .trim()
    .startsWith('›');
}

describe('OpenTuiEffortDialog persistence and footer entry', () => {
  const capability = {
    thinking: true,
    efforts: ['high', 'max'],
    defaultEffort: 'high',
    disableField: 'thinking',
  } as const;

  beforeEach(() => {
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.width = 100;
  });

  function renderEffortDialog(
    reasoningEffort: string | undefined,
    options: {
      nestedStaticEffort?: boolean;
      initialEffort?: ReasoningEffort;
      userTier?: string;
      workspaceOwnsProviders?: boolean;
      modelGenerationConfig?: Record<string, unknown>;
      modelPreferenceKey?: string;
    } = {},
  ) {
    const setValue = vi.fn();
    const notify = vi.fn();
    const setModelPreferences = vi.fn();
    let applied = reasoningEffort;
    const setReasoningEffort = vi.fn((tier: string) => {
      applied = tier;
    });
    const nestedReasoning = { effort: 'max' };
    const makeStatic = () =>
      options.nestedStaticEffort
        ? {
            extra_body: { reasoning: nestedReasoning, temperature: 1 },
            samplingParams: { reasoning: nestedReasoning },
          }
        : {
            extra_body: { reasoning_effort: 'max', temperature: 1 },
            samplingParams: { reasoning_effort: 'max' },
          };
    const generation: {
      extra_body?: Record<string, unknown>;
      samplingParams?: Record<string, unknown>;
      authType?: string;
    } = { ...makeStatic(), authType: 'openai' };
    const providers = {
      openai: [
        {
          id: 'deepseek-v4-pro',
          name: 'DeepSeek V4 Pro',
          baseUrl: 'https://active.example',
          generationConfig: makeStatic(),
        },
      ],
    };
    const userModel = {
      ...(options.modelGenerationConfig
        ? { generationConfig: options.modelGenerationConfig }
        : {}),
      ...(options.userTier ? { reasoningEffort: options.userTier } : {}),
    };
    const userSettings = {
      ...(Object.keys(userModel).length > 0 ? { model: userModel } : {}),
      ...(options.workspaceOwnsProviders ? {} : { modelProviders: providers }),
    };
    const workspaceSettings = {
      general: {},
      ...(options.workspaceOwnsProviders ? { modelProviders: providers } : {}),
    };
    const config = {
      getModel: () => 'deepseek-v4-pro',
      getAuthType: () => 'openai',
      getModelPreferenceKey: () => options.modelPreferenceKey,
      getReasoningEffort: () => applied,
      setReasoningEffort,
      getContentGeneratorConfig: () => generation,
      getResolvedModelConfig: () => ({
        capabilities: { reasoning: capability },
      }),
      setModelPreferences,
    } as unknown as Config;
    const settings = {
      isTrusted: true,
      user: { settings: userSettings },
      workspace: { settings: workspaceSettings },
      merged: userSettings,
      forScope: (scope: SettingScope) =>
        scope === SettingScope.Workspace
          ? { settings: workspaceSettings }
          : { settings: userSettings },
      setValue,
    } as unknown as LoadedSettings;
    render(
      <OpenTuiEffortDialog
        config={config}
        settings={settings}
        onClose={vi.fn()}
        notify={notify}
        initialEffort={options.initialEffort}
      />,
    );
    return {
      setValue,
      setReasoningEffort,
      setModelPreferences,
      notify,
      generation,
      userSettings,
    };
  }

  it('persists through the same path as ink and preserves static provider knobs', () => {
    const harness = renderEffortDialog('max');
    const before = structuredClone(harness.userSettings);
    press('down');
    press('return');

    expect(harness.setReasoningEffort).toHaveBeenCalledWith('high');
    expect(harness.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'model.reasoningEffort',
      'high',
    );
    expect(harness.setValue.mock.calls.map(([, key]) => key)).toEqual([
      'model.reasoningEffort',
    ]);
    expect(harness.userSettings).toEqual(before);
    expect(harness.generation.extra_body).toEqual({
      reasoning_effort: 'max',
      temperature: 1,
    });
    expect(harness.generation.samplingParams).toEqual({
      reasoning_effort: 'max',
    });
    expect(harness.notify).toHaveBeenCalledWith(
      expect.stringContaining('Reasoning effort: high'),
      'info',
    );
  });

  it('persists a per-model preference when the config exposes a key', () => {
    const modelKey = 'openai/deepseek-v4-pro';
    const harness = renderEffortDialog('max', {
      modelPreferenceKey: modelKey,
    });
    press('down');
    press('return');

    expect(harness.setReasoningEffort).not.toHaveBeenCalled();
    expect(harness.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      ['model', 'preferences', modelKey, 'reasoning', 'effort'],
      'high',
      undefined,
      { throwOnWriteFailure: true },
    );
    expect(harness.setModelPreferences).toHaveBeenCalled();
  });

  it('preserves static model.generationConfig and nested reasoning knobs', () => {
    const harness = renderEffortDialog('max', {
      nestedStaticEffort: true,
      modelGenerationConfig: {
        extra_body: {
          reasoning: { budget_tokens: 8192 },
          temperature: 1,
        },
        samplingParams: { reasoning: { effort: 'max' } },
      },
    });
    const before = structuredClone(harness.userSettings);
    press('down');
    press('return');

    expect(harness.setValue.mock.calls.map(([, key]) => key)).toEqual([
      'model.reasoningEffort',
    ]);
    expect(harness.userSettings).toEqual(before);
    expect(harness.generation.extra_body).toEqual({
      reasoning: { effort: 'max' },
      temperature: 1,
    });
    expect(harness.generation.samplingParams).toEqual({
      reasoning: { effort: 'max' },
    });
    expect(harness.notify).toHaveBeenCalledWith(
      expect.stringContaining('Reasoning effort: high'),
      'info',
    );
  });

  it('writes a workspace-owned pick to Workspace without clearing User', () => {
    const harness = renderEffortDialog('max', {
      workspaceOwnsProviders: true,
      userTier: 'max',
    });
    press('down');
    press('return');

    expect(harness.setValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'model.reasoningEffort',
      'high',
    );
    expect(harness.setValue).not.toHaveBeenCalledWith(
      SettingScope.User,
      'model.reasoningEffort',
      undefined,
    );
  });

  it('preselects the footer tier when the footer opened the picker', () => {
    renderEffortDialog(undefined, { initialEffort: 'max' });

    expect(isSelected('max — ')).toBe(true);
    expect(screen.queryByText(/No effort configured/)).toBeNull();
  });

  it('prefers the footer tier when the live tier differs', () => {
    renderEffortDialog('high', { initialEffort: 'max' });

    expect(isSelected('max — ')).toBe(true);
    expect(isSelected('high — ')).toBe(false);
  });

  it('reports a persistence failure instead of pretending it saved', () => {
    const harness = renderEffortDialog('max');
    harness.setValue.mockImplementationOnce(() => {
      throw new Error('disk full');
    });

    press('down');
    press('return');

    expect(harness.setValue).toHaveBeenCalledTimes(1);
    expect(harness.notify).toHaveBeenCalledWith('disk full', 'error');
  });

  it('selects a tier with a left click, like the keyboard path', () => {
    const harness = renderEffortDialog('max');

    fireEvent.mouseUp(screen.getByText(/high — /), { button: 0 });

    expect(harness.setReasoningEffort).toHaveBeenCalledWith('high');
    expect(harness.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'model.reasoningEffort',
      'high',
    );
  });
});
