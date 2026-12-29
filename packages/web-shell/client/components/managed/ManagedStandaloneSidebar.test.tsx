// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ManagedStandaloneApp } from '../../ManagedStandaloneApp';
import { ManagedAgentWebShell } from '../../ManagedAgentWebShell';
import styles from '../sidebar/WebShellSidebar.module.css';

vi.mock('./WorkspaceBindingCreator', () => ({
  WorkspaceBindingCreator: () => <input data-draft />,
}));

const options = {
  productScope: 'sidebar-test',
  agentId: 'agent',
  enableWorkspaceBinding: true,
};
let host: HTMLDivElement;
let root: Root;
const queries: { archiveState: string; titleQuery?: string }[] = [];

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  queries.length = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/model-preferences/query'))
      return Response.json({
        models: [
          { modelId: 'managed-model', label: 'Managed Model' },
          { modelId: 'other-model', label: 'Other Model' },
        ],
        user: { modelId: 'managed-model' },
      });
    if (url.endsWith('/managed/boot'))
      return Response.json({ ...options, mode: 'managed', managedOnly: true });
    if (url.endsWith('/workspaces/query'))
      return Response.json({
        capabilities: { workspaceBinding: true },
        data: [{ workspaceId: 'project', displayName: 'My project' }],
      });
    const current = {
      sessionId: 'current',
      status: 'active',
      title: 'Current task',
      workspace: { workspaceId: 'project', cwdRelative: '.' },
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
      lastSequence: 0,
      capabilities: { rename: true },
    };
    if (url.endsWith('/sessions/get'))
      return Response.json({ ...current, title: 'Selected detail' });
    if (url.endsWith('/transcript/query'))
      return Response.json({
        items: [],
        events: [],
        coveredSequence: 0,
        hasMore: false,
      });
    if (url.endsWith('/sessions/search')) {
      const request = JSON.parse(String(init.body));
      queries.push({
        archiveState: request.archiveState,
        titleQuery: request.query,
      });
      const archived = request.archiveState === 'archived';
      const session = archived
        ? {
            ...current,
            sessionId: 'old',
            status: 'archived',
            title: 'Old task',
          }
        : current;
      const matches =
        !request.query || session.title.includes(request.query)
          ? [{ session, match: { field: 'title' } }]
          : [];
      return Response.json({ data: matches, truncated: false });
    }
    if (!url.endsWith('/sessions/query')) throw new Error(url);
    const request = JSON.parse(String(init.body));
    queries.push(request);
    const archived = request.archiveState === 'archived';
    const session = archived
      ? { ...current, sessionId: 'old', status: 'archived', title: 'Old task' }
      : current;
    return Response.json({
      data:
        request.titleQuery && !session.title.includes(request.titleQuery)
          ? []
          : [session],
      hasMore: false,
    });
  });
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function boot() {
  await act(async () =>
    root.render(<ManagedStandaloneApp>{() => null}</ManagedStandaloneApp>),
  );
}

