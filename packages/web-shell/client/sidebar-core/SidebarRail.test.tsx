// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { installSidebarDomShims } from '../test/sidebarHarness';
import styles from '../components/sidebar/WebShellSidebar.module.css';
import { buildEventInboxNavEntry } from '../components/event-inbox/event-inbox-nav-entry';
import { EVENT_INBOX_MESSAGES_EN } from '../components/event-inbox/event-inbox-messages';
import {
  SidebarNavigationSheet,
  SidebarRail,
  SidebarPrimaryNav,
  type SidebarRailProps,
} from './SidebarRail';
import type { SidebarNavEntry } from './contract';

installSidebarDomShims();

function makeEntries(count: number): SidebarNavEntry[] {
  return Array.from({ length: count }, (_, index) => ({
    key: `nav-${index}`,
    label: `Nav ${index}`,
    active: index === 0,
    icon: <i data-testid={`icon-${index}`} />,
    onClick: () => {},
  }));
}

let root: Root | undefined;
let host: HTMLDivElement | undefined;

function mount(props: Partial<SidebarRailProps> = {}) {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const resolved: SidebarRailProps = {
    entries: makeEntries(2),
    settingsActive: false,
    home: {
      active: true,
      expanded: true,
      previewAvailable: false,
      triggerRef: null,
      onClick: () => {},
      onPointerEnter: () => {},
    },
    overloadInRail: false,
    diskInRail: false,
    hasBaseMoreContent: false,
    moreOpen: false,
    onMoreOpenChange: () => {},
    settingsVisible: false,
    onSettingsClick: () => {},
    ...props,
  };
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <SidebarRail {...resolved} />
      </I18nProvider>,
    );
  });
  return host!;
}

function click(element: Element) {
  act(() => {
    (element as HTMLElement).click();
  });
}

function mountRerenderableRail() {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  function Wrapper() {
    const [tick, setTick] = useState(0);
    const [hasContent, setHasContent] = useState(true);
    return (
      <>
        <button
          type="button"
          data-testid="rerender-rail"
          onClick={() => setTick((value) => value + 1)}
        >
          {tick}
        </button>
        <button
          type="button"
          data-testid="hide-rail-more"
          onClick={() => setHasContent(false)}
        >
          Hide
        </button>
        <SidebarRail
          entries={makeEntries(2)}
          settingsActive={false}
          home={{
            active: true,
            expanded: true,
            previewAvailable: false,
            triggerRef: null,
            onClick: () => {},
            onPointerEnter: () => {},
          }}
          overloadInRail={false}
          diskInRail={false}
          hasBaseMoreContent={hasContent}
          moreOpen={false}
          onMoreOpenChange={() => {}}
          settingsVisible
          onSettingsClick={() => {}}
        />
      </>
    );
  }
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <Wrapper />
      </I18nProvider>,
    );
  });
  return () =>
    act(() => {
      host!
        .querySelector<HTMLButtonElement>('[data-testid="rerender-rail"]')!
        .click();
    });
}

function stubRailHeight(value: number) {
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute('data-web-shell-rail-primary') ? value : 0;
    },
  });
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  host?.remove();
  host = undefined;
  delete (HTMLElement.prototype as { clientHeight?: unknown }).clientHeight;
});

