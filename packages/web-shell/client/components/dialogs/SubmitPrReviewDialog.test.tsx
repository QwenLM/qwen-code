// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { SubmitPrReviewDialog } from './SubmitPrReviewDialog';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const HEAD_SHA = '1234567890abcdef1234567890abcdef12345678';

let container: HTMLDivElement;
let root: Root;

function mountDialog(props: {
  onSubmitReview?: ReturnType<typeof vi.fn>;
  onCompleted?: ReturnType<typeof vi.fn>;
  onOpenChange?: ReturnType<typeof vi.fn>;
}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const onSubmitReview =
    props.onSubmitReview ??
    vi.fn().mockResolvedValue({
      reviewed: true,
      reviewId: '99',
      state: 'APPROVED',
      commitSha: HEAD_SHA,
    });
  const onCompleted = props.onCompleted ?? vi.fn();
  const onOpenChange = props.onOpenChange ?? vi.fn();

  act(() => {
    root.render(
      <I18nProvider language="en">
        <SubmitPrReviewDialog
          open={true}
          onOpenChange={onOpenChange}
          prNumber={42}
          headSha={HEAD_SHA}
          onSubmitReview={onSubmitReview}
          onCompleted={onCompleted}
        />
      </I18nProvider>,
    );
  });

  return { onSubmitReview, onCompleted, onOpenChange };
}

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  container?.remove();
});

describe('SubmitPrReviewDialog', () => {
  it('submits APPROVE with pinned expectedHeadSha and optional body', async () => {
    const { onSubmitReview, onCompleted, onOpenChange } = mountDialog({});

    const dialog = document.body.querySelector(
      '[data-web-shell-submit-pr-review-dialog="42"]',
    );
    expect(dialog?.textContent).toContain('1234567');

    const submitBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="pr-review-submit"]',
    );
    expect(submitBtn?.disabled).toBe(false);

    await act(async () => {
      submitBtn!.click();
      await Promise.resolve();
    });

    expect(onSubmitReview).toHaveBeenCalledWith({
      event: 'APPROVE',
      expectedHeadSha: HEAD_SHA,
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onCompleted).toHaveBeenCalledTimes(1);
  });

  it('keeps the form, blocks submission, and retargets only after confirming a head change', async () => {
    const onSubmitReview = vi.fn().mockResolvedValue({
      reviewed: true,
      reviewId: '99',
      state: 'REQUEST_CHANGES',
      commitSha: HEAD_SHA,
    });
    const onCompleted = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const renderWithHead = (headSha: string) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SubmitPrReviewDialog
              open={true}
              onOpenChange={vi.fn()}
              prNumber={42}
              headSha={headSha}
              onSubmitReview={onSubmitReview}
              onCompleted={onCompleted}
            />
          </I18nProvider>,
        );
      });
    };

    renderWithHead(HEAD_SHA);
    act(() => {
      document.body
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-review-event-request_changes"]',
        )!
        .click();
    });
    const textarea = document.body.querySelector<HTMLTextAreaElement>(
      '[data-testid="pr-review-body-input"]',
    )!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      setter?.call(textarea, 'Keep this review text.');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    renderWithHead('fedcba9876543210fedcba9876543210fedcba98');
    const dialog = document.body.querySelector(
      '[data-web-shell-submit-pr-review-dialog="42"]',
    );
    // The draft still targets the pinned head, and the new head is surfaced
    // explicitly instead of silently retargeting the submission.
    expect(dialog?.textContent).toContain('1234567');
    expect(
      document.body.querySelector('[data-testid="pr-review-head-changed"]')
        ?.textContent,
    ).toContain('fedcba9');
    expect(
      document.body.querySelector<HTMLTextAreaElement>(
        '[data-testid="pr-review-body-input"]',
      )?.value,
    ).toBe('Keep this review text.');
    expect(
      document.body
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-review-event-request_changes"]',
        )
        ?.getAttribute('aria-checked'),
    ).toBe('true');
    expect(
      document.body.querySelector<HTMLButtonElement>(
        '[data-testid="pr-review-submit"]',
      )?.disabled,
    ).toBe(true);

    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[data-testid="pr-review-submit"]')!
        .click();
      await Promise.resolve();
    });
    expect(onSubmitReview).not.toHaveBeenCalled();

    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-review-head-confirm"]',
        )!
        .click();
      await Promise.resolve();
    });
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[data-testid="pr-review-submit"]')!
        .click();
      await Promise.resolve();
    });
    expect(onSubmitReview).toHaveBeenCalledWith({
      event: 'REQUEST_CHANGES',
      expectedHeadSha: 'fedcba9876543210fedcba9876543210fedcba98',
      body: 'Keep this review text.',
    });
  });

  it('re-pins the head when reopened after the head moved while closed', async () => {
    const nextHead = 'fedcba9876543210fedcba9876543210fedcba98';
    const onSubmitReview = vi.fn().mockResolvedValue({
      reviewed: true,
      reviewId: '100',
      state: 'APPROVED',
      commitSha: nextHead,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderDialog = (open: boolean, headSha: string) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SubmitPrReviewDialog
              open={open}
              onOpenChange={vi.fn()}
              prNumber={42}
              headSha={headSha}
              onSubmitReview={onSubmitReview}
              onCompleted={vi.fn()}
            />
          </I18nProvider>,
        );
      });
    };

    renderDialog(true, HEAD_SHA);
    renderDialog(false, HEAD_SHA);
    renderDialog(true, nextHead);

    const dialog = document.body.querySelector(
      '[data-web-shell-submit-pr-review-dialog="42"]',
    );
    expect(dialog?.textContent).toContain('fedcba9');
    expect(dialog?.textContent).not.toContain('1234567');

    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[data-testid="pr-review-submit"]')!
        .click();
      await Promise.resolve();
    });
    expect(onSubmitReview).toHaveBeenCalledWith({
      event: 'APPROVE',
      expectedHeadSha: nextHead,
    });
  });

  it('requires a body for REQUEST_CHANGES and shows server errors inline', async () => {
    const onSubmitReview = vi
      .fn()
      .mockRejectedValue(new Error('head_mismatch: PR updated'));
    const { onCompleted } = mountDialog({ onSubmitReview });

    const reqChangesBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="pr-review-event-request_changes"]',
    );
    act(() => {
      reqChangesBtn!.click();
    });

    const submitBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="pr-review-submit"]',
    );
    expect(submitBtn?.disabled).toBe(true);

    const textarea = document.body.querySelector<HTMLTextAreaElement>(
      '[data-testid="pr-review-body-input"]',
    );
    expect(textarea).not.toBeNull();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      setter?.call(textarea, 'Please fix edge case.');
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(submitBtn?.disabled).toBe(false);

    await act(async () => {
      submitBtn!.click();
      await Promise.resolve();
    });

    expect(onSubmitReview).toHaveBeenCalledWith({
      event: 'REQUEST_CHANGES',
      expectedHeadSha: HEAD_SHA,
      body: 'Please fix edge case.',
    });
    expect(onCompleted).not.toHaveBeenCalled();
    expect(
      document.body.querySelector('[data-testid="pr-review-error"]')
        ?.textContent,
    ).toContain('head_mismatch');
  });
});
