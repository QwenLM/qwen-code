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
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import type { PermissionRequest } from '../../adapters/types';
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

afterEach(cleanup);

describe('PlanApprovalFooter responsive contract', () => {
  it('defines 1-row, 2x2 asymmetric aligned 2-row, and column-reverse 3-row container rules', () => {
    expect(css).toContain('@container approval-card (max-width: 559px)');
    expect(css).toContain('minmax(124px, 0.7fr) minmax(0, 1.3fr)');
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

  it('auto-switches to sub-session when picking another model and forwards model + effort', () => {
    const { onConfirm } = renderFooter();

    fireEvent.click(
      screen.getByRole('button', { name: 'Model and reasoning effort' }),
    );
    fireEvent.click(screen.getByRole('option', { name: /Qwen3\.8-Max/ }));

    expect(
      screen.getByText(
        'Switched to a new sub-session to keep this session model unchanged.',
      ),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', { name: 'Run in new sub-session' }),
    );

    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
      'execute_in_sub_session',
      {
        subSessionModel: 'qwen3.8-max',
        subSessionReasoningEffort: 'medium',
      },
    );
  });

  it('supports approval mode override for both current and sub-session execution', () => {
    const { onConfirm } = renderFooter();

    openRadixMenu(
      screen.getByRole('button', { name: 'Execution approval mode' }),
    );
    fireEvent.click(screen.getByRole('menuitem', { name: 'Full Access' }));
    fireEvent.click(
      screen.getByRole('button', { name: 'Run in this session' }),
    );

    expect(onConfirm).toHaveBeenCalledExactlyOnceWith('restore_previous', {
      planExecutionMode: 'yolo',
    });
  });

  it('hides Off for mandatory-thinking models and shows Not supported when reasoning is absent', () => {
    renderFooter();

    fireEvent.click(
      screen.getByRole('button', { name: 'Model and reasoning effort' }),
    );
    const effortSection = screen
      .getByRole('group', { name: 'Effort' })
      .closest('[data-plan-effort-section]') as HTMLElement;
    expect(
      within(effortSection).queryByRole('button', { name: 'Off' }),
    ).toBeNull();

    fireEvent.click(screen.getByRole('option', { name: /Qwen3-Coder-Next/ }));
    expect(within(effortSection).getByText('Not supported')).toBeTruthy();
  });

  it('resets model override when switching target back to this session', () => {
    const { onConfirm } = renderFooter();

    fireEvent.click(
      screen.getByRole('button', { name: 'Model and reasoning effort' }),
    );
    fireEvent.click(screen.getByRole('option', { name: /Qwen3\.8-Max/ }));
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });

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

  it('closes model popover on Escape without triggering reject callback', () => {
    const { onConfirm } = renderFooter();
    const modelTrigger = screen.getByRole('button', {
      name: 'Model and reasoning effort',
    });

    fireEvent.click(modelTrigger);
    const listbox = screen.getByRole('listbox');
    expect(listbox).toBeTruthy();

    fireEvent.keyDown(listbox, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('routes ToolApproval ArrowDown focus and digit 2 shortcut through PlanApprovalFooter selection', () => {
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

    fireEvent.click(
      screen.getByRole('button', { name: 'Model and reasoning effort' }),
    );
    fireEvent.click(screen.getByRole('option', { name: /Qwen3\.8-Max/ }));
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });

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
