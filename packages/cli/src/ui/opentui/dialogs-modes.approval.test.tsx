/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BUILT_IN_OUTPUT_STYLES, type Config } from '@qwen-code/qwen-code-core';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';
import { getCachedStringWidth } from '../utils/textUtils.js';

const mocks = vi.hoisted(() => {
  const loadSessionOutputStyles = vi.fn();
  const state = {
    keyboardHandlers: [] as Array<(key: unknown) => void>,
    width: 100,
  };
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: { children?: unknown; key?: React.Key } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      if (type === 'box' || type === 'text') {
        // Keep the layout primitives as an attribute so the geometry tests
        // below can read what the real renderer would receive.
        const captured = JSON.stringify(
          Object.fromEntries(
            Object.entries(config ?? {}).filter(
              ([k, v]) =>
                k !== 'children' &&
                (typeof v === 'string' ||
                  typeof v === 'number' ||
                  typeof v === 'boolean'),
            ),
          ),
        );
        const { onMouseOver, onMouseUp } = (config ?? {}) as Record<
          string,
          unknown
        >;
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          {
            ...(key === undefined ? {} : { key }),
            'data-p': captured,
            ...(onMouseOver ? { onMouseOver } : null),
            ...(onMouseUp ? { onMouseUp } : null),
          },
          children,
        );
      }
      return React.createElement(
        type as React.ElementType,
        config as Record<string, unknown>,
        children,
      );
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }
  return { state, buildJsxRuntime, loadSessionOutputStyles };
});

vi.mock('@opentui/react', async () => {
  const React = await import('react');
  return {
    useAppContext: (
      await import('../../test-utils/opentui-catalog.js')
    ).catalogAppContext(mocks.state.keyboardHandlers),
    // opentui registers one stable listener per hook instance (useEffectEvent)
    // on an emitter that fires for every listener, so each mounted list sees
    // each key and its own `focused` flag decides whether it acts.
    useKeyboard: (handler: (key: unknown) => void) => {
      const latest = React.useRef(handler);
      latest.current = handler;
      const stable = React.useRef<((key: unknown) => void) | undefined>(
        undefined,
      );
      if (!stable.current) {
        stable.current = (key: unknown) => latest.current(key);
        mocks.state.keyboardHandlers.push(stable.current);
      }
    },
    useTerminalDimensions: () => ({ width: mocks.state.width }),
  };
});
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));
vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
vi.mock('./key-map.js', () => ({
  toOriginalKey: (key: {
    name?: string;
    shift?: boolean;
    sequence?: string;
  }) => ({
    name: key.name ?? '',
    shift: key.shift ?? false,
    sequence: key.sequence ?? '',
  }),
}));
vi.mock('./theme.js', () => ({
  C: new Proxy({}, { get: () => '#ffffff' }),
}));
// The dialog loads the style catalog from disk; stub just that so the test
// never depends on the developer's own ~/.qwen/output-styles.
vi.mock('../commands/output-style-utils.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../commands/output-style-utils.js')
  >()),
  loadSessionOutputStyles: mocks.loadSessionOutputStyles,
}));

import { OpenTuiApprovalModeDialog } from './dialogs-modes.js';

const CONCISE = BUILT_IN_OUTPUT_STYLES.find(
  (style) => style.name === 'Concise',
);
if (!CONCISE) throw new Error('missing Concise output style');

function press(name: string, shift = false) {
  if (mocks.state.keyboardHandlers.length === 0) {
    throw new Error('no keyboard handler registered');
  }
  act(() => {
    for (const handler of [...mocks.state.keyboardHandlers]) {
      // A digit's identity is its sequence: the quick-select path matches on
      // it, and a bare name would fall through as a non-numeric key.
      handler({ name, shift, sequence: name.length === 1 ? name : '' });
    }
  });
}

/** The row's text: marker, then the number column, then the label. */
function rowText(labelPrefix: string): string {
  const label = screen.getByText((content) =>
    content.startsWith(labelPrefix),
  ) as HTMLElement;
  return (label.parentElement?.parentElement?.textContent ?? '').trim();
}

function isSelected(labelPrefix: string): boolean {
  return rowText(labelPrefix).startsWith('›');
}

/** Just the label run of a row, without the marker and number columns. */
function labelText(labelPrefix: string): string {
  return (
    screen.getByText((content) => content.startsWith(labelPrefix))
      .textContent ?? ''
  );
}

