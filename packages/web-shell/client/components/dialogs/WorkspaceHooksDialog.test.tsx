// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const workspaceHooks = vi.fn();
const approveWorkspaceHooks = vi.fn();
const updateWorkspaceHooksStateQualified = vi.fn();
const deleteWorkspaceHookQualified = vi.fn();
const updateWorkspaceHooksState = vi.fn();
const deleteWorkspaceHook = vi.fn();
const workspaceByCwd = vi.fn(() => ({
  workspaceHooks,
  approveWorkspaceHooks,
  updateWorkspaceHooksState: updateWorkspaceHooksStateQualified,
  deleteWorkspaceHook: deleteWorkspaceHookQualified,
}));
const client = {
  workspaceByCwd,
  updateWorkspaceHooksState,
  deleteWorkspaceHook,
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client,
  }),
  useWorkspaceEventSignals: () => undefined,
}));

const { WorkspaceHooksDialog } = await import('./WorkspaceHooksDialog');

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.clearAllMocks();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

describe('WorkspaceHooksDialog', () => {
  it('loads hooks for the target workspace and submits hash-bound approval', async () => {
    workspaceHooks
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/work/secondary',
        initialized: true,
        disabled: false,
        pendingApproval: true,
        pendingApprovalHash: 'hash-123',
        pendingApprovalHooks: ['PreToolUse: ./check.sh'],
        hooks: [
          {
            kind: 'hook',
            eventName: 'PreToolUse',
            source: 'project',
            matcher: 'Bash',
            enabled: false,
            disabledReason: 'untrusted',
            config: { type: 'command', command: './check.sh' },
          },
        ],
        events: {},
      })
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/work/secondary',
        initialized: true,
        disabled: false,
        pendingApproval: false,
        hooks: [
          {
            kind: 'hook',
            eventName: 'PreToolUse',
            source: 'project',
            matcher: 'Bash',
            enabled: true,
            config: {
              type: 'command',
              command: './check.sh',
              commandText: './check.sh "one argument"',
            },
          },
        ],
        events: {},
      });
    approveWorkspaceHooks.mockResolvedValue({ ok: true });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceHooksDialog workspaceCwd="/work/secondary" />
        </I18nProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain('PreToolUse: ./check.sh');
    });
    expect(workspaceByCwd).toHaveBeenCalledWith('/work/secondary');

    const approveButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Approve hooks',
    );
    expect(approveButton).toBeDefined();

    await act(async () => {
      approveButton!.click();
    });

    expect(approveWorkspaceHooks).toHaveBeenCalledWith('approve', 'hash-123');
    await vi.waitFor(() => {
      expect(
        container.querySelector(
          '[data-testid="workspace-hooks-pending-approval"]',
        ),
      ).toBeNull();
      expect(container.textContent).toContain('./check.sh "one argument"');
    });
  });

  it('shows empty state when no hooks are configured', async () => {
    workspaceHooks.mockResolvedValue({
      v: 1,
      workspaceCwd: '/work/empty',
      initialized: true,
      disabled: false,
      hooks: [],
      events: {},
    });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceHooksDialog workspaceCwd="/work/empty" />
        </I18nProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain(
        'No hooks configured for this workspace.',
      );
    });
  });
});

type HookFixture = {
  kind: 'hook';
  eventName: string;
  source: string;
  matcher?: string;
  enabled: boolean;
  disabledReason?: string;
  disabledScopes?: string[];
  ambiguous?: boolean;
  hookKey?: string;
  health?: { status: string; code?: string; message?: string };
  config: Record<string, unknown>;
};

function statusWith(hooks: HookFixture[], extra: Record<string, unknown> = {}) {
  return {
    v: 1,
    workspaceCwd: '/work/w',
    initialized: true,
    disabled: false,
    hooks,
    events: {},
    ...extra,
  };
}

const projectHook: HookFixture = {
  kind: 'hook',
  eventName: 'PreToolUse',
  source: 'project',
  matcher: 'Bash',
  enabled: true,
  hookKey: 'v1:PreToolUse:Bash:proj',
  health: { status: 'ok' },
  config: { type: 'command', command: 'echo proj-cmd', name: 'proj-name' },
};
const brokenProjectHook: HookFixture = {
  ...projectHook,
  hookKey: 'v1:PreToolUse:Bash:broken',
  health: { status: 'broken', code: 'missing_script', message: 'gone' },
  config: {
    type: 'command',
    command: 'bash broken-cmd.sh',
    name: 'broken-name',
  },
};
const brokenUserHook: HookFixture = {
  ...brokenProjectHook,
  source: 'user',
  hookKey: 'v1:PreToolUse:Bash:userbroken',
  config: {
    type: 'command',
    command: 'bash user-broken.sh',
    name: 'user-broken-name',
  },
};
const userHook: HookFixture = {
  ...projectHook,
  source: 'user',
  hookKey: 'v1:PreToolUse:Bash:user',
  config: { type: 'command', command: 'echo user-cmd', name: 'user-name' },
};

