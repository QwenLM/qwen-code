// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, WEB_SHELL_LANGUAGES } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import { ManagedPermissionRulesDialog } from './ManagedPermissionRulesDialog';
import {
  getManagedPermissionRulesMessages,
  MANAGED_PERMISSION_RULES_MESSAGES_EN,
  MANAGED_PERMISSION_RULES_MESSAGES_ZH_TW,
  type ManagedPermissionRulesMessageKey,
} from './managed-permission-rules-messages';
import type { ManagedPermissionRules } from './managed-agent-provider';

if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}
if (!Element.prototype.setPointerCapture) {
  Element.prototype.setPointerCapture = () => {};
}
if (!Element.prototype.releasePointerCapture) {
  Element.prototype.releasePointerCapture = () => {};
}
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

let root: Root;
let container: HTMLDivElement;
let portal: HTMLDivElement;
let save: ReturnType<typeof vi.fn>;
const rules = { allow: ['Read'], ask: [], deny: [] };

async function render(
  revision = 0,
  current: ManagedPermissionRules = rules,
  disabled = false,
) {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portal}>
          <ManagedPermissionRulesDialog
            rules={current}
            revision={revision}
            disabled={disabled}
            busy={false}
            onSave={save}
          />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    ),
  );
}

async function click(label: string) {
  const button = [
    ...container.querySelectorAll('button'),
    ...portal.querySelectorAll('button'),
  ].find((item) => item.textContent === label)!;
  expect(button).toBeDefined();
  await act(async () => button.click());
}

async function switchMode(target: 'structured' | 'raw') {
  const btn = portal.querySelector<HTMLButtonElement>(
    `button[data-rules-mode="${target}"]`,
  )!;
  expect(btn).not.toBeNull();
  await act(async () => btn.click());
}

async function chooseBuilderTool(label: string) {
  const trigger = portal.querySelector<HTMLButtonElement>(
    '[data-builder-tool]',
  )!;
  expect(trigger).not.toBeNull();
  await act(async () => {
    trigger.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerType: 'mouse',
      }),
    );
    trigger.click();
  });
  const item = [
    ...portal.querySelectorAll<HTMLElement>('[role="option"]'),
  ].find((option) => option.textContent?.trim() === label);
  expect(item).toBeDefined();
  await act(async () => {
    item!.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerType: 'mouse',
      }),
    );
    item!.click();
  });
}

async function typeBuilderPattern(value: string) {
  const input = portal.querySelector<HTMLInputElement>(
    '[data-builder-pattern]',
  )!;
  expect(input).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return input;
}

