// @vitest-environment jsdom
import { act, type RefObject } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  editorAddTags,
  editorFocus,
  flush,
  mockWorkspace,
  mockWorkspaceActions,
  renderApp,
  testState,
} from './test/app-fixture';
import type { EditorHandle } from './hooks/useComposerCore';
import type { WebShellChatHeaderItem } from './customization';

const csv = 'Team,Units\nEast,5\nEast,0\n';
type PointEditor = Pick<
  EditorHandle,
  'getText' | 'isShellMode' | 'addTags' | 'focus'
>;

function editorRefOf() {
  const composer = testState.latestArtifactPanelProps?.tableComposer;
  expect(composer).toBeTruthy();
  return composer!.editor as RefObject<PointEditor | null>;
}

async function openCsvInFloatingDrawer(
  props: Parameters<typeof renderApp>[0] = {},
) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(
    function (this: HTMLElement) {
      return this.tagName === 'TR' ? 29 : 600;
    },
  );
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
  mockWorkspace.capabilities = {
    workspaceCwd: '/tmp/project',
    workspaces: [
      { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
    ],
  } as typeof mockWorkspace.capabilities;
  mockWorkspaceActions.stat.mockResolvedValue({
    kind: 'stat',
    path: 'orders.csv',
    type: 'file',
    sizeBytes: csv.length,
    modifiedMs: 0,
  } as never);
  mockWorkspaceActions.readWorkspaceFile.mockResolvedValue({
    content: csv,
    truncated: false,
    sizeBytes: csv.length,
  });
  const view = renderApp(props);
  await flush();
  await act(async () => {
    testState.latestMessageListProps?.onAttachmentPreview?.({
      name: 'orders.csv',
      workspacePath: 'orders.csv',
    } as never);
    await Promise.resolve();
  });
  await vi.waitFor(async () => {
    await flush();
    expect(
      document.querySelector('[data-web-shell-delimited-preview]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-slot="drawer-content"]'),
    ).not.toBeNull();
  });
  const preview = document.querySelector<HTMLElement>(
    '[data-web-shell-delimited-preview]',
  )!;
  const search = preview.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(search, 'East');
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await vi.waitFor(async () => {
    await flush();
    expect(
      preview.querySelector('[data-web-shell-table-chart-trigger]'),
    ).not.toBeNull();
  });
  await act(async () => {
    preview
      .querySelector<HTMLButtonElement>('[data-web-shell-table-chart-trigger]')!
      .click();
  });
  await flush();
  const chart = document.querySelector<HTMLElement>(
    '[data-web-shell-table-chart-dialog]',
  )!;
  expect(chart).not.toBeNull();
  await act(async () => {
    chart
      .querySelector<HTMLButtonElement>('[data-web-shell-chart-point="0"]')!
      .click();
  });
  return { view, chart };
}

describe('App session report entry gate', () => {
  async function openAnalysisReport(
    headerItems: readonly WebShellChatHeaderItem[],
  ) {
    const { view, chart } = await openCsvInFloatingDrawer({
      header: { items: headerItems },
    });
    await act(async () => {
      chart
        .querySelector<HTMLButtonElement>('[data-web-shell-analysis-open]')!
        .click();
    });
    await vi.waitFor(async () => {
      await flush();
      expect(
        document.querySelector('[data-web-shell-analysis-panel]'),
      ).not.toBeNull();
    });
    const analysis = document.querySelector<HTMLElement>(
      '[data-web-shell-analysis-panel]',
    )!;
    await act(async () => {
      [...analysis.querySelectorAll('button')]
        .find((button) => button.textContent === 'Analysis report')!
        .click();
    });
    await flush();
    return { view, analysis };
  }

  it('offers no report capture when the sessionReport header item is absent', async () => {
    const { view, analysis } = await openAnalysisReport([
      'title',
      'rightPanel',
    ]);
    expect(analysis.textContent).not.toContain('Add to session report');
    view.unmount();
  });

  it('offers report capture when the sessionReport header item is enabled', async () => {
    const { view, analysis } = await openAnalysisReport([
      'title',
      'rightPanel',
      'sessionReport',
    ]);
    expect(analysis.textContent).toContain('Add to session report');
    view.unmount();
  });
});

