/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Align both columns together, and only for a heading, flow and optional note.
const FLOW_ROWS = '> h3:first-child + .gu-flow:nth-last-child(-n+2)';
const PAIRED_FLOWS = `.gu-compare:has(> article:first-child ${FLOW_ROWS}):has(> article:nth-child(2):last-child ${FLOW_ROWS})`;

export const DIAGRAM_STYLE = /* CSS */ `
.gu-tabs > [role=tablist]{display:flex;flex-wrap:wrap;gap:4px;margin-bottom:16px}
.gu-tabs > [role=tablist] > button{border:0;border-radius:99px;padding:6px 11px;background:transparent;color:var(--gu-muted);font-size:13px}
.gu-tabs > [role=tablist] > button[aria-selected=true]{background:var(--gu-surface);color:var(--gu-text);font-weight:600}
.gu-tabs > [role=tablist] > button:focus-visible{outline:2px solid currentColor;outline-offset:1px}
@media (pointer:coarse){.gu-tabs > [role=tablist] > button{min-height:44px}}
.gu-compare{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px}
.gu-compare > article{display:flex;flex-direction:column;min-width:0}
@media (width > 600px){
  @supports (grid-template-rows:subgrid){
    ${PAIRED_FLOWS}{row-gap:0}
    ${PAIRED_FLOWS} > article{display:grid;grid-row:span 3;grid-template-rows:subgrid}
  }
}
.gu-compare > article,.gu-flow{--gu-ink:color-mix(in srgb,#3477df 72%,var(--gu-text))}
.gu-compare > article:nth-child(2){--gu-ink:color-mix(in srgb,#e46e1a 68%,var(--gu-text))}
.gu-compare > article > h3{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:4px 8px;padding-bottom:8px;border-bottom:2px solid;font-size:16px;color:var(--gu-ink)}
.gu-compare h3 small{font-weight:400;color:var(--gu-muted)}
.gu-flow{display:grid;grid-auto-rows:1fr;flex:1;list-style:none;margin:0;padding:0;gap:24px}
.gu-compare .gu-flow{--gu-ink:inherit}
.gu-flow > li{position:relative;align-content:center;padding:6px 8px 6px 72px;min-height:64px;font-size:13px;color:var(--gu-muted)}
.gu-flow > li > strong{display:block;font-size:14px;font-weight:600;color:var(--gu-text)}
.gu-flow > li > code{color:var(--gu-ink)}
.gu-flow > li > svg{position:absolute;left:4px;top:50%;transform:translateY(-50%);width:60px;color:var(--gu-ink)}
.gu-flow > li:not(:last-child)::after{content:"";position:absolute;top:calc(100% + 3px);left:28px;width:12px;height:18px;background:var(--gu-ink);clip-path:polygon(43% 0,57% 0,57% 83%,90% 60%,100% 66%,50% 100%,0 66%,10% 60%,43% 83%)}
.gu-flow > li:last-child{border-radius:var(--gu-radius);background:color-mix(in srgb,var(--gu-ink) 10%,transparent)}
@media(max-width:600px){.gu-compare{grid-template-columns:1fr}.gu-flow{grid-auto-rows:auto}}
`;

// Fixed outlines and accent strokes in a shared 64 x 48 viewBox.
const icons = {
  'gu-terminal': [
    'M6 8 52 3 58 7V36L12 41 6 37ZM6 37 52 32V3M52 32 58 36M6 15 52 10M18 39 16 43 40 46 49 38',
    'M14 22 19 25 14 29M24 28 32 27M24 21 43 19',
  ],
  'gu-stack': [
    'M16 20 29 3 62 11 49 28ZM16 20V23L49 31 62 14V11M18 24 13 30 46 38 53 29M13 30V33L46 41 51 34M15 34 11 39 44 47 49 40',
    'M23 17 30 8 38 10 31 19ZM40 14 52 17M37 18 48 21',
  ],
  'gu-clock': [
    'M50 24a20 20 0 1 1-40 0 20 20 0 1 1 40 0M30 4A21 21 0 1 1 24 43M30 7v3M30 38v3M13 24h3M44 24h3',
    'M30 13V24L39 29M35 9A16 16 0 0 1 45 19',
  ],
  'gu-route': [
    'M4 18h13v12H4zM45 4h14v12H45zM45 32h14v12H45z',
    'M17 24H30V10H45M30 24V38H45',
  ],
  'gu-queue': [
    'M4 13H48L60 19V37H16L4 31ZM4 13 16 19H60M16 19V37M19 13 31 19V37M34 13 46 19V37',
    'M21 28h5M36 28h5M50 28h7m-3-3 3 3-3 3',
  ],
  'gu-server': [
    'M6 14 25 4 59 11V33L41 44 6 37ZM6 14 41 21 59 11M41 21V44M6 25 41 32 59 22M15 12 30 15M22 9 37 12',
    'M12 20l3 .6M22 22l12 2.4M12 31l3 .6M22 33l12 2.4',
  ],
};

