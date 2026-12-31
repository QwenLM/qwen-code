/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import createDOMPurify from 'dompurify';
import {
  DIAGRAM_STYLE,
  TAB_BAR,
  DiagramTabs,
  animatingTabElements,
  canUseTabBar,
  clearIcons,
  drawIcons,
  findTabButton,
  focusedElementInTabPanel,
  focusedViewElement,
  isActiveTabBar,
  isAvailableTab,
  selectTab,
  selectedTab,
  settleTabs,
  type TabSelection,
} from './diagrams.js';
import type { InputValues, UiEvent, UiPatch } from './runtime-contract.js';

const MAX_NODES = 512;
const MAX_INPUTS = 64;
const MAX_INPUT_BYTES = 16_000;
const MAX_MARKUP = 16_000;
const ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const TAGS = (
  'div span p h1 h2 h3 h4 h5 h6 section article header footer main aside ' +
  'fieldset legend label button input select option optgroup textarea output ' +
  'meter progress table thead tbody tfoot tr th td caption colgroup col ' +
  'ul ol li dl dt dd blockquote pre code strong em small b i u s sub sup br hr ' +
  'details summary svg g line rect circle ellipse path polygon polyline text tspan title desc'
).split(' ');
const ATTRS = (
  'id class style title role tabindex aria-label aria-labelledby aria-describedby ' +
  'aria-live aria-hidden aria-expanded for type value checked selected disabled ' +
  'min max step placeholder maxlength rows cols multiple name size open ' +
  'low high optimum colspan rowspan scope start reversed ' +
  'viewBox width height x y x1 x2 y1 y2 cx cy r rx ry d points fill stroke ' +
  'stroke-width stroke-linecap stroke-linejoin stroke-dasharray opacity ' +
  'fill-opacity stroke-opacity transform text-anchor dominant-baseline preserveAspectRatio'
).split(' ');
const INPUT_TYPES = new Set(['text', 'number', 'range', 'checkbox', 'radio']);
// Base styles for generated markup. Colors, fonts and radii come from the
// host's standard MCP App style variables when present, so ordinary elements
// match the host theme without generated CSS choosing colors.
export const VIEW_BASE_STYLE = [
  ':root{color-scheme:light dark;' +
    '--gu-text:var(--color-text-primary,CanvasText);' +
    '--gu-muted:var(--color-text-secondary,GrayText);' +
    '--gu-surface:var(--color-background-secondary,color-mix(in srgb,CanvasText 6%,Canvas));' +
    '--gu-border:var(--color-border-primary,color-mix(in srgb,CanvasText 18%,transparent));' +
    '--gu-accent:var(--color-background-inverse,AccentColor);' +
    '--gu-accent-text:var(--color-text-inverse,AccentColorText);' +
    '--gu-danger:var(--color-text-danger,#d92d20);' +
    '--gu-radius:var(--border-radius-md,6px)}',
  'html{background:transparent;color:var(--gu-text)}',
  'body{margin:12px;display:flow-root;font:14px/1.5 var(--font-sans,system-ui,sans-serif);overflow-wrap:anywhere}',
  '*{box-sizing:border-box}',
  'h1,h2,h3,h4{margin:0 0 8px;line-height:1.3}h1{font-size:20px}h2{font-size:17px}h3,h4{font-size:15px}',
  'p{margin:0 0 8px}',
  'label{display:block;margin:10px 0 4px;color:var(--gu-muted);font-size:13px}',
  'label:has(input[type=checkbox],input[type=radio]){display:flex;align-items:center;gap:6px;color:var(--gu-text);font-size:14px}',
  'input,select,textarea,button{font:inherit;color:inherit;max-width:100%}',
  'input:not([type=checkbox]):not([type=radio]):not([type=range]),select,textarea{padding:6px 8px;border:1px solid var(--gu-border);border-radius:var(--gu-radius);background:var(--gu-surface)}',
  'input[type=range]{width:100%}',
  'input[type=range],input[type=checkbox],input[type=radio]{accent-color:var(--gu-accent)}',
  'button{padding:6px 12px;border:1px solid var(--gu-border);border-radius:var(--gu-radius);background:var(--gu-surface);cursor:pointer}',
  'table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}',
  'th,td{padding:6px 8px;border-bottom:1px solid var(--gu-border);text-align:left}',
  'th{color:var(--gu-muted);font-size:13px;font-weight:600}',
  '.num{text-align:right;font-variant-numeric:tabular-nums}',
  'output{font-variant-numeric:tabular-nums;font-weight:600}',
  '.muted{color:var(--gu-muted)}.danger{color:var(--gu-danger)}',
  '.panel{padding:12px;border:1px solid var(--gu-border);border-radius:calc(var(--gu-radius) + 2px);background:var(--gu-surface)}',
  '.grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(min(180px,100%),1fr))}',
  '.stat{font-size:22px;font-weight:600;font-variant-numeric:tabular-nums}',
  'pre{white-space:pre-wrap}svg{max-width:100%;height:auto}',
  DIAGRAM_STYLE,
].join('');