async function typeInto(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it.each([1280, 390])(
  'opens searchable settings without replacing the draft at width %i',
  async (width) => {
    vi.stubGlobal('innerWidth', width);
    const requests = vi.spyOn(window, 'fetch');
    await boot();
    const draft = host.querySelector('[data-draft]');
    expect(draft).not.toBeNull();
    const opener = host.querySelector<HTMLButtonElement>(
      'button[aria-controls][aria-expanded="false"]',
    );
    if (width === 390) await act(async () => opener!.click());
    else
      await act(async () =>
        host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-sidebar-collapse]',
          )!
          .click(),
      );
    const button = host.querySelector<HTMLButtonElement>(
      'aside button[aria-label="Settings"]',
    )!;
    await act(async () => {
      button.click();
      await import('./ManagedStandaloneSettings');
    });
    if (width === 390)
      expect(opener!.getAttribute('aria-expanded')).toBe('false');
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    const input = dialog.querySelector<HTMLInputElement>('[role="searchbox"]')!;
    expect(dialog.querySelector('[data-web-shell-appearance]')).not.toBeNull();
    await act(async () =>
      dialog
        .querySelector<HTMLButtonElement>(
          '[data-appearance-row="mode"] button:nth-child(2)',
        )!
        .click(),
    );
    expect(
      host.querySelector<HTMLElement>('[data-web-shell-root]')?.style
        .colorScheme,
    ).toBe('light');
    expect(window.localStorage.getItem('qwen-code-web-shell-theme')).toBe(
      'light',
    );
    window.localStorage.removeItem('qwen-code-web-shell-theme');
    window.localStorage.removeItem('qwen-code-web-shell-theme-migrated');
    await typeInto(input, 'arrow keys');
    expect(dialog.querySelector('[data-web-shell-appearance]')).toBeNull();
    const history = dialog.querySelector<HTMLButtonElement>('[role="switch"]')!;
    await act(async () => history.click());
    expect(
      window.localStorage.getItem('qwen-code-web-shell-arrow-key-history'),
    ).toBe('false');
    window.localStorage.removeItem('qwen-code-web-shell-arrow-key-history');
    await typeInto(input, 'permission');
    expect(
      dialog.querySelector('[data-slot="field-group"]')?.childElementCount,
    ).toBe(0);
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(input.value).toBe('');
    expect(dialog.isConnected).toBe(true);
    await typeInto(input, 'reasoning effort');
    expect(
      dialog.querySelector('[aria-label="New session model"]'),
    ).not.toBeNull();
    await act(async () => dialog.querySelectorAll('nav button')[1]!.click());
    expect(input.value).toBe('');
    expect(
      dialog.querySelector('[aria-label="New session model"]'),
    ).not.toBeNull();
    expect(
      requests.mock.calls.every(([url]) => !String(url).includes('/daemon/')),
    ).toBe(true);
    await act(async () =>
      dialog
        .querySelector<HTMLButtonElement>('[data-slot="dialog-close"]')!
        .click(),
    );
    expect(host.querySelector('[data-draft]')).toBe(draft);
    requests.mockRestore();
  },
);
it('guards unsaved Managed defaults when closing Settings', async () => {
  await boot();
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>('[data-web-shell-sidebar-collapse]')!
      .click(),
  );
  const openSettings = async () => {
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>(
          'aside button[aria-label="Settings"]',
        )!
        .click();
      await import('./ManagedStandaloneSettings');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  const modelCategory = (dialog: HTMLElement) =>
    Array.from(dialog.querySelectorAll<HTMLButtonElement>('nav button')).find(
      (button) => button.textContent?.includes('Model'),
    )!;
  await openSettings();
  let dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
  const searchInput = dialog.querySelector<HTMLInputElement>('input')!;
  await typeInto(searchInput, 'model');
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(
    dialog.querySelector('[data-unsaved-indicator="managed-model-category"]'),
  ).toBeNull();
  const modelSelect = dialog.querySelector<HTMLButtonElement>(
    '[role="combobox"][aria-label="New session model"]',
  )!;
  await act(async () =>
    modelSelect.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    ),
  );
  const option = Array.from(
    document.querySelectorAll<HTMLElement>('[role="option"]'),
  ).find((element) => element.textContent === 'Other Model')!;
  expect(option).toBeDefined();
  await act(async () =>
    option.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    ),
  );
  expect(
    dialog.querySelector('[data-unsaved-indicator="managed-model-category"]'),
  ).not.toBeNull();
  await typeInto(searchInput, '');
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(searchInput.value).toBe('');
  expect(
    dialog.querySelector('[data-unsaved-indicator="managed-model-category"]'),
  ).not.toBeNull();
  expect(
    dialog
      .querySelector<HTMLElement>('[aria-label="New session model"]')
      ?.closest('.hidden'),
  ).not.toBeNull();
  await typeInto(searchInput, 'model');
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(
    dialog
      .querySelector<HTMLElement>('[aria-label="New session model"]')
      ?.closest('.hidden'),
  ).toBeNull();
  const uiCategory = Array.from(
    dialog.querySelectorAll<HTMLButtonElement>('nav button'),
  ).find(
    (button) =>
      button.textContent?.includes('Interface') ||
      button.textContent?.includes('UI'),
  )!;
  await act(async () => uiCategory.click());
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
    'Unsaved model default changes',
  );
  await act(async () =>
    Array.from(document.querySelectorAll('[role="alertdialog"] button'))
      .find((button) => button.textContent === 'Continue editing')!
      .click(),
  );
  expect(
    dialog.querySelector('[aria-label="New session model"]'),
  ).not.toBeNull();
  await act(async () =>
    dialog
      .querySelector<HTMLButtonElement>('[data-slot="dialog-close"]')!
      .click(),
  );
  const alert = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
  expect(alert.textContent).toContain('Unsaved model default changes');
  await act(async () =>
    Array.from(alert.querySelectorAll('button'))
      .find((button) => button.textContent === 'Continue editing')!
      .click(),
  );
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(
    dialog.querySelector('[aria-label="New session model"]')?.textContent,
  ).toContain('Other Model');
  await act(async () =>
    dialog
      .querySelector<HTMLButtonElement>('[data-slot="dialog-close"]')!
      .click(),
  );
  await act(async () =>
    Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[role="alertdialog"] button',
      ),
    )
      .find((button) => button.textContent === 'Discard changes')!
      .click(),
  );
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  await openSettings();
  dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
  await act(async () => modelCategory(dialog).click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(
    dialog.querySelector('[aria-label="New session model"]')?.textContent,
  ).toContain('Managed Model');
});
it('keeps the unsaved Managed draft mounted while switching language hides search results', async () => {
  const dialog = await openModelSettings();
  const searchInput =
    dialog.querySelector<HTMLInputElement>('[role="searchbox"]')!;
  await typeInto(searchInput, 'a');
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  await selectModelSetting(dialog, 'Other Model');
  expect(
    dialog.querySelector('[data-unsaved-indicator="managed-model-category"]'),
  ).not.toBeNull();
  const languageSelect = dialog.querySelector<HTMLButtonElement>(
    '[role="combobox"][aria-label="Language: UI"]',
  )!;
  await act(async () =>
    languageSelect.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    ),
  );
  const japanese = Array.from(
    document.querySelectorAll<HTMLElement>('[role="option"]'),
  ).find((option) => option.textContent?.includes('日本語'))!;
  await act(async () =>
    japanese.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    ),
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(
    dialog.querySelector('[data-unsaved-indicator="managed-model-category"]'),
  ).not.toBeNull();
  expect(
    Array.from(dialog.querySelectorAll('[role="combobox"]')).some((combobox) =>
      combobox.textContent?.includes('Other Model'),
    ),
  ).toBe(true);
});
it('clears the hidden Managed draft when discarding from another category', async () => {
  const dialog = await openModelSettings();
  await selectModelSetting(dialog, 'Other Model');
  expect(
    dialog.querySelector('[data-unsaved-indicator="managed-model-category"]'),
  ).not.toBeNull();
  const uiTab = Array.from(
    dialog.querySelectorAll<HTMLButtonElement>('nav button'),
  ).find((button) => button.textContent?.startsWith('UI'))!;
  await act(async () => uiTab.click());
  const alert = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
  await act(async () =>
    Array.from(alert.querySelectorAll('button'))
      .find((button) => button.textContent === 'Discard changes')!
      .click(),
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  const modelTab = Array.from(
    dialog.querySelectorAll<HTMLButtonElement>('nav button'),
  ).find((button) => button.textContent?.startsWith('Model'))!;
  await act(async () => modelTab.click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(
    dialog.querySelector('[role="combobox"][aria-label="New session model"]')
      ?.textContent,
  ).toContain('Managed Model');
  expect(
    dialog.querySelector('[data-unsaved-indicator="managed-model-category"]'),
  ).toBeNull();
});
async function openModelSettings() {
  await boot();
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>('[data-web-shell-sidebar-collapse]')!
      .click(),
  );
  await act(async () => {
    host
      .querySelector<HTMLButtonElement>('aside button[aria-label="Settings"]')!
      .click();
    await import('./ManagedStandaloneSettings');
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
  const modelTab = Array.from(
    dialog.querySelectorAll<HTMLButtonElement>('nav button'),
  ).find((button) => button.textContent?.includes('Model'))!;
  await act(async () => modelTab.click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  return dialog;
}
async function selectModelSetting(dialog: HTMLElement, label: string) {
  const modelSelect = dialog.querySelector<HTMLButtonElement>(
    '[role="combobox"][aria-label="New session model"]',
  )!;
  await act(async () =>
    modelSelect.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    ),
  );
  const option = Array.from(
    document.querySelectorAll<HTMLElement>('[role="option"]'),
  ).find((element) => element.textContent === label)!;
  await act(async () =>
    option.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    ),
  );
}
async function clickSaveAndWait(dialog: HTMLElement, started: Promise<void>) {
  await act(async () => {
    Array.from(dialog.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent === 'Save')!
      .click();
    await started;
  });
}
async function closeDialogAndDiscard(dialog: HTMLElement) {
  await act(async () =>
    dialog
      .querySelector<HTMLButtonElement>('[data-slot="dialog-close"]')!
      .click(),
  );
  const prompt = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
  await act(async () =>
    Array.from(prompt.querySelectorAll('button'))
      .find((button) => button.textContent === 'Discard changes')!
      .click(),
  );
}
it('prevents unload while a managed default draft is dirty', async () => {
  const dialog = await openModelSettings();
  await selectModelSetting(dialog, 'Other Model');
  const dirty = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(dirty);
  expect(dirty.defaultPrevented).toBe(true);
});
it('closes the discard prompt and applies the queued action when an in-flight save clears the draft', async () => {
  const originalFetch = globalThis.fetch;
  const update = Promise.withResolvers<Response>();
  const updateStarted = Promise.withResolvers<void>();
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    if (url.endsWith('/model-preferences/update')) {
      updateStarted.resolve();
      return update.promise;
    }
    return originalFetch(url, init);
  });
  const dialog = await openModelSettings();
  await selectModelSetting(dialog, 'Other Model');
  await clickSaveAndWait(dialog, updateStarted.promise);
  await act(async () =>
    dialog
      .querySelector<HTMLButtonElement>('[data-slot="dialog-close"]')!
      .click(),
  );
  expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
  await act(async () => {
    update.resolve(
      Response.json({
        models: [
          { modelId: 'managed-model', label: 'Managed Model' },
          { modelId: 'other-model', label: 'Other Model' },
        ],
        user: { modelId: 'other-model' },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(host.querySelector('[role="dialog"]')).toBeNull();
});
it.each([false, true])(
  'defers a discard during an in-flight save until the save settles (failure: %s)',
  async (fails) => {
    const originalFetch = globalThis.fetch;
    const update = Promise.withResolvers<Response>();
    const updateStarted = Promise.withResolvers<void>();
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      if (url.endsWith('/model-preferences/update')) {
        updateStarted.resolve();
        return update.promise;
      }
      return originalFetch(url, init);
    });
    const dialog = await openModelSettings();
    await selectModelSetting(dialog, 'Other Model');
    await clickSaveAndWait(dialog, updateStarted.promise);
    await closeDialogAndDiscard(dialog);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => {
      update.resolve(
        fails
          ? Response.json({}, { status: 500 })
          : Response.json({
              models: [
                { modelId: 'managed-model', label: 'Managed Model' },
                { modelId: 'other-model', label: 'Other Model' },
              ],
              user: { modelId: 'other-model' },
            }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  },
);
it('groups gateway sessions, keeps the draft mounted and queries archives only on demand', async () => {
  await boot();
  const aside = host.querySelector('aside')!;
  expect(
    aside.querySelector('[data-managed-workspace="project"]')?.textContent,
  ).toContain('My project');
  expect(
    aside.querySelector('[data-managed-session-id="current"]'),
  ).not.toBeNull();
  expect(queries.map((q) => q.archiveState)).toEqual(['unarchived']);
  const draft = host.querySelector('[data-draft]');
  expect(draft).not.toBeNull();
  const toggle = aside.querySelector<HTMLButtonElement>(
    '[data-web-shell-sidebar-collapse]',
  )!;
  await act(async () => toggle.click());
  expect(aside.classList.contains(styles.collapsed)).toBe(true);
  await act(async () => toggle.click());
  await act(async () =>
    Array.from(aside.querySelectorAll('button'))
      .find((button) => button.textContent === 'Archived')!
      .click(),
  );
  expect(queries.at(-1)?.archiveState).toBe('archived');
  expect(aside.querySelector('[data-managed-session-id="old"]')).not.toBeNull();
  expect(aside.querySelector('[data-managed-session-id="current"]')).toBeNull();
  await act(async () =>
    aside.querySelector<HTMLButtonElement>('[aria-label="Refresh"]')!.click(),
  );
  expect(queries.map((q) => q.archiveState)).toEqual([
    'unarchived',
    'archived',
    'archived',
  ]);
  vi.useFakeTimers();
  await act(async () =>
    aside
      .querySelector<HTMLButtonElement>('[aria-label="Search sessions"]')!
      .click(),
  );
  const dialog = host.querySelector('[data-web-shell-dialog]')!;
  const input = dialog.querySelector('input')!;
  await typeInto(input, 'Old');
  // Local archived match stays visible immediately during the 300ms debounce.
  expect(queries.at(-1)?.titleQuery).toBeUndefined();
  expect(
    dialog.querySelector('[data-managed-session-id="old"]'),
  ).not.toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });
  expect(queries.at(-1)).toMatchObject({
    archiveState: 'archived',
    titleQuery: 'Old',
  });
  expect(
    dialog.querySelector('[data-managed-session-id="old"]'),
  ).not.toBeNull();
  expect(host.querySelector('[data-draft]')).toBe(draft);
});

it('keeps both artifact library entries in sync across refresh and retry', async () => {
  const original = fetch;
  const url = location.href;
  let enabled: boolean | undefined;
  let workspaceQueries = 0;
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (!path.endsWith('/workspaces/query')) return original(path, init);
    workspaceQueries++;
    if (enabled === undefined) return new Response(null, { status: 503 });
    return Response.json({
      capabilities: {
        workspaceBinding: true,
        workspaceArtifactLibrary: enabled,
      },
      data: [{ workspaceId: 'project', displayName: 'My project' }],
    });
  });
  const check = (visible: boolean) => {
    for (const selector of [
      '[data-managed-primary-nav-item="artifacts"]',
      '[data-managed-workspace] [aria-label^="Artifact library:"]',
    ]) {
      expect(Boolean(host.querySelector(selector))).toBe(visible);
    }
  };
  try {
    await boot();
    await act(async () =>
      host
        .querySelector<HTMLElement>(
          'aside [data-managed-session-id="current"]',
        )!
        .click(),
    );
    check(false);
    for (enabled of [true, false, true]) {
      await act(async () =>
        host
          .querySelector<HTMLButtonElement>('aside [aria-label="Refresh"]')!
          .click(),
      );
      check(enabled);
    }
    expect(workspaceQueries).toBe(4);
  } finally {
    history.replaceState(null, '', url);
  }
});

it('opens a compact drawer, isolates the conversation and returns focus on Escape', async () => {
  vi.stubGlobal('innerWidth', 390);
  await boot();
  const trigger = host.querySelector<HTMLButtonElement>(
    'button[aria-controls][aria-expanded="false"]',
  )!;
  await act(async () => trigger.click());
  expect(
    host.querySelector(
      'aside[data-compact][data-action-sheet] [aria-haspopup="dialog"]',
    ),
  ).not.toBeNull();
  expect(
    host.querySelector('aside [data-managed-session-id]')?.textContent,
  ).toContain('Created');
  expect(trigger.parentElement?.inert).toBe(true);
  await act(async () => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
  expect(trigger.parentElement?.inert).toBe(false);
  expect(document.activeElement).toBe(trigger);
});

it('dismisses the drawer from a focused row menu trigger, except during IME composition', async () => {
  vi.stubGlobal('innerWidth', 390);
  await boot();
  const trigger = host.querySelector<HTMLButtonElement>(
    'button[aria-controls][aria-expanded="false"]',
  )!;
  await act(async () => trigger.click());
  const more = host.querySelector<HTMLButtonElement>(
    'aside [data-managed-session-id] button[aria-haspopup="dialog"]',
  )!;
  const escape = (init: KeyboardEventInit) =>
    act(async () => {
      more.focus();
      more.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
          ...init,
        }),
      );
    });
  await escape({ isComposing: true });
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  await escape({ keyCode: 229 });
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  await escape({});
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(trigger);
});

