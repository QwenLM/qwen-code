// The remaining view navigation hotkeys for the Web Shell, paired with the
// Session Overview / Split View chords in App's `onViewShortcut` listener
// (#13175). These chords navigate the rendered surface (approval cards,
// Session Overview, the activity catalog, the Pinned section, split panes,
// composer controls), so this module touches only the DOM; App applies the
// covering-surface guards (modals, the fullscreen artifact panel, the web
// terminal, editable targets) before delegating here.
//
// A chord consumes the event (preventDefault + stopPropagation) only when
// it acted, or when it deliberately swallows the key (for example Cmd+4
// with three Overview rows); otherwise the key is left to the browser,
// mirroring the existing Overview/Split chords.
//
// Every lookup is scoped to the shell that owns the listener: App passes
// its root element, so a host mounting several shells — or a shell inside
// a ShadowRoot — cannot have one shell's chord act on another shell's DOM,
// and the preview style and badges live in the same tree as the surface.

import { getShadowAwareActiveElement } from './dom';
import { parseSessionId } from './sessionPath';

/** 1–9 for the main number row (`Digit1`–`Digit9`), 0 otherwise. Numpad
 *  codes are deliberately out of scope. */
export function modifierDigit(e: KeyboardEvent): number {
  return e.code.startsWith('Digit') ? Number(e.code.charAt(5)) : 0;
}

/** Option+Shift+1–9 (the macOS checkbox chord) — without Cmd/Ctrl. */
export function isOverviewCheckboxChord(e: KeyboardEvent): boolean {
  return (
    e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey && modifierDigit(e) > 0
  );
}

/**
 * Whether a window-wide key event belongs to the shell rooted at `scope`.
 * App registers one capture listener per instance on window, so without
 * this gate a chord pressed in one shell would run every mounted shell's
 * handler: the key is attributed to the shell whose tree the innermost
 * event target sits in (a nested shadow root inside the shell counts —
 * the artifact file tree and plugin panels), to the shell whose own
 * portal root holds focus (Radix popovers and menus portal into it and
 * move focus there), or — when nothing inside any shell is focused (the
 * document body, the document itself, or no element target at all) — to
 * the top-level shells, keeping the chord alive before the first
 * in-shell focus.
 */
export function eventFromShellScope(
  scope: Element,
  e: KeyboardEvent,
  portalRoot?: Element | null,
): boolean {
  // composedPath[0] is the innermost target (a shadow-retargeted event
  // reports its host as `target` at window); the fallback covers engines
  // that do not implement composedPath. The path, not `contains`, decides
  // tree membership: `Node.contains` does not cross the shadow boundaries
  // of a nested root, but the composed path includes `scope` for every
  // node inside it, shadow included.
  const path = e.composedPath();
  const target =
    (path[0] as Node | null | undefined) ??
    (e.target as Node | null | undefined);
  if (path.includes(scope)) return true;
  // The shell's own portal root is a sibling of its tree, not part of it:
  // it is created per App instance, so accepting it cannot admit another
  // shell's popovers.
  if (
    portalRoot instanceof Node &&
    target instanceof Node &&
    portalRoot !== scope &&
    portalRoot.contains(target)
  ) {
    return true;
  }
  if (target instanceof Node) {
    if (scope.contains(target)) return true;
    // A Node target outside this tree belongs to another shell (or to no
    // shell) unless it is the document body, html, or the document itself
    // — the "nothing focused" shapes.
    if (
      target !== document.body &&
      target !== document.documentElement &&
      target !== document
    ) {
      return false;
    }
  }
  // No element is focused: a bare keydown lands on the body, the document,
  // or window itself (dispatchers and engines that do not normalize it to
  // body). Attribute it to the top-level shells.
  return scope.getRootNode() instanceof Document;
}

function consume(e: KeyboardEvent): void {
  e.preventDefault();
  e.stopPropagation();
}

/**
 * Laid out (non-zero width) and not hidden by `visibility`. Width alone is
 * not enough: the compact shell keeps its closed sidebar drawer laid out
 * under `visibility: hidden` (App.module.css, so the fade-out can finish),
 * and the computed value is inherited, so descendants of the closed drawer
 * report it too.
 */
function isVisible(el: Element | null | undefined): el is HTMLElement {
  if (!(el instanceof HTMLElement) || el.offsetWidth <= 0) return false;
  const visibility = getComputedStyle(el).visibility;
  return visibility !== 'hidden' && visibility !== 'collapse';
}