const FRAME_DOCUMENT =
  '<!doctype html><html><head><meta charset="utf-8">' +
  '<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; ' +
  'script-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;; ' +
  'form-action &#39;none&#39;; base-uri &#39;none&#39;; object-src &#39;none&#39;; frame-src &#39;none&#39;">' +
  `<style>${VIEW_BASE_STYLE}</style></head><body></body></html>`;

// The view grows with its content, so the card scrolls with the page instead
// of nesting a scroll area; the bound only stops runaway layouts.
export const MIN_VIEW_HEIGHT = 80;
export const MAX_VIEW_HEIGHT = 3600;

// Only standard style variables with plain values reach the view document.
const STYLE_VARIABLE = /^--(color|font|border-radius)-[a-z0-9-]+$/;
const STYLE_VALUE = /^[^;{}<>\\]*$/;

export interface HostStyle {
  theme?: 'light' | 'dark';
  variables?: Record<string, string | undefined>;
}

type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

export type ApplyOutcome =
  | { kind: 'applied'; inputs: InputValues }
  | { kind: 'superseded'; inputs: InputValues }
  | { kind: 'stopped' };

function affectsTabBar(element: Element, bar: Element) {
  return element.contains(bar) || bar.contains(element);
}

type TabBarRetry =
  | 'pending'
  | 'waiting'
  | { focusedElement: Element | undefined };

export class ViewSurface {
  private readonly purify;
  private content?: Document;
  private cleanup?: () => void;
  private cancelMount?: () => void;
  private stopped = false;
  private hostStyle: HostStyle = {};
  private fittedWidth = 0;
  private tabs = new DiagramTabs();
  private tabBarRetries = new WeakMap<Element, TabBarRetry>();
  private fadingTabFocus?: TabSelection;
  private readonly rememberUnavailableTabBar = (bar: Element) => {
    const retry = this.tabBarRetries.get(bar);
    if (typeof retry === 'object') {
      // A new edit can make a bar unavailable during its own role transition.
      const focused = focusedElementInTabPanel(bar);
      if (!focused || focused === retry.focusedElement) return;
    }
    this.queueTabBarRetry(bar);
  };

  private queueTabBarRetry(bar: Element) {
    if (this.tabBarRetries.get(bar) !== 'waiting')
      this.tabBarRetries.set(bar, 'pending');
  }

  constructor(
    private readonly frame: HTMLIFrameElement,
    private readonly onEvent: (event: UiEvent) => void,
    private readonly onError: (message: string) => void,
  ) {
    this.purify = createDOMPurify(frame.ownerDocument.defaultView!);
  }

  mount(html: string, css: string): Promise<InputValues> {
    this.frame.setAttribute('sandbox', 'allow-same-origin');
    this.frame.referrerPolicy = 'no-referrer';
    return new Promise((resolve, reject) => {
      this.cancelMount = () => reject(new Error('View stopped.'));
      this.frame.onload = () => {
        if (this.stopped) return;
        try {
          const doc = this.frame.contentDocument;
          if (!doc) throw new Error('This browser cannot display the view.');
          this.attach(doc, html, css);
          this.cancelMount = undefined;
          resolve(this.inputs());
        } catch (error) {
          this.cancelMount = undefined;
          reject(error);
        }
      };
      this.frame.srcdoc = FRAME_DOCUMENT;
    });
  }

