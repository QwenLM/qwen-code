// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { UserMessage } from './UserMessage';

it('remounts a long prompt collapsed until the observer reports that it fits', ({
  onTestFinished,
}) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const height = vi
    .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
    .mockReturnValue(670);
  const observer = vi.fn((_callback: ResizeObserverCallback) => ({
    observe: vi.fn(),
    disconnect: vi.fn(),
  }));
  vi.stubGlobal('ResizeObserver', observer);
  const resize = (pixels: number) =>
    act(() =>
      observer.mock.calls.at(-1)![0](
        [{ contentRect: { height: pixels } } as ResizeObserverEntry],
        observer.mock.results.at(-1)!.value as ResizeObserver,
      ),
    );
  const message = {};
  const view = (
    <I18nProvider language="en">
      <UserMessage content="Long prompt" overflowKey={message} />
    </I18nProvider>
  );
  act(() => root.render(view));
  resize(670);
  expect(container.textContent).toContain('Show more');
  act(() => root.render(null));
  height.mockClear();
  act(() => root.render(view));
  expect(height).not.toHaveBeenCalled();
  expect(container.textContent).toContain('Show more');

  resize(120);
  expect(container.textContent).not.toContain('Show more');
  act(() => root.render(null));
  act(() => root.render(view));
  expect(container.textContent).not.toContain('Show more');
});