function findSwitch(label: string): HTMLElement {
  const el = container.querySelector(`[role="switch"][aria-label="${label}"]`);
  if (!el) throw new Error(`switch not found: ${label}`);
  return el as HTMLElement;
}

function findButton(text: string, scope: ParentNode = container): HTMLElement {
  const el = Array.from(scope.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (!el) throw new Error(`button not found: ${text}`);
  return el;
}

async function renderDialog(
  status: ReturnType<typeof statusWith>,
  props: Record<string, unknown> = {},
) {
  workspaceHooks.mockResolvedValue(status);
  updateWorkspaceHooksState.mockResolvedValue({
    scope: 'user',
    reloaded: true,
  });
  updateWorkspaceHooksStateQualified.mockResolvedValue({
    scope: 'workspace',
    reloaded: true,
  });
  deleteWorkspaceHook.mockResolvedValue({
    scope: 'user',
    hookKey: 'k',
    reloaded: true,
  });
  deleteWorkspaceHookQualified.mockResolvedValue({
    scope: 'workspace',
    hookKey: 'k',
    reloaded: true,
  });
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <WorkspaceHooksDialog workspaceCwd="/work/w" {...props} />
      </I18nProvider>,
    );
  });
  await vi.waitFor(() => {
    expect(container.textContent).toContain('PreToolUse');
  });
}