  /** Applies the host theme now and to any document mounted later. */
  setHostStyle(style: HostStyle): void {
    this.hostStyle = style;
    if (this.content) {
      this.applyHostStyle(this.content);
      if (this.content.body.querySelector('.gu-tabs')) this.fit();
    }
  }

  private applyHostStyle(doc: Document): void {
    const root = doc.documentElement;
    const { theme, variables = {} } = this.hostStyle;
    root.style.colorScheme =
      theme === 'light' || theme === 'dark' ? theme : 'light dark';
    for (const name of Array.from(root.style)) {
      if (name.startsWith('--')) root.style.removeProperty(name);
    }
    for (const [name, value] of Object.entries(variables)) {
      if (
        typeof value === 'string' &&
        STYLE_VARIABLE.test(name) &&
        value.length <= 200 &&
        STYLE_VALUE.test(value)
      ) {
        root.style.setProperty(name, value);
      }
    }
  }

  attach(doc: Document, html: string, css: string): void {
    this.cleanup?.();
    this.tabs = new DiagramTabs();
    this.tabBarRetries = new WeakMap();
    this.fadingTabFocus = undefined;
    this.content = doc;
    this.applyHostStyle(doc);
    const style = doc.createElement('style');
    style.textContent = css;
    doc.head.append(style);
    doc.body.replaceChildren(this.markup(html));
    this.validate(doc.body);
    this.fit({ redrawIcons: true });
    // fit() handles height-dependent tab styles before returning.
    const resize = () => {
      if (this.layoutWidth() !== this.fittedWidth) this.fit();
    };
    const refit = () => this.fit();
    const scrollEvent =
      'onscrollend' in doc.documentElement ? 'scrollend' : 'scroll';
    const layoutEvents = [
      scrollEvent,
      'transitionrun',
      'transitionend',
      'transitioncancel',
      'animationstart',
      'animationend',
      'animationcancel',
    ];
    const settle = (focusedTab?: TabSelection) => {
      const width = this.layoutWidth();
      if (width !== this.fittedWidth) {
        this.fit({ focusedTab });
      } else if (width) {
        settleTabs(doc.body, (changed) => this.layout(doc.body, changed), {
          focus: focusedTab && { kind: 'restore', ...focusedTab },
          onUnavailable: this.rememberUnavailableTabBar,
        });
        this.trackPendingTabAnimations(doc.body);
      }
    };
    let scrollTimer: ReturnType<typeof setTimeout> | undefined;
    let tabListsAtAnimationEnd: Set<Element> | undefined;
    const checkTabVisibility = (event: Event) => {
      if (event.type === 'scroll') {
        clearTimeout(scrollTimer);
        scrollTimer = setTimeout(settle, 100);
        return;
      }
      const bars = Array.from(doc.body.querySelectorAll(TAB_BAR));
      const inactiveBars = bars.filter((bar) => !isActiveTabBar(bar));
      const target = event.target as Element;
      if (event.type === 'animationend') {
        const animatedBar = target.closest(TAB_BAR);
        // End events in the same frame can outlive a role removed by fitting.
        if (!tabListsAtAnimationEnd && bars.length) {
          tabListsAtAnimationEnd = new Set(
            bars.filter((bar) => bar.matches('[role=tablist]')),
          );
          doc.defaultView?.requestAnimationFrame(() => {
            tabListsAtAnimationEnd = undefined;
          });
        }
        if (animatedBar?.matches('[role=tablist]')) {
          const selected = selectedTab(animatedBar);
          if (!selected || canUseTabBar(selected) !== true) {
            // Let an unavailable bar settle without restarting its neighbors.
            this.fit({ retryBars: new Set([animatedBar]) });
            if (isActiveTabBar(animatedBar))
              this.tabBarRetries.delete(animatedBar);
            return;
          }
        } else if (animatedBar && tabListsAtAnimationEnd?.has(animatedBar)) {
          // Other groups may still benefit from the space freed by this effect.
          const previousTabLists = tabListsAtAnimationEnd;
          const retryBars = new Set(
            inactiveBars.filter((bar) => !previousTabLists.has(bar)),
          );
          if (retryBars.size) this.fit({ retryBars });
          return;
        }
        // Other effects can make an expanded group's buttons reachable again.
        if (inactiveBars.length) {
          this.fit();
          return;
        }
      }
      const starting =
        event.type === 'transitionrun' || event.type === 'animationstart';
      const canceled =
        event.type === 'transitioncancel' || event.type === 'animationcancel';
      const completed =
        event.type === 'transitionend' || event.type === 'animationend';
      if (starting || completed || canceled) {
        if (starting && !inactiveBars.length) return;
        // The tab for the focused panel may still be fading in.
        const animating = animatingTabElements(doc);
        const retryBars = new Set<Element>();
        for (const bar of inactiveBars) {
          const retry = this.tabBarRetries.get(bar);
          if (
            !retry ||
            typeof retry === 'object' ||
            (canceled && retry !== 'waiting') ||
            !affectsTabBar(target, bar)
          )
            continue;
          if (animating.some((element) => affectsTabBar(element, bar))) {
            this.tabBarRetries.set(bar, 'waiting');
            continue;
          }
          if (starting) continue;
          this.tabBarRetries.set(bar, 'pending');
          const canceledBarFade = canceled && bar.matches('[role=tablist]');
          if (
            canceledBarFade ||
            Array.from(
              bar.querySelectorAll<HTMLButtonElement>(':scope > button'),
            ).some((tab) => isAvailableTab(tab, true))
          ) {
            retryBars.add(bar);
          }
        }
        if (starting) return;
        if (retryBars.size) {
          this.fit({ retryBars });
          // An effect started by the retry can expand the same bar again.
          const restarted = animatingTabElements(doc);
          for (const bar of retryBars) {
            if (restarted.some((element) => affectsTabBar(element, bar))) {
              this.tabBarRetries.set(bar, {
                focusedElement: focusedElementInTabPanel(bar),
              });
            }
          }
        } else {
          settle();
        }
        // A bar that stays active after its own transitions can recover again later.
        for (const bar of bars) {
          if (
            isActiveTabBar(bar) &&
            typeof this.tabBarRetries.get(bar) === 'object' &&
            !retryBars.has(bar) &&
            affectsTabBar(target, bar) &&
            !animating.some((element) => affectsTabBar(element, bar))
          )
            this.tabBarRetries.delete(bar);
        }
        return;
      }
      settle();
    };
    let focusRecovery: ReturnType<typeof setTimeout> | undefined;
    const clearFocusRecovery = () => {
      clearTimeout(focusRecovery);
      this.fadingTabFocus = undefined;
    };
    const recoverTabFocus = (event: FocusEvent) => {
      clearFocusRecovery();
      if (event.relatedTarget) return;
      const tab = findTabButton(event.target);
      if (!tab) return;
      // The browser can still report focus here during a handoff to the host.
      focusRecovery = setTimeout(() => {
        focusRecovery = undefined;
        if (
          focusedViewElement(doc) === doc.body &&
          tab.button.isConnected &&
          !isAvailableTab(tab.button, true)
        ) {
          settle(tab);
        }
      }, 0);
    };
    doc.defaultView?.addEventListener('resize', resize);
    doc.body.addEventListener('toggle', refit, true);
    doc.body.addEventListener('focusin', clearFocusRecovery);
    doc.body.addEventListener('focusout', recoverTabFocus);
    doc.body.addEventListener('pointerdown', clearFocusRecovery);
    for (const type of layoutEvents) {
      doc.addEventListener(type, checkTabVisibility, type === scrollEvent);
    }
    const navigate = (event: Event) => {
      const selection = selectTab(event, this.layoutWidth() > 0);
      if (!selection) return false;
      this.fit({ selection });
      return true;
    };
    doc.body.addEventListener('keydown', navigate);
    const listener = (event: Event) => {
      if (this.stopped) return;
      try {
        const target = event.target as Element | null;
        if (!target || target.nodeType !== 1) return;
        if (event.type === 'click' && navigate(event)) return;
        const button =
          event.type === 'click' ? target.closest('button[id]') : null;
        const control = button ?? target.closest('[id]');
        if (!control?.id || !doc.body.contains(control)) return;
        if (event.type !== 'click') {
          for (const bar of doc.body.querySelectorAll(TAB_BAR)) {
            const retry = this.tabBarRetries.get(bar);
            if (typeof retry === 'object' && retry.focusedElement === control)
              this.queueTabBarRetry(bar);
          }
        }
        const inputs = this.inputs();
        const input = inputs[control.id];
        this.onEvent({
          id: control.id,
          type: event.type as UiEvent['type'],
          value: input?.value ?? '',
          checked: input?.checked ?? false,
          ...(button && event.isTrusted && !button.matches(':disabled')
            ? { sendAllowed: true }
            : {}),
        });
      } catch {
        this.onError('The view exceeded its input limit.');
      }
    };
    for (const type of ['input', 'change', 'click']) {
      doc.body.addEventListener(type, listener);
    }
    this.cleanup = () => {
      clearTimeout(scrollTimer);
      clearFocusRecovery();
      for (const type of ['input', 'change', 'click']) {
        doc.body.removeEventListener(type, listener);
      }
      doc.defaultView?.removeEventListener('resize', resize);
      doc.body.removeEventListener('toggle', refit, true);
      doc.body.removeEventListener('keydown', navigate);
      doc.body.removeEventListener('focusin', clearFocusRecovery);
      doc.body.removeEventListener('focusout', recoverTabFocus);
      doc.body.removeEventListener('pointerdown', clearFocusRecovery);
      for (const type of layoutEvents) {
        doc.removeEventListener(type, checkTabVisibility, type === scrollEvent);
      }
    };
  }

