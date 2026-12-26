// @vitest-environment jsdom
/**
 * Scope-policy, numeric-bound, rollback, concurrency and error-presentation
 * coverage for SettingsMessage. Split out of SettingsMessage.dom.test.tsx so
 * that file stays under the repository's test-file size ceiling.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type {
  DaemonSettingDescriptor,
  DaemonSettingUpdateResult,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import {
  SettingsMessage,
  type SettingsMessageSettingsState,
} from './SettingsMessage';
import {
  boolSetting,
  cleanupMounted,
  clickUserTab,
  clickWorkspaceTab,
  integerSetting,
  makeState,
  mounted,
  noop,
  outputLanguageSetting,
  renderPanel,
} from '../../test/settingsMessageHarness';

// The Daemon category renders LocalControlSettingsCard, which reads the
// workspace connection from context; stub a client with `requestRest` so
// opening the Daemon category never issues a real HTTP request to 127.0.0.1.
const localControlRequestRest = vi.hoisted(() =>
  vi.fn(() => new Promise<Response>(() => {})),
);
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
      client: { requestRest: localControlRequestRest },
    }),
  };
});

const browserNotificationsStub = vi.hoisted(() => ({
  current: undefined as
    | ReturnType<
        typeof import('../../browser-turn-notifications').useBrowserNotificationSettings
      >
    | undefined,
}));
vi.mock('../../browser-turn-notifications', () => ({
  useBrowserNotificationSettings: () => browserNotificationsStub.current,
}));

afterEach(() => {
  browserNotificationsStub.current = undefined;
  localControlRequestRest.mockClear();
  cleanupMounted();
  vi.restoreAllMocks();
});

describe('SettingsMessage P0 scope policy, bounds, rollback, concurrency, and errors', () => {
  function deferredPromise<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function setInputValueAndBlur(input: HTMLInputElement, value: string): void {
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
  }

  it.each([
    ['with daemon scopePolicy metadata', true],
    ['without scopePolicy metadata (legacy daemon fallback)', false],
  ] as const)(
    'hides all 6 workspace-restricted settings on Workspace tab and shows them on User tab (%s)',
    (_label, withMetadata) => {
      const restricted: DaemonSettingDescriptor[] = [
        {
          key: 'advisorModel',
          type: 'string',
          label: 'Advisor Model',
          category: 'Model',
          requiresRestart: false,
          ...(withMetadata ? { scopePolicy: 'user-only' as const } : {}),
          default: '',
          values: { effective: '', user: '', workspace: 'stale-ws' },
        },
        {
          key: 'advisorMaxUses',
          type: 'integer',
          label: 'Advisor Session Call Limit',
          category: 'Model',
          requiresRestart: false,
          ...(withMetadata ? { scopePolicy: 'user-only' as const } : {}),
          minimum: 0,
          default: 3,
          values: { effective: 3, user: 3, workspace: 9 },
        },
        {
          key: 'tools.workflowsEnabled',
          type: 'boolean',
          label: 'Dynamic Workflows',
          category: 'Tools',
          requiresRestart: true,
          ...(withMetadata ? { scopePolicy: 'user-only' as const } : {}),
          default: false,
          values: { effective: false, user: false, workspace: true },
        },
        {
          key: 'tools.lspEnabled',
          type: 'boolean',
          label: 'LSP Code Intelligence',
          category: 'Tools',
          requiresRestart: true,
          ...(withMetadata ? { scopePolicy: 'user-only' as const } : {}),
          default: false,
          values: { effective: false, user: false, workspace: true },
        },
        {
          key: 'goals.modelProposed',
          type: 'enum',
          label: 'Model-Proposed Goals',
          category: 'Tools',
          requiresRestart: false,
          ...(withMetadata ? { scopePolicy: 'user-only' as const } : {}),
          default: 'alwaysAsk',
          options: [
            { value: 'alwaysAsk', label: 'Always ask' },
            { value: 'disabled', label: 'Disabled' },
          ],
          values: {
            effective: 'alwaysAsk',
            user: 'alwaysAsk',
            workspace: 'disabled',
          },
        },
        {
          key: 'serve.maxSessions',
          type: 'integer',
          label: 'Max Concurrent Sessions',
          category: 'Daemon',
          requiresRestart: true,
          ...(withMetadata ? { scopePolicy: 'user-only' as const } : {}),
          minimum: 0,
          default: 0,
          values: { effective: 0, user: 0, workspace: 10 },
        },
      ];
      const container = renderPanel(
        makeState([boolSetting(), ...restricted], vi.fn()),
      );

      const clickCategory = (label: string) => {
        const btn = Array.from(
          container.querySelectorAll<HTMLButtonElement>('nav button'),
        ).find((b) => b.textContent?.includes(label));
        if (!btn) throw new Error(`category ${label} not found`);
        act(() => btn.click());
      };

      // Model and Tools only contain restricted rows. The categories stay in
      // the nav with a 0 badge (an all-hidden category is not dropped), but no
      // editable row renders on the Workspace tab — the daemon would 400 it.
      const navText = () => container.querySelector('nav')?.textContent ?? '';
      expect(navText()).toContain('Model0');
      expect(navText()).toContain('Tools0');
      // Daemon keeps its built-in local-control row, so the restricted numeric
      // row must not add to its badge — and must not render when selected.
      expect(navText()).toContain('Daemon1');
      clickCategory('Daemon');
      expect(
        container.querySelector('input[name="serve.maxSessions"]'),
      ).toBeNull();
      clickCategory('Model');
      expect(
        container.querySelector('input[name="advisorMaxUses"]'),
      ).toBeNull();
      expect(container.textContent).not.toContain('Advisor Model');
      clickCategory('Tools');
      expect(
        container.querySelector(
          'button[role="switch"][aria-label="Dynamic Workflows"]',
        ),
      ).toBeNull();

      clickUserTab(container);
      expect(navText()).toContain('Model');
      expect(navText()).toContain('Tools');
      expect(navText()).toContain('Daemon2');

      clickCategory('Model');
      expect(
        container.querySelector('input[name="advisorMaxUses"]'),
      ).not.toBeNull();
      expect(container.textContent).toContain('Advisor Model');
      expect(container.textContent).not.toContain('Also modified in Workspace');

      clickCategory('Tools');
      expect(
        container.querySelector(
          'button[role="switch"][aria-label="Dynamic Workflows"]',
        ),
      ).not.toBeNull();
      expect(
        container.querySelector(
          'button[role="switch"][aria-label="LSP Code Intelligence"]',
        ),
      ).not.toBeNull();
      expect(
        container.querySelector('button[aria-label="Model-Proposed Goals"]'),
      ).not.toBeNull();
      expect(container.textContent).not.toContain('Also modified in Workspace');

      clickCategory('Daemon');
      expect(
        container.querySelector('input[name="serve.maxSessions"]'),
      ).not.toBeNull();
    },
  );

  it.each([
    ['with daemon scopePolicy metadata', true],
    ['without scopePolicy metadata (legacy daemon fallback)', false],
  ] as const)(
    'does not badge a user-only row as overridden in Workspace on the User tab (%s)',
    (_label, withMetadata) => {
      const rows: DaemonSettingDescriptor[] = [
        {
          key: 'general.cleanupPeriodDays',
          type: 'number',
          label: 'Session Cleanup Period',
          category: 'General',
          requiresRestart: false,
          minimum: 0,
          default: 30,
          values: { effective: 14, workspace: 14 },
        },
        {
          key: 'serve.maxSessions',
          type: 'integer',
          label: 'Max Concurrent Sessions',
          category: 'Daemon',
          requiresRestart: true,
          ...(withMetadata ? { scopePolicy: 'user-only' as const } : {}),
          minimum: 0,
          default: 0,
          values: { effective: 0, workspace: 10 },
        },
        {
          key: 'tools.workflowsEnabled',
          type: 'boolean',
          label: 'Dynamic Workflows',
          category: 'Tools',
          requiresRestart: true,
          ...(withMetadata ? { scopePolicy: 'user-only' as const } : {}),
          default: false,
          values: { effective: false, workspace: true },
        },
      ];
      const container = renderPanel(makeState(rows, vi.fn()));
      const clickCategory = (label: string) => {
        const btn = Array.from(
          container.querySelectorAll<HTMLButtonElement>('nav button'),
        ).find((b) => b.textContent?.includes(label));
        if (!btn) throw new Error(`category ${label} not found`);
        act(() => btn.click());
      };

      // A non-user-only row with the same shape still gets the fallback badge.
      clickUserTab(container);
      expect(container.textContent).toContain('Overridden in Workspace');

      clickCategory('Daemon');
      expect(
        container.querySelector('input[name="serve.maxSessions"]'),
      ).not.toBeNull();
      expect(container.textContent).not.toContain('Overridden in Workspace');

      clickCategory('Tools');
      expect(
        container.querySelector(
          'button[role="switch"][aria-label="Dynamic Workflows"]',
        ),
      ).not.toBeNull();
      expect(container.textContent).not.toContain('Overridden in Workspace');
    },
  );

  it('hides any daemon-declared user-only key on Workspace tab even if not in the legacy fallback list', () => {
    const customUserOnly: DaemonSettingDescriptor = {
      key: 'experimental.futureUserOnlyKey',
      type: 'boolean',
      label: 'Future User Only',
      category: 'General',
      requiresRestart: false,
      scopePolicy: 'user-only',
      default: false,
      values: { effective: false },
    };
    const container = renderPanel(
      makeState([boolSetting(), customUserOnly], vi.fn()),
    );
    expect(
      container.querySelector(
        'button[role="switch"][aria-label="Future User Only"]',
      ),
    ).toBeNull();

    clickUserTab(container);
    expect(
      container.querySelector(
        'button[role="switch"][aria-label="Future User Only"]',
      ),
    ).not.toBeNull();
  });

  it('shows a tighten-only hint on Workspace tab for tighten-only settings and hides it on User tab', () => {
    const tightenOnly: DaemonSettingDescriptor = {
      key: 'tools.workflowNameOnly',
      type: 'boolean',
      label: 'Named Workflows Only',
      category: 'Tools',
      description: 'Allow only named workflows.',
      requiresRestart: false,
      scopePolicy: 'tighten-only',
      default: false,
      values: { effective: false },
    };
    const container = renderPanel(makeState([tightenOnly], vi.fn()), {
      initialCategory: 'Tools',
    });
    expect(container.textContent).toContain(
      'Workspace can only tighten the user setting, not loosen it.',
    );

    clickUserTab(container);
    expect(container.textContent).not.toContain(
      'Workspace can only tighten the user setting, not loosen it.',
    );
    // The row must still be rendered and togglable at user scope; asserting only
    // that the hint vanished would stay green if the row were hidden entirely.
    expect(
      container.querySelector(
        'button[role="switch"][aria-label="Named Workflows Only"]',
      ),
    ).not.toBeNull();
  });

  it('keeps the cross-scope modified-in hint for an ordinary setting overridden in both scopes', () => {
    const ordinary: DaemonSettingDescriptor = {
      key: 'tools.webSearch.timeoutMs',
      type: 'integer',
      label: 'Web Search Timeout',
      category: 'Tools',
      requiresRestart: false,
      default: 30000,
      values: { effective: 5000, user: 8000, workspace: 5000 },
    };
    const container = renderPanel(makeState([ordinary], vi.fn()), {
      initialCategory: 'Tools',
    });
    expect(container.textContent).toContain('Also modified in User');

    clickUserTab(container);
    expect(container.textContent).toContain('Also modified in Workspace');
  });

  it.each([
    ['tools.workflowNameOnly', 'Named Workflows Only', 'Tools'],
    ['agents.crossSessionMessaging', 'Cross-Session Messaging', 'Agents'],
    ['agents.crossSessionInbound', 'Cross-Session Inbound', 'Agents'],
  ])(
    'shows the tighten-only hint for %s from the legacy fallback when the daemon omits scopePolicy',
    (key, label, category) => {
      const legacyTightenOnly: DaemonSettingDescriptor = {
        key,
        type: 'boolean',
        label,
        category,
        requiresRestart: false,
        default: false,
        values: { effective: false },
      };
      const container = renderPanel(makeState([legacyTightenOnly], vi.fn()), {
        initialCategory: category,
      });
      expect(container.textContent).toContain(
        'Workspace can only tighten the user setting, not loosen it.',
      );

      clickUserTab(container);
      expect(container.textContent).not.toContain(
        'Workspace can only tighten the user setting, not loosen it.',
      );
      expect(
        container.querySelector(`button[role="switch"][aria-label="${label}"]`),
      ).not.toBeNull();
    },
  );

  it('drops the draft and the inline error on Escape without committing', async () => {
    const setValue = vi.fn(
      async (scope: 'workspace' | 'user', key: string, value: unknown) =>
        ({
          key,
          scope,
          value,
          requiresRestart: false,
        }) as DaemonSettingUpdateResult,
    );
    const bounded: DaemonSettingDescriptor = {
      ...integerSetting(),
      minimum: 1,
      maximum: 100,
      values: { effective: 10, workspace: 10 },
    };
    const container = renderPanel(makeState([bounded], setValue), {
      initialCategory: 'Tools',
    });
    const input = container.querySelector<HTMLInputElement>(
      'input[name="tools.webSearch.maxPerSession"]',
    )!;
    const field = input.closest('[data-slot="field"]')!;

    // Produce a real inline range error first.
    setInputValueAndBlur(input, '500');
    expect(setValue).not.toHaveBeenCalled();
    expect(field.querySelector('[role="alert"]')?.textContent).toBe(
      'Value must be between 1 and 100.',
    );

    // Type a new draft, then Escape: draft resets, error clears, no write.
    // The input must really hold focus, or `.blur()` emits no focusout and the
    // skip-blur guard would never be exercised.
    act(() => {
      input.focus();
    });
    expect(document.activeElement).toBe(input);
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, '55');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(input.value).toBe('55');
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(input.value).toBe('10');
    expect(field.querySelector('[role="alert"]')).toBeNull();
    expect(setValue).not.toHaveBeenCalled();
  });

  it('enforces numeric min/max and integer validation locally without calling setValue', async () => {
    const setValue = vi.fn(
      async (scope: 'workspace' | 'user', key: string, value: unknown) =>
        ({
          key,
          scope,
          value,
          requiresRestart: false,
        }) as DaemonSettingUpdateResult,
    );
    const boundedInt: DaemonSettingDescriptor = {
      ...integerSetting(),
      minimum: 1,
      maximum: 100,
      values: { effective: 10, workspace: 10 },
    };
    const zeroMinInt: DaemonSettingDescriptor = {
      key: 'worktree.maxRetained',
      type: 'integer',
      label: 'Retained Worktrees',
      category: 'Tools',
      requiresRestart: false,
      minimum: 0,
      default: 15,
      values: { effective: 15, workspace: 15 },
    };
    const container = renderPanel(
      makeState([boundedInt, zeroMinInt], setValue),
      { initialCategory: 'Tools' },
    );

    const boundedInput = container.querySelector<HTMLInputElement>(
      'input[name="tools.webSearch.maxPerSession"]',
    )!;
    const zeroMinInput = container.querySelector<HTMLInputElement>(
      'input[name="worktree.maxRetained"]',
    )!;
    expect(boundedInput.min).toBe('1');
    expect(boundedInput.max).toBe('100');
    expect(boundedInput.step).toBe('1');
    expect(zeroMinInput.min).toBe('0');

    // Out-of-range value rolls back draft and surfaces inline range error.
    setInputValueAndBlur(boundedInput, '500');
    expect(setValue).not.toHaveBeenCalled();
    expect(boundedInput.value).toBe('10');
    expect(boundedInput.getAttribute('aria-invalid')).toBe('true');
    const boundedField = boundedInput.closest('[data-slot="field"]')!;
    expect(boundedField.querySelector('[role="alert"]')?.textContent).toBe(
      'Value must be between 1 and 100.',
    );

    // Editing clears the inline error, and fractional integer is rejected.
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(boundedInput, '2.5');
      boundedInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(boundedField.querySelector('[role="alert"]')).toBeNull();
    act(() => {
      boundedInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(setValue).not.toHaveBeenCalled();
    expect(boundedInput.value).toBe('10');
    expect(boundedField.querySelector('[role="alert"]')?.textContent).toBe(
      'Value must be a whole number.',
    );

    // Lower-bound-only error (minimum: 0) rejects -1 and accepts 0.
    setInputValueAndBlur(zeroMinInput, '-1');
    expect(setValue).not.toHaveBeenCalled();
    expect(zeroMinInput.value).toBe('15');
    expect(
      zeroMinInput
        .closest('[data-slot="field"]')
        ?.querySelector('[role="alert"]')?.textContent,
    ).toBe('Value must be at least 0.');

    await act(async () => {
      setInputValueAndBlur(zeroMinInput, '0');
      await Promise.resolve();
    });
    expect(setValue).toHaveBeenCalledWith(
      'workspace',
      'worktree.maxRetained',
      0,
    );
  });

  it('lets a number setting take fractional values via step=any and commits them', async () => {
    const setValue = vi.fn(async () => ({ requiresRestart: false }));
    const ratioSetting: DaemonSettingDescriptor = {
      key: 'context.compactionRatio',
      type: 'number',
      label: 'Compaction Ratio',
      category: 'Tools',
      requiresRestart: false,
      minimum: 0,
      maximum: 1,
      default: 0.7,
      values: { effective: 0.7, workspace: 0.7 },
    };
    const container = renderPanel(makeState([ratioSetting], setValue), {
      initialCategory: 'Tools',
    });
    const input = container.querySelector<HTMLInputElement>(
      'input[name="context.compactionRatio"]',
    )!;
    // An integer step would make the browser reject a fractional draft before
    // the handler ever sees it; `any` is what lets a number setting take it.
    expect(input.getAttribute('step')).toBe('any');
    expect(input.validity.stepMismatch).toBe(false);

    await act(async () => {
      setInputValueAndBlur(input, '0.85');
      await Promise.resolve();
    });
    expect(setValue).toHaveBeenCalledWith(
      'workspace',
      'context.compactionRatio',
      0.85,
    );
    expect(
      input.closest('[data-slot="field"]')!.querySelector('[role="alert"]'),
    ).toBeNull();
  });

  it('rolls back SettingInput draft and shows an inline error when daemon save rejects', async () => {
    const pending = deferredPromise<DaemonSettingUpdateResult>();
    const setValue = vi.fn(() => pending.promise);
    const textSetting: DaemonSettingDescriptor = {
      key: 'worktree.root',
      type: 'string',
      label: 'Worktree Root',
      category: 'Tools',
      requiresRestart: false,
      default: '.qwen/worktrees',
      values: { effective: '.qwen/worktrees', workspace: '.qwen/worktrees' },
    };
    const container = renderPanel(makeState([textSetting], setValue), {
      initialCategory: 'Tools',
    });

    const input = container.querySelector<HTMLInputElement>(
      'input[name="worktree.root"]',
    )!;
    setInputValueAndBlur(input, '../escape');
    expect(setValue).toHaveBeenCalledWith(
      'workspace',
      'worktree.root',
      '../escape',
    );
    // Input stays mounted and disabled with its pending draft while saving.
    expect(input.disabled).toBe(true);
    expect(input.value).toBe('../escape');

    await act(async () => {
      pending.reject(new Error('Path must stay inside repository'));
      await Promise.resolve();
    });

    expect(input.disabled).toBe(false);
    expect(input.value).toBe('.qwen/worktrees');
    const field = input.closest('[data-slot="field"]')!;
    expect(field.querySelector('[role="alert"]')?.textContent).toBe(
      'Path must stay inside repository',
    );
    // Field errors render inline rather than taking over the top banner.
    expect(container.querySelector('[data-slot="alert"]')).toBeNull();
  });

  it('keeps a failed or in-flight workspace save out of the same key’s User row', async () => {
    const pending = deferredPromise<DaemonSettingUpdateResult>();
    const setValue = vi.fn(() => pending.promise);
    const textSetting: DaemonSettingDescriptor = {
      key: 'worktree.root',
      type: 'string',
      label: 'Worktree Root',
      category: 'Tools',
      requiresRestart: false,
      default: '.qwen/worktrees',
      values: { effective: '.qwen/worktrees', workspace: '.qwen/worktrees' },
    };
    const container = renderPanel(makeState([textSetting], setValue), {
      initialCategory: 'Tools',
    });

    const workspaceInput = container.querySelector<HTMLInputElement>(
      'input[name="worktree.root"]',
    )!;
    setInputValueAndBlur(workspaceInput, '../escape');
    expect(workspaceInput.disabled).toBe(true);

    // Switching scope mid-save must not carry the busy state onto the User row.
    clickUserTab(container);
    const userInput = container.querySelector<HTMLInputElement>(
      'input[name="worktree.root"]',
    )!;
    expect(userInput.disabled).toBe(false);
    expect(
      userInput.closest('[data-slot="field"]')!.querySelector('[role="alert"]'),
    ).toBeNull();

    // The rejection belongs to the workspace write, so the User row stays clean.
    await act(async () => {
      pending.reject(new Error('Path must stay inside repository'));
      await Promise.resolve();
    });
    expect(
      container
        .querySelector('input[name="worktree.root"]')!
        .closest('[data-slot="field"]')!
        .querySelector('[role="alert"]'),
    ).toBeNull();

    // Returning to the workspace must still surface the failure: it landed
    // after the user left, and discarding it would hide a silently failed save.
    clickWorkspaceTab(container);
    const returnedInput = container.querySelector<HTMLInputElement>(
      'input[name="worktree.root"]',
    )!;
    expect(returnedInput.disabled).toBe(false);
    expect(returnedInput.value).toBe('.qwen/worktrees');
    expect(
      returnedInput
        .closest('[data-slot="field"]')!
        .querySelector('[role="alert"]')?.textContent,
    ).toBe('Path must stay inside repository');
  });

  it('does not copy a rolled-back workspace value into the same key’s User field', async () => {
    const pending = deferredPromise<DaemonSettingUpdateResult>();
    const setValue = vi.fn(() => pending.promise);
    const numeric: DaemonSettingDescriptor = {
      key: 'tools.webSearch.maxPerSession',
      type: 'integer',
      label: 'Max Searches per Session',
      category: 'Tools',
      requiresRestart: false,
      default: 200,
      values: { effective: 5, workspace: 5, user: 10 },
    };
    const container = renderPanel(makeState([numeric], setValue), {
      initialCategory: 'Tools',
    });

    const workspaceInput = container.querySelector<HTMLInputElement>(
      'input[name="tools.webSearch.maxPerSession"]',
    )!;
    setInputValueAndBlur(workspaceInput, '7');
    expect(setValue).toHaveBeenCalledWith(
      'workspace',
      'tools.webSearch.maxPerSession',
      7,
    );

    // Leave before the rejection lands: the User row must keep its own value.
    clickUserTab(container);
    const userInput = container.querySelector<HTMLInputElement>(
      'input[name="tools.webSearch.maxPerSession"]',
    )!;
    expect(userInput.value).toBe('10');

    await act(async () => {
      pending.reject(new Error('daemon rejected'));
      await Promise.resolve();
    });
    const afterReject = container.querySelector<HTMLInputElement>(
      'input[name="tools.webSearch.maxPerSession"]',
    )!;
    expect(afterReject.value).toBe('10');

    // A blur on the User row must not write the workspace snapshot back.
    setValue.mockClear();
    await act(async () => {
      afterReject.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      await Promise.resolve();
    });
    expect(setValue).not.toHaveBeenCalled();
  });

  it('keeps a manually chosen category across a scope switch that still offers it', () => {
    const onNavigationChange = vi.fn();
    const container = renderPanel(
      makeState([integerSetting(), boolSetting()], vi.fn()),
      { onNavigationChange },
    );

    const toolsNav = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((b) => b.textContent?.includes('Tools'))!;
    act(() => toolsNav.click());
    expect(toolsNav.getAttribute('aria-current')).toBe('page');
    onNavigationChange.mockClear();

    // The host does not echo the category back into initialCategory.
    clickUserTab(container);
    const toolsAfter = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((b) => b.textContent?.includes('Tools'))!;
    expect(toolsAfter.getAttribute('aria-current')).toBe('page');
    expect(onNavigationChange).toHaveBeenCalledWith({ scope: 'user' });
  });

  it('tracks busyKeys independently across concurrent boolean toggles', async () => {
    const first = deferredPromise<DaemonSettingUpdateResult>();
    const second = deferredPromise<DaemonSettingUpdateResult>();
    const setValue = vi.fn((_scope: 'workspace' | 'user', key: string) =>
      key === 'general.flagA' ? first.promise : second.promise,
    );
    const flagA: DaemonSettingDescriptor = {
      ...boolSetting(),
      key: 'general.flagA',
      label: 'Flag A',
    };
    const flagB: DaemonSettingDescriptor = {
      ...boolSetting(),
      key: 'general.flagB',
      label: 'Flag B',
    };
    const container = renderPanel(makeState([flagA, flagB], setValue));

    const switchA = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Flag A"]',
    )!;
    const switchB = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Flag B"]',
    )!;

    act(() => switchA.click());
    act(() => switchB.click());

    expect(switchA.disabled).toBe(true);
    expect(switchB.disabled).toBe(true);

    // Resolving A must not clear B's busy state.
    await act(async () => {
      first.resolve({
        key: 'general.flagA',
        scope: 'workspace',
        value: true,
        requiresRestart: false,
      });
      await Promise.resolve();
    });

    expect(switchA.disabled).toBe(false);
    expect(switchB.disabled).toBe(true);

    await act(async () => {
      second.resolve({
        key: 'general.flagB',
        scope: 'workspace',
        value: true,
        requiresRestart: false,
      });
      await Promise.resolve();
    });

    expect(switchB.disabled).toBe(false);
  });

  it('filters scope-hidden rows before computing nav badge counts and leading separators', () => {
    // general.outputLanguage is first in General and hidden on Workspace tab;
    // boolSetting() is second and must become index 0 with no leading separator.
    const container = renderPanel(
      makeState([outputLanguageSetting('auto'), boolSetting()], vi.fn()),
    );

    const generalNav = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((button) => button.textContent?.includes('General'));
    expect(generalNav?.textContent).toBe('General1');

    const card = container.querySelector('[data-slot="card"]')!;
    expect(card.querySelectorAll('[data-slot="separator"]')).toHaveLength(0);

    // Switching to User tab reveals outputLanguage: count becomes 2 with 1 separator.
    clickUserTab(container);
    const generalNavUser = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((button) => button.textContent?.includes('General'));
    expect(generalNavUser?.textContent).toBe('General2');
    const cardUser = container.querySelector('[data-slot="card"]')!;
    expect(cardUser.querySelectorAll('[data-slot="separator"]')).toHaveLength(
      1,
    );
  });

  it('renders a dismissible destructive top alert for load errors and clears inline errors even while restart is pending', async () => {
    const loadErrorState: SettingsMessageSettingsState = {
      status: undefined,
      settings: [],
      loading: false,
      error: new Error('Daemon unreachable'),
      reload: vi.fn(async () => undefined),
      setValue: vi.fn(),
    };
    const errorContainer = renderPanel(loadErrorState);
    const alert = errorContainer.querySelector<HTMLElement>(
      '[data-slot="alert"]',
    );
    expect(alert).not.toBeNull();
    expect(alert?.className).toContain('text-destructive');
    expect(alert?.textContent).toContain('Daemon unreachable');

    const closeBtn = alert!.querySelector<HTMLButtonElement>(
      'button[aria-label="close"]',
    );
    expect(closeBtn).not.toBeNull();
    act(() => closeBtn!.click());
    expect(errorContainer.querySelector('[data-slot="alert"]')).toBeNull();

    // Restart-pending badge must not prevent clearing an inline save error on retry.
    let failNext = true;
    const setValue = vi.fn(
      async (scope: 'workspace' | 'user', key: string, value: unknown) => {
        if (key === 'general.flagB' && failNext) {
          failNext = false;
          throw new Error('Temporary failure');
        }
        return {
          key,
          scope,
          value,
          requiresRestart: key === 'general.flagA',
        } as DaemonSettingUpdateResult;
      },
    );
    const restartContainer = renderPanel(
      makeState(
        [
          {
            ...boolSetting(),
            key: 'general.flagA',
            label: 'Flag A',
            requiresRestart: true,
          },
          {
            ...boolSetting(),
            key: 'general.flagB',
            label: 'Flag B',
            requiresRestart: false,
          },
        ],
        setValue,
      ),
    );
    const switchA = restartContainer.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Flag A"]',
    )!;
    const switchB = restartContainer.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Flag B"]',
    )!;

    await act(async () => switchA.click());
    expect(restartContainer.textContent).toContain(
      'This change requires a restart to take effect.',
    );

    await act(async () => switchB.click());
    const fieldB = switchB.closest('[data-slot="field"]')!;
    expect(fieldB.querySelector('[role="alert"]')?.textContent).toBe(
      'Temporary failure',
    );

    await act(async () => switchB.click());
    expect(fieldB.querySelector('[role="alert"]')).toBeNull();
    expect(restartContainer.textContent).toContain(
      'This change requires a restart to take effect.',
    );
  });

  it('shows the same load error again after a different alert occupied the slot', async () => {
    // A persistent warning between a dismissal and the same error returning
    // must not keep the dismissed key, or the panel silently shows stale
    // settings with no signal that the daemon is unreachable.
    const err = new Error('Daemon unreachable');
    const warning = { recovered: false } as never;
    const stateWith = (
      error: Error | undefined,
      warnings: unknown[] | undefined,
    ): SettingsMessageSettingsState => ({
      status: { v: 1, settings: [], warnings } as never,
      settings: [],
      loading: false,
      error,
      reload: vi.fn(async () => undefined),
      setValue: vi.fn(),
    });

    const container = renderPanel(stateWith(err, [warning]));
    const dismiss = () => {
      const btn = container.querySelector<HTMLButtonElement>(
        '[data-slot="alert"] button[aria-label="close"]',
      );
      expect(btn).not.toBeNull();
      act(() => btn!.click());
    };
    dismiss();
    expect(container.querySelector('[data-slot="alert"]')).toBeNull();

    // Rerender: error cleared, warning still present -> a different alert.
    const rerender = (next: SettingsMessageSettingsState) => {
      const root = mounted.find((m) => m.container === container)?.root;
      act(() =>
        root!.render(
          <I18nProvider language="en">
            <SettingsMessage
              settingsState={next}
              embedded
              onLanguageChange={noop}
              onOutputLanguageChange={noop}
              onThemeChange={noop}
              onSubDialog={noop}
              chatWidthMode="1000"
              onChatWidthModeChange={noop}
            />
          </I18nProvider>,
        ),
      );
    };
    rerender(stateWith(undefined, [warning]));
    expect(container.querySelector('[data-slot="alert"]')).not.toBeNull();

    // Same error returns: it must render again.
    rerender(stateWith(err, [warning]));
    const alert = container.querySelector('[data-slot="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('Daemon unreachable');
  });

  it('clears a draft-local validation error when the input remounts after switching scope or category', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const numeric = integerSetting();
    const container = renderPanel(
      makeState([boolSetting(), numeric], vi.fn()),
      { initialCategory: 'Tools' },
    );

    const input = container.querySelector<HTMLInputElement>(
      'input[name="tools.webSearch.maxPerSession"]',
    )!;
    setInputValueAndBlur(input, '3.5');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(
      input.closest('[data-slot="field"]')?.querySelector('[role="alert"]')
        ?.textContent,
    ).toContain('whole number');

    // Switch category away and back: the invalid draft was already discarded,
    // so the remounted valid row must not keep the stale validation error.
    const clickCategory = (label: string) => {
      const btn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('nav button'),
      ).find((b) => b.textContent?.includes(label));
      if (!btn) throw new Error(`category ${label} not found`);
      act(() => btn.click());
    };
    clickCategory('General');
    clickCategory('Tools');

    const remounted = container.querySelector<HTMLInputElement>(
      'input[name="tools.webSearch.maxPerSession"]',
    )!;
    expect(remounted.value).toBe('200');
    expect(remounted.getAttribute('aria-invalid')).toBeNull();
    expect(
      remounted.closest('[data-slot="field"]')?.querySelector('[role="alert"]'),
    ).toBeNull();

    // Same across a scope switch away and back.
    setInputValueAndBlur(remounted, '2.5');
    expect(remounted.getAttribute('aria-invalid')).toBe('true');
    clickUserTab(container);
    clickWorkspaceTab(container);
    const afterScopeReturn = container.querySelector<HTMLInputElement>(
      'input[name="tools.webSearch.maxPerSession"]',
    )!;
    expect(afterScopeReturn.getAttribute('aria-invalid')).toBeNull();
    expect(
      afterScopeReturn
        .closest('[data-slot="field"]')
        ?.querySelector('[role="alert"]'),
    ).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('renders an empty state with a Switch-to-User action for an all-hidden workspace category', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const userOnlyModel: DaemonSettingDescriptor = {
      key: 'advisorMaxUses',
      type: 'integer',
      label: 'Advisor Max Uses',
      category: 'Model',
      requiresRestart: false,
      scopePolicy: 'user-only',
      default: 0,
      values: { effective: 0 },
    };
    const container = renderPanel(
      makeState([boolSetting(), userOnlyModel], vi.fn()),
    );

    const clickCategory = (label: string) => {
      const btn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('nav button'),
      ).find((b) => b.textContent?.includes(label));
      if (!btn) throw new Error(`category ${label} not found`);
      act(() => btn.click());
    };

    clickCategory('Model');
    expect(container.textContent).toContain('only configurable in User scope');
    const switchBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('Switch to User settings'));
    expect(switchBtn).toBeDefined();

    act(() => switchBtn!.click());
    expect(
      container.querySelector('input[name="advisorMaxUses"]'),
    ).not.toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('does not issue real fetch calls when opening the Daemon category', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const daemonSetting: DaemonSettingDescriptor = {
      key: 'serve.maxSessions',
      type: 'integer',
      label: 'Max Concurrent Sessions',
      category: 'Daemon',
      requiresRestart: true,
      scopePolicy: 'user-only',
      default: 0,
      values: { effective: 0 },
    };
    const container = renderPanel(
      makeState([boolSetting(), daemonSetting], vi.fn()),
    );
    const daemonBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((b) => b.textContent?.includes('Daemon'))!;
    act(() => daemonBtn.click());
    expect(localControlRequestRest).toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