it('does not reopen a dismissed touch sheet after a desktop round trip', async () => {
  vi.stubGlobal('innerWidth', 390);
  await boot();
  const show = () =>
    act(async () => {
      host
        .querySelector<HTMLButtonElement>(
          'button[aria-controls][aria-expanded="false"]',
        )!
        .click();
    });
  const resize = (width: number) =>
    act(async () => {
      vi.stubGlobal('innerWidth', width);
      window.dispatchEvent(new Event('resize'));
    });
  const sheet = '[data-web-shell-session-action-sheet][data-state="open"]';
  await show();
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>(
        'aside [data-managed-session-id] button[aria-haspopup="dialog"]',
      )!
      .click(),
  );
  expect(host.querySelector(sheet)).not.toBeNull();
  await resize(1280);
  expect(host.querySelector(sheet)).toBeNull();
  await resize(390);
  await show();
  expect(
    host.querySelector(
      'aside [data-managed-session-id] button[aria-haspopup="dialog"]',
    ),
  ).not.toBeNull();
  expect(host.querySelector(sheet)).toBeNull();
});

it('closes the drawer and releases the conversation on session selection', async () => {
  vi.stubGlobal('innerWidth', 390);
  const url = location.href;
  try {
    await boot();
    const trigger = host.querySelector<HTMLButtonElement>(
      'button[aria-controls][aria-expanded="false"]',
    )!;
    await act(async () => trigger.click());
    expect(trigger.parentElement?.inert).toBe(true);
    const row = host.querySelector<HTMLElement>(
      'aside [data-managed-session-id="current"]',
    )!;
    await act(async () => row.click());
    expect(new URL(location.href).searchParams.get('managedSession')).toBe(
      'current',
    );
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.parentElement?.inert).toBe(false);
    expect(trigger.parentElement?.contains(document.activeElement)).toBe(true);
  } finally {
    history.replaceState(null, '', url);
  }
});