  private markup(html: string): DocumentFragment {
    if (html.length > MAX_MARKUP)
      throw new Error('Generated markup is too large.');
    const fragment = this.purify.sanitize(html, {
      // Keep the parser root: stripping it clones radios into their own group
      // and clears the original checked state in Chromium. Only children return.
      ALLOWED_TAGS: ['body', ...TAGS],
      ALLOWED_ATTR: ATTRS,
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
      // Preserve IDs such as "reset". Forms/named-document elements are excluded;
      // the trusted renderer uses explicit references, never named window globals.
      SANITIZE_DOM: false,
      RETURN_DOM_FRAGMENT: true,
    });
    if (fragment.querySelectorAll('*').length > MAX_NODES)
      throw new Error('The view contains too many elements.');
    return fragment;
  }

  private validate(body: HTMLElement): void {
    if (body.querySelectorAll('*').length > MAX_NODES)
      throw new Error('The view contains too many elements.');
    const ids = new Set<string>();
    for (const element of body.querySelectorAll('[id]')) {
      if (!ID.test(element.id) || ids.has(element.id))
        throw new Error('Use unique element IDs starting with a letter.');
      ids.add(element.id);
    }
    const controls = body.querySelectorAll<Control>('input,select,textarea');
    if (controls.length > MAX_INPUTS)
      throw new Error('The view contains too many inputs.');
    for (const control of controls) {
      if (!control.id) throw new Error('Every input needs a unique ID.');
      if (
        control.tagName === 'INPUT' &&
        !INPUT_TYPES.has((control as HTMLInputElement).type)
      ) {
        throw new Error('This input type is not supported.');
      }
      if (
        control.tagName === 'SELECT' &&
        (control as HTMLSelectElement).multiple
      ) {
        // An input snapshot carries one value per control, so a multi-select's
        // state cannot be represented.
        throw new Error('This input type is not supported.');
      }
      if (control.tagName === 'INPUT' || control.tagName === 'TEXTAREA') {
        const field = control as HTMLInputElement | HTMLTextAreaElement;
        // Bound typing without raising a smaller declared maxlength.
        if (field.maxLength < 0 || field.maxLength > 2048)
          field.maxLength = 2048;
      }
    }
    for (const option of body.querySelectorAll('option')) {
      if (option.value.length > 2048)
        throw new Error('An input value is too long.');
    }
    this.readInputs(body);
  }

