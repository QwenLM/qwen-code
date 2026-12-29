// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import type { PermissionRequest } from '../../adapters/types';
import { AskUserQuestion } from './AskUserQuestion';
import styles from './AskUserQuestion.module.css';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const threeQuestionRequest: PermissionRequest = {
  id: 'req-three-steps',
  content: [],
  options: [
    { id: 'submit', label: 'Submit', kind: 'allow_once' },
    { id: 'cancel', label: 'Cancel', kind: 'reject_once' },
  ],
  rawInput: {
    questions: [
      {
        question: 'Question one?',
        header: 'Q1',
        options: [
          { label: 'One A', description: '' },
          { label: 'One B', description: '' },
        ],
      },
      {
        question: 'Question two?',
        header: 'Q2',
        options: [
          { label: 'Two A', description: '' },
          { label: 'Two B', description: '' },
        ],
      },
      {
        question: 'Question three?',
        header: 'Q3',
        options: [
          { label: 'Three A', description: '' },
          { label: 'Three B', description: '' },
        ],
      },
    ],
  },
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let onConfirm: ReturnType<typeof vi.fn>;
let onError: ReturnType<typeof vi.fn>;

beforeEach(() => {
  onConfirm = vi.fn().mockResolvedValue(true);
  onError = vi.fn();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function findButton(label: string): HTMLButtonElement | null {
  return (
    Array.from(container!.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent === label,
    ) ?? null
  );
}

describe('AskUserQuestion multi-question footer', () => {
  it('styles Previous as secondary, omits Next on the final step, and keeps one primary CTA', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root!.render(
        <I18nProvider language="zh-CN">
          <AskUserQuestion
            request={threeQuestionRequest}
            onConfirm={onConfirm}
            onError={onError}
            onAskDetails={vi.fn()}
          />
        </I18nProvider>,
      ),
    );

    const prev1 = findButton('上一步')!;
    const next1 = findButton('下一步')!;
    const submit1 = findButton('提交')!;
    expect(prev1.disabled).toBe(true);
    expect(prev1.classList.contains(styles.secondaryButton!)).toBe(true);
    expect(next1.disabled).toBe(false);
    expect(next1.classList.contains(styles.secondaryButton!)).toBe(false);
    expect(submit1.disabled).toBe(true);

    act(() => next1.click());
    const prev2 = findButton('上一步')!;
    const next2 = findButton('下一步')!;
    expect(prev2.disabled).toBe(false);
    expect(prev2.classList.contains(styles.secondaryButton!)).toBe(true);
    expect(next2.disabled).toBe(false);
    expect(next2.classList.contains(styles.secondaryButton!)).toBe(false);
    expect(findButton('提交')!.disabled).toBe(true);

    act(() => next2.click());
    const prev3 = findButton('上一步')!;
    const submit3 = findButton('提交')!;
    expect(findButton('下一步')).toBeNull();
    expect(prev3.disabled).toBe(false);
    expect(prev3.classList.contains(styles.secondaryButton!)).toBe(true);
    expect(submit3.disabled).toBe(false);
    expect(submit3.classList.contains(styles.secondaryButton!)).toBe(false);

    act(() => prev3.click());
    const nextAfterAllAnswered = findButton('下一步')!;
    expect(nextAfterAllAnswered.disabled).toBe(false);
    expect(
      nextAfterAllAnswered.classList.contains(styles.secondaryButton!),
    ).toBe(true);
    expect(findButton('提交')!.disabled).toBe(false);
  });
});