it('keeps the selected detail out of nonmatching gateway search results', async () => {
  const url = location.href;
  try {
    await boot();
    await act(async () =>
      host
        .querySelector<HTMLElement>(
          'aside [data-managed-session-id="current"]',
        )!
        .click(),
    );
    expect(
      host.querySelector('aside [data-managed-session-id="current"]')
        ?.textContent,
    ).toContain('Selected detail');
    await act(async () =>
      host
        .querySelector<HTMLButtonElement>(
          'aside [aria-label="Search sessions"]',
        )!
        .click(),
    );
    vi.useFakeTimers();
    const dialog = host.querySelector('[data-web-shell-dialog]')!;
    const input = dialog.querySelector('input')!;
    await typeInto(input, 'Unrelated');
    expect(dialog.querySelector('[data-managed-session-id]')).toBeNull();
    expect(dialog.textContent).toContain('Searching sessions…');
    expect(dialog.textContent).not.toContain('No sessions found');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(queries.at(-1)?.titleQuery).toBe('Unrelated');
    expect(dialog.textContent).toContain('No sessions found');
    expect(dialog.querySelector('[data-managed-session-id]')).toBeNull();
  } finally {
    history.replaceState(null, '', url);
  }
});

it('leaves a directly embedded shell on its original inline navigation', async () => {
  await act(async () =>
    root.render(
      <ManagedAgentWebShell {...options} baseUrl={window.location.origin} />,
    ),
  );
  expect(host.querySelector('nav')?.textContent).toContain('Current task');
  expect(host.querySelector('aside')).toBeNull();
  expect(host.querySelector('button[aria-label="Settings"]')).toBeNull();
  expect(host.querySelector('input[type="search"]')).not.toBeNull();
});