function isDisabled(el: HTMLElement): boolean {
  return (
    (el instanceof HTMLButtonElement && el.disabled) ||
    el.hasAttribute('data-disabled')
  );
}

function isEligible(el: HTMLButtonElement): boolean {
  return isVisible(el) && !isDisabled(el);
}

/**
 * The Session Overview's session rows. DataTable renders its empty state
 * (`data-slot="data-table-empty"`, no click handler) as a row of the same
 * tbody whenever no row matches, so it is not a row target.
 */
function overviewRows(viewport: Element): HTMLElement[] {
  return Array.from(viewport.querySelectorAll<HTMLElement>('tbody tr')).filter(
    (row) => row.getAttribute('data-slot') !== 'data-table-empty',
  );
}

function focusPaneComposer(pane: HTMLElement): void {
  pane.focus({ preventScroll: true });
  const content = pane.querySelector<HTMLElement>(
    '[data-web-shell-composer-editor] .cm-content',
  );
  if (content) {
    content.focus({ preventScroll: true });
    return;
  }
  pane
    .querySelector<HTMLElement>('[data-web-shell-composer-editor]')
    ?.focus({ preventScroll: true });
}

/**
 * Picks the approval panel to act on, in decreasing priority: the one
 * containing the focused element, then the one in the same split pane as
 * the focus (a composer focus sits outside every card of its pane),
 * otherwise the first visible panel.
 */
function pickVisiblePanel(
  panels: NodeListOf<Element>,
  scope: Element,
): Element | null {
  const visible = Array.from(panels).filter(isVisible);
  const active = getShadowAwareActiveElement(scope);
  const contained = visible.find((panel) => panel.contains(active));
  if (contained) return contained;
  const pane =
    active instanceof Element ? active.closest('[data-pane-session-id]') : null;
  if (pane) {
    const inPane = visible.find((panel) => pane.contains(panel));
    if (inPane) return inPane;
  }
  return visible[0] ?? null;
}

/**
 * The Pinned section's header button: the visible button carrying
 * `data-web-shell-pinned-header`. WebShellSidebar renders exactly one,
 * and the mark — not the rendered label — identifies it, so the lookup
 * survives any active locale (`ru` is user-selectable and currently
 * reads the English label through the i18n fallback).
 */
function findPinnedHeader(scope: Element): HTMLButtonElement | null {
  const headers = scope.querySelectorAll<HTMLElement>(
    'button[data-web-shell-pinned-header]',
  );
  for (const header of Array.from(headers)) {
    if (!isVisible(header)) continue;
    return header as HTMLButtonElement;
  }
  return null;
}

/**
 * Marks the option a hotkey focus lands on, for the focus ring. WKWebView
 * does not match :focus-visible on programmatic focus during keydown, so
 * ToolApproval.module.css also matches the mark; the mark is removed when
 * the option loses focus, so the ring follows the focus like
 * :focus-visible does.
 */
function markHotkeyFocused(option: HTMLElement, scope: Element): void {
  scope
    .querySelectorAll('[data-web-shell-hotkey-focused]')
    .forEach((el) => el.removeAttribute('data-web-shell-hotkey-focused'));
  option.setAttribute('data-web-shell-hotkey-focused', '');
  option.addEventListener(
    'blur',
    () => option.removeAttribute('data-web-shell-hotkey-focused'),
    { once: true },
  );
}

/**
 * Option+Shift+1–9 (macOS) — toggles the Nth Session Overview row's
 * checkbox. A no-op without consumption when the table is hidden or the
 * row does not exist; when the row is found the event is consumed even if
 * that row has no checkbox. Covering modals are App's guard
 * (shellHotkeyTargetsClear), which matches the modal primitives rather
 * than role="dialog": non-modal popovers (session details) carry that
 * role too and must not disable the chord.
 */
export function pressOverviewRowCheckbox(
  e: KeyboardEvent,
  scope: Element = document.body,
): boolean {
  const n = modifierDigit(e);
  const viewport = scope.querySelector(
    '[data-web-shell-session-table-viewport]',
  );
  if (!isVisible(viewport)) return false;
  const row = overviewRows(viewport)[n - 1];
  if (!row) return false;
  consume(e);
  row
    .querySelector<HTMLElement>('[role="checkbox"], input[type="checkbox"]')
    ?.click();
  return true;
}