describe('SidebarRail', () => {
  it('renders the Home entry with status badge and accessible suffix', () => {
    const onClick = vi.fn();
    mount({
      home: {
        statusLabel: 'Waiting for approval',
        active: true,
        expanded: false,
        previewAvailable: true,
        badge: <span data-testid="home-badge" />,
        triggerRef: null,
        onClick,
        onPointerEnter: () => {},
      },
    });
    const home = host!.querySelector('[data-web-shell-home-trigger]')!;
    expect(home.getAttribute('aria-label')).toBe('Home: Waiting for approval');
    expect(home.getAttribute('aria-current')).toBe('page');
    expect(home.getAttribute('aria-expanded')).toBe('false');
    expect(home.getAttribute('aria-haspopup')).toBe('dialog');
    expect(home.querySelector('[data-testid="home-badge"]')).not.toBeNull();
    click(home);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    'opens Settings directly without activating More (expanded: %s)',
    (expanded) => {
      const onSettingsClick = vi.fn();
      mount({
        expandedFooter: expanded ? {} : undefined,
        settingsVisible: true,
        settingsActive: true,
        hasBaseMoreContent: true,
        onSettingsClick,
      });
      const footer = host!.querySelector('[data-web-shell-rail-footer]')!;
      const gears = host!.querySelectorAll(
        '[data-web-shell-settings-shortcut]',
      );
      expect(gears).toHaveLength(1);
      const gear = gears[0]!;
      expect(gear.closest('[data-web-shell-navigation-rail]') !== null).toBe(
        !expanded,
      );
      expect(gear.getAttribute('aria-current')).toBe('page');
      click(gear);
      expect(onSettingsClick).toHaveBeenCalledTimes(1);
      const trigger = footer.querySelector(
        '[data-web-shell-rail-more-trigger]',
      )!;
      expect(trigger.hasAttribute('aria-current')).toBe(false);
      if (expanded) return;
      expect(
        trigger.querySelector('[data-testid="qwen-brand-mark"]'),
      ).toBeNull();
      expect(trigger.querySelectorAll('svg circle')).toHaveLength(3);
      expect(trigger.getAttribute('aria-label')).toBe('More');
    },
  );

  it.each([true, false])(
    'omits the Settings shortcut when Settings is hidden (expanded: %s)',
    (expanded) => {
      mount({
        expandedFooter: expanded ? {} : undefined,
        settingsVisible: false,
      });
      expect(
        host!.querySelectorAll('[data-web-shell-settings-shortcut]'),
      ).toHaveLength(0);
    },
  );

  it('shows disconnected status on the Settings gear when More is hidden', () => {
    mount({
      settingsVisible: true,
      hasBaseMoreContent: false,
      disconnected: true,
    });
    const gear = host!.querySelector('[data-web-shell-settings-shortcut]')!;
    expect(gear.getAttribute('aria-description')).toBe('Disconnected');
    const ring = gear.querySelector('[data-web-shell-status-ring]')!;
    expect(ring.getAttribute('data-level')).toBe('critical');
    expect(
      host!.querySelector('[data-web-shell-rail-more-trigger]'),
    ).toBeNull();
  });

  it('puts disconnected status on the gear for an expanded primary slot without More', () => {
    mount({
      expandedFooter: {
        primary: <span data-testid="primary-slot">Account</span>,
      },
      settingsVisible: true,
      hasBaseMoreContent: false,
      disconnected: true,
    });
    const gear = host!.querySelector('[data-web-shell-settings-shortcut]')!;
    expect(gear.getAttribute('aria-description')).toBe('Disconnected');
    expect(
      gear
        .querySelector('[data-web-shell-status-ring]')
        ?.getAttribute('data-level'),
    ).toBe('critical');
    expect(
      host!.querySelector('[data-web-shell-rail-more-trigger]'),
    ).toBeNull();
  });

  it('restores focus to Settings from More inside a ShadowRoot', () => {
    const shadowHost = document.createElement('div');
    document.body.append(shadowHost);
    const shadow = shadowHost.attachShadow({ mode: 'open' });
    const container = document.createElement('div');
    shadow.append(container);
    host = shadowHost;
    root = createRoot(container);
    function StatefulShadowRail() {
      const [hasMore, setHasMore] = useState(true);
      return (
        <>
          <button type="button" data-testid="other">
            Other
          </button>
          <button
            type="button"
            data-testid="hide-more"
            onClick={() => setHasMore(false)}
          >
            Hide
          </button>
          <SidebarRail
            entries={makeEntries(2)}
            settingsActive={false}
            home={{
              active: true,
              expanded: true,
              previewAvailable: false,
              triggerRef: null,
              onClick: () => {},
              onPointerEnter: () => {},
            }}
            overloadInRail={false}
            diskInRail={false}
            hasBaseMoreContent={hasMore}
            moreOpen={false}
            onMoreOpenChange={() => {}}
            settingsVisible
            onSettingsClick={() => {}}
          />
        </>
      );
    }
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <StatefulShadowRail />
        </I18nProvider>,
      );
    });
    const trigger = shadow.querySelector<HTMLButtonElement>(
      '[data-web-shell-rail-more-trigger]',
    )!;
    shadow.querySelector<HTMLButtonElement>('[data-testid="other"]')!.focus();
    trigger.focus();
    act(() => {
      shadow
        .querySelector<HTMLButtonElement>('[data-testid="hide-more"]')!
        .click();
    });
    expect(shadow.activeElement).toBe(
      shadow.querySelector('[data-web-shell-settings-shortcut]'),
    );
  });

  it('restores focus from a shadow control inside More content', () => {
    let shadowButton: HTMLButtonElement | null = null;
    const attachShadowHost = (node: HTMLDivElement | null) => {
      if (!node || node.shadowRoot) return;
      const shadow = node.attachShadow({ mode: 'open' });
      shadowButton = document.createElement('button');
      shadowButton.textContent = 'Inner';
      shadow.append(shadowButton);
    };
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    function StatefulShadowPanel() {
      const [hasContent, setHasContent] = useState(true);
      const [tick, setTick] = useState(0);
      return (
        <>
          <button
            type="button"
            data-testid="rerender-shadow-content"
            onClick={() => setTick((value) => value + 1)}
          >
            {tick}
          </button>
          <button
            type="button"
            data-testid="hide-shadow-content"
            onClick={() => setHasContent(false)}
          >
            Hide
          </button>
          <SidebarRail
            entries={makeEntries(2)}
            settingsActive={false}
            home={{
              active: true,
              expanded: true,
              previewAvailable: false,
              triggerRef: null,
              onClick: () => {},
              onPointerEnter: () => {},
            }}
            overloadInRail={false}
            diskInRail={false}
            hasBaseMoreContent={hasContent}
            moreOpen={true}
            onMoreOpenChange={() => {}}
            settingsVisible
            onSettingsClick={() => {}}
            moreContent={<div ref={attachShadowHost} />}
          />
        </>
      );
    }
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <StatefulShadowPanel />
        </I18nProvider>,
      );
    });
    expect(shadowButton).not.toBeNull();
    shadowButton!.focus();
    act(() => {
      host!
        .querySelector<HTMLButtonElement>(
          '[data-testid="rerender-shadow-content"]',
        )!
        .click();
    });
    act(() => {
      host!
        .querySelector<HTMLButtonElement>(
          '[data-testid="hide-shadow-content"]',
        )!
        .click();
    });
    expect(document.activeElement).toBe(
      host!.querySelector('[data-web-shell-settings-shortcut]'),
    );
  });

  it('does not restore focus after a pointerdown outside More across rerenders', () => {
    const rerender = mountRerenderableRail();
    const trigger = host!.querySelector<HTMLButtonElement>(
      '[data-web-shell-rail-more-trigger]',
    )!;
    trigger.focus();
    expect(document.activeElement).toBe(trigger);
    document.body.dispatchEvent(
      new Event('pointerdown', { bubbles: true, composed: true }),
    );
    rerender();
    click(host!.querySelector('[data-testid="hide-rail-more"]')!);
    expect(document.activeElement).toBe(document.body);
  });

  it('does not restore focus after the window loses focus across rerenders', () => {
    const rerender = mountRerenderableRail();
    const trigger = host!.querySelector<HTMLButtonElement>(
      '[data-web-shell-rail-more-trigger]',
    )!;
    trigger.focus();
    expect(document.activeElement).toBe(trigger);
    window.dispatchEvent(new Event('blur'));
    rerender();
    click(host!.querySelector('[data-testid="hide-rail-more"]')!);
    expect(document.activeElement).toBe(document.body);
  });

  it('keeps focus on a focusable open shadow host across rerenders', () => {
    let shadowHostNode: HTMLDivElement | null = null;
    const attachShadowHost = (node: HTMLDivElement | null) => {
      if (!node || node.shadowRoot) return;
      node.tabIndex = 0;
      node.attachShadow({ mode: 'open' });
      shadowHostNode = node;
    };
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    function StatefulShadowHost() {
      const [tick, setTick] = useState(0);
      return (
        <>
          <button
            type="button"
            data-testid="rerender-shadow-host"
            onClick={() => setTick((value) => value + 1)}
          >
            {tick}
          </button>
          <SidebarRail
            entries={makeEntries(2)}
            settingsActive={false}
            home={{
              active: true,
              expanded: true,
              previewAvailable: false,
              triggerRef: null,
              onClick: () => {},
              onPointerEnter: () => {},
            }}
            overloadInRail={false}
            diskInRail={false}
            hasBaseMoreContent
            moreOpen={true}
            onMoreOpenChange={() => {}}
            settingsVisible
            onSettingsClick={() => {}}
            moreContent={<div ref={attachShadowHost} />}
          />
        </>
      );
    }
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <StatefulShadowHost />
        </I18nProvider>,
      );
    });
    expect(shadowHostNode).not.toBeNull();
    shadowHostNode!.focus();
    expect(document.activeElement).toBe(shadowHostNode);
    act(() => {
      host!
        .querySelector<HTMLButtonElement>(
          '[data-testid="rerender-shadow-host"]',
        )!
        .click();
    });
    expect(document.activeElement).toBe(shadowHostNode);
  });

  it.each([true, false])(
    'does not create a More trigger for Settings alone (expanded: %s)',
    (expanded) => {
      mount({
        expandedFooter: expanded ? {} : undefined,
        settingsVisible: true,
        hasBaseMoreContent: false,
      });
      expect(
        host!.querySelectorAll('[data-web-shell-settings-shortcut]'),
      ).toHaveLength(1);
      expect(
        host!.querySelector('[data-web-shell-rail-more-trigger]'),
      ).toBeNull();
    },
  );

  it('moves overflowing entries into the More popover', () => {
    stubRailHeight(130);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    function StatefulRail() {
      const [moreOpen, setMoreOpen] = useState(false);
      return (
        <SidebarRail
          entries={makeEntries(6)}
          settingsActive={false}
          home={{
            active: true,
            expanded: true,
            previewAvailable: false,
            triggerRef: null,
            onClick: () => {},
            onPointerEnter: () => {},
          }}
          overloadInRail={false}
          diskInRail={false}
          hasBaseMoreContent
          moreOpen={moreOpen}
          onMoreOpenChange={setMoreOpen}
          settingsVisible={false}
          onSettingsClick={() => {}}
          moreContent={<div data-testid="more-content" />}
        />
      );
    }
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <StatefulRail />
        </I18nProvider>,
      );
    });
    const rail = host!.querySelector('[data-web-shell-navigation-rail]')!;
    const visible = rail.querySelectorAll(
      `.${styles.railPrimary} .${styles.primaryNav} button`,
    );
    expect(visible.length).toBe(1);
    const trigger = host!.querySelector('[data-web-shell-rail-more-trigger]')!;
    expect(trigger.getAttribute('data-has-overflow')).toBe('true');
    click(trigger);
    const overflow = document.body.querySelector(
      '[data-web-shell-rail-overflow-nav]',
    )!;
    expect(overflow.querySelectorAll('button').length).toBe(5);
    expect(
      document.body.querySelector('[data-testid="more-content"]'),
    ).not.toBeNull();
    expect(document.body.querySelector('[role="separator"]')).not.toBeNull();
  });

  it('keeps every entry visible when the rail is tall enough', () => {
    stubRailHeight(1000);
    mount({ entries: makeEntries(6), hasBaseMoreContent: true });
    const rail = host!.querySelector('[data-web-shell-navigation-rail]')!;
    expect(
      rail.querySelectorAll(
        `.${styles.railPrimary} .${styles.primaryNav} button`,
      ).length,
    ).toBe(6);
    expect(
      host!
        .querySelector('[data-web-shell-rail-more-trigger]')!
        .hasAttribute('data-has-overflow'),
    ).toBe(false);
  });

  it.each([
    { mode: 'touch', height: 212, row: 40, pill: 40, strips: 0, visible: 2 },
    { mode: 'Care', height: 338, row: 44, pill: 44, strips: 0, visible: 4 },
    {
      mode: 'Care with a warning',
      height: 286,
      row: 44,
      pill: 44,
      strips: 1,
      visible: 2,
    },
  ])(
    'fits the rendered controls in $mode mode',
    ({ height, row, pill, strips, visible }) => {
      stubRailHeight(height);
      const sizes = vi
        .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
        .mockImplementation(function (this: HTMLElement) {
          return this.hasAttribute('data-web-shell-rail-overflow-pill')
            ? pill
            : row;
        });
      try {
        const rail = mount({
          entries: makeEntries(6),
          healthStripCount: strips,
          healthStrips: <button className={styles.overloadStrip} />,
        });
        expect(
          rail.querySelectorAll(`.${styles.primaryNav} button`),
        ).toHaveLength(visible);
        expect(
          rail.querySelector('[data-web-shell-rail-overflow-pill]')
            ?.textContent,
        ).toBe(`+${6 - visible}`);
      } finally {
        sizes.mockRestore();
      }
    },
  );

  it('marks the More trigger active when a footer view inside More is active', () => {
    stubRailHeight(1000);
    mount({
      entries: makeEntries(2),
      hasBaseMoreContent: true,
      moreActive: true,
    });
    const trigger = host!.querySelector('[data-web-shell-rail-more-trigger]')!;
    expect(trigger.getAttribute('aria-current')).toBe('page');
  });

  it('reserves one 38px strip slot per rendered health strip', () => {
    stubRailHeight(354);
    // 6 entries fit with one strip (available 270 == total 270) but overflow
    // with two (available 232, minus 28 for the overflow control).
    mount({
      entries: makeEntries(6),
      healthStripCount: 1,
      healthStrips: <button data-testid="health-strip" />,
      hasBaseMoreContent: true,
    });
    expect(host!.querySelector('[data-testid="health-strip"]')).not.toBeNull();
    expect(
      host!.querySelectorAll(
        `.${styles.railPrimary} .${styles.primaryNav} button`,
      ).length,
    ).toBe(6);
    expect(
      host!
        .querySelector('[data-web-shell-rail-more-trigger]')!
        .hasAttribute('data-has-overflow'),
    ).toBe(false);

    act(() => root!.unmount());
    host!.remove();
    mount({
      entries: makeEntries(6),
      healthStripCount: 2,
      overloadInRail: false,
      diskInRail: false,
      healthStrips: <button data-testid="health-strip" />,
      hasBaseMoreContent: true,
    });
    expect(host!.querySelector('[data-testid="health-strip"]')).not.toBeNull();
    expect(
      host!.querySelectorAll(
        `.${styles.railPrimary} .${styles.primaryNav} button`,
      ).length,
    ).toBe(4);
    expect(
      host!.querySelector('[data-web-shell-rail-overflow-pill]')?.textContent,
    ).toBe('+2');
    expect(
      host!
        .querySelector('[data-web-shell-rail-more-trigger]')!
        .hasAttribute('data-has-overflow'),
    ).toBe(true);
  });

  it('shows a navigation hint on mouse pointerover but not in the mobile drawer', () => {
    mount();
    const button = host!
      .querySelector(`[data-testid="icon-1"]`)!
      .closest('button')!;
    act(() => {
      button.dispatchEvent(
        new PointerEvent('pointerover', {
          bubbles: true,
          pointerType: 'mouse',
        }),
      );
    });
    const tooltip = document.body.querySelector('[role="tooltip"]');
    expect(tooltip?.textContent).toBe('Nav 1');
    act(() => root!.unmount());
    host!.remove();
    mount({ mobileOpen: true });
    const mobileButton = host!
      .querySelector(`[data-testid="icon-1"]`)!
      .closest('button')!;
    act(() => {
      mobileButton.dispatchEvent(
        new PointerEvent('pointerover', {
          bubbles: true,
          pointerType: 'mouse',
        }),
      );
    });
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();
  });

  it('suppresses navigation hints on focus while the resource details popover is open', () => {
    mount({
      collapsedHeadroom: (
        <button
          type="button"
          data-web-shell-resource-trigger
          aria-expanded="false"
        />
      ),
    });
    const button = host!
      .querySelector(`[data-testid="icon-1"]`)!
      .closest('button')!;
    act(() => button.focus());
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toBe(
      'Nav 1',
    );
    act(() => root!.unmount());
    host!.remove();

    mount({
      collapsedHeadroom: (
        <button
          type="button"
          data-web-shell-resource-trigger
          aria-expanded="true"
        />
      ),
    });
    const openButton = host!
      .querySelector(`[data-testid="icon-1"]`)!
      .closest('button')!;
    act(() => openButton.focus());
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();
  });

  it('renders the collapse control in the fixed top rail slot', () => {
    mount({ collapseControl: <button data-testid="collapse" /> });
    expect(
      host!.querySelector(
        `[data-web-shell-rail-top-slot] [data-testid="collapse"]`,
      ),
    ).not.toBeNull();
    expect(
      host!.querySelector(
        `[data-web-shell-rail-footer] [data-testid="collapse"]`,
      ),
    ).toBeNull();
  });

  it('keeps Activity in the rail even with an expanded host footer', () => {
    mount({
      expandedFooter: {},
      hasBaseMoreContent: true,
      collapsedHeadroom: <div data-testid="rail-headroom" />,
    });
    expect(
      host!.querySelectorAll(
        '[data-web-shell-unified-footer] [data-web-shell-rail-footer] [data-web-shell-rail-more-trigger]',
      ),
    ).toHaveLength(1);
    expect(host!.querySelector('[data-testid="rail-headroom"]')).not.toBeNull();
    act(() => root!.unmount());
    host!.remove();
    mount({
      hasBaseMoreContent: true,
      collapsedHeadroom: <div data-testid="rail-headroom" />,
      railFooterSlot: <span data-testid="custom-rail-footer">EY</span>,
    });
    expect(host!.querySelector('[data-testid="rail-headroom"]')).not.toBeNull();
    expect(
      host!.querySelector(
        '[data-web-shell-rail-footer] [data-testid="custom-rail-footer"]',
      ),
    ).not.toBeNull();
  });
});