async function fill(kind: number, value: string) {
  const input = portal.querySelectorAll('textarea')[kind]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function submit() {
  await act(async () => {
    portal
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  container = document.createElement('div');
  portal = document.createElement('div');
  document.body.append(container, portal);
  root = createRoot(container);
  save = vi.fn().mockResolvedValue(false);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  portal.remove();
});

it('builds, switches, removes, and saves rules in default Structured mode', async () => {
  await render(0, { allow: [], ask: [], deny: [] });
  await click('Permission rules');
  expect(portal.querySelector('[role="dialog"]')).not.toBeNull();
  expect(portal.querySelector('[data-permission-rules-empty]')).not.toBeNull();
  expect(
    portal.querySelector('[data-permission-rules-quota]')?.textContent,
  ).toContain('Total 0/64');

  // 1-click quick preset adds Allow Read.
  await act(async () => {
    portal
      .querySelector<HTMLButtonElement>('[data-quick-preset="allow:Read"]')!
      .click();
  });
  expect(
    portal.querySelector(
      '[data-permission-rule="Read"][data-permission-kind="allow"]',
    ),
  ).not.toBeNull();

  // Add Bash(git status*) using tool selector + Enter key in pattern input.
  await chooseBuilderTool('Bash');
  const bashInput = await typeBuilderPattern('git status*');
  await act(async () => {
    bashInput.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(save).not.toHaveBeenCalled();
  expect(
    portal.querySelector(
      '[data-permission-rule="Bash(git status*)"][data-permission-kind="allow"]',
    ),
  ).not.toBeNull();

  // Add Ask WebFetch(domain:example.com) using domain shorthand.
  await act(async () => {
    portal
      .querySelector<HTMLButtonElement>('[data-builder-action="ask"]')!
      .click();
  });
  await chooseBuilderTool('WebFetch');
  await typeBuilderPattern('example.com');
  await act(async () => {
    portal.querySelector<HTMLButtonElement>('[data-builder-add]')!.click();
  });
  expect(
    portal.querySelector(
      '[data-permission-rule="WebFetch(domain:example.com)"][data-permission-kind="ask"]',
    ),
  ).not.toBeNull();

  // Add Deny MCP tool with automatic mcp__ prefix.
  await act(async () => {
    portal
      .querySelector<HTMLButtonElement>('[data-builder-action="deny"]')!
      .click();
  });
  await chooseBuilderTool('MCP tool');
  await typeBuilderPattern('github__delete_repo');
  await act(async () => {
    portal.querySelector<HTMLButtonElement>('[data-builder-add]')!.click();
  });
  expect(
    portal.querySelector(
      '[data-permission-rule="mcp__github__delete_repo"][data-permission-kind="deny"]',
    ),
  ).not.toBeNull();

  // Inline 1-click switch: move Read from Allow -> Deny, then remove it.
  const readRow = portal.querySelector<HTMLElement>(
    '[data-permission-rule="Read"]',
  )!;
  await act(async () => {
    readRow
      .querySelector<HTMLButtonElement>('[data-rule-switch="deny"]')!
      .click();
  });
  expect(
    portal.querySelector(
      '[data-permission-rule="Read"][data-permission-kind="deny"]',
    ),
  ).not.toBeNull();
  await act(async () => {
    portal
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Remove rule Read"]',
      )!
      .click();
  });
  expect(portal.querySelector('[data-permission-rule="Read"]')).toBeNull();

  await submit();
  expect(save).toHaveBeenLastCalledWith({
    allow: ['Bash(git status*)'],
    ask: ['WebFetch(domain:example.com)'],
    deny: ['mcp__github__delete_repo'],
  });
});

it('validates invalid syntax, duplicates, cross-bucket moves, and bucket limits in Structured mode', async () => {
  const fullDeny = Array.from({ length: 32 }, (_, i) => `Bash(deny-${i + 1})`);
  await render(0, { allow: ['Read'], ask: [], deny: fullDeny });
  await click('Permission rules');

  // Duplicate in same bucket shows inline alert.
  await act(async () => {
    portal.querySelector<HTMLButtonElement>('[data-builder-add]')!.click();
  });
  expect(portal.querySelector('[role="alert"]')?.textContent).toContain(
    'already exists',
  );

  // Invalid custom path rule shows inline validation error.
  await chooseBuilderTool('Custom rule');
  await typeBuilderPattern('Read(./secrets/**)');
  await act(async () => {
    portal.querySelector<HTMLButtonElement>('[data-builder-add]')!.click();
  });
  expect(portal.querySelector('[role="alert"]')?.textContent).toContain(
    'Invalid rule syntax',
  );

  // Switching Read into an already-full Deny bucket (32/32) shows limit error.
  const readRow = portal.querySelector<HTMLElement>(
    '[data-permission-rule="Read"]',
  )!;
  await act(async () => {
    readRow
      .querySelector<HTMLButtonElement>('[data-rule-switch="deny"]')!
      .click();
  });
  expect(portal.querySelector('[role="alert"]')?.textContent).toContain(
    'limit',
  );
  expect(
    portal.querySelector(
      '[data-permission-rule="Read"][data-permission-kind="allow"]',
    ),
  ).not.toBeNull();

  // Adding Read under Ask moves it cleanly from Allow -> Ask.
  await act(async () => {
    portal
      .querySelector<HTMLButtonElement>('[data-builder-action="ask"]')!
      .click();
  });
  await chooseBuilderTool('Read');
  await act(async () => {
    portal.querySelector<HTMLButtonElement>('[data-builder-add]')!.click();
  });
  expect(
    portal.querySelector(
      '[data-permission-rule="Read"][data-permission-kind="ask"]',
    ),
  ).not.toBeNull();
  expect(
    portal.querySelector(
      '[data-permission-rule="Read"][data-permission-kind="allow"]',
    ),
  ).toBeNull();
});

it('round-trips cleanly between Structured and Raw text modes and blocks switching back on invalid raw lines', async () => {
  await render();
  await click('Permission rules');
  await switchMode('raw');
  await fill(0, ' Read \nBash(git status*)\n');
  await fill(1, 'WebFetch(domain:example.com)');
  await fill(2, 'Bash(rm *)');
  await switchMode('structured');

  expect(
    portal.querySelector(
      '[data-permission-rule="Bash(git status*)"][data-permission-kind="allow"]',
    ),
  ).not.toBeNull();
  expect(
    portal.querySelector(
      '[data-permission-rule="WebFetch(domain:example.com)"][data-permission-kind="ask"]',
    ),
  ).not.toBeNull();
  expect(
    portal.querySelector(
      '[data-permission-rule="Bash(rm *)"][data-permission-kind="deny"]',
    ),
  ).not.toBeNull();

  // Invalid raw lines block switching back so unparsed text is never dropped.
  await switchMode('raw');
  await fill(2, 'Read(./secrets/**)');
  await switchMode('structured');
  expect(
    portal
      .querySelector<HTMLButtonElement>('button[data-rules-mode="raw"]')
      ?.getAttribute('aria-pressed'),
  ).toBe('true');
  expect(portal.textContent).toContain('Fix invalid lines');
});

it('edits each list in Raw text mode inside the scoped portal and explicitly clears existing rules', async () => {
  await render();
  await click('Permission rules');
  expect(portal.querySelector('[role="dialog"]')).not.toBeNull();
  await switchMode('raw');
  await fill(0, ' Read \nBash(git status*)\n');
  await fill(1, 'WebFetch(domain:example.com)');
  await fill(2, 'Bash(rm *)');
  await submit();
  expect(save).toHaveBeenLastCalledWith({
    allow: ['Read', 'Bash(git status*)'],
    ask: ['WebFetch(domain:example.com)'],
    deny: ['Bash(rm *)'],
  });
  await click('Clear rules');
  await submit();
  expect(save).toHaveBeenLastCalledWith({ allow: [], ask: [], deny: [] });
});

it('rejects unsupported path rules and duplicate rules before saving', async () => {
  await render();
  await click('Permission rules');
  await switchMode('raw');
  for (const value of ['Read(./secrets/**)', 'Read\nRead']) {
    await fill(2, value);
    await submit();
    expect(portal.querySelector('[role="alert"]')?.textContent).toContain(
      'syntax',
    );
  }
  expect(save).not.toHaveBeenCalled();
});

it('accepts 35 and 64 short allow rules and rejects over-limit combinations before saving', async () => {
  const cliRules = (count: number, prefix = 'example-cli read') =>
    Array.from({ length: count }, (_, i) => `Bash(${prefix} ${i + 1})`);
  await render();
  await click('Permission rules');
  await switchMode('raw');
  for (const count of [35, 64]) {
    const expected = cliRules(count);
    await fill(0, expected.join('\n'));
    await fill(1, '');
    await fill(2, '');
    await submit();
    expect(save).toHaveBeenLastCalledWith({
      allow: expected,
      ask: [],
      deny: [],
    });
  }
  save.mockClear();
  const invalidCases: Array<[string, string, string]> = [
    [cliRules(65).join('\n'), '', ''],
    [cliRules(64).join('\n'), 'Write', ''],
    ['', cliRules(33, 'ask-cli').join('\n'), ''],
    ['', '', cliRules(33, 'deny-cli').join('\n')],
  ];
  for (const [allowText, askText, denyText] of invalidCases) {
    await fill(0, allowText);
    await fill(1, askText);
    await fill(2, denyText);
    await submit();
    expect(portal.querySelector('[role="alert"]')?.textContent).toContain(
      'syntax',
    );
  }
  expect(save).not.toHaveBeenCalled();
});

it('requires current rules after a concurrent revision and blocks a busy Session', async () => {
  await render();
  await click('Permission rules');
  await switchMode('raw');
  await fill(2, 'Bash(rm *)');
  await render(1);
  await submit();
  expect(save).not.toHaveBeenCalled();
  expect(portal.textContent).toContain('changed elsewhere');
  await click('Reload policies');
  await fill(2, 'Bash(rm *)');
  await render(1, rules, true);
  await submit();
  expect(save).not.toHaveBeenCalled();
});

it('closes via Cancel without saving and returns focus through the shared ref-aware trigger after saving', async () => {
  save.mockResolvedValue(true);
  await render();
  await click('Permission rules');
  await click('Cancel');
  expect(save).not.toHaveBeenCalled();
  expect(portal.querySelector('[role="dialog"]')).toBeNull();

  await click('Permission rules');
  await act(async () => {
    portal
      .querySelector<HTMLButtonElement>(
        '[data-quick-preset="deny:Bash(rm -rf *)"]',
      )!
      .click();
  });
  await submit();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(portal.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(container.querySelector('button'));
});

it('supports controlled open/onOpenChange without rendering an inline trigger and syncs draft on open', async () => {
  save.mockResolvedValue(true);
  const onOpenChange = vi.fn();
  const onCloseAutoFocus = vi.fn((event: Event) => event.preventDefault());
  const renderControlled = async (
    open: boolean,
    revision = 0,
    current: ManagedPermissionRules = rules,
  ) => {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedPermissionRulesDialog
              open={open}
              onOpenChange={onOpenChange}
              onCloseAutoFocus={onCloseAutoFocus}
              rules={current}
              revision={revision}
              disabled={false}
              busy={false}
              onSave={save}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      ),
    );
  };

  await renderControlled(false, 0, rules);
  expect(container.querySelector('button')).toBeNull();
  expect(portal.querySelector('[role="dialog"]')).toBeNull();

  const updated = { allow: ['Read', 'Write'], ask: [], deny: ['Bash(rm *)'] };
  await renderControlled(true, 2, updated);
  expect(container.querySelector('button')).toBeNull();
  expect(portal.querySelector('[role="dialog"]')).not.toBeNull();
  expect(
    portal.querySelector(
      '[data-permission-rule="Read"][data-permission-kind="allow"]',
    ),
  ).not.toBeNull();
  expect(
    portal.querySelector(
      '[data-permission-rule="Write"][data-permission-kind="allow"]',
    ),
  ).not.toBeNull();
  expect(
    portal.querySelector(
      '[data-permission-rule="Bash(rm *)"][data-permission-kind="deny"]',
    ),
  ).not.toBeNull();

  // Concurrent revision while open triggers conflict banner until reloaded.
  await renderControlled(true, 3, updated);
  await act(async () => {
    portal
      .querySelector<HTMLButtonElement>('[data-quick-preset="allow:Grep"]')!
      .click();
  });
  await submit();
  expect(save).not.toHaveBeenCalled();
  expect(portal.textContent).toContain('changed elsewhere');
  await click('Reload policies');

  // Clear and save closes via onOpenChange(false) and fires onCloseAutoFocus.
  await click('Clear rules');
  await submit();
  expect(save).toHaveBeenCalledWith({ allow: [], ask: [], deny: [] });
  expect(onOpenChange).toHaveBeenCalledWith(false);

  await renderControlled(false, 4, { allow: [], ask: [], deny: [] });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(portal.querySelector('[role="dialog"]')).toBeNull();
  expect(onCloseAutoFocus).toHaveBeenCalled();
});

describe('managed-permission-rules-messages i18n parity', () => {
  const keys = Object.keys(
    MANAGED_PERMISSION_RULES_MESSAGES_EN,
  ) as ManagedPermissionRulesMessageKey[];

  it.each(WEB_SHELL_LANGUAGES)(
    'translates every structured permission-rules string in %s',
    (language) => {
      const catalog = getManagedPermissionRulesMessages(language);
      for (const key of keys) {
        expect(catalog[key]).toBeTruthy();
        if (language !== 'en') {
          expect(catalog[key]).not.toBe(
            MANAGED_PERMISSION_RULES_MESSAGES_EN[key],
          );
        }
      }
    },
  );

  it('keeps Traditional Chinese strings free of Simplified-only glyphs', () => {
    for (const value of Object.values(
      MANAGED_PERMISSION_RULES_MESSAGES_ZH_TW,
    )) {
      expect(value).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
    }
  });
});