/** The surface a Cmd/Ctrl+digit press acts on, with its targets. */
type DigitStage =
  | { kind: 'approval'; options: HTMLElement[] }
  | { kind: 'overview'; rows: HTMLElement[] }
  // rows: null while the section is collapsed (the press expands it).
  | { kind: 'pinned'; header: HTMLButtonElement; rows: HTMLElement[] | null }
  | { kind: 'activity'; rows: HTMLElement[] }
  | { kind: 'panes'; panes: HTMLElement[] };

/**
 * How many rows one activity section type may number. The catalog's section
 * types are priority / pinned / recent (every date group is "recent"), so
 * 3/3/3 fits the 1..9 digit set and guarantees every non-empty visible type
 * at least one number — a long Priority list cannot starve Pinned and
 * Recent of numbers.
 */
const ACTIVITY_SECTION_CAP = 3;

/**
 * The activity catalog's numbered rows: every visible session row, in DOM
 * order, at most ACTIVITY_SECTION_CAP per `data-activity-section` (the
 * cap is shared across the recent date groups). The catalog root is
 * display:contents, so its visibility is judged by its rows, not by the
 * element. The rows are the same session rows the normal list renders
 * (the row's own click opens the session).
 */
function activityCatalogRows(scope: Element): HTMLElement[] {
  const catalog = scope.querySelector('[data-web-shell-activity]');
  if (!catalog) return [];
  const rows = Array.from(
    catalog.querySelectorAll<HTMLElement>('div[role="button"]'),
  );
  const counted: Partial<Record<string, number>> = {};
  const numbered: HTMLElement[] = [];
  for (const row of rows) {
    if (!isVisible(row)) continue;
    const section = row.closest('[data-activity-section]');
    const type = section?.getAttribute('data-activity-section') ?? 'recent';
    if ((counted[type] ?? 0) >= ACTIVITY_SECTION_CAP) continue;
    counted[type] = (counted[type] ?? 0) + 1;
    numbered.push(row);
    // The digit set is 1..9: the cap keeps it, the clamp guards a future
    // fourth section type.
    if (numbered.length >= 9) break;
  }
  return numbered;
}

/**
 * Resolves the digit chord's priority chain once, for both consumers:
 * pressNavigationDigit acts on the result and showNavDigitPreview numbers
 * it, so the preview cannot drift from what the next press does (Shift
 * included).
 */
function resolveDigitStage(shift: boolean, scope: Element): DigitStage | null {
  // 1. Approval card (without Shift).
  if (!shift) {
    const panel = pickVisiblePanel(
      scope.querySelectorAll('[data-web-shell-permission-panel]'),
      scope,
    );
    if (panel) {
      // The options by their own mark, not the container's role: the
      // container switches between "radiogroup" and "group" with the
      // allow-always menu, and the primary option nests in its split
      // wrapper, so only the mark survives every shape. The portalled
      // dropdown items carry the mark too but render outside the panel,
      // so the panel scope keeps them out.
      const options = Array.from(
        panel.querySelectorAll<HTMLButtonElement>(
          '[data-web-shell-permission-option]',
        ),
      );
      return { kind: 'approval', options };
    }
    // The AskUserQuestion card is the same class of blocking decision as
    // the approval card: without a stage of its own a digit press
    // navigates behind it (the Pinned row) or falls through into its own
    // digit handler and commits an answer. Keyed off the option mark — a
    // multi-select question renders its container as role="group", so a
    // radiogroup selector would find no options there.
    const askPanel = scope.querySelector('[data-web-shell-ask-panel]');
    if (askPanel) {
      const options = Array.from(
        askPanel.querySelectorAll<HTMLButtonElement>(
          '[data-web-shell-ask-option]',
        ),
      );
      if (options.length) return { kind: 'approval', options };
    }
  }

  // 2. Session Overview.
  const viewport = scope.querySelector(
    '[data-web-shell-session-table-viewport]',
  );
  if (isVisible(viewport)) {
    return { kind: 'overview', rows: overviewRows(viewport) };
  }

  // 3. Pinned section (without Shift). The plain sidebar's Pinned header
  // wins over the catalog when both are somehow present; in the real UI
  // the two surfaces are mutually exclusive (the catalog replaces the
  // normal list).
  if (!shift) {
    const header = findPinnedHeader(scope);
    if (header) {
      if (header.getAttribute('aria-expanded') === 'false') {
        return { kind: 'pinned', header, rows: null };
      }
      const list = header.parentElement?.nextElementSibling;
      const rows = isVisible(list)
        ? Array.from(list.querySelectorAll<HTMLElement>('div[role="button"]'))
        : [];
      return { kind: 'pinned', header, rows };
    }

    // 4. Activity catalog (without Shift): number the rows of every
    // visible section type (per-type cap), not just the first surface —
    // a long Priority list must not starve Pinned and Recent of numbers.
    // With Shift the chain skips to the panes, as with every other
    // surface.
    const rows = activityCatalogRows(scope);
    if (rows.length > 0) return { kind: 'activity', rows };
  }

  // 5. Split panes. SplitView keeps the panes hidden by a maximized
  // sibling mounted (their sessions keep streaming), so only the visible
  // ones are numbered.
  const panes = Array.from(
    scope.querySelectorAll<HTMLElement>('[data-pane-session-id]'),
  ).filter(isVisible);
  return panes.length > 1 ? { kind: 'panes', panes } : null;
}

