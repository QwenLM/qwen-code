/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { ListErrorRetry, ListLoadMore } from './AsyncListFeedback';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function render(node: React.ReactNode) {
  await act(async () => {
    root.render(<I18nProvider language="en">{node}</I18nProvider>);
  });
}

it('stacked error keeps the alert on the message and retries on click', async () => {
  const onRetry = vi.fn();
  await render(
    <ListErrorRetry error="Boom" retryLabel="Retry" onRetry={onRetry} />,
  );
  const alert = container.querySelector('[role="alert"]')!;
  expect(alert.tagName).toBe('P');
  expect(alert.textContent).toBe('Boom');
  const button = container.querySelector('button')!;
  expect(button.textContent).toBe('Retry');
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
  expect(onRetry).toHaveBeenCalledOnce();
});

it('inline error truncates the message beside a small retry and honors disabled', async () => {
  const onRetry = vi.fn();
  await render(
    <ListErrorRetry
      inline
      error="Cursor expired"
      retryLabel="Try again"
      disabled
      onRetry={onRetry}
    />,
  );
  const alert = container.querySelector('[role="alert"]')!;
  expect(alert.tagName).toBe('DIV');
  expect(alert.textContent).toContain('Cursor expired');
  const button = container.querySelector('button')!;
  expect(button.disabled).toBe(true);
  await act(async () => button.click());
  expect(onRetry).not.toHaveBeenCalled();
});

it('centered load more shows a spinner and disables while loading', async () => {
  const onClick = vi.fn();
  await render(<ListLoadMore label="Load more" loading onClick={onClick} />);
  const wrapper = container.firstElementChild!;
  expect(wrapper.className).toContain('justify-center');
  const button = container.querySelector('button')!;
  expect(button.disabled).toBe(true);
  expect(container.querySelector('.animate-spin')).not.toBeNull();
  await act(async () => button.click());
  expect(onClick).not.toHaveBeenCalled();
});

it('centered load more is clickable and spinner-free when idle', async () => {
  const onClick = vi.fn();
  await render(
    <ListLoadMore label="Load more" loading={false} onClick={onClick} />,
  );
  const button = container.querySelector('button')!;
  expect(button.disabled).toBe(false);
  expect(container.querySelector('.animate-spin')).toBeNull();
  await act(async () => button.click());
  expect(onClick).toHaveBeenCalledOnce();
});

it('ghost load more keeps the aria-label, skips the spinner and centering', async () => {
  const onClick = vi.fn();
  await render(
    <ListLoadMore
      ghost
      label="Load more"
      ariaLabel="Load more Archived"
      loading
      onClick={onClick}
    />,
  );
  const button = container.querySelector('button')!;
  expect(button.getAttribute('aria-label')).toBe('Load more Archived');
  expect(button.disabled).toBe(true);
  expect(container.querySelector('.animate-spin')).toBeNull();
  expect(container.firstElementChild!.tagName).toBe('BUTTON');
});