// Only the renderer can add data attributes. Leave authored SVG children alone.
export function clearIcons(body: HTMLElement) {
  for (const path of body.querySelectorAll('path[data-gu-icon]')) {
    restore(path.parentElement!);
    path.remove();
  }
}

export function drawIcons(body: HTMLElement, limit: number) {
  const slots = body.querySelectorAll('svg');
  if (!slots.length) return;
  let remaining = limit - body.querySelectorAll('*').length;
  for (const svg of slots) {
    if (
      svg.childElementCount ||
      svg.textContent?.trim() ||
      svg.closest('[hidden]')
    )
      continue;
    const strokes = Object.entries(icons).find(([name]) =>
      svg.classList.contains(name),
    )?.[1];
    if (!strokes || remaining < strokes.length) continue;
    remember(
      svg,
      'viewBox',
      'aria-hidden',
      'fill',
      'stroke-linejoin',
      'stroke-linecap',
    );
    svg.setAttribute('viewBox', '0 0 64 48');
    svg.setAttribute('aria-hidden', 'true');
    remaining -= strokes.length;
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('stroke-linecap', 'round');
    strokes.forEach((d, index) => {
      const path = svg.ownerDocument.createElementNS(
        'http://www.w3.org/2000/svg',
        'path',
      );
      path.setAttribute('data-gu-icon', '');
      path.setAttribute('d', d);
      path.setAttribute('stroke', index ? 'currentColor' : 'var(--gu-muted)');
      path.setAttribute('stroke-width', index ? '2' : '1.2');
      svg.append(path);
    });
  }
}

export const TAB_BAR = '.gu-tabs > div:first-child';

function tabButtons(list: Element) {
  return Array.from(list.children).filter(
    (el): el is HTMLButtonElement => el.tagName === 'BUTTON',
  );
}

export function selectedTab(list: Element) {
  return list.querySelector<HTMLButtonElement>(
    ':scope > button[role=tab][aria-selected=true]',
  );
}

export function isActiveTabBar(list: Element) {
  return list.matches('[role=tablist]') && selectedTab(list) !== null;
}

type TabGroupKey = Element | string;

function groupKey(group: Element): TabGroupKey {
  return group.id || group;
}

function tabGroup(element: Element) {
  const list = element.firstElementChild;
  if (!list?.matches('div')) return;
  const panels = Array.from(element.children).filter(
    (el): el is HTMLElement => el.tagName === 'SECTION',
  );
  return {
    element,
    key: groupKey(element),
    list,
    buttons: tabButtons(list),
    panels,
  };
}

type TabGroup = NonNullable<ReturnType<typeof tabGroup>>;

interface RememberedGroup {
  panelIds: string[];
  selected?: HTMLElement;
}

function isVisibleTab(button: HTMLButtonElement, checkOpacity = true) {
  const nativeVisibility = button.checkVisibility?.({
    checkOpacity,
    checkVisibilityCSS: true,
  });
  if (nativeVisibility !== undefined) return nativeVisibility;
  if (!button.getClientRects().length) return false;

  const view = button.ownerDocument.defaultView!;
  const { visibility } = view.getComputedStyle(button);
  if (visibility === 'hidden' || visibility === 'collapse') return false;

  for (
    let element: HTMLElement | null = button;
    element;
    element = element.parentElement
  ) {
    const style = view.getComputedStyle(element);
    if (
      (checkOpacity && style.opacity === '0') ||
      (element !== button &&
        style.getPropertyValue('content-visibility') === 'hidden')
    )
      return false;
  }
  return true;
}