/**
 * Cmd/Ctrl+1–9 (with Shift when the Overview is visible or in split
 * view) — navigates by priority:
 *
 * 1. Approval card (without Shift): focuses the Nth option. The card
 *    wins and always consumes, even when it has fewer than N options
 *    (the extra digit is swallowed), no option group at all, or the Nth
 *    option is disabled (a Goal card while it submits).
 * 2. Session Overview: clicks the Nth row while the table is visible
 *    (the key is consumed even with fewer than N rows).
 * 3. Pinned section (without Shift): the first press expands a
 *    collapsed section; the Nth pinned row is clicked. When the section
 *    is present but nothing matches, the key stays unconsumed and the
 *    panes are not touched.
 * 4. Activity catalog (without Shift): clicks the numbered row the
 *    digit names. The per-section cap can leave a digit unnumbered
 *    (9 priority rows: digits 4..9 name nothing) — then the key stays
 *    unconsumed and the panes are not touched either (the panes are not
 *    this surface's fallback).
 * 5. Split panes: focuses the Nth visible pane and its composer (the key
 *    is consumed even with fewer than N panes).
 *
 * Returns whether the event was consumed.
 */
export function pressNavigationDigit(
  e: KeyboardEvent,
  scope: Element = document.body,
): boolean {
  const n = modifierDigit(e);
  const stage = resolveDigitStage(e.shiftKey, scope);
  if (!stage) return false;
  // While the preview is live, the badge is the number's identity, not a
  // position: React re-sorts the Overview (status, then updatedAt) by
  // moving the keyed rows, and a moved node keeps its badge with it. Act
  // on the target still carrying n; with no badge live (no preview) the
  // positional target of index n-1 stands, as before.
  const badged = navPreviewTargets(e.shiftKey, scope).find(
    (target) =>
      target !== null && target.getAttribute(NAV_PREVIEW_ATTR) === String(n),
  );
  switch (stage.kind) {
    case 'approval': {
      // Focus, not click. A disabled option cannot take focus, so it is
      // neither marked nor focused; the card still claims the key.
      consume(e);
      const option = badged ?? stage.options[n - 1];
      if (option && !isDisabled(option)) {
        markHotkeyFocused(option, scope);
        option.focus();
      }
      return true;
    }
    case 'overview':
      consume(e);
      // The badge sits on the row's last cell (or the row itself): the
      // pressed key follows the row the badge names, wherever it moved.
      (badged ? badged.closest('tr') : stage.rows[n - 1])?.click();
      return true;
    case 'pinned': {
      if (stage.rows === null) {
        stage.header.click();
        consume(e);
        return true;
      }
      const row = badged ?? stage.rows[n - 1];
      // The section is present but nothing matches: leave the key
      // unconsumed and do not touch the panes.
      if (!row) return false;
      row.click();
      consume(e);
      return true;
    }
    case 'activity': {
      const row = badged ?? stage.rows[n - 1];
      // The per-section cap left this digit unnumbered: the key stays
      // unconsumed, and — like the Pinned stage — the panes are not the
      // catalog's fallback.
      if (!row) return false;
      row.click();
      consume(e);
      return true;
    }
    case 'panes': {
      consume(e);
      const pane = badged ?? stage.panes[n - 1];
      if (pane) focusPaneComposer(pane);
      return true;
    }
  }
}

const NAV_PREVIEW_STYLE_ID = 'webShellNavPreviewStyle';
const NAV_PREVIEW_ATTR = 'data-web-shell-nav-preview';
const NAV_PREVIEW_ANCHOR_ATTR = 'data-web-shell-nav-preview-anchor';

