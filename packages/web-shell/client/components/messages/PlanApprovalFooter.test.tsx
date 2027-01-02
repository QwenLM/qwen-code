/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import type { PermissionRequest } from '../../adapters/types';
import { MODEL_SHEET_QUERY } from '../../hooks/useIsTouchComposer';
import { I18nProvider } from '../../i18n';
import {
  PlanApprovalFooter,
  type PlanApprovalConfig,
} from './PlanApprovalFooter';
import { ToolApproval } from './ToolApproval';

const css = readFileSync(
  resolve(__dirname, 'PlanApprovalFooter.module.css'),
  'utf8',
);

const baseRequest: PermissionRequest = {
  id: 'req-plan-1',
  toolName: 'exit_plan_mode',
  toolKind: 'switch_mode',
  title: 'Confirm execution plan',
  content: [{ type: 'text', text: '## Plan\n1. Step one' }],
  rawInput: { plan: '## Plan\n1. Step one' },
  options: [
    { id: 'restore_previous', label: 'Execute here', kind: 'allow_once' },
    {
      id: 'execute_in_sub_session',
      label: 'Execute in sub-session',
      kind: 'allow_once',
    },
    { id: 'cancel', label: 'Continue planning', kind: 'reject_once' },
  ],
};

const baseConfig: PlanApprovalConfig = {
  planExecutionMode: 'auto-edit',
  availableModes: ['default', 'auto-edit', 'auto', 'yolo'],
  currentModel: 'qwen4-max',
  currentReasoning: {
    enabled: true,
    effort: 'xhigh',
    efforts: ['low', 'high', 'xhigh'],
    canDisable: false,
  },
  availableModels: [
    {
      id: 'qwen4-max',
      label: 'Qwen4-Max',
      reasoningPreview: {
        enabled: true,
        effort: 'xhigh',
        efforts: ['low', 'high', 'xhigh'],
        canDisable: false,
      },
    },
    {
      id: 'qwen3.8-max',
      label: 'Qwen3.8-Max',
      reasoningPreview: {
        enabled: true,
        effort: 'medium',
        efforts: ['low', 'medium', 'xhigh'],
        canDisable: true,
      },
    },
    {
      id: 'qwen3-coder-next',
      label: 'Qwen3-Coder-Next',
    },
  ],
};

function renderFooter(
  overrides?: Partial<{
    config: PlanApprovalConfig;
    onConfirm: (optionId: string, selection?: unknown) => void;
    disabled: boolean;
  }>,
) {
  const onConfirm = overrides?.onConfirm ?? vi.fn();
  render(
    <I18nProvider>
      <PlanApprovalFooter
        request={baseRequest}
        config={overrides?.config ?? baseConfig}
        rejectOption={baseRequest.options[2]}
        hereOption={baseRequest.options[0]}
        subOption={baseRequest.options[1]}
        disabled={overrides?.disabled ?? false}
        onConfirm={onConfirm}
      />
    </I18nProvider>,
  );
  return { onConfirm };
}

function openRadixMenu(button: HTMLElement) {
  fireEvent.keyDown(button, { key: 'Enter' });
}