export function isAvailableTab(
  button: HTMLButtonElement,
  laidOut: boolean,
  checkOpacity = true,
) {
  if (button.matches(':disabled') || button.closest('[inert]')) return false;
  if (!laidOut) return true;
  const style = button.ownerDocument.defaultView!.getComputedStyle(button);
  return (
    isVisibleTab(button, checkOpacity) &&
    style.pointerEvents !== 'none' &&
    style.getPropertyValue('interactivity') !== 'inert'
  );
}

function activeAnimations(root: Document | Element) {
  const animations = root.getAnimations();
  return animations.filter(
    (animation) => animation.pending || animation.playState === 'running',
  );
}

function animatesOpacity(animation: Animation) {
  const effect = animation.effect as KeyframeEffect | null;
  if (!effect || effect.pseudoElement) return false;
  if ('transitionProperty' in animation)
    return animation.transitionProperty === 'opacity';
  if (!('animationName' in animation) || animation.playState !== 'running')
    return false;
  return (
    Number.isFinite(effect.getComputedTiming().endTime) &&
    effect.getKeyframes().some((keyframe) => 'opacity' in keyframe)
  );
}

function isFadingTab(button: HTMLButtonElement) {
  return (
    isAvailableTab(button, true, false) &&
    activeAnimations(button).some(animatesOpacity)
  );
}

function hasMovingFade(button: HTMLButtonElement) {
  return activeAnimations(button).some((animation) => {
    if (!('animationName' in animation) || !animatesOpacity(animation))
      return false;
    const [first, ...keyframes] = (
      animation.effect as KeyframeEffect
    ).getKeyframes();
    return keyframes.some(
      ({ transform, translate }) =>
        transform !== first?.['transform'] ||
        translate !== first?.['translate'],
    );
  });
}

function isNavigableTab(button: HTMLButtonElement, laidOut: boolean) {
  return (
    isAvailableTab(button, laidOut) ||
    (button.matches('[role=tab][aria-selected=true]') && isFadingTab(button))
  );
}

export function animatingTabElements(doc: Document) {
  return activeAnimations(doc).flatMap((animation) => {
    const element = (animation.effect as KeyframeEffect | null)?.target;
    if (!element) return [];
    if (
      'transitionProperty' in animation &&
      animation.transitionProperty !== 'opacity'
    )
      return [element];
    const affectsTabs =
      element.matches(`${TAB_BAR}, ${TAB_BAR} > button`) ||
      element.querySelector(TAB_BAR) !== null;
    return affectsTabs && animatesOpacity(animation) ? [element] : [];
  });
}

// Test the actual hit target after fitting the frame. The only off-screen
// buttons we keep are in the document's scroll area or a native tab scroller.
export function canUseTabBar(selected: HTMLButtonElement) {
  const list = selected.parentElement!;
  const doc = list.ownerDocument;
  const view = doc.defaultView!;
  const viewport = doc.documentElement;
  const bar = list.getBoundingClientRect();
  const style = view.getComputedStyle(list);
  const scrollable =
    (style.overflowX === 'auto' || style.overflowX === 'scroll') &&
    list.scrollWidth > list.clientWidth;
  const scale = bar.width / list.offsetWidth;
  const scrollportLeft = bar.left + list.clientLeft * scale;
  const scrollportRight = scrollportLeft + list.clientWidth * scale;
  const rtl = style.direction === 'rtl';
  const buttons = tabButtons(list);
  let hasVisibleTab = false;
  for (const button of buttons) {
    const visible = isAvailableTab(button, true);
    const fading = button === selected && isFadingTab(button);
    // A sliding selection can pass outside the bar while another tab is usable.
    if (
      fading &&
      hasMovingFade(button) &&
      buttons.some((other) => other !== button && isAvailableTab(other, true))
    )
      continue;
    hasVisibleTab ||= visible;
    if (!visible && !fading) {
      if (
        !button.matches(':disabled') &&
        (isVisibleTab(button) ||
          (button === selected && focusedElementInTabPanel(list)))
      )
        return 'unavailable';
      if (button === selected) return false;
      continue;
    }
    const box = button.getBoundingClientRect();
    if (!box.width || !box.height) return false;
    const x = (box.left + box.right) / 2;
    const y = (box.top + box.bottom) / 2;
    if (y < bar.top || y >= bar.bottom) return false;
    if (y < 0 || y >= viewport.clientHeight) {
      const documentY = y + view.scrollY;
      if (
        viewport.scrollHeight <= viewport.clientHeight ||
        documentY < 0 ||
        documentY >= viewport.scrollHeight
      )
        return false;
      for (
        let element: HTMLElement | null = button;
        element;
        element = element.parentElement
      ) {
        if (
          !element.offsetParent &&
          view.getComputedStyle(element).position === 'fixed'
        )
          return false;
      }
      continue;
    }
    if (scrollable && (x < scrollportLeft || x >= scrollportRight)) {
      const offset = (rtl ? scrollportRight - x : x - scrollportLeft) / scale;
      const position = offset + (rtl ? -list.scrollLeft : list.scrollLeft);
      if (position >= 0 && position < list.scrollWidth) continue;
    }
    if (!button.contains(doc.elementFromPoint(x, y))) return false;
  }
  if (hasVisibleTab) return true;
  return focusedElementInTabPanel(list) ? 'unavailable' : false;
}