function ensureNavPreviewStyle(scope: Element): void {
  const root = scope.getRootNode();
  const present =
    root instanceof ShadowRoot
      ? root.querySelector(`#${NAV_PREVIEW_STYLE_ID}`) !== null
      : document.getElementById(NAV_PREVIEW_STYLE_ID) !== null;
  if (present) return;
  const style = document.createElement('style');
  style.id = NAV_PREVIEW_STYLE_ID;
  style.textContent = `
[${NAV_PREVIEW_ANCHOR_ATTR}] { position: relative; }
[${NAV_PREVIEW_ATTR}]::after {
  content: attr(${NAV_PREVIEW_ATTR});
  position: absolute;
  top: 50%;
  right: 8px;
  transform: translateY(-50%);
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: 8px;
  background: var(--agent-blue-500, #3b82f6);
  color: #fff;
  font-size: 11px;
  font-weight: 600;
  line-height: 1;
  pointer-events: none;
  z-index: 1;
}`;
  // A shadow-rooted shell keeps the style in its own tree, where the
  // badges live; top-level shells share the one document style.
  if (root instanceof ShadowRoot) root.appendChild(style);
  else document.head.appendChild(style);
}

/**
 * The elements a Cmd/Ctrl+1..9 press would act on, by position — read off
 * the same resolver as pressNavigationDigit, so the claim semantics match:
 * the approval card wins even with no options, the Overview table even
 * with no rows, the Pinned section even when collapsed (the first press
 * would expand it, not navigate, so it numbers nothing), the activity
 * catalog only when it has visible rows (its stage is the already
 * per-section-capped list, so no `null` positions). A `null` keeps a
 * position that the press would not act on (a disabled approval option)
 * unnumbered without renumbering the ones after it.
 */
function navPreviewTargets(
  shift: boolean,
  scope: Element,
): Array<HTMLElement | null> {
  const stage = resolveDigitStage(shift, scope);
  if (!stage) return [];
  switch (stage.kind) {
    case 'approval':
      return stage.options.map((option) =>
        isDisabled(option) ? null : option,
      );
    case 'overview':
      // Badge the row's last cell (it has the free right edge); fall back
      // to the row itself for cells without a trailing td.
      return stage.rows.map(
        (row) => row.querySelector<HTMLElement>('td:last-child') ?? row,
      );
    case 'pinned':
      return stage.rows ?? [];
    case 'activity':
      return stage.rows;
    case 'panes':
      return stage.panes;
  }
}

/**
 * Numbers 1..9 over the next digit-navigation targets — the macOS-menu
 * canon for "what this modifier does next". App calls it on each Cmd/Ctrl
 * keydown and again when Shift joins or leaves the held modifier (`shift`
 * selects the Shift chain, which skips the approval and Pinned stages),
 * so the badges name what the next press does. The badge is a CSS ::after
 * driven by a data attribute, not an extra DOM node: React re-renders of
 * the rows cannot drop or duplicate it mid-hold. At most nine targets are
 * numbered, in DOM order at stamp time; a target renumbered by a reorder
 * during the hold keeps its badge, and pressNavigationDigit follows the
 * badge (identity), so the key stays on the target the number names.
 */
export function showNavDigitPreview(
  opts: { shift?: boolean } = {},
  scope: Element = document.body,
): void {
  ensureNavPreviewStyle(scope);
  hideNavDigitPreview(scope);
  navPreviewTargets(opts.shift ?? false, scope)
    .slice(0, 9)
    .forEach((el, i) => {
      if (!el) return;
      // The ::after needs a positioned containing block. An already
      // positioned target keeps its own position — the Overview's actions
      // cell is `sticky` (right-pinned while the table scrolls sideways),
      // and forcing `relative` there would unpin it — so only a static
      // target is anchored.
      const position = getComputedStyle(el).position;
      if (position === '' || position === 'static') {
        el.setAttribute(NAV_PREVIEW_ANCHOR_ATTR, '');
      }
      el.setAttribute(NAV_PREVIEW_ATTR, String(i + 1));
    });
}

/** Removes any number-preview badges of the shell. */
export function hideNavDigitPreview(scope: Element = document.body): void {
  scope
    .querySelectorAll(`[${NAV_PREVIEW_ATTR}], [${NAV_PREVIEW_ANCHOR_ATTR}]`)
    .forEach((el) => {
      el.removeAttribute(NAV_PREVIEW_ATTR);
      el.removeAttribute(NAV_PREVIEW_ANCHOR_ATTR);
    });
}

