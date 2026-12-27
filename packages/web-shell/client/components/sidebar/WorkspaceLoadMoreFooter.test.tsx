// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceLoadMoreFooter } from './WorkspaceLoadMoreFooter';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function renderFooter(props: {
  previewLimited?: boolean;
  rootCount?: number;
  visibleCount?: number;
  loadMoreError?: string;
  hasMore?: boolean;
  loadingMore?: boolean;
  onExpandVisible?: (updater: (count: number) => number) => void;
}) {
  const loadMore = vi.fn().mockResolvedValue({
    addedSessions: 0,
    addedTopLevel: 0,
    addedTopLevelIds: [],
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <WorkspaceLoadMoreFooter
          pages={{
            hasMore: props.hasMore ?? false,
            loadingMore: props.loadingMore ?? false,
            loadMoreError: props.loadMoreError,
            loadMore,
          }}
          previewLimited={props.previewLimited}
          rootCount={props.rootCount}
          visibleCount={props.visibleCount}
          onExpandVisible={props.onExpandVisible}
        />
      </I18nProvider>,
    );
  });
}

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

describe('WorkspaceLoadMoreFooter', () => {
  it('keeps the load-more error notice and retry button visible while the local preview is limited', () => {
    renderFooter({
      previewLimited: true,
      rootCount: 6,
      visibleCount: 5,
      loadMoreError: 'network',
      hasMore: true,
      onExpandVisible: vi.fn(),
    });
    expect(container!.querySelector('[role="status"]')?.textContent).toBe(
      'Failed to load more sessions. Click to retry.',
    );
    expect(
      Array.from(container!.querySelectorAll('button')).map((button) =>
        button.textContent?.trim(),
      ),
    ).toEqual(['Load more']);
  });

  it('hides the error notice when there is no continuation cursor to retry', () => {
    renderFooter({
      previewLimited: false,
      loadMoreError: 'network',
      hasMore: false,
    });
    expect(container!.querySelector('[role="status"]')).toBeNull();
    expect(container!.querySelector('button')).toBeNull();
  });

  it('shows the error notice above the retry button when the local preview is fully expanded', () => {
    renderFooter({
      previewLimited: false,
      loadMoreError: 'network',
      hasMore: true,
      loadingMore: false,
    });
    const status = container!.querySelector('[role="status"]');
    const button = container!.querySelector('button');
    expect(status?.textContent).toBe(
      'Failed to load more sessions. Click to retry.',
    );
    expect(button?.textContent?.trim()).toBe('Load more');
    expect(
      status!.compareDocumentPosition(button!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});
