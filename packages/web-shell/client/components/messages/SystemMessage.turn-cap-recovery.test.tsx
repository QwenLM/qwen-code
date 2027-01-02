/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { getTranslator, I18nProvider, type Language } from '../../i18n';
import { insertRecoveryPrompt } from '../../chat-core/ChatSurface';
import { SystemMessage } from './SystemMessage';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.restoreAllMocks();
});

function render(node: ReactNode, language: Language = 'en'): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<I18nProvider language={language}>{node}</I18nProvider>);
  });
  mounted.push({ root, container });
  return container;
}

describe('SystemMessage — turn_tool_call_cap quick recovery actions', () => {
  const capData = {
    errorKind: 'loop_detected',
    loop: {
      loopType: 'turn_tool_call_cap',
      loopReason: 'default_cap',
      toolCallCount: 1001,
      toolCallLimit: 1000,
      toolCallSummary:
        'read_file ×759, grep_search ×217, 0 writes, repeated read: autofix-pr.ts ×161',
    },
  };

  it('renders Continue implementation and Summarize progress actions and inserts localized prompts on click', () => {
    const onInsertPrompt = vi.fn();
    const t = getTranslator('zh-CN');
    const container = render(
      <SystemMessage
        variant="error"
        source="turn_error"
        content={
          '本轮工具调用达到了默认安全上限（1000 次）。\n本轮工具调用：read_file ×759, grep_search ×217, 0 writes, repeated read: autofix-pr.ts ×161'
        }
        data={capData}
        onInsertPrompt={onInsertPrompt}
      />,
      'zh-CN',
    );

    const actions = container.querySelector(
      '[data-web-shell-turn-cap-recovery-actions]',
    );
    expect(actions).not.toBeNull();
    const buttons = Array.from(actions?.querySelectorAll('button') ?? []);
    expect(buttons.map((b) => b.textContent?.trim())).toEqual([
      '继续实施',
      '汇总当前进展',
    ]);

    act(() => {
      buttons[0]?.click();
      buttons[1]?.click();
    });
    expect(onInsertPrompt).toHaveBeenNthCalledWith(
      1,
      t('error.loopDetected.continuePrompt'),
    );
    expect(onInsertPrompt).toHaveBeenNthCalledWith(
      2,
      t('error.loopDetected.summarizePrompt'),
    );
  });

  it('hides recovery actions when onInsertPrompt is absent (read-only / write-blocked / historical)', () => {
    const container = render(
      <SystemMessage
        variant="error"
        source="turn_error"
        content="This turn reached the default safety limit."
        data={capData}
      />,
      'en',
    );

    expect(
      container.querySelector('[data-web-shell-turn-cap-recovery-actions]'),
    ).toBeNull();
  });

  it('hides recovery actions for non-cap loop_detected stops and generic turn errors', () => {
    const onInsertPrompt = vi.fn();
    const duplicateContainer = render(
      <SystemMessage
        variant="error"
        source="turn_error"
        content="Duplicate tool call id"
        data={{
          errorKind: 'loop_detected',
          loop: {
            loopType: 'global_tool_call_duplicate',
            loopReason: 'provider_duplicate_id',
          },
        }}
        onInsertPrompt={onInsertPrompt}
      />,
      'en',
    );
    expect(
      duplicateContainer.querySelector(
        '[data-web-shell-turn-cap-recovery-actions]',
      ),
    ).toBeNull();

    const genericContainer = render(
      <SystemMessage
        variant="error"
        source="turn_error"
        content="Provider timeout"
        data={{ errorKind: 'model_stream_interrupted' }}
        onInsertPrompt={onInsertPrompt}
      />,
      'en',
    );
    expect(
      genericContainer.querySelector(
        '[data-web-shell-turn-cap-recovery-actions]',
      ),
    ).toBeNull();
  });

  it('enforces source === turn_error and variant === error gates and accepts flat loopType metadata', () => {
    const onInsertPrompt = vi.fn();
    const wrongSource = render(
      <SystemMessage
        variant="error"
        content="Not a turn_error source"
        data={capData}
        onInsertPrompt={onInsertPrompt}
      />,
      'en',
    );
    expect(
      wrongSource.querySelector('[data-web-shell-turn-cap-recovery-actions]'),
    ).toBeNull();

    const wrongVariant = render(
      <SystemMessage
        variant="info"
        source="turn_error"
        content="Not an error variant"
        data={capData}
        onInsertPrompt={onInsertPrompt}
      />,
      'en',
    );
    expect(
      wrongVariant.querySelector('[data-web-shell-turn-cap-recovery-actions]'),
    ).toBeNull();

    const flatMeta = render(
      <SystemMessage
        variant="error"
        source="turn_error"
        content="Flat loopType metadata"
        data={{ loopType: 'turn_tool_call_cap' }}
        onInsertPrompt={onInsertPrompt}
      />,
      'en',
    );
    const buttons = Array.from(
      flatMeta.querySelectorAll(
        '[data-web-shell-turn-cap-recovery-actions] button',
      ),
    );
    expect(buttons.map((b) => b.textContent?.trim())).toEqual([
      'Continue implementation',
      'Summarize progress',
    ]);
  });

  it('keeps recovery prompt insertion idempotent, switches cleanly between presets, and preserves custom drafts', () => {
    let text = '';
    const focus = vi.fn();
    const editor = {
      getText: () => text,
      clearText: () => {
        text = '';
      },
      insertText: (next: string) => {
        text += next;
      },
      focus,
    };
    const lastRef = { current: undefined as string | undefined };

    // First click inserts preset A
    insertRecoveryPrompt(editor, 'Continue now', lastRef);
    expect(text).toBe('Continue now');
    expect(focus).toHaveBeenCalledTimes(1);

    // Double-click preset A does not duplicate
    insertRecoveryPrompt(editor, 'Continue now', lastRef);
    expect(text).toBe('Continue now');
    expect(focus).toHaveBeenCalledTimes(2);

    // Switching to preset B replaces preset A instead of concatenating
    insertRecoveryPrompt(editor, 'Summarize progress', lastRef);
    expect(text).toBe('Summarize progress');
    expect(focus).toHaveBeenCalledTimes(3);

    // Custom user draft is preserved rather than cleared
    text = 'Custom note: ';
    insertRecoveryPrompt(editor, 'Continue now', lastRef);
    expect(text).toBe('Custom note: Continue now');
    expect(focus).toHaveBeenCalledTimes(4);
  });
});