describe('App chart point draft handoff', () => {
  it('adds the selected point through the floating drawer and restores the original editor', async () => {
    editorAddTags.mockClear();
    editorFocus.mockClear();
    const { view } = await openCsvInFloatingDrawer();
    const editor = editorRefOf();
    const original = editor.current!;
    const add = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-chart-point-add]',
    )!;
    expect(add).not.toBeNull();
    await act(async () => {
      add.click();
    });
    await vi.waitFor(async () => {
      await flush();
      expect(
        document.querySelector('[data-web-shell-table-chart-dialog]'),
      ).toBeNull();
      expect(document.querySelector('[data-slot="drawer-content"]')).toBeNull();
    });
    expect(editorAddTags).toHaveBeenCalledOnce();
    expect(editorAddTags).toHaveBeenCalledWith(
      [expect.objectContaining({ kind: 'table-selection' })],
      { placement: 'top' },
    );
    expect(editor.current).toBe(original);
    await vi.waitFor(() => {
      expect(editorFocus.mock.instances.length).toBeGreaterThan(0);
      expect(editorFocus.mock.instances).toEqual(
        expect.arrayContaining([original]),
      );
    });
    expect(
      editorFocus.mock.instances.every((value) => value === original),
    ).toBe(true);
    view.unmount();
  });

  it('preserves the supplied reveal callback when closing the floating drawer', async () => {
    editorFocus.mockClear();
    const { view } = await openCsvInFloatingDrawer();
    const focus = vi.fn();
    const composer = testState.latestArtifactPanelProps!.tableComposer!;
    await act(async () => {
      composer.reveal!(focus);
    });
    await vi.waitFor(async () => {
      await flush();
      expect(document.querySelector('[data-slot="drawer-content"]')).toBeNull();
    });
    expect(focus).toHaveBeenCalledOnce();
    expect(editorFocus).not.toHaveBeenCalled();
    view.unmount();
  });

  it('does not replay an earlier reveal callback on a later drawer close', async () => {
    const { view } = await openCsvInFloatingDrawer();
    const focus = vi.fn();
    const composer = testState.latestArtifactPanelProps!.tableComposer!;
    await act(async () => {
      composer.reveal!(focus);
    });
    await vi.waitFor(async () => {
      await flush();
      expect(document.querySelector('[data-slot="drawer-content"]')).toBeNull();
    });
    expect(focus).toHaveBeenCalledOnce();
    await act(async () => {
      testState.latestMessageListProps?.onAttachmentPreview?.({
        name: 'orders.csv',
        workspacePath: 'orders.csv',
      } as never);
      await Promise.resolve();
    });
    await vi.waitFor(async () => {
      await flush();
      expect(
        document.querySelector('[data-slot="drawer-content"]'),
      ).not.toBeNull();
    });
    await act(async () => {
      document
        .querySelector<HTMLElement>('[data-slot="drawer-content"]')!
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
    });
    await vi.waitFor(async () => {
      await flush();
      expect(document.querySelector('[data-slot="drawer-content"]')).toBeNull();
    });
    expect(focus).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('does not focus a replacement editor when ownership changes before drawer close', async () => {
    editorAddTags.mockClear();
    editorFocus.mockClear();
    const { view } = await openCsvInFloatingDrawer();
    const editor = editorRefOf();
    const original = editor.current!;
    const replacementFocus = vi.fn();
    const replaced: PointEditor = { ...original, focus: replacementFocus };
    let swapOnUnmount = false;
    testState.artifactPanelExtra = (
      <div
        ref={(node) => {
          if (!node && swapOnUnmount) editor.current = replaced;
        }}
      />
    );
    view.rerender();
    await flush();
    swapOnUnmount = true;
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('[data-web-shell-chart-point-add]')!
        .click();
    });
    await vi.waitFor(async () => {
      await flush();
      expect(
        document.querySelector('[data-web-shell-table-chart-dialog]'),
      ).toBeNull();
      expect(document.querySelector('[data-slot="drawer-content"]')).toBeNull();
    });
    expect(editor.current).toBe(replaced);
    expect(editorAddTags).toHaveBeenCalledOnce();
    expect(replacementFocus).not.toHaveBeenCalled();
    expect(editorFocus).not.toHaveBeenCalled();
    view.unmount();
  });
});