it('keeps font-size switching in the header instead of a persistent bottom card when expanded', async () => {
  window.localStorage.removeItem('qwen-code-web-shell-font-scale');
  try {
    await boot();
    const aside = host.querySelector('aside')!;
    expect(
      aside.querySelector('[data-web-shell-font-scale-switcher="full"]'),
    ).toBeNull();
    const headerSwitcher = aside.querySelector(
      `.${styles.topRowActions} [data-web-shell-font-scale-switcher="compact"] button`,
    ) as HTMLButtonElement | null;
    expect(headerSwitcher).not.toBeNull();
    expect(headerSwitcher?.textContent).toBe('Aa');

    await act(async () => headerSwitcher!.click());
    expect(window.localStorage.getItem('qwen-code-web-shell-font-scale')).toBe(
      'large',
    );

    const toggle = aside.querySelector<HTMLButtonElement>(
      '[data-web-shell-sidebar-collapse]',
    )!;
    await act(async () => toggle.click());
    expect(aside.classList.contains(styles.collapsed)).toBe(true);
    expect(
      aside.querySelector(
        `.${styles.topRowActions} [data-web-shell-font-scale-switcher="compact"]`,
      ),
    ).toBeNull();
    expect(
      aside.querySelector('[data-web-shell-font-scale-switcher="compact"]'),
    ).not.toBeNull();
  } finally {
    window.localStorage.removeItem('qwen-code-web-shell-font-scale');
  }
});