describe('SidebarPrimaryNav', () => {
  function mountNav(collapsed: boolean) {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const entries: SidebarNavEntry[] = [
      {
        key: 'plugins',
        label: 'Plugins',
        active: true,
        icon: <i />,
        iconOverlay: <b data-testid="overlay" />,
        trailingBadge: <em data-testid="badge" />,
        onClick: () => {},
      },
      {
        key: 'custom:x',
        label: 'Custom',
        active: true,
        customId: 'x',
        icon: <i />,
        onClick: () => {},
      },
    ];
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <SidebarPrimaryNav entries={entries} collapsed={collapsed}>
            <div data-testid="extra" />
          </SidebarPrimaryNav>
        </I18nProvider>,
      );
    });
  }

  it('shows labels and badges expanded, overlays collapsed', () => {
    mountNav(false);
    expect(host!.textContent).toContain('Plugins');
    expect(host!.querySelector('[data-testid="badge"]')).not.toBeNull();
    expect(host!.querySelector('[data-testid="overlay"]')).toBeNull();
    expect(host!.querySelector('[data-testid="extra"]')).not.toBeNull();
    // Built-in entries never claim aria-current; custom ones do.
    const buttons = host!.querySelectorAll('button');
    expect(buttons[0]!.hasAttribute('aria-current')).toBe(false);
    expect(buttons[1]!.getAttribute('aria-current')).toBe('page');
    act(() => root!.unmount());
    host!.remove();
    mountNav(true);
    expect(host!.textContent).not.toContain('Plugins');
    expect(host!.querySelector('[data-testid="overlay"]')).not.toBeNull();
    expect(host!.querySelector('[data-testid="badge"]')).toBeNull();
  });
});