function openModelPicker() {
  fireEvent.click(
    screen.getByRole('button', { name: 'Model and reasoning effort' }),
  );
  return screen.getByRole('dialog', { name: 'Select Model' });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('PlanApprovalFooter responsive contract', () => {
  it('defines 1-row, 2x2 asymmetric aligned 2-row, and column-reverse 3-row container rules', () => {
    expect(css).toContain('@container approval-card (max-width: 559px)');
    expect(css).toContain('minmax(0, 0.7fr) minmax(0, 1.3fr)');
    expect(css).toContain('@container approval-card (max-width: 419px)');
    expect(css).toContain('flex-direction: column-reverse');
    expect(css).toContain('min-height: 44px');
  });
});

describe('PlanApprovalFooter interactions', () => {
  it('defaults to current session and emits no override when unchanged', () => {
    const { onConfirm } = renderFooter();
    fireEvent.click(
      screen.getByRole('button', { name: 'Run in this session' }),
    );
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
      'restore_previous',
      undefined,
    );
  });

  it('stages another model and effort from the desktop picker for a new sub-session', () => {
    const { onConfirm } = renderFooter();

    const picker = openModelPicker();
    const model = within(picker).getByRole('button', { name: 'Qwen3.8-Max' });
    act(() => model.focus());
    const effort = screen.getByRole('group', { name: 'Effort' });
    fireEvent.click(
      within(effort).getByRole('button', { name: /extra high/i }),
    );

    expect(
      screen.getByText(
        'Switched to a new sub-session to keep this session model unchanged.',
      ),
    ).toBeTruthy();
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole('button', { name: 'Run in new sub-session' }),
    );

    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
      'execute_in_sub_session',
      {
        subSessionModel: 'qwen3.8-max',
        subSessionReasoningEffort: 'xhigh',
      },
    );
  });

  it.each([
    ['Run in this session', 'restore_previous'],
    ['Run in new sub-session', 'execute_in_sub_session'],
  ])('stages the shared mode picker selection for %s', (label, optionId) => {
    const { onConfirm } = renderFooter({
      config: {
        ...baseConfig,
        autoDiagnostics: <button>Auto diagnostics</button>,
      },
    });
    expect(screen.queryByText('Auto diagnostics')).toBeNull();
    if (optionId === 'execute_in_sub_session') {
      openRadixMenu(
        screen.getByRole('button', { name: 'Choose execution target' }),
      );
      fireEvent.click(
        screen.getByRole('menuitem', { name: /Run in new sub-session/ }),
      );
    }
    fireEvent.click(
      screen.getByRole('button', { name: 'Execution approval mode' }),
    );
    expect(screen.getByText('Auto diagnostics')).toBeTruthy();
    const fullAccess = screen.getByRole('button', {
      name: /Full Access \(yolo\)/,
    });
    expect(
      fullAccess.querySelector('[style*="--mode-icon-url"]'),
    ).not.toBeNull();
    fireEvent.click(fullAccess);
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(optionId, {
      planExecutionMode: 'yolo',
    });
  });

  it('uses the mobile effort slider and hides unavailable reasoning options', () => {
    const desktopQuery = window.matchMedia(MODEL_SHEET_QUERY);
    const matchMedia = window.matchMedia;
    vi.spyOn(window, 'matchMedia').mockImplementation((query) =>
      query === MODEL_SHEET_QUERY
        ? { ...desktopQuery, matches: true }
        : matchMedia(query),
    );
    renderFooter();

    const sheet = openModelPicker();
    expect(sheet.hasAttribute('data-web-shell-model-sheet')).toBe(true);
    expect(within(sheet).getByRole('slider', { name: 'Effort' })).toBeTruthy();
    expect(within(sheet).queryByRole('button', { name: 'Off' })).toBeNull();
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'Qwen3-Coder-Next' }),
    );
    expect(within(sheet).getByText('Not supported')).toBeTruthy();
    expect(within(sheet).queryByRole('slider', { name: 'Effort' })).toBeNull();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Done' }));
    expect(
      screen.getByRole('button', { name: 'Run in new sub-session' }),
    ).toBeTruthy();
  });

  it('resets model override when switching target back to this session', () => {
    const { onConfirm } = renderFooter();

    fireEvent.click(
      within(openModelPicker()).getByRole('button', { name: 'Qwen3.8-Max' }),
    );

    openRadixMenu(
      screen.getByRole('button', { name: 'Choose execution target' }),
    );
    fireEvent.click(
      screen.getByRole('menuitem', { name: /Run in this session/ }),
    );

    const modelTrigger = screen.getByRole('button', {
      name: 'Model and reasoning effort',
    });
    expect(modelTrigger.textContent).toContain('Qwen4-Max');

    fireEvent.click(
      screen.getByRole('button', { name: 'Run in this session' }),
    );
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
      'restore_previous',
      undefined,
    );
  });

  it('keeps picker keys local, restores trigger focus, and uses the staged choices for digit 2', async () => {
    const onConfirm = vi.fn();
    render(
      <I18nProvider>
        <ToolApproval
          request={baseRequest}
          planExecutionMode="auto-edit"
          planApprovalConfig={baseConfig}
          onConfirm={onConfirm}
        />
      </I18nProvider>,
    );

    const continueBtn = screen.getByRole('button', {
      name: 'Continue planning',
    });
    const execBtn = screen.getByRole('button', { name: 'Run in this session' });
    expect(document.activeElement).toBe(continueBtn);

    fireEvent.keyDown(continueBtn, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(execBtn);

    const picker = openModelPicker();
    fireEvent.keyDown(picker, { key: '2' });
    fireEvent.keyDown(picker, { key: 'Escape' });
    expect(onConfirm).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'Model and reasoning effort' }),
      ),
    );

    fireEvent.click(
      within(openModelPicker()).getByRole('button', { name: 'Qwen3.8-Max' }),
    );

    const subExecBtn = screen.getByRole('button', {
      name: 'Run in new sub-session',
    });
    fireEvent.keyDown(subExecBtn, { key: '2' });

    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
      'req-plan-1',
      'execute_in_sub_session',
      {
        subSessionModel: 'qwen3.8-max',
        subSessionReasoningEffort: 'medium',
      },
    );
  });
});