  inputs(): InputValues {
    return this.readInputs(this.content!.body);
  }

  private readInputs(body: HTMLElement): InputValues {
    const inputs = Object.fromEntries(
      Array.from(
        body.querySelectorAll<Control>('input,select,textarea'),
        (control) => {
          if (control.value.length > 2048)
            throw new Error('An input value is too long.');
          return [
            control.id,
            {
              value: control.value,
              checked:
                control.tagName === 'INPUT' &&
                (control as HTMLInputElement).checked,
            },
          ];
        },
      ),
    );
    if (
      new TextEncoder().encode(JSON.stringify(inputs)).byteLength >
      MAX_INPUT_BYTES
    ) {
      throw new Error('The view exceeded its input limit.');
    }
    return inputs;
  }

  apply(patches: UiPatch[], inflightInputs?: InputValues): ApplyOutcome {
    if (this.stopped) return { kind: 'stopped' };
    if (
      !Array.isArray(patches) ||
      patches.length > 64 ||
      new TextEncoder().encode(JSON.stringify(patches)).byteLength > 16_000
    ) {
      throw new Error('The view exceeded its output limit.');
    }
    const body = this.content!.body;
    const projected = body.cloneNode(true) as HTMLElement;
    // Radio groups normalize only in a document; keep that state isolated.
    const preview = body.ownerDocument.implementation.createHTMLDocument();
    preview.body.replaceWith(projected);
    // Input/textarea cloning preserves live state; option selection needs copying.
    for (const select of body.querySelectorAll('select')) {
      const copy = projected.querySelector<HTMLSelectElement>(
        `[id="${select.id}"]`,
      )!;
      for (let index = 0; index < select.options.length; index++) {
        copy.options[index].selected = select.options[index].selected;
      }
      if (select.selectedIndex === -1) copy.selectedIndex = -1;
    }
    // Validate the whole round before changing live nodes, preserving input focus.
    this.applyTo(projected, patches);
    if (inflightInputs) {
      const current = this.readInputs(body);
      const next = this.readInputs(projected);
      // HTML/text can change controls beyond the patch target or remove them.
      // Discard the entire stale round, including its derived outputs.
      const superseded = Object.entries(current).some(([id, now]) => {
        const before = inflightInputs[id];
        return (
          (before?.value !== now.value || before?.checked !== now.checked) &&
          (patches.some((patch) => patch.kind === 'value' && patch.id === id) ||
            next[id]?.value !== now.value ||
            next[id]?.checked !== now.checked)
        );
      });
      if (superseded) return { kind: 'superseded', inputs: current };
    }
    const redrawIcons = patches.some((patch) => patch.kind !== 'value');
    const focusedTab = findTabButton(focusedViewElement(body.ownerDocument));
    this.applyTo(body, patches, (element) => {
      const bar = element.closest(TAB_BAR);
      if (bar) this.queueTabBarRetry(bar);
      for (const child of element.querySelectorAll(TAB_BAR)) {
        this.queueTabBarRetry(child);
      }
    });
    this.fit({ redrawIcons, focusedTab });
    return { kind: 'applied', inputs: this.inputs() };
  }