/**
 * Cmd/Ctrl+Shift+F — maximizes/restores the focused split pane by
 * pressing its header button. A no-op without consumption when no pane
 * contains the focused element, the pane is hidden, or it has no
 * maximize button.
 */
export function pressPaneMaximizeToggle(
  e: KeyboardEvent,
  scope: Element = document.body,
): boolean {
  const active = getShadowAwareActiveElement(scope);
  const pane =
    active instanceof Element ? active.closest('[data-pane-session-id]') : null;
  if (!isVisible(pane)) return false;
  const button = pane.querySelector<HTMLElement>(
    '[data-web-shell-pane-maximize-button]',
  );
  if (!button) return false;
  consume(e);
  button.click();
  return true;
}

/**
 * Cmd/Ctrl+Shift+\ — "Open in Split" for the selected Session Overview
 * rows. While the Overview table is visible the key is consumed: the
 * footer's "Open in Split" button (SessionOverviewPanel marks it with
 * data-web-shell-session-split-button and renders it only while a
 * selection is active) is clicked; with no rows selected there is no
 * button and the key is swallowed.
 */
export function pressSelectedRowsSplit(
  e: KeyboardEvent,
  scope: Element = document.body,
): boolean {
  const viewport = scope.querySelector(
    '[data-web-shell-session-table-viewport]',
  );
  if (!isVisible(viewport)) return false;
  // The panel renders the button present-but-disabled when the selection
  // cannot be opened in split (a standalone row, more rows than the pane
  // limit); a consumed key that clicks nothing leaves the chord without
  // effect or explanation, so a disabled button keeps it unconsumed.
  // Visibility is the viewport's, already checked above. With no button
  // at all (no rows selected) the key is swallowed.
  const button = scope.querySelector<HTMLButtonElement>(
    '[data-web-shell-session-split-button]',
  );
  if (button && isDisabled(button)) return false;
  consume(e);
  button?.click();
  return true;
}

/**
 * Cmd/Ctrl+T (without Shift) — the two-stage "new task" chord: on a
 * session screen it presses the "New task" button, on the new-task
 * screen it opens the workspace picker. When the session screen offers
 * no eligible button the key stays unconsumed and the picker stage is
 * not attempted. The session screen is recognised with the base-path
 * aware parser (the URL is `${basePath}/session/<id>`), not a prefix
 * match on the raw pathname.
 */
export function pressNewTask(
  e: KeyboardEvent,
  scope: Element = document.body,
): boolean {
  // The split view deliberately keeps the base-path URL while panes of
  // real sessions are mounted (the chat's connection is left untouched),
  // so a mounted pane marks the session surface as well as the session
  // route does — the URL scheme is not the place to carry that.
  const onSessionSurface =
    parseSessionId(window.location.pathname) !== undefined ||
    scope.querySelector('[data-pane-session-id]') !== null;
  if (onSessionSurface) {
    const buttons = scope.querySelectorAll(
      'button[data-web-shell-new-task-button]',
    );
    for (const button of Array.from(buttons) as HTMLButtonElement[]) {
      if (!isEligible(button)) continue;
      consume(e);
      button.click();
      return true;
    }
    return false;
  }
  const triggers = scope.querySelectorAll(
    'button[data-web-shell-workspace-select-trigger]',
  );
  for (const trigger of Array.from(triggers) as HTMLButtonElement[]) {
    if (!isEligible(trigger)) continue;
    consume(e);
    openRadixTrigger(trigger);
    return true;
  }
  return false;
}

/**
 * Opens a Radix DropdownMenu trigger programmatically. A bare `.click()`
 * does not open the menu — Radix keys off pointer events — but a primary
 * `pointerdown` does, so a full synthetic mouse sequence is dispatched.
 * Radix's trigger toggles on that pointerdown, so an already open menu
 * (the trigger's own `aria-expanded` / `data-state`) is left open rather
 * than closed.
 */
export function openRadixTrigger(el: HTMLElement): void {
  if (
    el.getAttribute('aria-expanded') === 'true' ||
    el.getAttribute('data-state') === 'open'
  ) {
    return;
  }
  el.dispatchEvent(
    new PointerEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
    }),
  );
  el.dispatchEvent(
    new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: 1,
      detail: 1,
    }),
  );
  el.dispatchEvent(
    new PointerEvent('pointerup', {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
    }),
  );
  el.dispatchEvent(
    new MouseEvent('mouseup', {
      bubbles: true,
      cancelable: true,
      button: 0,
      detail: 1,
    }),
  );
  el.click();
}