function queryRow(labelPrefix: string): string | null {
  return screen.queryByText((content) => content.startsWith(labelPrefix))
    ? rowText(labelPrefix)
    : null;
}

/** The layout primitives the jsx mock captured on the element. */
function layoutOf(node: Element | null | undefined): Record<string, unknown> {
  return JSON.parse(node?.getAttribute('data-p') ?? '{}') as Record<
    string,
    unknown
  >;
}

/** What the mode step's budget bought, read off the rendered dialog. */
function expectBudget(expected: {
  spacer: number;
  footerHint: boolean;
  arrows: boolean;
  rowCount: number;
}) {
  const title = screen.getByText(/^> Approval Mode/);
  expect(layoutOf(title.parentElement)).toMatchObject({
    marginBottom: expected.spacer,
  });
  expect(screen.queryByText(/^\(Use Enter to select/) !== null).toBe(
    expected.footerHint,
  );
  expect(screen.queryByText('▲') !== null).toBe(expected.arrows);
  expect(screen.queryByText('▼') !== null).toBe(expected.arrows);
  // One number column per rendered row, so this counts the window itself.
  expect(screen.queryAllByText(/^\d+\.$/)).toHaveLength(expected.rowCount);
}

describe('OpenTuiApprovalModeDialog', () => {
  function renderModeDialog(
    options: {
      current?: ApprovalMode;
      availableTerminalHeight?: number;
      /** A workspace-scope `tools.approvalMode`, which raises ink's warning. */
      workspaceModified?: boolean;
    } = {},
  ) {
    const setValue = vi.fn();
    const onClose = vi.fn();
    const onApprovalModeChanged = vi.fn();
    let approvalMode = options.current ?? ApprovalMode.DEFAULT;
    const config = {
      getApprovalMode: () => approvalMode,
      isTrustedFolder: () => true,
      setApprovalMode: (mode: ApprovalMode) => {
        approvalMode = mode;
      },
    } as unknown as Config;
    const settings = {
      isTrusted: true,
      merged: { tools: {} },
      forScope: (scope: SettingScope) => ({
        settings:
          options.workspaceModified && scope === SettingScope.Workspace
            ? { tools: { approvalMode: ApprovalMode.YOLO } }
            : {},
      }),
      setValue,
    } as unknown as LoadedSettings;
    const { container, unmount, rerender } = render(
      <OpenTuiApprovalModeDialog
        config={config}
        settings={settings}
        onClose={onClose}
        onApprovalModeChanged={onApprovalModeChanged}
        availableTerminalHeight={options.availableTerminalHeight}
      />,
    );
    return {
      setValue,
      onClose,
      onApprovalModeChanged,
      container,
      unmount,
      rerender: (availableTerminalHeight?: number) =>
        rerender(
          <OpenTuiApprovalModeDialog
            config={config}
            settings={settings}
            onClose={onClose}
            onApprovalModeChanged={onApprovalModeChanged}
            availableTerminalHeight={availableTerminalHeight}
          />,
        ),
    };
  }

  beforeEach(() => {
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.width = 100;
  });

  it("labels every mode with ink's display name, description and row number", () => {
    renderModeDialog({ current: ApprovalMode.YOLO });

    // ink builds `${formatApprovalModeName} - ${formatApprovalModeDescription}`
    // and numbers the rows; a hand-written label set drifts from both.
    expect(rowText('plan mode - ')).toBe(
      '1.plan mode - Analyze only, do not modify files or execute commands',
    );
    expect(rowText('YOLO mode - ')).toBe(
      '›5.YOLO mode - Automatically approve all tools',
    );
    expect(isSelected('YOLO mode - ')).toBe(true);
  });

  it('wraps from the last row to the first, like ink useSelectionList', () => {
    renderModeDialog({ current: ApprovalMode.YOLO });

    press('down');

    expect(isSelected('plan mode - ')).toBe(true);
  });

  it('persists to the scope picked in the Tab step', () => {
    const harness = renderModeDialog({ current: ApprovalMode.DEFAULT });

    press('tab');
    expect(queryRow('Workspace Settings')).not.toBeNull();
    press('down');
    press('return');

    // ink's handleScopeSelect only records the scope and steps back; the mode
    // row's Enter is what writes.
    expect(harness.setValue).not.toHaveBeenCalled();
    expect(queryRow('Ask permissions - ')).not.toBeNull();

    press('down');
    press('return');

    expect(harness.setValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'tools.approvalMode',
      ApprovalMode.AUTO_EDIT,
    );
    expect(harness.onApprovalModeChanged).toHaveBeenCalledWith(
      ApprovalMode.AUTO_EDIT,
    );
    expect(harness.onClose).toHaveBeenCalled();
  });

  it('restores the highlighted row after the scope trip, like ink', () => {
    renderModeDialog({ current: ApprovalMode.DEFAULT });

    press('down'); // Ask permissions → auto-accept edits
    expect(isSelected('auto-accept edits - ')).toBe(true);

    press('tab'); // → scope step
    press('down'); // User Settings → Workspace, so the trip actually changes the scope
    press('return'); // → mode step, which re-syncs the list cursor

    // ink seeds the remounted list from the mode its arrows last highlighted,
    // not from the mode the config still holds.
    expect(isSelected('auto-accept edits - ')).toBe(true);
    expect(isSelected('Ask permissions - ')).toBe(false);
  });

  it('closes on Esc without writing', () => {
    const harness = renderModeDialog();

    press('escape');

    expect(harness.onClose).toHaveBeenCalledTimes(1);
    expect(harness.setValue).not.toHaveBeenCalled();
  });

  it('stretches to the popup region with the hint pushed to its bottom, like ink', () => {
    // ink sizes this one dialog with clampDialogHeight(availableTerminalHeight),
    // so its frame fills the region and the footer hint sits on the region's
    // last content row. Without both flexGrow values the real renderer draws a
    // content-height box, or a full-height box with the hint stranded mid-way.
    const { container } = renderModeDialog();
    const frame = container.firstElementChild;
    expect(layoutOf(frame)).toMatchObject({
      borderStyle: 'rounded',
      flexGrow: 1,
    });
    expect(layoutOf(frame?.firstElementChild)).toMatchObject({
      flexDirection: 'column',
      flexGrow: 1,
    });
  });

  it('windows the list to the region budget a short terminal hands it, like ink', () => {
    // ink's dialog manager hands this dialog the region height, and it sheds
    // chrome as the budget shrinks: at ten rows the list keeps two rows behind
    // scroll arrows and drops the footer hint. Without the explicit
    // maxItemsToShow the five rows never window, and the renderer shrinks the
    // unsized boxes to zero — overpainting neighbours while the keys still
    // commit a highlighted row the user cannot read.
    renderModeDialog({ availableTerminalHeight: 10 });

    expect(queryRow('plan mode - ')).not.toBeNull();
    expect(queryRow('Ask permissions - ')).not.toBeNull();
    expect(queryRow('auto-accept edits - ')).toBeNull();
    expect(screen.getByText('▼')).not.toBeNull();
    expect(
      screen.queryByText('(Use Enter to select, Tab to configure scope)'),
    ).toBeNull();

    // The window follows the highlight, so every row stays reachable.
    press('down');
    press('down');
    expect(queryRow('auto-accept edits - ')).not.toBeNull();
  });

  it('refuses a digit that addresses a row the window did not paint', () => {
    // At region twelve the list windows to two rows. A digit still addressed
    // the full list, so pressing 5 committed YOLO — a mode the user was never
    // shown — and closed the dialog.
    const harness = renderModeDialog({ availableTerminalHeight: 12 });
    expect(screen.queryAllByText(/^\d+\.$/)).toHaveLength(2);

    press('5');

    expect(harness.setValue).not.toHaveBeenCalled();
    expect(harness.onClose).not.toHaveBeenCalled();

    // A row inside the painted window still quick-selects.
    press('2');
    expect(harness.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'tools.approvalMode',
      ApprovalMode.DEFAULT,
    );
    expect(harness.onClose).toHaveBeenCalled();
  });

  it('refuses a digit addressing a row above the scrolled window, too', () => {
    // The window at region twelve holds two rows; walking the highlight down
    // twice scrolls it to rows 3. and 4. Both halves of the painted-window
    // guard are load-bearing: a digit below the window is refused (the case
    // above), and a digit above it must be refused just the same — row one
    // is no longer on screen.
    const harness = renderModeDialog({ availableTerminalHeight: 12 });
    press('down');
    press('down');
    expect(queryRow('plan mode - ')).toBeNull();
    expect(queryRow('auto-accept edits - ')).not.toBeNull();
    expect(queryRow('Auto mode - ')).not.toBeNull();

    press('1');

    expect(harness.setValue).not.toHaveBeenCalled();
    expect(harness.onClose).not.toHaveBeenCalled();

    // A row inside the scrolled window still quick-selects.
    press('4');
    expect(harness.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'tools.approvalMode',
      ApprovalMode.AUTO,
    );
    expect(harness.onClose).toHaveBeenCalled();
  });

  it('re-clamps the painted window when a resize grows the budget', () => {
    // The window is a live function of the region height, and growing the
    // terminal widens it — but the scroll offset only moves when the
    // highlight leaves it, so the grown budget painted two rows of five,
    // with no arrows, and the digit guard refused the three rows it could
    // not see. The painted window clamps to the list end instead.
    const harness = renderModeDialog({ availableTerminalHeight: 12 });
    expectBudget({ spacer: 1, footerHint: true, arrows: true, rowCount: 2 });
    press('down');
    press('down');
    press('down');
    expect(queryRow('YOLO mode - ')).not.toBeNull();
    expect(queryRow('plan mode - ')).toBeNull();

    harness.rerender(14);

    expectBudget({ spacer: 1, footerHint: true, arrows: false, rowCount: 5 });
    press('1');
    expect(harness.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'tools.approvalMode',
      ApprovalMode.PLAN,
    );
    expect(harness.onClose).toHaveBeenCalled();
  });

  it('refuses a digit that addresses an unpainted scope row', () => {
    // The scope step windows to one row at region six. The same keystroke
    // there ran adoptScope through onHighlight — retargeting the scope the
    // next Enter writes to, on a row the user never saw.
    renderModeDialog({ availableTerminalHeight: 6 });
    press('tab');
    expect(screen.getByText(/^> Apply To/)).not.toBeNull();
    expect(queryRow('Workspace Settings')).toBeNull();

    press('2');

    // Still on the scope step, still on the painted row.
    expect(screen.getByText(/^> Apply To/)).not.toBeNull();
    expect(isSelected('User Settings')).toBe(true);
  });

  it('clips every mode label to the columns its row leaves, like ink', () => {
    // ink gives the labels `wrap="truncate"`; at 60 columns the content width
    // is 52 and the row's own indicator and number boxes take 5, so a label
    // gets 47 columns. Left to @opentui's default word wrap, four of the five
    // labels become two physical rows each and the list overruns the frame the
    // budget sized it for.
    mocks.state.width = 60;
    renderModeDialog();

    const labels = [
      labelText('plan mode - '),
      labelText('Ask permissions - '),
      labelText('auto-accept edits - '),
      labelText('Auto mode - '),
      labelText('YOLO mode - '),
    ];
    for (const label of labels) {
      expect(getCachedStringWidth(label)).toBeLessThanOrEqual(47);
    }
    // Four of the five are over budget and carry the ellipsis; the fifth
    // ('YOLO mode - Automatically approve all tools') still fits whole.
    expect(labels.filter((label) => label.endsWith('…'))).toHaveLength(4);
  });

  it('clips the title run and the footer hint to the single row each budgets', () => {
    mocks.state.width = 40;
    renderModeDialog({ workspaceModified: true });

    const contentWidth = 32; // dialogContentWidth(40)
    const subtitle = screen.getByText(/^\(Modified in/);
    expect(
      getCachedStringWidth(subtitle.textContent ?? ''),
    ).toBeLessThanOrEqual(
      contentWidth - getCachedStringWidth('> Approval Mode '),
    );
    expect(subtitle.textContent?.endsWith('…')).toBe(true);

    const hint = screen.getByText(/^\(Use Enter to select/);
    expect(getCachedStringWidth(hint.textContent ?? '')).toBeLessThanOrEqual(
      contentWidth,
    );
    expect(hint.textContent?.endsWith('…')).toBe(true);
  });

  it('pays for the warning rows a narrow terminal wraps it into', () => {
    // ink wraps the warning and reserves a flat three rows for it. At 40
    // columns the same text needs four, and the extra row has to come out of
    // the list rather than out of the frame: without that, the region's last
    // rows are overpainted.
    mocks.state.width = 40;
    const narrow = renderModeDialog({
      availableTerminalHeight: 14,
      workspaceModified: true,
    });

    expect(queryRow('plan mode - ')).not.toBeNull();
    expect(queryRow('Ask permissions - ')).not.toBeNull();
    expect(queryRow('auto-accept edits - ')).toBeNull();
    narrow.unmount();

    // The same region at a width where the warning fits its ink row count
    // keeps the whole list, so the narrowing above is the wrap being paid for.
    mocks.state.width = 100;
    renderModeDialog({ availableTerminalHeight: 14, workspaceModified: true });
    expect(queryRow('YOLO mode - ')).not.toBeNull();
  });

  it('never budgets the warning below the three rows ink reserves for it', () => {
    // At a hundred columns the warning text fits one wrapped row, so the width
    // derivation alone would hand the budget two rows — margin plus text — and
    // show a fifth mode ink does not. ink's flat three is the floor; the
    // derivation only adds to it. The charged figure is the clip height the
    // warning box declares: one margin row plus two, not one.
    renderModeDialog({ availableTerminalHeight: 15, workspaceModified: true });

    const warning = screen.getByText(/Workspace approval mode exists/);
    expect(layoutOf(warning.parentElement)).toMatchObject({
      marginTop: 1,
      height: 2,
      overflow: 'hidden',
    });
    // The region affords the whole list beside the floored warning.
    expect(queryRow('YOLO mode - ')).not.toBeNull();
  });

  it.each([
    // region rows, spacer rows, footer hint, scroll arrows, mode rows
    // At four rows the chrome alone overfills the region: no list row
    // paints. At five the row the region cannot pay borrows the frame's
    // blank bottom padding row — ink and the pre-budget code paint it there.
    [4, 0, false, false, 0],
    [5, 0, false, false, 1],
    [6, 0, false, false, 1],
    [8, 0, false, true, 1],
    [9, 1, false, true, 1],
    [10, 1, false, true, 2],
    [12, 1, true, true, 2],
    [14, 1, true, false, 5],
  ])(
    'windows the mode list from the region budget it is handed (h=%i)',
    (height, spacer, footerHint, arrows, rowCount) => {
      renderModeDialog({ availableTerminalHeight: height });
      expectBudget({ spacer, footerHint, arrows, rowCount });
    },
  );

  it.each([
    // The warning's three rows come out of the same budget, so every threshold
    // below moves with them — including the footer hint's, which ink raises
    // from 10 to 12 while the warning is up, and the guard that keeps the
    // hint on screen when dropping it would only buy room for arrows.
    [11, 1, false, false, 2],
    [12, 1, true, false, 1],
    [13, 1, true, false, 2],
    // Dropping the hint here buys the list back from one row between arrows
    // to all five modes, so the hint is what sheds.
    [14, 1, false, false, 5],
  ])(
    'windows the mode list around the workspace warning (h=%i)',
    (height, spacer, footerHint, arrows, rowCount) => {
      renderModeDialog({
        availableTerminalHeight: height,
        workspaceModified: true,
      });
      expectBudget({ spacer, footerHint, arrows, rowCount });
    },
  );

  it('sheds the footer hint before letting the warning overrun the region', () => {
    // At 40 columns the wrapped warning costs four rows and the footer hint
    // two more; keeping both at region twelve paints fourteen rows into a
    // twelve-row region. The budget sheds the hint — dropping it buys the
    // list a second row back as well.
    mocks.state.width = 40;
    renderModeDialog({ availableTerminalHeight: 12, workspaceModified: true });
    expectBudget({ spacer: 1, footerHint: false, arrows: false, rowCount: 2 });
  });

  it('caps the warning charge at what the region can pay, and clips the paint to match', () => {
    // Region ten leaves the notices three rows after the mandatory chrome and
    // the one-row list floor. The warning would charge four at this width, so
    // the budget pays three and the painted box is clipped to the same three —
    // charging three while painting four would overrun the region anyway.
    mocks.state.width = 40;
    renderModeDialog({ availableTerminalHeight: 10, workspaceModified: true });

    const warning = screen.getByText(/Workspace approval mode exists/);
    expect(layoutOf(warning.parentElement)).toMatchObject({
      marginTop: 1,
      height: 2,
      overflow: 'hidden',
    });
    expect(
      screen.queryByText('(Use Enter to select, Tab to configure scope)'),
    ).toBeNull();
    expectBudget({
      spacer: 1,
      footerHint: false,
      arrows: false,
      rowCount: 1,
    });
  });

  it('sheds the spacer and windows the Tab step on a short terminal', () => {
    // Deliberate divergence from ink's ScopeSelector, which keeps an
    // unconditional spacer row and an unwindowed list inside a frame that
    // clips. This frame does not clip, so at region 6 the two scope rows and
    // the spacer overpaint each other and Enter commits a scope the user
    // cannot read.
    renderModeDialog({ availableTerminalHeight: 6 });
    press('tab');

    const title = screen.getByText(/^> Apply To/);
    expect(layoutOf(title.parentElement)).toMatchObject({ marginBottom: 0 });
    expect(queryRow('User Settings')).not.toBeNull();
    expect(queryRow('Workspace Settings')).toBeNull();
  });

  it('paints no list row below a five-row region, and Enter commits nothing', () => {
    // Region four leaves nothing after the mandatory chrome, so the budget
    // shows the title only. Painting a row anyway overpaints the title (the
    // measured pre-fix frame), and a live Enter would commit a highlighted
    // mode the user cannot read.
    const harness = renderModeDialog({ availableTerminalHeight: 4 });
    expect(screen.getByText(/^> Approval Mode/)).not.toBeNull();
    expect(screen.queryAllByText(/^\d+\.$/)).toHaveLength(0);

    press('return');

    expect(harness.setValue).not.toHaveBeenCalled();
    expect(harness.onClose).not.toHaveBeenCalled();
  });

  it('ignores the Tab step arrows while its region paints no rows, so no scope is adopted invisibly', () => {
    // The zero-row budget refuses Enter, but the arrows reach the highlight
    // directly — and on the scope step a highlight move is the adoption, so
    // one invisible down would retarget every later write. Region four paints
    // no scope row; the move must not happen.
    const harness = renderModeDialog({
      current: ApprovalMode.YOLO,
      availableTerminalHeight: 4,
    });
    press('tab');
    press('down');
    harness.rerender(20);
    press('tab');
    press('return');

    expect(harness.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'tools.approvalMode',
      ApprovalMode.YOLO,
    );
  });

  it('drops the warning box entirely when the region cannot pay a row of it', () => {
    // Region six leaves the notices nothing after the chrome and the list
    // floor, so the warning's charge is capped to zero — and the gate is what
    // keeps an empty clipped box (margin row plus height zero) off the
    // layout engine.
    renderModeDialog({ availableTerminalHeight: 6, workspaceModified: true });

    expect(screen.queryByText(/Workspace approval mode exists/)).toBeNull();
    expect(screen.queryAllByText(/^\d+\.$/)).toHaveLength(1);
  });

  it('paints a one-row warning charge as a text row with its margin shed', () => {
    // Region seven leaves the notices exactly one row after the mandatory
    // chrome and the list floor, so the warning's charge caps at one. A box
    // painted as margin row plus height zero would occupy that row yet show
    // nothing — the advisory that stops a shadowed User-scope write gone
    // while the budget still pays for it — so the box sheds its margin and
    // paints the text row, the way the refusal box does.
    renderModeDialog({ availableTerminalHeight: 7, workspaceModified: true });

    const warning = screen.getByText(/Workspace approval mode exists/);
    expect(layoutOf(warning.parentElement)).toMatchObject({
      marginTop: 0,
      height: 1,
      overflow: 'hidden',
    });
  });

  it('reads the footer hint from the step on screen, not the step it left', () => {
    // At region 11 with the warning up, the mode step's budget hides the hint
    // (the warning's rows raise its threshold to 12) while the scope step's
    // own budget shows it. Reading the mode step's budget for the scope step
    // would hide a hint the rows on screen paid for.
    renderModeDialog({ availableTerminalHeight: 11, workspaceModified: true });
    expect(
      screen.queryByText('(Use Enter to select, Tab to configure scope)'),
    ).toBeNull();

    press('tab');

    expect(
      screen.getByText('(Use Enter to apply scope, Tab to go back)'),
    ).not.toBeNull();
  });
});