  private applyTo(
    body: HTMLElement,
    patches: UiPatch[],
    onHtml?: (element: HTMLElement) => void,
  ): void {
    // Reserve the element budget for authored content before adding decorations.
    if (patches.some((patch) => patch?.kind !== 'value')) clearIcons(body);
    for (const patch of patches) {
      if (
        !patch ||
        typeof patch.id !== 'string' ||
        !ID.test(patch.id) ||
        typeof patch.value !== 'string'
      ) {
        throw new Error('Invalid view update.');
      }
      const element = body.querySelector<HTMLElement>(`[id="${patch.id}"]`);
      if (!element)
        throw new Error('A view update referenced a missing element.');
      switch (patch.kind) {
        case 'text':
          element.textContent = patch.value;
          break;
        case 'html': {
          const fragment = this.markup(patch.value);
          const nextCount =
            body.querySelectorAll('*').length -
            element.querySelectorAll('*').length +
            fragment.querySelectorAll('*').length;
          if (nextCount > MAX_NODES)
            throw new Error('The view contains too many elements.');
          element.replaceChildren(fragment);
          onHtml?.(element);
          break;
        }
        case 'value':
          if (!['INPUT', 'SELECT', 'TEXTAREA'].includes(element.tagName))
            throw new Error('Only inputs have editable values.');
          (element as Control).value = patch.value;
          break;
        default:
          throw new Error('Unsupported view update.');
      }
      this.validate(body);
    }
  }

  private layoutWidth(): number {
    return this.frame.hidden ? 0 : this.frame.clientWidth;
  }