it('supports listbox keyboard navigation, highlights, workspace/id matching, and Enter selection', async () => {
  const url = location.href;
  const now = Date.now();
  const alpha = {
    sessionId: 'sess-alpha',
    status: 'active',
    title: 'Fix login redirect',
    workspace: { workspaceId: 'ws-auth', cwdRelative: '.' },
    createdAt: now - 10 * 60_000,
    updatedAt: now - 5 * 60_000,
    lastSequence: 0,
    capabilities: { rename: true },
  };
  const beta = {
    sessionId: 'sess-beta',
    status: 'active',
    title: 'Audit invoice totals',
    workspace: { workspaceId: 'ws-billing', cwdRelative: '.' },
    createdAt: now - 30 * 60_000,
    updatedAt: now - 15 * 60_000,
    lastSequence: 0,
    capabilities: { rename: true },
  };
  const remoteOnly = {
    sessionId: 'sess-remote',
    status: 'active',
    title: 'Historical migration note',
    workspace: { workspaceId: 'ws-billing', cwdRelative: '.' },
    createdAt: now - 90 * 60_000,
    updatedAt: now - 60 * 60_000,
    lastSequence: 0,
    capabilities: { rename: true },
  };
  vi.stubGlobal('fetch', async (fetchUrl: string, init: RequestInit) => {
    if (fetchUrl.endsWith('/managed/boot'))
      return Response.json({ ...options, mode: 'managed', managedOnly: true });
    if (fetchUrl.endsWith('/workspaces/query'))
      return Response.json({
        capabilities: { workspaceBinding: true },
        data: [
          { workspaceId: 'ws-auth', displayName: 'Auth Service' },
          { workspaceId: 'ws-billing', displayName: 'Billing App' },
        ],
      });
    if (fetchUrl.endsWith('/sessions/get')) {
      const { sessionId } = JSON.parse(String(init.body));
      const found =
        [alpha, beta, remoteOnly].find((s) => s.sessionId === sessionId) ??
        alpha;
      return Response.json(found);
    }
    if (fetchUrl.endsWith('/transcript/query'))
      return Response.json({
        items: [],
        events: [],
        coveredSequence: 0,
        hasMore: false,
      });
    if (fetchUrl.endsWith('/sessions/search')) {
      const request = JSON.parse(String(init.body));
      queries.push({
        archiveState: request.archiveState,
        titleQuery: request.query,
      });
      const q = String(request.query ?? '').toLowerCase();
      const hits = [alpha, beta, remoteOnly]
        .filter((s) => s.title.toLowerCase().includes(q))
        .map((session) => ({ session, match: { field: 'title' } }));
      return Response.json({ data: hits, truncated: false });
    }
    if (!fetchUrl.endsWith('/sessions/query')) throw new Error(fetchUrl);
    const request = JSON.parse(String(init.body));
    queries.push(request);
    if (!request.titleQuery) {
      return Response.json({ data: [alpha, beta], hasMore: false });
    }
    const q = String(request.titleQuery).toLowerCase();
    const hits = [alpha, beta, remoteOnly].filter((s) =>
      s.title.toLowerCase().includes(q),
    );
    return Response.json({ data: hits, hasMore: false });
  });

  try {
    await boot();
    const openSearch = async () => {
      await act(async () =>
        host
          .querySelector<HTMLButtonElement>(
            'aside [aria-label="Search sessions"]',
          )!
          .click(),
      );
    };
    await openSearch();
    const dialog = host.querySelector('[data-web-shell-dialog]')!;
    const input = dialog.querySelector('input')!;
    const listbox = dialog.querySelector('[role="listbox"]')!;
    expect(listbox).not.toBeNull();
    expect(input.getAttribute('aria-controls')).toBe(listbox.id);
    expect(dialog.textContent).toContain('Recent');
    expect(dialog.textContent).toContain('Navigate');
    expect(dialog.textContent).toContain('Open');
    expect(dialog.textContent).toContain('Auth Service');
    expect(dialog.textContent).toContain('Billing App');
    expect(dialog.textContent).toContain('5 min ago');

    const optionsBefore = Array.from(
      dialog.querySelectorAll<HTMLElement>('[role="option"]'),
    );
    expect(optionsBefore).toHaveLength(2);
    expect(optionsBefore[0]!.getAttribute('aria-selected')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(
      optionsBefore[0]!.id,
    );

    // ArrowDown moves highlight to second option; Enter selects and closes.
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(optionsBefore[1]!.getAttribute('aria-selected')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(
      optionsBefore[1]!.id,
    );
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(host.querySelector('[data-web-shell-dialog]')).toBeNull();
    expect(new URL(location.href).searchParams.get('managedSession')).toBe(
      'sess-beta',
    );

    // Reopen and verify workspace-name client matching + highlight survives server empty hit.
    vi.useFakeTimers();
    await openSearch();
    const dialog2 = host.querySelector('[data-web-shell-dialog]')!;
    const input2 = dialog2.querySelector('input')!;
    await typeInto(input2, 'Billing');
    expect(
      dialog2.querySelector('[data-managed-session-id="sess-beta"] mark')
        ?.textContent,
    ).toBe('Billing');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(queries.at(-1)?.titleQuery).toBe('Billing');
    expect(
      dialog2.querySelector('[data-managed-session-id="sess-beta"]'),
    ).not.toBeNull();
    expect(
      dialog2.querySelector('[data-managed-session-id="sess-alpha"]'),
    ).toBeNull();

    // Verify sessionId matching and server-only remote title matching.
    await typeInto(input2, 'sess-alpha');
    expect(
      dialog2.querySelector('[data-managed-session-id="sess-alpha"] mark')
        ?.textContent,
    ).toBe('sess-alpha');
    await typeInto(input2, 'Historical');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(
      dialog2.querySelector('[data-managed-session-id="sess-remote"] mark')
        ?.textContent,
    ).toBe('Historical');
  } finally {
    history.replaceState(null, '', url);
  }
});

it('debounces rapid keystrokes without flashing empty and supports error retry and archive switching inside the dialog', async () => {
  let failQuery = false;
  const activeSession = {
    sessionId: 'cur-1',
    status: 'active',
    title: 'Current sprint plan',
    workspace: { workspaceId: 'project', cwdRelative: '.' },
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    lastSequence: 0,
    capabilities: { rename: true },
  };
  const archivedSession = {
    sessionId: 'arc-1',
    status: 'archived',
    title: 'Archived release log',
    workspace: { workspaceId: 'project', cwdRelative: '.' },
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    lastSequence: 0,
    capabilities: { rename: true },
  };
  vi.stubGlobal('fetch', async (fetchUrl: string, init: RequestInit) => {
    if (fetchUrl.endsWith('/managed/boot'))
      return Response.json({ ...options, mode: 'managed', managedOnly: true });
    if (fetchUrl.endsWith('/workspaces/query'))
      return Response.json({
        capabilities: { workspaceBinding: true },
        data: [{ workspaceId: 'project', displayName: 'My project' }],
      });
    if (fetchUrl.endsWith('/sessions/search')) {
      const request = JSON.parse(String(init.body));
      queries.push({
        archiveState: request.archiveState,
        titleQuery: request.query,
      });
      if (failQuery) {
        return Response.json(
          { code: 'unavailable', message: 'Backend down', requestId: 'req-42' },
          { status: 503 },
        );
      }
      const pool =
        request.archiveState === 'archived'
          ? [archivedSession]
          : [activeSession];
      const q = String(request.query ?? '').toLowerCase();
      const hits = (
        q ? pool.filter((s) => s.title.toLowerCase().includes(q)) : pool
      ).map((session) => ({ session, match: { field: 'title' } }));
      return Response.json({ data: hits, truncated: false });
    }
    if (!fetchUrl.endsWith('/sessions/query')) throw new Error(fetchUrl);
    const request = JSON.parse(String(init.body));
    queries.push(request);
    if (failQuery) {
      return Response.json(
        { code: 'unavailable', message: 'Backend down', requestId: 'req-42' },
        { status: 503 },
      );
    }
    const pool =
      request.archiveState === 'archived' ? [archivedSession] : [activeSession];
    const q = request.titleQuery?.toLowerCase();
    return Response.json({
      data: q ? pool.filter((s) => s.title.toLowerCase().includes(q)) : pool,
      hasMore: false,
    });
  });

  await boot();
  expect(queries).toHaveLength(1);
  vi.useFakeTimers();
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>('aside [aria-label="Search sessions"]')!
      .click(),
  );
  const dialog = host.querySelector('[data-web-shell-dialog]')!;
  const input = dialog.querySelector('input')!;

  // Rapid typing coalesces into a single debounced fetch without flashing empty.
  await typeInto(input, 'C');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(100);
  });
  await typeInto(input, 'Cu');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(100);
  });
  await typeInto(input, 'Cur');
  expect(queries).toHaveLength(1);
  expect(
    dialog.querySelector('[data-managed-session-id="cur-1"]'),
  ).not.toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });
  expect(queries).toHaveLength(2);
  expect(queries.at(-1)?.titleQuery).toBe('Cur');

  // Clearing the query fires immediately (0ms).
  await typeInto(input, '');
  expect(queries).toHaveLength(3);
  expect(queries.at(-1)?.titleQuery).toBeUndefined();

  // Error shows inline alert + Retry button and suppresses "No sessions found".
  failQuery = true;
  await typeInto(input, 'Missing');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });
  expect(dialog.querySelector('[role="alert"]')?.textContent).toContain(
    'Some sessions could not be searched.',
  );
  expect(dialog.textContent).not.toContain('No sessions found');

  failQuery = false;
  const retryButton = Array.from(dialog.querySelectorAll('button')).find(
    (btn) => btn.textContent === 'Try again',
  )!;
  await act(async () => retryButton.click());
  expect(queries.at(-1)?.titleQuery).toBe('Missing');
  expect(dialog.querySelector('[role="alert"]')).toBeNull();
  expect(dialog.textContent).toContain('No sessions found');

  // Switching to Archived while a non-empty query is active queries archived sessions immediately (0ms).
  const archivedButton = Array.from(dialog.querySelectorAll('button')).find(
    (btn) => btn.textContent === 'Archived',
  )!;
  await act(async () => archivedButton.click());
  expect(queries.at(-1)).toMatchObject({
    archiveState: 'archived',
    titleQuery: 'Missing',
  });
  await typeInto(input, '');
  expect(queries.at(-1)?.archiveState).toBe('archived');
  expect(queries.at(-1)?.titleQuery).toBeUndefined();
  expect(
    dialog.querySelector('[data-managed-session-id="arc-1"]'),
  ).not.toBeNull();
});