describe('WorkspaceHooksDialog management', () => {
  it('toggles disableAllHooks through the primary user scope by default', async () => {
    await renderDialog(statusWith([projectHook]));
    await act(async () => {
      findSwitch('Disable all hooks').click();
    });
    await vi.waitFor(() => {
      expect(updateWorkspaceHooksState).toHaveBeenCalledWith({
        scope: 'user',
        disableAllHooks: true,
      });
    });
    expect(updateWorkspaceHooksStateQualified).not.toHaveBeenCalled();
  });

  it('writes the master toggle to the scope supplying the effective value', async () => {
    await renderDialog(
      statusWith([projectHook], {
        allHooksDisabled: true,
        allHooksDisabledScope: 'workspace',
      }),
    );
    await act(async () => {
      findSwitch('Disable all hooks').click();
    });
    await vi.waitFor(() => {
      expect(updateWorkspaceHooksStateQualified).toHaveBeenCalledWith({
        scope: 'workspace',
        disableAllHooks: false,
      });
    });
    expect(updateWorkspaceHooksState).not.toHaveBeenCalled();
  });

  it.each(['bulk', 'enable'])(
    'reports partial success when only the second %s write fails',
    async (action) => {
      await renderDialog(
        statusWith(
          action === 'bulk'
            ? [brokenUserHook, brokenProjectHook]
            : [
                {
                  ...projectHook,
                  enabled: false,
                  disabledReason: 'disabled_by_key',
                  disabledScopes: ['user', 'workspace'],
                },
              ],
        ),
      );
      updateWorkspaceHooksStateQualified.mockRejectedValueOnce(
        new Error('workspace failed'),
      );
      await act(async () =>
        (action === 'bulk'
          ? findButton('Disable all broken hooks')
          : findSwitch('Enable hook')
        ).click(),
      );
      expect(updateWorkspaceHooksState).toHaveBeenCalledBefore(
        updateWorkspaceHooksStateQualified,
      );
      expect(workspaceHooks).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain('Some hook changes were saved');
    },
  );

  it('reports a first-write failure without claiming partial success', async () => {
    await renderDialog(statusWith([brokenUserHook, brokenProjectHook]));
    updateWorkspaceHooksState.mockRejectedValueOnce(new Error('user failed'));
    await act(async () => findButton('Disable all broken hooks').click());
    expect(updateWorkspaceHooksStateQualified).not.toHaveBeenCalled();
    expect(container.textContent).toContain(
      'The hooks change could not be saved',
    );
  });

  it('keeps a legacy exec row without a management key read-only', async () => {
    await renderDialog(
      statusWith([
        {
          ...brokenProjectHook,
          hookKey: undefined,
          config: {
            type: 'command',
            command: 'node',
            commandText: 'node missing.js',
          },
        },
      ]),
    );
    expect(container.textContent).toContain('node missing.js');
    expect(findSwitch('Disable hook').hasAttribute('disabled')).toBe(true);
    expect(container.querySelector('[aria-label="Delete"]')).toBeNull();
    expect(container.textContent).not.toContain('Disable all broken hooks');
    expect(container.textContent).not.toContain('legacy millisecond timeout');
  });

  it('scrolls the focused card inside its own shadow root', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    host.attachShadow({ mode: 'open' }).appendChild(container);
    const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
    try {
      await renderDialog(statusWith([projectHook, brokenProjectHook]), {
        focusHook: { name: 'broken-name', eventName: 'PreToolUse' },
      });
      const card = container.querySelector('[data-hook-focus="true"]');
      expect(card).not.toBeNull();
      expect(scroll.mock.contexts).toContain(card);
    } finally {
      scroll.mockRestore();
      host.remove();
    }
  });

  it('bulk-disables broken hooks grouped by settings scope', async () => {
    await renderDialog(
      statusWith([brokenProjectHook, brokenUserHook, projectHook]),
    );
    expect(
      container.querySelector('[data-testid="workspace-hooks-broken-banner"]'),
    ).not.toBeNull();
    expect(findButton('Disable all broken hooks').title).toContain(
      'Session hooks are not settings entries',
    );
    // The scope note is visible text, not only a hover title (touch users).
    expect(container.textContent).toContain(
      'Session hooks are not settings entries; the bulk action leaves them untouched.',
    );
    await act(async () => {
      findButton('Disable all broken hooks').click();
    });
    await vi.waitFor(() => {
      expect(updateWorkspaceHooksState).toHaveBeenCalledWith({
        scope: 'user',
        disable: ['v1:PreToolUse:Bash:userbroken'],
      });
      expect(updateWorkspaceHooksStateQualified).toHaveBeenCalledWith({
        scope: 'workspace',
        disable: ['v1:PreToolUse:Bash:broken'],
      });
    });
  });

  it('disables a project hook through the qualified workspace scope', async () => {
    await renderDialog(statusWith([projectHook]));
    await act(async () => {
      findSwitch('Disable hook').click();
    });
    await vi.waitFor(() => {
      expect(updateWorkspaceHooksStateQualified).toHaveBeenCalledWith({
        scope: 'workspace',
        disable: ['v1:PreToolUse:Bash:proj'],
      });
    });
  });

  it('enables a key-disabled hook and routes user hooks to the primary surface', async () => {
    await renderDialog(
      statusWith([
        {
          ...userHook,
          enabled: false,
          disabledReason: 'disabled_by_key',
          disabledScopes: ['user'],
        },
      ]),
    );
    expect(container.textContent).toContain('Disabled (not yet enforced)');
    await act(async () => {
      findSwitch('Enable hook').click();
    });
    await vi.waitFor(() => {
      expect(updateWorkspaceHooksState).toHaveBeenCalledWith({
        scope: 'user',
        enable: ['v1:PreToolUse:Bash:user'],
      });
    });
    expect(updateWorkspaceHooksStateQualified).not.toHaveBeenCalled();
  });

  it('locks a system master value, including false', async () => {
    await renderDialog(
      statusWith([projectHook], {
        allHooksDisabledScope: 'system',
        allHooksDisabled: false,
      }),
    );
    const master = findSwitch('Disable all hooks');
    expect(master.hasAttribute('disabled')).toBe(true);
    expect(container.textContent).toContain('Managed by system settings');
    master.click();
    expect(updateWorkspaceHooksState).not.toHaveBeenCalled();
    expect(updateWorkspaceHooksStateQualified).not.toHaveBeenCalled();
  });

  it('overrides system defaults in the workspace and explains restart for live sessions', async () => {
    await renderDialog(
      statusWith([projectHook], {
        allHooksDisabledScope: 'systemDefaults',
        allHooksDisabled: true,
        disabled: false,
      }),
    );
    expect(container.textContent).toContain('Restart the daemon');
    await act(async () => findSwitch('Disable all hooks').click());
    expect(updateWorkspaceHooksStateQualified).toHaveBeenCalledWith({
      scope: 'workspace',
      disableAllHooks: false,
    });
    expect(updateWorkspaceHooksState).not.toHaveBeenCalled();
  });

  it.each(
    [['workspace'], ['user', 'workspace']].map((disabledScopes) => ({
      disabledScopes,
    })),
  )(
    'clears exactly the owners $disabledScopes for a user card',
    async ({ disabledScopes }) => {
      await renderDialog(
        statusWith([
          {
            ...userHook,
            enabled: false,
            disabledReason: 'disabled_by_key',
            disabledScopes,
          },
        ]),
      );
      await act(async () => findSwitch('Enable hook').click());
      expect(
        updateWorkspaceHooksStateQualified,
      ).toHaveBeenCalledExactlyOnceWith({
        scope: 'workspace',
        enable: [userHook.hookKey],
      });
      if (disabledScopes.includes('user')) {
        expect(updateWorkspaceHooksState).toHaveBeenCalledExactlyOnceWith({
          scope: 'user',
          enable: [userHook.hookKey],
        });
      } else expect(updateWorkspaceHooksState).not.toHaveBeenCalled();
    },
  );

  it.each(['system', 'systemDefaults'])(
    'refuses partial enables with a %s owner',
    async (owner) => {
      await renderDialog(
        statusWith([
          {
            ...projectHook,
            enabled: false,
            disabledReason: 'disabled_by_key',
            disabledScopes: ['workspace', owner],
          },
        ]),
      );
      expect(findSwitch('Enable hook').hasAttribute('disabled')).toBe(true);
      expect(container.textContent).toContain('Managed by system settings');
      findSwitch('Enable hook').click();
      expect(updateWorkspaceHooksStateQualified).not.toHaveBeenCalled();
    },
  );

  it('excludes ambiguous entries from toggles, deletion and bulk writes', async () => {
    await renderDialog(
      statusWith([{ ...brokenProjectHook, ambiguous: true }, brokenUserHook]),
    );
    expect(findSwitch('Disable hook').hasAttribute('disabled')).toBe(true);
    expect(container.querySelectorAll('[aria-label="Delete"]')).toHaveLength(1);
    expect(container.textContent).toContain('Multiple entries share this key');
    expect(
      container.querySelector('[title="Script not found"]'),
    ).not.toBeNull();
    await act(async () => findButton('Disable all broken hooks').click());
    expect(updateWorkspaceHooksStateQualified).not.toHaveBeenCalled();
    expect(updateWorkspaceHooksState).toHaveBeenCalledWith({
      scope: 'user',
      disable: [brokenUserHook.hookKey],
    });
  });

  it.each([
    ['bareMode', 'Bare mode'],
    ['safeMode', 'Safe mode'],
    ['legacy_timeout', 'Legacy timeout'],
    ['broken', 'Broken hook'],
    ['allHooksDisabled', 'All hooks disabled'],
    ['untrusted', 'Untrusted workspace'],
    ['pendingApproval', 'Awaiting approval'],
    ['rejected', 'Approval denied'],
    ['registryDisabled', 'Disabled in registry'],
    ['otherReason', 'Disabled'],
  ])(
    'translates %s without offering an ineffective enable',
    async (disabledReason, label) => {
      await renderDialog(
        statusWith([{ ...projectHook, enabled: false, disabledReason }]),
      );
      expect(container.textContent).not.toContain(disabledReason);
      expect(
        container.querySelector('div.rounded-md.gap-1')?.textContent,
      ).toContain(label);
      expect(container.querySelector('[aria-label="Enable hook"]')).toBeNull();
    },
  );

  it('confirms user scope and deletes only on the primary surface', async () => {
    await renderDialog(statusWith([userHook]));
    await act(async () => findButton('Delete').click());
    const confirmation = document.querySelector('[role="alertdialog"]')!;
    expect(confirmation.textContent).toContain('Scope: User');
    expect(confirmation.textContent).not.toMatch(/~\/\.qwen|disable switch/);
    await act(async () =>
      findButton('Delete from settings', confirmation).click(),
    );
    expect(deleteWorkspaceHook).toHaveBeenCalledExactlyOnceWith({
      scope: 'user',
      hookKey: userHook.hookKey,
      eventName: userHook.eventName,
    });
    expect(deleteWorkspaceHookQualified).not.toHaveBeenCalled();
  });

  it('deletes a project hook only after confirmation', async () => {
    await renderDialog(statusWith([projectHook]));
    await act(async () => {
      findButton('Delete').click();
    });
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('Delete this hook?');
    });
    // Cancel keeps the entry.
    await act(async () => {
      findButton('Cancel', document.body).click();
    });
    expect(deleteWorkspaceHookQualified).not.toHaveBeenCalled();

    await act(async () => {
      findButton('Delete').click();
    });
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('Delete this hook?');
    });
    await act(async () => {
      findButton('Delete from settings', document.body).click();
    });
    await vi.waitFor(() => {
      expect(deleteWorkspaceHookQualified).toHaveBeenCalledWith({
        scope: 'workspace',
        hookKey: 'v1:PreToolUse:Bash:proj',
        eventName: 'PreToolUse',
      });
    });
  });

  it('offers no delete for extension hooks', async () => {
    await renderDialog(statusWith([{ ...projectHook, source: 'extensions' }]));
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (button) => button.textContent?.trim() === 'Delete',
      ),
    ).toBe(false);
  });

  it('uses localized source labels for Chinese filter chips', async () => {
    workspaceHooks.mockResolvedValue(statusWith([projectHook, userHook]));
    await act(async () =>
      root.render(
        <I18nProvider language="zh-CN">
          <WorkspaceHooksDialog workspaceCwd="/work/w" />
        </I18nProvider>,
      ),
    );
    expect(findButton('用户')).toBeDefined();
    expect(findButton('项目')).toBeDefined();
  });

  it('filters to broken hooks via the chip', async () => {
    await renderDialog(statusWith([projectHook, brokenProjectHook]));
    await act(async () => {
      findButton('Broken').click();
    });
    expect(container.textContent).toContain('bash broken-cmd.sh');
    expect(container.textContent).not.toContain('echo proj-cmd');
  });

  it('highlights the focused hook when opened from statistics', async () => {
    await renderDialog(statusWith([projectHook, brokenProjectHook]), {
      focusHook: { name: 'broken-name', eventName: 'PreToolUse' },
    });
    const focused = container.querySelector('[data-hook-focus="true"]');
    expect(focused).not.toBeNull();
    expect(focused?.textContent).toContain('bash broken-cmd.sh');
  });

  it('routes a user-owned disable on a project card to the primary surface', async () => {
    await renderDialog(
      statusWith([
        {
          ...projectHook,
          enabled: false,
          disabledReason: 'disabled_by_key',
          disabledScopes: ['user'],
        },
      ]),
    );
    await act(async () => findSwitch('Enable hook').click());
    expect(updateWorkspaceHooksState).toHaveBeenCalledExactlyOnceWith({
      scope: 'user',
      enable: [projectHook.hookKey],
    });
    expect(updateWorkspaceHooksStateQualified).not.toHaveBeenCalled();
  });

  it.each([
    ['command #3', ''],
    ['my hook', ' my\n hook '],
  ])(
    'matches lifecycle label %s by event, source and type',
    async (name, raw) => {
      const config = { type: 'command', name: raw, command: 'target' };
      await renderDialog(
        statusWith([
          { ...projectHook, config: { ...config, command: 'wrong' } },
          { ...userHook, config },
        ]),
        {
          focusHook: {
            name,
            eventName: 'PreToolUse',
            source: 'user',
            hookType: 'command',
          },
        },
      );
      expect(
        container.querySelector('[data-hook-focus="true"]')?.textContent,
      ).toContain('target');
    },
  );

  it('offers no disable switch for ephemeral session hooks', async () => {
    await renderDialog(
      statusWith([
        {
          ...brokenProjectHook,
          source: 'session',
          hookKey: 'v1:PreToolUse:Bash:session',
        },
      ]),
    );
    expect(container.textContent).toContain('Script not found');
    expect(
      container.querySelector('[role="switch"][aria-label="Disable hook"]'),
    ).toBeNull();
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (button) => button.textContent?.trim() === 'Disable all broken hooks',
      ),
    ).toBe(false);
  });

  it('bulk-disables only settings-backed broken hooks', async () => {
    await renderDialog(
      statusWith([
        {
          ...brokenProjectHook,
          source: 'session',
          hookKey: 'v1:PreToolUse:Bash:session',
        },
        brokenProjectHook,
      ]),
    );
    await act(async () => {
      findButton('Disable all broken hooks').click();
    });
    await vi.waitFor(() => {
      expect(updateWorkspaceHooksStateQualified).toHaveBeenCalledWith({
        scope: 'workspace',
        disable: ['v1:PreToolUse:Bash:broken'],
      });
    });
    expect(updateWorkspaceHooksState).not.toHaveBeenCalled();
  });
});

describe('hooks manage registry contract', () => {
  it('registers and removes the interactive dialog', async () => {
    const { registerHooksManageDialog, getHooksManageDialog } = await import(
      '../messages/hook-manage-dialog'
    );
    registerHooksManageDialog(WorkspaceHooksDialog);
    expect(getHooksManageDialog()).toBe(WorkspaceHooksDialog);
    registerHooksManageDialog(undefined);
    expect(getHooksManageDialog()).toBeUndefined();
  });
});