  /** Updates the diagrams and sizes the frame to its content within the view height bounds. */
  fit({
    redrawIcons = false,
    focusedTab,
    selection,
    retryBars,
  }: {
    redrawIcons?: boolean;
    focusedTab?: TabSelection;
    selection?: TabSelection;
    retryBars?: ReadonlySet<Element>;
  } = {}): void {
    const body = this.content?.body;
    const view = this.content?.defaultView;
    if (!body || !view || this.stopped) return;
    const width = this.layoutWidth();
    if (width !== this.fittedWidth) {
      retryBars = undefined;
      for (const bar of body.querySelectorAll(TAB_BAR)) {
        this.queueTabBarRetry(bar);
      }
    }
    this.fittedWidth = width;
    const laidOut = this.fittedWidth > 0;
    if (!laidOut && !redrawIcons && !selection) return;

    const previouslyFocused = findTabButton(focusedViewElement(view.document));
    this.tabs.layout(
      body,
      {
        laidOut,
        selection,
        focusedTab: focusedTab ?? this.fadingTabFocus,
        retryBars,
        onUnavailable: this.rememberUnavailableTabBar,
      },
      (changed) => {
        this.layout(body, redrawIcons || changed);
        redrawIcons = false;
      },
    );
    // Remember only focus temporarily released by layout during a bar's entrance.
    const releasedFocus =
      focusedViewElement(view.document) === body
        ? (previouslyFocused ?? this.fadingTabFocus)
        : undefined;
    const fadingBar = releasedFocus?.button.parentElement;
    this.fadingTabFocus =
      fadingBar?.matches('[role=tablist]') &&
      body.contains(fadingBar) &&
      !isActiveTabBar(fadingBar)
        ? releasedFocus
        : undefined;
    // Keep transition retries for bars left expanded after fitting.
    for (const bar of body.querySelectorAll(TAB_BAR)) {
      if (
        isActiveTabBar(bar) &&
        (!retryBars || typeof this.tabBarRetries.get(bar) !== 'object')
      )
        this.tabBarRetries.delete(bar);
    }
    if (laidOut) this.trackPendingTabAnimations(body);
  }

  private trackPendingTabAnimations(body: HTMLElement): void {
    const pendingBars = Array.from(body.querySelectorAll(TAB_BAR)).filter(
      (bar) =>
        this.tabBarRetries.get(bar) === 'pending' && !isActiveTabBar(bar),
    );
    if (!pendingBars.length) return;
    // A delayed animation can be canceled without sending animationstart.
    const animating = animatingTabElements(body.ownerDocument);
    for (const bar of pendingBars) {
      if (animating.some((element) => affectsTabBar(element, bar)))
        this.tabBarRetries.set(bar, 'waiting');
    }
  }

  private layout(body: HTMLElement, redrawIcons: boolean): void {
    if (redrawIcons) {
      clearIcons(body);
      drawIcons(body, MAX_NODES);
    }
    // A hidden or zero-width frame lays its text out one character per line;
    // measuring then would flash a card thousands of pixels tall.
    if (!this.layoutWidth()) return;
    // The root's scroll height never drops below the frame, so measure the
    // body and its margins to let the frame shrink as well as grow. Measure at
    // the minimum height so content sized by the viewport (100vh, height:100%)
    // cannot grow the frame on every fit.
    this.frame.style.height = `${MIN_VIEW_HEIGHT}px`;
    const style = body.ownerDocument.defaultView!.getComputedStyle(body);
    const content =
      body.getBoundingClientRect().height +
      (parseFloat(style.marginTop) || 0) +
      (parseFloat(style.marginBottom) || 0);
    const height = Math.min(
      MAX_VIEW_HEIGHT,
      Math.max(MIN_VIEW_HEIGHT, Math.ceil(content) + 2),
    );
    this.frame.style.height = `${height}px`;
  }

  stop(): void {
    this.stopped = true;
    this.cancelMount?.();
    this.cancelMount = undefined;
    this.cleanup?.();
    this.frame.onload = null;
    const body = this.content?.body;
    if (body) {
      body.inert = true;
      settleTabs(body, (changed) => this.layout(body, changed), {
        stopped: true,
      });
    }
  }
}
