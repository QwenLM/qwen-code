// @vitest-environment jsdom
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { flush, renderApp } from './test/app-fixture';

it('lets a host without a sidebar exit when the split view fails to load', async () => {
  vi.doMock('./components/SplitView', () => {
    throw new Error('Split view unavailable');
  });
  const onSplitSessionIdsChange = vi.fn();
  const { container } = renderApp({
    sidebar: false,
    splitSessionIds: ['s1'],
    onSplitSessionIdsChange,
  });
  await flush();

  const back = container.querySelector<HTMLButtonElement>(
    '[data-testid="split-view-page"] [role="alert"] button',
  );
  expect(back).not.toBeNull();
  await act(async () => back?.click());
  expect(onSplitSessionIdsChange).toHaveBeenCalledWith([]);
  expect(container.querySelector('[data-testid="split-view-page"]')).toBeNull();
});