it('hides the local service status entry on external gateways and opens ManagedLocalOpsCard inside Dialog when localOpsAvailable is true', async () => {
  await boot();
  expect(
    host.querySelector('aside [aria-label="Local service status"]'),
  ).toBeNull();

  let opsAuthHeader: string | null = null;
  let opsCalls = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/managed/boot')) {
      return Response.json({
        ...options,
        mode: 'managed',
        managedOnly: true,
        localOpsAvailable: true,
      });
    }
    if (url.endsWith('/managed/local/ops/status')) {
      opsCalls++;
      opsAuthHeader = new Headers(init?.headers).get('Authorization');
      return Response.json({
        schemaVersion: 1,
        generatedAt: '2026-12-18T00:00:00.000Z',
        overallStatus: 'ok',
        dataDirectory: '/private/managed-local',
        java: {
          status: 'up',
          ready: true,
          httpStatus: 200,
          pid: 4201,
          pidAlive: true,
          actuatorStatus: 'UP',
          components: { readinessState: 'UP' },
          checkedAt: '2026-12-18T00:00:00.000Z',
          latencyMs: 7,
        },
        harness: {
          status: 'ok',
          pid: 4202,
          pidAlive: true,
          instanceId: 'managed-local',
          state: 'ACCEPTING',
          pollStatus: 'ok',
          startedAt: '2026-12-18T00:00:00.000Z',
          lastPollAt: '2026-12-18T00:00:00.000Z',
          updatedAt: '2026-12-18T00:00:00.000Z',
          stale: false,
        },
        storage: {
          status: 'ok',
          dataDirectoryBytes: 2048,
          dataDirectoryBytesTruncated: false,
          databaseBytes: 1024,
          logsBytes: 512,
          diskFreeBytes: 4096,
          diskTotalBytes: 8192,
          diskUsedPercent: 50,
        },
        workers: {
          status: 'ok',
          total: 0,
          alive: 0,
          ready: 0,
          retiring: 0,
          retired: 0,
          stale: 0,
          truncated: false,
          itemsTruncated: false,
          items: [],
        },
        takeover: {
          startedAt: '2026-12-18T00:00:00.000Z',
          uptimeMs: 65_000,
          writerLeaseDurationMs: 60_000,
          leaseTakeoverRemainingMs: 0,
          leaseTakeoverActive: false,
          phase: 'steady',
          adoptableWorkers: 0,
        },
        logs: {
          sources: [
            {
              source: 'server',
              available: true,
              sizeBytes: 512,
              updatedAt: '2026-12-18T00:00:00.000Z',
            },
            {
              source: 'harness',
              available: true,
              sizeBytes: 256,
              updatedAt: '2026-12-18T00:00:00.000Z',
            },
          ],
        },
      });
    }
    if (url.endsWith('/workspaces/query')) {
      return Response.json({
        capabilities: { workspaceBinding: true },
        data: [{ workspaceId: 'project', displayName: 'My project' }],
      });
    }
    if (url.endsWith('/sessions/query')) {
      return Response.json({ data: [], hasMore: false });
    }
    throw new Error(url);
  });

  await act(async () =>
    root.render(
      <ManagedStandaloneApp daemonToken="local-ops-tok">
        {() => null}
      </ManagedStandaloneApp>,
    ),
  );

  const opsButton = host.querySelector<HTMLButtonElement>(
    'aside [aria-label="Local service status"]',
  );
  expect(opsButton).not.toBeNull();
  expect(opsCalls).toBe(0);

  await act(async () => opsButton!.click());
  expect(opsCalls).toBe(1);
  expect(opsAuthHeader).toBe('Bearer local-ops-tok');
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog).not.toBeNull();
  expect(dialog?.textContent).toContain('Local Managed runtime');
  expect(dialog?.textContent).toContain('Ready (UP)');
  expect(dialog?.textContent).toContain('Accepting work');
  // The primitive's own sm:max-w-sm wins over an unprefixed max-w-3xl, and the
  // override must keep the base side gutter so 640-800px is not edge-to-edge.
  expect(dialog?.className).toContain('sm:max-w-[min(48rem,calc(100%-2rem))]');

  // Close the dialog, collapse the sidebar, and verify the visible folded rail icon reopens it.
  const closeButton = Array.from(
    dialog?.querySelectorAll<HTMLButtonElement>('button') ?? [],
  ).find((btn) => btn.textContent?.trim() === 'Close');
  expect(closeButton).toBeDefined();
  await act(async () => closeButton!.click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  const collapseToggle = host.querySelector<HTMLButtonElement>(
    'aside [data-web-shell-sidebar-collapse]',
  )!;
  await act(async () => collapseToggle.click());
  const visibleFoldedButtons = Array.from(
    host.querySelectorAll<HTMLButtonElement>(
      'aside [aria-label="Local service status"]',
    ),
  ).filter((btn) => !btn.closest('.hidden'));
  expect(visibleFoldedButtons).toHaveLength(1);
  await act(async () => visibleFoldedButtons[0]!.click());
  expect(opsCalls).toBe(2);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
    'Ready (UP)',
  );
});