const originals = new WeakMap<Element, Map<string, string | null>>();
const tabEventsSupported = new WeakMap<Document, boolean>();
const roleFades = new WeakSet<Animation>();

function interactiveTabGroups(body: HTMLElement) {
  const groups = body.querySelectorAll('.gu-tabs');
  if (!groups.length) return groups;

  const doc = body.ownerDocument;
  let supported = tabEventsSupported.get(doc);
  if (supported === undefined) {
    // Some browsers block even the renderer's listeners in the script-disabled frame.
    supported = false;
    const probe = new Event('generated-ui-tab-probe');
    const receive = () => {
      supported = true;
    };
    body.addEventListener(probe.type, receive, { once: true });
    body.dispatchEvent(probe);
    body.removeEventListener(probe.type, receive);
    tabEventsSupported.set(doc, supported);
  }
  return supported ? groups : [];
}

function remember(element: Element, ...names: string[]) {
  if (!originals.has(element)) {
    originals.set(
      element,
      new Map(names.map((name) => [name, element.getAttribute(name)])),
    );
  }
}

function restoreAttribute(element: Element, name: string) {
  const value = originals.get(element)?.get(name);
  if (value == null) element.removeAttribute(name);
  else element.setAttribute(name, value);
}

function hasRoleTriggeredFade(list: Element) {
  const isFade = (animation: Animation) =>
    'animationName' in animation && animatesOpacity(animation);
  const fades = activeAnimations(list).filter(isFade);
  if (!fades.length) return false;
  if (fades.some((fade) => roleFades.has(fade))) return true;

  // Only keep the role if removing it would cancel the opacity animation.
  restoreAttribute(list, 'role');
  const withoutRole = activeAnimations(list);
  list.setAttribute('role', 'tablist');
  if (fades.every((fade) => withoutRole.includes(fade))) return false;

  const restarted = activeAnimations(list).filter(
    (animation) => isFade(animation) && !withoutRole.includes(animation),
  );
  for (const animation of restarted) roleFades.add(animation);
  return restarted.length > 0;
}

function restore(element: Element) {
  for (const name of originals.get(element)?.keys() ?? []) {
    restoreAttribute(element, name);
  }
  originals.delete(element);
}

function restoreTabs(list: Element, laidOut: boolean, keepBarRole = false) {
  const button = findTabButton(focusedViewElement(list.ownerDocument))?.button;
  if (
    button?.parentElement === list &&
    laidOut &&
    button.checkVisibility?.() === false
  ) {
    // Chromium can crash after touch if the focused tab's subtree is skipped
    // while its attributes are restored. Release focus before those writes.
    button.blur();
  }
  const group = list.parentElement!;
  const panels = group.querySelectorAll(':scope > section');
  if (keepBarRole) restoreAttribute(list, 'style');
  else restore(list);
  for (const element of [...tabButtons(list), ...panels]) {
    restore(element);
  }
}

