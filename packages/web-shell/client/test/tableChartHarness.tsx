import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { expect, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import type { WebShellLanguage } from '../i18n-language';
import { WebShellPortalRootContext } from '../portalRoot';
import {
  TableComposerProvider,
  TableSelectionAction,
  type TableComposer,
} from '../components/table-selection/TableSelectionAction';
import type { TableSelection } from '../components/table-selection/selection';
import { TooltipProvider } from '../components/ui/tooltip';

export const tableChartSelection: TableSelection = {
  source: 'CSV',
  path: 'orders.csv',
  columns: [2, 0, 4],
  rowCount: 4,
  heading: (c) => ['Value', '', 'Team', '', 'Delta'][c]!,
  sourceRow: (i) => [7, 6, 2, 4][i]!,
  value: (i, c) =>
    c === 2
      ? 'East'
      : c === 0
        ? ['1', '-2', '0', '2'][i]!
        : ['3', '', '1', '-1'][i]!,
};

export function createTableChartHarness() {
  let host: HTMLElement;
  let portal: HTMLElement;
  let root: Root;
  let target: TableComposer;
  const draft = vi.fn();
  const selection = tableChartSelection;
  const trigger = () =>
    host.querySelector<HTMLButtonElement>(
      '[data-web-shell-table-chart-trigger]',
    );
  const dialog = () =>
    portal.querySelector<HTMLElement>('[data-web-shell-table-chart-dialog]');
  const marks = () =>
    Array.from(
      portal.querySelectorAll<SVGGElement>('svg [data-selection-index]'),
      (el) => [el.dataset.selectionIndex, el.dataset.sourceRow],
    );
  const panel = () =>
    portal.querySelector<HTMLElement>('[data-web-shell-analysis-panel]');
  const move = () =>
    dialog()!.querySelector<HTMLButtonElement>(
      '[data-web-shell-analysis-open]',
    );
  const setup = () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
    host = document.createElement('div');
    portal = document.createElement('div');
    document.body.append(host, portal);
    root = createRoot(host);
    target = {
      scope: 'workspace/session',
      enabled: true,
      isCurrent: () => true,
      editor: {
        current: {
          getText: () => '',
          isShellMode: () => false,
          focus: vi.fn(),
          addTags: draft,
        },
      },
    };
  };
  const cleanup = () => {
    act(() => root.unmount());
    host.remove();
    portal.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  };
  const render = async (
    content: ReactNode = <TableSelectionAction selection={selection} />,
    portalRoot: HTMLElement = portal,
    language: WebShellLanguage = 'en',
  ) => {
    await act(async () =>
      root.render(
        <I18nProvider language={language}>
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <TooltipProvider>
              <TableComposerProvider value={target}>
                {content}
              </TableComposerProvider>
            </TooltipProvider>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      ),
    );
  };
  const open = async () => {
    act(() => trigger()!.focus());
    await act(async () => trigger()!.click());
    expect(dialog()).not.toBeNull();
  };
  const pressEscape = async () => {
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  const expectFocus = async (element: Element | null) => {
    await vi.waitFor(() => expect(document.activeElement).toBe(element));
  };
  const choose = (select: HTMLSelectElement, value: string) => {
    act(() => {
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  };
  return {
    draft,
    selection,
    get host() {
      return host;
    },
    set host(value: HTMLElement) {
      host = value;
    },
    get portal() {
      return portal;
    },
    set portal(value: HTMLElement) {
      portal = value;
    },
    get target() {
      return target;
    },
    set target(value: TableComposer) {
      target = value;
    },
    setup,
    cleanup,
    trigger,
    dialog,
    marks,
    panel,
    move,
    render,
    open,
    pressEscape,
    expectFocus,
    choose,
  };
}
