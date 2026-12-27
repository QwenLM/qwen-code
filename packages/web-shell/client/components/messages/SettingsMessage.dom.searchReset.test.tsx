// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, useEffect, useState } from 'react';
import type { DaemonSettingDescriptor } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  cleanupMounted,
  clickUserTab,
  liveSetup,
  makeState,
  outputLanguageSetting,
  renderPanel,
} from '../../test/settingsMessageHarness';

// The Daemon category renders LocalControlSettingsCard, which reads the
// workspace connection from context; stub it so the category can be
// rendered without a DaemonWorkspaceProvider.
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => ({
      baseUrl: 'http://127.0.0.1:8080/',
      token: 'test-token',
    }),
  };
});

afterEach(() => {
  cleanupMounted();
});

describe('SettingsMessage search, modified filter, reset, scope clarity, and restart details', () => {
  function setSearchValue(container: HTMLElement, value: string) {
    const input = container.querySelector<HTMLInputElement>(
      'input[role="searchbox"]',
    );
    if (!input) throw new Error('searchbox not found');
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    return input;
  }

  // The reset control stays mounted while its request is in flight so a
  // rejected write can roll the draft back, so busy is observed as disabled.
  function resetBusy(container: HTMLElement, key: string): boolean | undefined {
    return container.querySelector<HTMLButtonElement>(
      `[data-reset-setting="${key}"]`,
    )?.disabled;
  }

  it('searches Managed defaults independently of Daemon model management', async () => {
    const { createJavaManagedAgentProvider } = await import(
      '../managed/java-managed-agent-provider'
    );
    const setValue = vi.fn();
    const fetch = vi.fn(async () =>
      Response.json({ models: [{ modelId: 'a', label: 'Alpha' }] }),
    );
    const managedProvider = createJavaManagedAgentProvider({
      baseUrl: 'https://managed.example',
      fetch,
    });
    const container = renderPanel(makeState([], setValue), {
      managedProvider,
      initialCategory: 'UI',
    });
    expect(fetch).not.toHaveBeenCalled();
    await act(async () => {
      setSearchValue(container, 'new session model');
    });
    expect(container.textContent).toContain('Managed Agents');
    expect(fetch).toHaveBeenCalledWith(
      'https://managed.example/api/agent/web-shell/v1/model-preferences/query',
      expect.objectContaining({ body: '{}' }),
    );
    expect(
      container.querySelector('[aria-label="New session model"]'),
    ).not.toBeNull();
    await act(async () => {
      setSearchValue(container, 'serve.newSessionEffort');
    });
    expect(container.textContent).toContain('Managed Agents');
    expect(
      container.querySelector('[aria-label="New session model"]'),
    ).not.toBeNull();
    expect(setValue).not.toHaveBeenCalled();
  });

  function multiCategorySettings(): DaemonSettingDescriptor[] {
    return [
      {
        key: 'general.cleanupPeriodDays',
        type: 'number',
        label: 'Session Cleanup Period',
        description: 'Days to retain old conversation logs.',
        category: 'General',
        requiresRestart: false,
        default: 30,
        values: { effective: 14, workspace: 14 },
      },
      {
        key: 'serve.maxSessions',
        type: 'number',
        label: 'Max Live Sessions',
        description: 'Maximum concurrent daemon sessions.',
        category: 'Daemon',
        requiresRestart: true,
        default: 8,
        values: { effective: 12, user: 12 },
      },
      {
        key: 'tools.modeChoice',
        type: 'enum',
        label: 'Execution Policy',
        description: 'Controls how tool runs behave.',
        category: 'Tools',
        requiresRestart: false,
        default: 'balanced',
        options: [
          { value: 'balanced', label: 'Balanced Mode' },
          { value: 'strict-audit', label: 'Strict Audit' },
        ],
        values: { effective: 'balanced' },
      },
      {
        key: 'fastModel',
        type: 'string',
        label: 'Fast Model',
        description: 'Quick model for suggestions.',
        category: 'Model',
        requiresRestart: false,
        default: '',
        values: { effective: 'qwen-flash', workspace: 'qwen-flash' },
      },
    ];
  }

  // A workspace-writable Daemon row whose override lives only in User. The
  // user-only serve.maxSessions row is hidden on the Workspace tab, so this
  // sibling keeps the cross-scope provenance badge observable there.
  function daemonInheritedSetting(): DaemonSettingDescriptor {
    return {
      key: 'policy.permissionStrategy',
      type: 'enum',
      label: 'Permission Mediation Policy',
      category: 'Daemon',
      requiresRestart: false,
      default: 'first-responder',
      options: [
        { value: 'first-responder', label: 'First Responder' },
        { value: 'designated', label: 'Designated Originator' },
      ],
      values: { effective: 'designated', user: 'designated' },
    };
  }

  it('searches across categories by label, description, key, enum option, and browser-local setting, supports clear and Escape', () => {
    const container = renderPanel(makeState(multiCategorySettings(), vi.fn()));

    // Match by raw schema key across categories. serve.maxSessions is user-only,
    // so the probe runs on the User tab where every fixture row is visible and
    // the negative assertions below stay meaningful.
    clickUserTab(container);
    setSearchValue(container, 'maxSessions');
    expect(container.textContent).toContain('1 matching setting');
    expect(container.textContent).toContain('Max Live Sessions');
    expect(container.textContent).toContain('Daemon');
    expect(container.textContent).not.toContain('Session Cleanup Period');

    // Match by description text.
    setSearchValue(container, 'conversation logs');
    expect(container.textContent).toContain('Session Cleanup Period');
    expect(container.textContent).not.toContain('Max Live Sessions');

    // Match by enum option label.
    setSearchValue(container, 'Strict Audit');
    expect(container.textContent).toContain('Execution Policy');
    expect(container.textContent).toContain('Tools');

    // Match by browser-local setting (Chat width).
    setSearchValue(container, 'chatWidth');
    expect(container.textContent).toContain('Chat width');
    expect(container.textContent).toContain('This browser');

    // Match by browser-local font-size setting (English & Chinese search terms).
    setSearchValue(container, 'font size');
    expect(container.textContent).toContain('Font size');
    expect(
      container.querySelector('[data-web-shell-font-scale-preview]'),
    ).not.toBeNull();
    setSearchValue(container, '字号');
    expect(container.textContent).toContain('Font size');

    // Match by theme option label when ui.theme is present.
    const themeContainer = renderPanel(
      makeState(
        [
          ...multiCategorySettings(),
          {
            key: 'ui.theme',
            type: 'string',
            label: 'Theme',
            category: 'UI',
            requiresRestart: false,
            default: 'Qwen Dark',
            values: { effective: 'Qwen Dark' },
          },
        ],
        vi.fn(),
      ),
    );
    setSearchValue(themeContainer, 'light');
    expect(themeContainer.textContent).toContain('Theme');

    // Match empty result -> shows empty state and Clear filters button.
    const input = setSearchValue(container, 'no-such-setting-xyz');
    expect(container.textContent).toContain(
      'No settings match your current search or filter.',
    );
    const clearFiltersButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('Clear filters'));
    expect(clearFiltersButton).toBeTruthy();
    act(() => clearFiltersButton!.click());
    expect(input.value).toBe('');
    expect(container.textContent).toContain('Session Cleanup Period');

    // Pressing Escape inside search clears query without bubbling to window.
    const escapedBubbled = vi.fn();
    window.addEventListener('keydown', escapedBubbled);
    const activeInput = setSearchValue(container, 'maxSessions');
    const escapeEvent = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      activeInput.dispatchEvent(escapeEvent);
    });
    window.removeEventListener('keydown', escapedBubbled);
    expect(activeInput.value).toBe('');
    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(escapedBubbled).not.toHaveBeenCalled();

    // Clear search button clears query.
    setSearchValue(container, 'maxSessions');
    const clearSearch = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Clear search"]',
    );
    expect(clearSearch).toBeTruthy();
    act(() => clearSearch!.click());
    expect(
      container.querySelector<HTMLInputElement>('input[role="searchbox"]')
        ?.value,
    ).toBe('');
  });

  it('never exposes presentation-excluded items through search or modified-only filter', () => {
    const container = renderPanel(makeState(multiCategorySettings(), vi.fn()), {
      presentation: { excludeItems: ['setting:fast-model'] },
    });

    // Only general.cleanupPeriodDays has a workspace override after fastModel is excluded.
    const filterButton = container.querySelector<HTMLButtonElement>(
      '[data-filter-modified-only]',
    );
    expect(filterButton?.textContent).toContain('1');

    setSearchValue(container, 'fastModel');
    expect(container.textContent).toContain(
      'No settings match your current search or filter.',
    );
    expect(container.textContent).not.toContain('Fast Model');

    act(() => {
      setSearchValue(container, '');
      filterButton?.click();
    });
    expect(container.textContent).toContain('Session Cleanup Period');
    expect(container.textContent).not.toContain('Fast Model');
  });

  it('filters to modified-only settings per active scope and clears filters on nav click', () => {
    const container = renderPanel(makeState(multiCategorySettings(), vi.fn()));

    const filterButton = container.querySelector<HTMLButtonElement>(
      '[data-filter-modified-only]',
    );
    expect(filterButton?.getAttribute('aria-pressed')).toBe('false');
    expect(filterButton?.textContent).toContain('2');

    act(() => filterButton?.click());
    expect(filterButton?.getAttribute('aria-pressed')).toBe('true');
    expect(container.textContent).toContain('2 matching settings');
    expect(container.textContent).toContain('Session Cleanup Period');
    expect(container.textContent).toContain('Fast Model');
    expect(container.textContent).not.toContain('Max Live Sessions');

    // Switching to User tab keeps modified-only active and switches to User overrides.
    clickUserTab(container);
    expect(filterButton?.textContent).toContain('1');
    expect(container.textContent).toContain('1 matching setting');
    expect(container.textContent).toContain('Max Live Sessions');
    expect(container.textContent).not.toContain('Session Cleanup Period');

    // Clicking a nav category clears the filter and opens that category.
    const toolsNav = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((b) => b.textContent?.includes('Tools'));
    act(() => toolsNav?.click());
    expect(filterButton?.getAttribute('aria-pressed')).toBe('false');
    expect(container.textContent).toContain('Execution Policy');
  });

  it('resets a single overridden setting, reloads, updates restart details, and hides reset on read-only or non-overridden rows', async () => {
    const unsetValue = vi.fn(async () => ({
      key: 'serve.maxSessions',
      scope: 'user' as const,
      unset: true,
      requiresRestart: true,
    }));
    const readOnlyOutputLang: DaemonSettingDescriptor = {
      ...outputLanguageSetting('English'),
      values: { effective: 'English', user: 'English' },
    };
    const state = makeState(
      [
        ...multiCategorySettings(),
        readOnlyOutputLang,
        daemonInheritedSetting(),
      ],
      vi.fn(),
      undefined,
      unsetValue,
    );
    const container = renderPanel(state);

    // Row title lives in its own element so exact-text locators stay clean even
    // when badges render beside it.
    const cleanupTitle = Array.from(
      container.querySelectorAll<HTMLSpanElement>('section span'),
    ).find((span) => span.textContent === 'Session Cleanup Period');
    expect(cleanupTitle).not.toBeUndefined();

    // Workspace tab: cleanupPeriodDays is overridden -> shows Reset + Default hint;
    // tools.modeChoice uses default -> shows Default badge and NO Reset button.
    expect(
      container.querySelector(
        '[data-reset-setting="general.cleanupPeriodDays"]',
      ),
    ).not.toBeNull();
    expect(container.textContent).toContain('Default: 30');

    const toolsNav = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((b) => b.textContent?.includes('Tools'));
    act(() => toolsNav?.click());
    expect(
      container.querySelector('[data-reset-setting="tools.modeChoice"]'),
    ).toBeNull();
    expect(container.textContent).toContain('Default');

    // Workspace tab: the user-only serve.maxSessions row is hidden, while the
    // workspace-writable Daemon row overridden only in User shows Inherited from User.
    const daemonNavWs = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((b) => b.textContent?.includes('Daemon'));
    act(() => daemonNavWs?.click());
    expect(container.textContent).toContain('Inherited from User');

    // Switch to User tab: outputLanguage is read-only -> never renders Reset.
    clickUserTab(container);
    const generalNav = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((b) => b.textContent?.includes('General'));
    act(() => generalNav?.click());
    expect(
      container.querySelector('[data-reset-setting="general.outputLanguage"]'),
    ).toBeNull();
    // cleanupPeriodDays is overridden only in workspace -> User tab shows Overridden in Workspace.
    expect(container.textContent).toContain('Overridden in Workspace');

    // Switch to Daemon tab -> serve.maxSessions has a User override and requiresRestart.
    const daemonNav = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((b) => b.textContent?.includes('Daemon'));
    act(() => daemonNav?.click());
    expect(container.textContent).toContain('Restart required');
    expect(container.textContent).not.toContain(
      'This change requires a restart to take effect.',
    );

    const resetBtn = container.querySelector<HTMLButtonElement>(
      '[data-reset-setting="serve.maxSessions"]',
    );
    expect(resetBtn).not.toBeNull();
    await act(async () => {
      resetBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(unsetValue).toHaveBeenCalledWith('user', 'serve.maxSessions');
    expect(state.reload).toHaveBeenCalledOnce();
    expect(container.textContent).toContain(
      'This change requires a restart to take effect.',
    );
    expect(container.textContent).toContain('Pending: Max Live Sessions');
  });

  it('degrades gracefully when an older daemon returns 404 or 405 on unset, and surfaces non-404 errors', async () => {
    for (const status of [404, 405]) {
      const unsupportedError = Object.assign(new Error(`HTTP ${status}`), {
        status,
      });
      const unsetUnsupported = vi.fn(async () => {
        throw unsupportedError;
      });
      const container = renderPanel(
        makeState(
          multiCategorySettings(),
          vi.fn(),
          undefined,
          unsetUnsupported,
        ),
      );

      const resetBtn = container.querySelector<HTMLButtonElement>(
        '[data-reset-setting="general.cleanupPeriodDays"]',
      );
      await act(async () => {
        resetBtn!.click();
        await Promise.resolve();
      });

      expect(container.textContent).toContain(
        'Resetting overrides requires a newer daemon.',
      );
      expect(
        container.querySelector(
          '[data-reset-setting="general.cleanupPeriodDays"]',
        ),
      ).toBeNull();
    }

    // Ordinary failure displays error message and keeps reset available to retry.
    const unsetFailed = vi.fn(async () => {
      throw new Error('Workspace is not trusted.');
    });
    const failContainer = renderPanel(
      makeState(multiCategorySettings(), vi.fn(), undefined, unsetFailed),
    );
    const failResetBtn = failContainer.querySelector<HTMLButtonElement>(
      '[data-reset-setting="general.cleanupPeriodDays"]',
    );
    await act(async () => {
      failResetBtn!.click();
      await Promise.resolve();
    });
    expect(failContainer.textContent).toContain('Workspace is not trusted.');
    expect(
      failContainer.querySelector(
        '[data-reset-setting="general.cleanupPeriodDays"]',
      ),
    ).not.toBeNull();
  });

  it('shows all scope distinctions, target file hints, and updates non-embedded subtitle dynamically', () => {
    const container = renderPanel(
      makeState(multiCategorySettings(), vi.fn(), liveSetup(true)),
      { embedded: false },
    );

    // Non-embedded header subtitle starts on Workspace and shows workspace target file hint.
    const subtitle = () =>
      container.querySelector('h2')?.nextElementSibling?.textContent;
    expect(subtitle()).toBe('Workspace');
    expect(container.textContent).toContain(
      'Saved to this workspace (.qwen/settings.json).',
    );

    // Switching to User tab updates non-embedded subtitle and target file hint.
    clickUserTab(container);
    expect(subtitle()).toBe('User');
    expect(container.textContent).toContain(
      'Saved globally for all workspaces (~/.qwen/settings.json).',
    );

    // UI category shows browser-local badge on Chat width inside the content pane.
    const uiNav = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find(
      (b) =>
        b.textContent?.includes('Interface') || b.textContent?.includes('UI'),
    );
    act(() => uiNav?.click());
    expect(container.querySelector('section')?.textContent).toContain(
      'This browser',
    );

    // Experimental category shows Daemon badge on Live Voice card inside the content pane
    // (scoped to <section> so the sidebar's Daemon category button cannot satisfy it).
    const expNav = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((b) => b.textContent?.includes('Experimental'));
    act(() => expNav?.click());
    expect(container.querySelector('section')?.textContent).toContain('Daemon');
  });

  it('lists every pending restart setting by name in the top banner and keeps it visible across categories', async () => {
    const setValue = vi.fn(
      async (scope: 'workspace' | 'user', key: string, value: unknown) => ({
        key,
        scope,
        value,
        requiresRestart: true,
      }),
    );
    const settings: DaemonSettingDescriptor[] = [
      {
        key: 'general.alphaFlag',
        type: 'boolean',
        label: 'Alpha Restart Flag',
        category: 'General',
        requiresRestart: true,
        default: false,
        values: { effective: false },
      },
      {
        key: 'general.betaFlag',
        type: 'boolean',
        label: 'Beta Restart Flag',
        category: 'General',
        requiresRestart: true,
        default: false,
        values: { effective: false },
      },
    ];
    const container = renderPanel(makeState(settings, setValue), {
      archivedSessions: <div data-testid="archive-slot">archived</div>,
    });

    const switches = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="switch"]'),
    );
    expect(switches).toHaveLength(2);

    await act(async () => {
      switches[0]!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      switches[1]!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain(
      'Pending: Alpha Restart Flag, Beta Restart Flag',
    );

    // Switching to Archived keeps the detailed pending restart notice visible.
    const archivedNav = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((b) => b.textContent?.includes('Archived'));
    act(() => archivedNav?.click());
    expect(container.textContent).toContain(
      'This change requires a restart to take effect.',
    );
    expect(container.textContent).toContain(
      'Pending: Alpha Restart Flag, Beta Restart Flag',
    );
  });

  it('counts, filters, and offers Reset for falsy (false and 0) scope overrides', () => {
    const unsetValue = vi.fn(async () => ({
      key: 'general.cleanupPeriodDays',
      scope: 'workspace' as const,
      unset: true,
      requiresRestart: false,
    }));
    const falsySettings: DaemonSettingDescriptor[] = [
      {
        key: 'general.showSessionRecap',
        type: 'boolean',
        label: 'Show Session Recap',
        category: 'General',
        requiresRestart: false,
        default: true,
        values: { effective: false, workspace: false },
      },
      {
        key: 'general.cleanupPeriodDays',
        type: 'number',
        label: 'Session Cleanup Period',
        category: 'General',
        requiresRestart: false,
        default: 30,
        values: { effective: 0, workspace: 0 },
      },
      {
        key: 'tools.modeChoice',
        type: 'enum',
        label: 'Execution Policy',
        category: 'Tools',
        requiresRestart: false,
        default: 'balanced',
        values: { effective: 'balanced' },
      },
    ];
    const container = renderPanel(
      makeState(falsySettings, vi.fn(), undefined, unsetValue),
    );

    const filterButton = container.querySelector<HTMLButtonElement>(
      '[data-filter-modified-only]',
    );
    expect(filterButton?.textContent).toContain('2');

    act(() => filterButton?.click());
    const section = container.querySelector('section');
    expect(section?.textContent).toContain('Show Session Recap');
    expect(section?.textContent).toContain('Session Cleanup Period');
    expect(section?.textContent).not.toContain('Execution Policy');
    expect(
      section?.querySelector('[data-reset-setting="general.showSessionRecap"]'),
    ).not.toBeNull();
    expect(
      section?.querySelector(
        '[data-reset-setting="general.cleanupPeriodDays"]',
      ),
    ).not.toBeNull();
  });

  it('gates Reset and Modified-only count by descriptor writableScopes', async () => {
    const unsetValue = vi.fn(
      async (scope: 'workspace' | 'user', key: string) => ({
        key,
        scope,
        unset: true,
        requiresRestart: false,
      }),
    );
    const restricted: DaemonSettingDescriptor[] = [
      {
        key: 'serve.maxSessions',
        type: 'number',
        label: 'Max Live Sessions',
        category: 'Daemon',
        requiresRestart: false,
        default: 8,
        writableScopes: ['user'],
        values: { effective: 12, workspace: 6, user: 12 },
      },
      daemonInheritedSetting(),
    ];
    const container = renderPanel(
      makeState(restricted, vi.fn(), undefined, unsetValue),
    );

    // Workspace tab: serve.maxSessions is user-only, so a stale workspace entry
    // must not count in Modified-only, must not claim a Workspace override, and
    // must not expose a broken Reset button. The row itself is hidden; the
    // provenance badge is observed on its workspace-writable Daemon sibling.
    const filterButton = container.querySelector<HTMLButtonElement>(
      '[data-filter-modified-only]',
    );
    expect(filterButton?.textContent).toContain('Modified only0');
    expect(
      container.querySelector('[data-reset-setting="serve.maxSessions"]'),
    ).toBeNull();
    expect(container.querySelector('section')?.textContent).toContain(
      'Inherited from User',
    );
    expect(container.querySelector('section')?.textContent).not.toContain(
      '(Also modified in User)',
    );

    // User tab: both rows carry a User override -> counted (the stripped
    // workspace entry adds nothing), and serve.maxSessions is resettable there.
    // Neither may report the stripped workspace entry as "(Also modified in Workspace)".
    clickUserTab(container);
    expect(filterButton?.textContent).toContain('Modified only2');
    expect(container.querySelector('section')?.textContent).not.toContain(
      '(Also modified in Workspace)',
    );
    const userReset = container.querySelector<HTMLButtonElement>(
      '[data-reset-setting="serve.maxSessions"]',
    );
    expect(userReset).not.toBeNull();
    await act(async () => {
      userReset!.click();
      await Promise.resolve();
    });
    expect(unsetValue).toHaveBeenCalledWith('user', 'serve.maxSessions');
  });

  it('hides Reset at user scope for a descriptor that declares no writable scope', () => {
    const unsetValue = vi.fn(
      async (scope: 'workspace' | 'user', key: string) => ({
        key,
        scope,
        unset: true,
        requiresRestart: false,
      }),
    );
    // general.outputLanguage is the real writableScopes: [] shape. Its key is
    // also non-resettable by name, so only the descriptor field can pin the
    // writableScopes branch itself.
    const readOnly: DaemonSettingDescriptor = {
      ...outputLanguageSetting('English'),
      writableScopes: [],
      values: { effective: 'English', user: 'English' },
    };
    const writableSibling: DaemonSettingDescriptor = {
      key: 'general.cleanupPeriodDays',
      type: 'number',
      label: 'Session Cleanup Period',
      category: 'General',
      requiresRestart: false,
      default: 30,
      values: { effective: 14, user: 14 },
    };
    const container = renderPanel(
      makeState([readOnly, writableSibling], vi.fn(), undefined, unsetValue),
    );

    clickUserTab(container);
    const generalNav = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((b) => b.textContent?.includes('General'));
    act(() => generalNav?.click());

    expect(
      container.querySelector('[data-reset-setting="general.outputLanguage"]'),
    ).toBeNull();
    // The sibling proves the row set rendered with Reset available, so the
    // absence above is the scope predicate rather than an empty panel.
    expect(
      container.querySelector(
        '[data-reset-setting="general.cleanupPeriodDays"]',
      ),
    ).not.toBeNull();
  });

  it('matches Local Control and Live Voice cards in cross-category search and announces result counts in a live status region', () => {
    const container = renderPanel(
      makeState(multiCategorySettings(), vi.fn(), liveSetup(true)),
    );

    setSearchValue(container, 'local control');
    const section = container.querySelector('section');
    const statusRegion = section?.querySelector('[role="status"]');
    expect(statusRegion).not.toBeNull();
    expect(statusRegion?.textContent).toBe('1 matching setting');
    expect(section?.textContent).toContain('Local Control');
    expect(section?.textContent).not.toContain('No settings match');

    setSearchValue(container, 'Qwen Live');
    expect(section?.querySelector('[role="status"]')?.textContent).toBe(
      '1 matching setting',
    );
    expect(section?.textContent).toContain('Qwen Live');
  });

  it('tracks concurrent in-flight resets independently via per-key busyKeys', async () => {
    let resolveFirst!: (value: {
      key: string;
      scope: 'workspace';
      unset: boolean;
      requiresRestart: boolean;
    }) => void;
    let resolveSecond!: (value: {
      key: string;
      scope: 'workspace';
      unset: boolean;
      requiresRestart: boolean;
    }) => void;
    const unsetValue = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );
    const twoOverridden: DaemonSettingDescriptor[] = [
      {
        key: 'general.alpha',
        type: 'number',
        label: 'Alpha Limit',
        category: 'General',
        requiresRestart: false,
        default: 10,
        values: { effective: 20, workspace: 20 },
      },
      {
        key: 'general.beta',
        type: 'number',
        label: 'Beta Limit',
        category: 'General',
        requiresRestart: false,
        default: 5,
        values: { effective: 15, workspace: 15 },
      },
    ];
    const container = renderPanel(
      makeState(twoOverridden, vi.fn(), undefined, unsetValue),
    );

    const alphaReset = container.querySelector<HTMLButtonElement>(
      '[data-reset-setting="general.alpha"]',
    );
    const betaReset = container.querySelector<HTMLButtonElement>(
      '[data-reset-setting="general.beta"]',
    );
    expect(alphaReset).not.toBeNull();
    expect(betaReset).not.toBeNull();

    // Start both resets concurrently: both rows must stay busy simultaneously.
    act(() => alphaReset!.click());
    expect(resetBusy(container, 'general.alpha')).toBe(true);
    expect(resetBusy(container, 'general.beta')).toBe(false);

    act(() => betaReset!.click());
    expect(resetBusy(container, 'general.alpha')).toBe(true);
    expect(resetBusy(container, 'general.beta')).toBe(true);
    expect(unsetValue).toHaveBeenCalledTimes(2);

    // Settling alpha must leave beta busy (not clear beta's spinner).
    await act(async () => {
      resolveFirst({
        key: 'general.alpha',
        scope: 'workspace',
        unset: true,
        requiresRestart: false,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(resetBusy(container, 'general.alpha')).toBe(false);
    expect(resetBusy(container, 'general.beta')).toBe(true);

    await act(async () => {
      resolveSecond({
        key: 'general.beta',
        scope: 'workspace',
        unset: true,
        requiresRestart: false,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(resetBusy(container, 'general.beta')).toBe(false);
  });

  it('suppresses a duplicate reset for the same key while its request is in flight', async () => {
    let resolveReset!: (value: {
      key: string;
      scope: 'workspace';
      unset: boolean;
      requiresRestart: boolean;
    }) => void;
    const unsetValue = vi.fn(
      () =>
        new Promise<{
          key: string;
          scope: 'workspace';
          unset: boolean;
          requiresRestart: boolean;
        }>((resolve) => {
          resolveReset = resolve;
        }),
    );
    const container = renderPanel(
      makeState(
        [
          {
            key: 'general.cleanupPeriodDays',
            type: 'number',
            label: 'Cleanup Period (days)',
            category: 'General',
            requiresRestart: false,
            default: 30,
            values: { effective: 7, workspace: 7 },
          },
        ],
        vi.fn(),
        undefined,
        unsetValue,
      ),
    );

    const reset = container.querySelector<HTMLButtonElement>(
      '[data-reset-setting="general.cleanupPeriodDays"]',
    );
    expect(reset).not.toBeNull();
    // Two activations in the same batch reach the handler before React can
    // disable the control, so only the in-flight key guard can dedupe them.
    act(() => {
      reset!.click();
      reset!.click();
    });
    expect(unsetValue).toHaveBeenCalledTimes(1);
    expect(resetBusy(container, 'general.cleanupPeriodDays')).toBe(true);

    await act(async () => {
      resolveReset({
        key: 'general.cleanupPeriodDays',
        scope: 'workspace',
        unset: true,
        requiresRestart: false,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(unsetValue).toHaveBeenCalledTimes(1);
    expect(resetBusy(container, 'general.cleanupPeriodDays')).toBe(false);
  });

  it('counts only rows visible in the active scope in the category nav badge', () => {
    const generalRows: DaemonSettingDescriptor[] = [
      outputLanguageSetting('English'),
      {
        key: 'general.cleanupPeriodDays',
        type: 'number',
        label: 'Cleanup Period (days)',
        category: 'General',
        requiresRestart: false,
        default: 30,
        values: { effective: 30 },
      },
    ];
    const container = renderPanel(makeState(generalRows, vi.fn()));

    const generalNav = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('nav button'),
      ).find((button) => button.textContent?.includes('General'));
    const generalRowCount = () =>
      container.querySelectorAll('section [data-slot="field"]').length;

    // Workspace tab hides the user-only output language row, so the badge must
    // read 1 (matching the single rendered row), not the raw 2 items.
    expect(generalNav()?.textContent).toContain('1');
    expect(generalNav()?.textContent).not.toContain('2');
    expect(generalRowCount()).toBe(1);

    // User tab renders both rows, so the badge follows to 2.
    clickUserTab(container);
    expect(generalNav()?.textContent).toContain('2');
    expect(generalRowCount()).toBe(2);
  });

  it('shows 0 in the nav badge when every setting in a category is hidden in the active scope', () => {
    const container = renderPanel(
      makeState([outputLanguageSetting('English')], vi.fn()),
    );
    const generalNav = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('nav button'),
      ).find((button) => button.textContent?.includes('General'));

    expect(generalNav()?.textContent).toContain('0');
    expect(generalNav()?.textContent).not.toContain('1');
    expect(
      container.querySelectorAll('section [data-slot="field"]').length,
    ).toBe(0);

    clickUserTab(container);
    expect(generalNav()?.textContent).toContain('1');
    expect(
      container.querySelectorAll('section [data-slot="field"]').length,
    ).toBe(1);
  });

  it('searches workspace Codex diagnostics and hides the action on the User tab', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: () => Promise.resolve(JSON.stringify({ active: false })),
      }),
    );
    try {
      const container = renderPanel(
        makeState(multiCategorySettings(), vi.fn()),
        {
          initialCategory: 'Daemon',
          codexDiagnostics: (
            <div data-testid="codex-diagnostics">Codex diagnostics fixture</div>
          ),
        },
      );
      await act(async () => {
        await Promise.resolve();
      });
      const card = () =>
        container.querySelector('[data-testid="codex-diagnostics"]');
      const slot = () =>
        container.querySelector('[data-codex-diagnostics-slot]');
      const cardVisible = () => {
        const element = slot();
        return !!element && !!card() && !element.classList.contains('hidden');
      };
      const section = container.querySelector('section');
      expect(cardVisible()).toBe(true);

      setSearchValue(container, 'Codex CLI');
      expect(section?.querySelector('[role="status"]')?.textContent).toBe(
        '1 matching setting',
      );
      expect(cardVisible()).toBe(true);

      setSearchValue(container, 'Test connection');
      expect(cardVisible()).toBe(true);

      setSearchValue(container, 'zzzz');
      expect(card()).not.toBeNull();
      expect(cardVisible()).toBe(false);
      expect(section?.textContent).toContain('No settings match');

      setSearchValue(container, '');
      clickUserTab(container);
      expect(slot()).toBeNull();
      expect(card()).toBeNull();
      setSearchValue(container, 'Codex CLI');
      expect(card()).toBeNull();
      expect(section?.querySelector('[role="status"]')?.textContent).toBe(
        '0 matching settings',
      );
      expect(section?.textContent).toContain('No settings match');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps a running Codex diagnostics probe mounted when search clears', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: () => Promise.resolve(JSON.stringify({ active: false })),
      }),
    );
    try {
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let mounts = 0;
      function StatefulProbe() {
        const [status, setStatus] = useState<'idle' | 'busy' | 'done'>('idle');
        useEffect(() => {
          mounts += 1;
        }, []);
        return (
          <div>
            <span data-testid="codex-probe-state">{status}</span>
            <button
              type="button"
              disabled={status === 'busy'}
              onClick={() => {
                setStatus('busy');
                void pending.then(() => setStatus('done'));
              }}
            >
              Test connection
            </button>
          </div>
        );
      }
      const container = renderPanel(
        makeState(multiCategorySettings(), vi.fn()),
        {
          initialCategory: 'Daemon',
          codexDiagnostics: <StatefulProbe />,
        },
      );
      await act(async () => {
        await Promise.resolve();
      });
      setSearchValue(container, 'Codex CLI');
      const probeButton = () =>
        Array.from(
          container.querySelectorAll<HTMLButtonElement>('button'),
        ).find((el) => el.textContent === 'Test connection')!;
      const probeState = () =>
        container.querySelector('[data-testid="codex-probe-state"]')
          ?.textContent;
      const probeVisible = () => {
        const slot = container.querySelector('[data-codex-diagnostics-slot]');
        return !!slot && !slot.classList.contains('hidden');
      };
      const toggleModifiedOnly = () => {
        const toggle = container.querySelector<HTMLButtonElement>(
          '[data-filter-modified-only]',
        );
        expect(toggle).not.toBeNull();
        act(() => toggle!.click());
      };

      expect(probeState()).toBe('idle');
      expect(probeVisible()).toBe(true);
      act(() => probeButton().click());
      expect(probeState()).toBe('busy');
      expect(probeButton().disabled).toBe(true);

      setSearchValue(container, 'zzzz');
      expect(probeVisible()).toBe(false);
      expect(probeState()).toBe('busy');
      expect(probeButton().disabled).toBe(true);
      expect(mounts).toBe(1);

      setSearchValue(container, 'Codex CLI');
      expect(probeVisible()).toBe(true);
      expect(probeState()).toBe('busy');
      setSearchValue(container, '');
      expect(probeVisible()).toBe(true);
      expect(probeState()).toBe('busy');
      toggleModifiedOnly();
      expect(probeVisible()).toBe(false);
      expect(probeState()).toBe('busy');
      expect(mounts).toBe(1);
      toggleModifiedOnly();
      expect(probeVisible()).toBe(true);
      expect(probeState()).toBe('busy');
      expect(mounts).toBe(1);

      await act(async () => {
        finish();
        await pending;
        await Promise.resolve();
      });
      expect(probeState()).toBe('done');
      expect(probeButton().disabled).toBe(false);
      expect(mounts).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