export function focusedViewElement(doc: Document): Element | null {
  const frame = doc.defaultView?.frameElement;
  const host = frame?.ownerDocument ?? doc;
  // Removing a focused tab can leave the frame focused with only its body active.
  if (!host.hasFocus() || (frame && host.activeElement !== frame)) return null;
  return doc.activeElement;
}

export function focusedElementInTabPanel(list: Element) {
  const focused = focusedViewElement(list.ownerDocument);
  if (!focused) return;
  const inPanel = Array.from(list.parentElement!.children).some(
    (panel) => panel.tagName === 'SECTION' && panel.contains(focused),
  );
  return inPanel ? focused : undefined;
}

type TabFocus =
  | { kind: 'selection'; group: Element }
  | ({ kind: 'restore' } & TabSelection);

function settleTabFocus(focus: TabFocus, laidOut: boolean) {
  const { group } = focus;
  const doc = group.ownerDocument;
  const active = focusedViewElement(doc);
  const button = focus.kind === 'restore' ? focus.button : undefined;
  if (button && active !== button && active !== doc.body) return false;

  const list = group.firstElementChild;
  const selected = list && selectedTab(list);
  const target =
    button && button.parentElement === list && isNavigableTab(button, laidOut)
      ? button
      : selected && originals.has(selected) && isNavigableTab(selected, laidOut)
        ? selected
        : undefined;
  if (target === active) return false;
  if (target) target.focus();
  else if (button && button === active) button.blur();
  else return false;
  return true;
}

export function settleTabs(
  body: HTMLElement,
  refit: (visibilityChanged: boolean) => void,
  {
    laidOut = true,
    stopped = false,
    focus,
    onUnavailable,
  }: {
    laidOut?: boolean;
    stopped?: boolean;
    focus?: TabFocus;
    onUnavailable?: (list: Element) => void;
  } = {},
): void {
  if (!focus) {
    const tab = findTabButton(focusedViewElement(body.ownerDocument));
    if (tab) focus = { kind: 'restore', ...tab };
  }
  // Only expand groups here. Refitting or restoring authored styles can
  // change which bars are visible without restarting tab layout.
  for (;;) {
    let expanded = false;
    if (laidOut || stopped) {
      for (const list of body.querySelectorAll(`${TAB_BAR}[role=tablist]`)) {
        if (!originals.has(list)) continue;
        const button = selectedTab(list);
        if (!stopped && !button) continue;
        const usable = !stopped && button && canUseTabBar(button);
        if (usable === true) continue;
        restoreTabs(list, laidOut);
        if (usable === 'unavailable') onUnavailable?.(list);
        expanded = true;
      }
    }
    if (expanded) {
      refit(true);
      continue;
    }
    if (!focus || !settleTabFocus(focus, laidOut)) return;
    focus = undefined;
    refit(false);
  }
}