describe('SidebarNavigationSheet', () => {
  const fullEntries: SidebarNavEntry[] = [
    ['sessions', 'Session Overview'],
    ['event-inbox', 'Event Inbox'],
    ['goals', 'Goals'],
    ['artifacts', 'Artifacts'],
    ['scheduledTasks', 'Scheduled Tasks'],
    ['prWatches', 'PR watches'],
    ['workflows', 'Workflows'],
    ['channels', 'Channels'],
    ['channel-events', 'Channel events'],
    ['live', 'Live'],
    ['plugins', 'Plugins'],
    ['agents', 'Agents'],
  ].map(([key, label]) => ({
    key,
    label,
    active: false,
    icon: <i />,
    onClick: () => {},
  }));

  function mountSheet(options: {
    promoteLive?: boolean;
    entries?: SidebarNavEntry[];
  }) {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <SidebarNavigationSheet
            entries={options.entries ?? fullEntries}
            promoteLive={options.promoteLive}
            settingsActive={false}
            home={{
              active: true,
              expanded: true,
              previewAvailable: false,
              triggerRef: null,
              onClick: () => {},
              onPointerEnter: () => {},
            }}
            overloadInRail={false}
            diskInRail={false}
            hasBaseMoreContent={false}
            moreOpen={true}
            onMoreOpenChange={() => {}}
            settingsVisible={false}
            onSettingsClick={() => {}}
          />
        </I18nProvider>,
      );
    });
    const nav = document.body.querySelector(
      '[data-web-shell-sidebar-more] nav',
    )!;
    const groups = Array.from(nav.children).filter((el) =>
      el.classList.contains(styles.navigationGroup),
    );
    return {
      labels: Array.from(nav.querySelectorAll('button')).map((b) =>
        b.getAttribute('aria-label'),
      ),
      groups: groups.map((g) =>
        Array.from(g.querySelectorAll('button')).map((b) =>
          b.getAttribute('aria-label'),
        ),
      ),
      rowCount: nav.querySelectorAll(`.${styles.navigationPair}`).length,
    };
  }

  it('promotes Live into the top work group before Event Inbox without adding rows when enabled', () => {
    const promoted = mountSheet({ promoteLive: true });
    expect(promoted.groups[0]).toEqual([
      'Home',
      'Session Overview',
      'Live',
      'Event Inbox',
      'Goals',
      'Artifacts',
    ]);
    expect(promoted.groups[2]).toEqual([
      'Channels',
      'Channel events',
      'Plugins',
      'Agents',
    ]);
    expect(promoted.labels.indexOf('Live')).toBeLessThan(
      promoted.labels.indexOf('Event Inbox'),
    );

    act(() => root!.unmount());
    host!.remove();

    const baseline = mountSheet({ promoteLive: false });
    expect(baseline.groups[0]).toEqual([
      'Home',
      'Session Overview',
      'Event Inbox',
      'Goals',
      'Artifacts',
    ]);
    expect(baseline.groups[2]).toEqual([
      'Channels',
      'Channel events',
      'Live',
      'Plugins',
      'Agents',
    ]);
    expect(promoted.rowCount).toBeLessThanOrEqual(baseline.rowCount);
  });

  it('keeps baseline grouping when promoteLive is true but no live entry exists', () => {
    const withoutLive = mountSheet({
      promoteLive: true,
      entries: fullEntries.filter((e) => e.key !== 'live'),
    });
    expect(withoutLive.groups[0]).toEqual([
      'Home',
      'Session Overview',
      'Event Inbox',
      'Goals',
      'Artifacts',
    ]);
  });

  it('shows the short Event Inbox label with its attention pill in the sheet', () => {
    const t = (key: string, vars?: Record<string, string | number>) => {
      const message = EVENT_INBOX_MESSAGES_EN[key];
      return typeof message === 'function' ? message(vars) : message!;
    };
    const entries = fullEntries.map((entry) =>
      entry.key === 'event-inbox'
        ? buildEventInboxNavEntry({
            t,
            active: false,
            attentionCount: 3,
            onClick: () => {},
          })
        : entry,
    );
    const { labels } = mountSheet({ entries });
    expect(labels).toContain('Event Inbox · 3 needing attention');
    const button = document.body.querySelector(
      '[data-web-shell-sidebar-more] nav button[aria-label="Event Inbox · 3 needing attention"]',
    )!;
    expect(button.textContent).toBe('Event Inbox3');
    expect(
      button.querySelector('[data-event-inbox-attention-badge]')?.textContent,
    ).toBe('3');
  });

  it('pairs Channels cleanly in the tools group when legacy channel-events is absent', () => {
    const withoutChannelEvents = fullEntries.filter(
      (e) => e.key !== 'channel-events',
    );
    const baseline = mountSheet({
      promoteLive: false,
      entries: withoutChannelEvents,
    });
    expect(baseline.groups[2]).toEqual([
      'Channels',
      'Live',
      'Plugins',
      'Agents',
    ]);
    const toolsGroup = document.body.querySelectorAll(
      `[data-web-shell-sidebar-more] nav .${styles.navigationGroup}`,
    )[2]!;
    expect(
      toolsGroup.querySelectorAll(`.${styles.navigationPair}`),
    ).toHaveLength(2);

    act(() => root!.unmount());
    host!.remove();

    const promoted = mountSheet({
      promoteLive: true,
      entries: withoutChannelEvents,
    });
    expect(promoted.groups[2]).toEqual(['Channels', 'Plugins', 'Agents']);
  });
});
