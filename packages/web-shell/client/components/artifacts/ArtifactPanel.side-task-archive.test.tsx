// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  cleanupReact,
  mountReact,
  rerenderReact,
} from '../../test/reactHarness';
import { ArtifactPanel } from './ArtifactPanel';
import styles from './ArtifactPanel.module.css';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useConnection: () => ({
    sessionId: 'active-session',
    clientId: 'active-viewer',
  }),
  useWorkspace: () => ({}),
  useWorkspaceActions: () => ({}),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(cleanupReact);

describe('ArtifactPanel side-task archive', () => {
  it('uses the truncating hint before the chevron for long localized errors', () => {
    const container = mountReact(
      <I18nProvider language="ru">
        <ArtifactPanel
          artifacts={[]}
          tabs={[]}
          activeTabId={null}
          reviewChanges={[]}
          selectedReviewPath={null}
          sideTaskAvailable
          sideTaskListError={{ retrying: false, retry: vi.fn() }}
          onCreateSideTask={vi.fn()}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onOpenFilePreview={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );
    const label = 'Не удалось загрузить активные побочные задачи';
    const hint = Array.from(container.querySelectorAll('button span')).find(
      (span) => span.textContent === label,
    )!;
    expect(hint.classList.contains(styles.emptyActionHint)).toBe(true);
    expect(hint.getAttribute('data-error')).toBe('true');
    expect(hint.getAttribute('title')).toBe(label);
    expect(
      hint.nextElementSibling?.classList.contains(styles.emptyActionChevron),
    ).toBe(true);
  });

  it('keeps the menu entry hint outside error state', () => {
    const container = mountReact(
      <I18nProvider language="en">
        <ArtifactPanel
          artifacts={[]}
          tabs={[]}
          activeTabId={null}
          reviewChanges={[]}
          selectedReviewPath={null}
          sideTaskAvailable
          sideTasks={[{ sessionId: 'child', title: 'Cached child' }]}
          onCreateSideTask={vi.fn()}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onOpenFilePreview={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );
    const hint = Array.from(container.querySelectorAll('button span')).find(
      (span) => span.textContent === 'View or create side tasks',
    )!;
    expect(hint.classList.contains(styles.emptyActionHint)).toBe(true);
    expect(hint.getAttribute('data-error')).toBeNull();
    expect(hint.getAttribute('title')).toBeNull();
  });

  it('keeps sibling menu items mounted when the active list error appears', () => {
    const panel = (failed: boolean) => (
      <I18nProvider language="en">
        <ArtifactPanel
          artifacts={[]}
          tabs={[]}
          activeTabId={null}
          reviewChanges={[]}
          selectedReviewPath={null}
          sideTaskAvailable
          sideTasks={[{ sessionId: 'child', title: 'Cached child' }]}
          sideTaskListError={
            failed ? { retrying: false, retry: vi.fn() } : undefined
          }
          onCreateSideTask={vi.fn()}
          onSelectTab={() => {}}
          onCloseTab={() => {}}
          onOpenFilePreview={() => {}}
          onClose={() => {}}
        />
      </I18nProvider>
    );
    const container = mountReact(panel(false));
    const trigger = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="right-panel-empty-actions"] button',
      ),
    ).find((button) => button.textContent?.includes('Side task'));
    act(() => {
      trigger?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    const menuItem = (text: string) =>
      Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find((item) => item.textContent === text);
    const newItem = menuItem('New');
    expect(newItem).toBeDefined();
    rerenderReact(container, panel(true));
    expect(newItem?.isConnected).toBe(true);
    expect(menuItem('New')).toBe(newItem);
    expect(
      menuItem('Could not load active side tasks · Try again'),
    ).toBeDefined();
  });

  it('keeps the archive menu open and shows progress after selecting retry', () => {
    const retryArchive = vi.fn();
    const panel = (retrying: boolean) => (
      <I18nProvider language="en">
        <ArtifactPanel
          artifacts={[]}
          tabs={[]}
          activeTabId={null}
          reviewChanges={[]}
          selectedReviewPath={null}
          sideTaskAvailable
          sideTaskArchiveLoadFailed={!retrying}
          sideTaskArchiveRetrying={retrying}
          onCreateSideTask={vi.fn()}
          onRetrySideTaskArchive={retryArchive}
          onSelectTab={() => {}}
          onCloseTab={() => {}}
          onOpenFilePreview={() => {}}
          onClose={() => {}}
        />
      </I18nProvider>
    );
    const container = mountReact(panel(false));
    const trigger = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="right-panel-empty-actions"] button',
      ),
    ).find((button) => button.textContent?.includes('Side task'));
    act(() => {
      trigger?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    const retry = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.includes('Click to retry'));
    expect(retry).toBeDefined();
    act(() => {
      retry!.click();
    });
    rerenderReact(container, panel(true));
    expect(retryArchive).toHaveBeenCalledOnce();
    const loading = document.body.querySelector(
      '[role="menuitem"][aria-busy="true"]',
    );
    expect(loading?.textContent).toBe('Loading...');
    expect(loading?.getAttribute('aria-disabled')).toBe('true');
  });
});