function showTabs(
  { list, buttons, panels }: TabGroup,
  laidOut: boolean,
  preferred: HTMLElement | undefined,
  keepFocus: boolean,
): HTMLButtonElement | 'unavailable' | 'fading' | undefined {
  if (buttons.length !== panels.length) return;

  const preferredButton = preferred && buttons[panels.indexOf(preferred)];
  if (
    laidOut &&
    preferredButton &&
    !preferredButton.matches(':disabled') &&
    !isNavigableTab(preferredButton, true) &&
    activeAnimations(preferredButton).some(animatesOpacity)
  ) {
    // A fade tied to the tab roles can disappear when the bar expands.
    restoreTabs(list, laidOut);
    if (activeAnimations(preferredButton).some(animatesOpacity))
      return 'unavailable';
  }

  remember(list, 'role', 'style');
  list.setAttribute('role', 'tablist');
  for (const button of buttons) {
    remember(button, 'role', 'aria-selected', 'tabindex', 'aria-controls');
    button.setAttribute('role', 'tab');
  }
  // Focus can scroll overflow:hidden, but touch and mouse users cannot.
  if (
    laidOut &&
    list.scrollWidth > list.clientWidth &&
    list.ownerDocument.defaultView!.getComputedStyle(list).overflowX ===
      'hidden'
  ) {
    (list as HTMLElement).style.setProperty('overflow-x', 'auto', 'important');
  }
  const reachable = buttons.filter((button) => isAvailableTab(button, laidOut));
  if (
    laidOut &&
    !reachable.length &&
    list.ownerDocument.defaultView!.getComputedStyle(list).opacity === '0' &&
    buttons.some((button) => isAvailableTab(button, true, false)) &&
    hasRoleTriggeredFade(list)
  ) {
    // Leave the panels readable without removing the role that can trigger the fade.
    return 'fading';
  }
  // Applying tab roles can start a fade on the previously selected label.
  const current =
    preferredButton &&
    (reachable.includes(preferredButton) ||
      (reachable.length > 0 && isFadingTab(preferredButton)))
      ? preferredButton
      : reachable[0];
  if (!current || (keepFocus && current !== preferredButton)) {
    const required = keepFocus && preferredButton ? [preferredButton] : buttons;
    if (
      laidOut &&
      required.some(
        (button) =>
          !reachable.includes(button) &&
          !button.matches(':disabled') &&
          (keepFocus || isVisibleTab(button)),
      )
    )
      return 'unavailable';
    return;
  }

  buttons.forEach((button, i) => {
    const panel = panels[i];
    const active = button === current;
    button.setAttribute('aria-selected', String(active));
    button.tabIndex = active ? 0 : -1;
    if (panel.id) button.setAttribute('aria-controls', panel.id);
    remember(panel, 'role', 'aria-label', 'tabindex', 'hidden', 'style');
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute(
      'aria-label',
      button.getAttribute('aria-label') || button.textContent || '',
    );
    panel.tabIndex = 0;
    panel.hidden = !active;
    // Author CSS, including inline grid/flex, can override the browser's hidden rule.
    if (active) restoreAttribute(panel, 'style');
    else panel.style.setProperty('display', 'none', 'important');
  });
  return current;
}

function samePanel(panel: HTMLElement, previous: HTMLElement | undefined) {
  return panel === previous || (!!panel.id && panel.id === previous?.id);
}

function matchPreviousGroups(
  groups: TabGroup[],
  previous: Map<TabGroupKey, RememberedGroup>,
) {
  const matches = new Map<TabGroupKey, TabGroupKey>();
  const unclaimed = new Set(previous.keys());
  const byPanelId = new Map<string, TabGroupKey>();
  for (const [key, { panelIds }] of previous) {
    for (const id of panelIds) byPanelId.set(id, key);
  }

  const unmatched = new Map<
    TabGroupKey,
    { panels: HTMLElement[]; owners: TabGroupKey[] }
  >();
  for (const { key, panels } of groups) {
    if (previous.has(key)) {
      matches.set(key, key);
      unclaimed.delete(key);
    } else {
      const owners = new Set<TabGroupKey>();
      for (const panel of panels) {
        const owner = byPanelId.get(panel.id);
        if (owner !== undefined) owners.add(owner);
      }
      if (owners.size) unmatched.set(key, { panels, owners: [...owners] });
    }
  }

  const assign = (requireSelectedPanel: boolean) => {
    const proposals = new Map<TabGroupKey, TabGroupKey | null>();
    for (const [key, { panels, owners }] of unmatched) {
      const available = owners.filter(
        (owner) =>
          unclaimed.has(owner) &&
          (!requireSelectedPanel ||
            panels.some((panel) =>
              samePanel(panel, previous.get(owner)?.selected),
            )),
      );
      if (available.length !== 1) continue;
      const [owner] = available;
      proposals.set(owner, proposals.has(owner) ? null : key);
    }
    let matched = false;
    for (const [owner, key] of proposals) {
      if (key === null) continue;
      matches.set(key, owner);
      unclaimed.delete(owner);
      unmatched.delete(key);
      matched = true;
    }
    return matched;
  };
  // Resolve group membership first so moving a topic cannot steal selection.
  // Break remaining ties only when a surviving selected panel uniquely identifies its group.
  while (assign(false) || assign(true)) {
    // Each pass consumes matches before reconsidering the remaining groups.
  }
  return matches;
}

export class DiagramTabs {
  private groups = new Map<TabGroupKey, RememberedGroup>();