it('suppresses multi-tenant Service Status launcher when ManagedLocalOpsContext is active', async () => {
  const statusRequests: string[] = [];
  let nodeReads = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/v1/personal-workers/nodes')) {
      nodeReads++;
      if (nodeReads === 1) {
        return Response.json(
          {
            error: {
              code: 'worker_gateway_request_failed',
              message: 'Gateway down',
            },
          },
          { status: 502 },
        );
      }
      if (nodeReads === 2) return Response.json({ nodes: [] });
      return Response.json({
        nodes: [{ nodeId: 'pwn_ci', fleet: { enabled: true } }],
      });
    }
    if (url.endsWith('/managed/boot')) {
      return Response.json({
        ...options,
        mode: 'managed',
        managedOnly: true,
        localOpsAvailable: true,
      });
    }
    if (url.includes('/status/summary')) {
      statusRequests.push(url);
      return Response.json({});
    }
    if (url.endsWith('/workspaces/query')) {
      return Response.json({
        capabilities: { workspaceBinding: true },
        data: [{ workspaceId: 'project', displayName: 'My project' }],
      });
    }
    if (url.endsWith('/sessions/query')) {
      return Response.json({ data: [], hasMore: false });
    }
    throw new Error(url);
  });

  await act(async () =>
    root.render(
      <ManagedStandaloneApp daemonToken="local-ops-tok">
        {(provider) => <ManagedAgentWebShell managedAgentProvider={provider} />}
      </ManagedStandaloneApp>,
    ),
  );

  expect(statusRequests).toEqual([]);
  expect(
    host.querySelector('aside [aria-label="Local service status"]'),
  ).not.toBeNull();
  expect(host.querySelector('[data-managed-status-entry]')).toBeNull();
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>(
        'aside [aria-label="Local service status"]',
      )!
      .click(),
  );
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain('could not complete the request');
  const retry = Array.from(dialog!.querySelectorAll('button')).find(
    (button) => button.textContent === 'Refresh nodes',
  );
  await act(async () => retry!.click());
  expect(dialog?.textContent).not.toContain('GitHub Actions');
  await act(async () =>
    dialog!
      .querySelector<HTMLButtonElement>('[data-managed-local-ops-refresh]')!
      .click(),
  );
  expect(nodeReads).toBe(3);
  expect(dialog?.textContent).toContain('GitHub Actions');
  expect(dialog?.textContent).toContain('Drain runner');
  expect(dialog?.querySelector('[data-remote-compute-nodes]')).toBeNull();
  expect(
    dialog?.querySelector('[data-testid="worker-toggle-drain"]'),
  ).toBeNull();
});