  layout(
    body: HTMLElement,
    {
      laidOut,
      selection,
      focusedTab,
      retryBars,
      onUnavailable,
    }: {
      laidOut: boolean;
      selection?: TabSelection;
      focusedTab?: TabSelection;
      retryBars?: ReadonlySet<Element>;
      onUnavailable?: (list: Element) => void;
    },
    fitContents: (visibilityChanged: boolean) => void,
  ): void {
    const groups = Array.from(interactiveTabGroups(body), tabGroup).filter(
      (group): group is TabGroup => group !== undefined,
    );
    const focused = focusedViewElement(body.ownerDocument);
    const focus =
      selection ?? (focused === body ? focusedTab : findTabButton(focused));
    const focusKey = focus && groupKey(focus.group);
    const previousKeys = matchPreviousGroups(groups, this.groups);
    const next = retryBars
      ? new Map(this.groups)
      : new Map<TabGroupKey, RememberedGroup>();
    const open = new Map<HTMLButtonElement, TabGroup>();
    let nextFocus: TabFocus | undefined;
    let visibilityChanged = false;

    for (const group of groups) {
      const { element, key, list, buttons, panels } = group;
      if (retryBars && !retryBars.has(list)) continue;
      const previousKey = previousKeys.get(key);
      const previousPanel =
        previousKey === undefined
          ? undefined
          : this.groups.get(previousKey)?.selected;
      const previous = panels.find((panel) => samePanel(panel, previousPanel));
      const chosen =
        selection?.group === element
          ? panels[buttons.indexOf(selection.button)]
          : undefined;
      const editing = panels.find((panel) => panel.contains(focused));
      next.set(key, {
        panelIds: panels.map((panel) => panel.id).filter(Boolean),
        selected: chosen ?? previous,
      });
      const hidden = panels.map((panel) => panel.hidden);
      const button = showTabs(
        group,
        laidOut,
        chosen ?? editing ?? previous,
        !chosen && !!editing,
      );
      if (button && button !== 'unavailable' && button !== 'fading') {
        open.set(button, group);
      } else {
        restoreTabs(list, laidOut, button === 'fading');
        if (button) onUnavailable?.(list);
      }
      if (focus && (focusKey === key || focusKey === previousKey)) {
        nextFocus = selection
          ? { kind: 'selection', group: element }
          : { kind: 'restore', group: element, button: focus.button };
      }
      visibilityChanged ||= panels.some(
        (panel, i) => panel.hidden !== hidden[i],
      );
    }

    fitContents(visibilityChanged);
    settleTabs(body, fitContents, { laidOut, focus: nextFocus, onUnavailable });

    for (const [button, group] of open) {
      if (originals.has(button)) {
        next.get(group.key)!.selected =
          group.panels[group.buttons.indexOf(button)];
      }
    }
    this.groups = next;
  }
}

export interface TabSelection {
  group: Element;
  button: HTMLButtonElement;
}

export function findTabButton(
  target: EventTarget | null,
): TabSelection | undefined {
  const button = (target as Element | null)?.closest?.<HTMLButtonElement>(
    '.gu-tabs > div > button',
  );
  if (!button) return;
  const list = button.parentElement!;
  const group = list.parentElement!;
  return group.firstElementChild === list ? { group, button } : undefined;
}

export function selectTab(
  event: Event,
  laidOut: boolean,
): TabSelection | undefined {
  const tab = findTabButton(event.target);
  if (
    !tab ||
    !originals.has(tab.button) ||
    !tab.button.matches('[role=tablist] > button[role=tab]')
  ) {
    return;
  }
  const { group, button } = tab;
  const tabs = tabButtons(button.parentElement!).filter((candidate) =>
    isNavigableTab(candidate, laidOut),
  );
  const index = tabs.indexOf(button);
  if (index === -1) return;
  let selected = button;
  if ('key' in event) {
    const count = tabs.length;
    switch (event.key) {
      case 'Home':
        selected = tabs[0];
        break;
      case 'End':
        selected = tabs[count - 1];
        break;
      case 'ArrowLeft':
        selected = tabs[(index + count - 1) % count];
        break;
      case 'ArrowRight':
        selected = tabs[(index + 1) % count];
        break;
      default:
        return;
    }
    event.preventDefault();
  }
  return { group, button: selected };
}
