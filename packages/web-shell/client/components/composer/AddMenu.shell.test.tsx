// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { AddMenu, type AddMenuProps } from './AddMenu';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
let container: HTMLDivElement | null = null;
let portalRoot: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  portalRoot?.remove();
  root = null;
  container = null;
  portalRoot = null;
});
function workspaceActions() {
  return {
    listDirectory: vi.fn().mockResolvedValue([]),
    globWorkspace: vi.fn().mockResolvedValue({ matches: [] }),
    listSessionReferences: vi.fn().mockResolvedValue([]),
    loadExtensionsStatus: vi.fn().mockResolvedValue({ extensions: [] }),
    loadMcpStatus: vi.fn().mockResolvedValue({ servers: [] }),
  };
}
function baseProps(overrides: Partial<AddMenuProps> = {}): AddMenuProps {
  return {
    availabilityKey: 'default',
    addFileAvailable: true,
    uploadAvailable: true,
    onAddFiles: vi.fn(),
    onFilePickerCancel: vi.fn(),
    onInsertReference: vi.fn(),
    onPrependSkill: vi.fn(),
    getWorkspaceActions: workspaceActions,
    skills: [],
    ...overrides,
  };
}
function renderWith(props: AddMenuProps): void {
  container = document.createElement('div');
  portalRoot = document.createElement('div');
  portalRoot.dataset.webShellPortalRoot = '';
  document.body.appendChild(container);
  document.body.appendChild(portalRoot);
  root = createRoot(container);
  act(() =>
    root!.render(
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <I18nProvider language="en">
          <AddMenu {...props} />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    ),
  );
}
function rerenderWith(props: AddMenuProps): void {
  act(() =>
    root!.render(
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <I18nProvider language="en">
          <AddMenu {...props} />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    ),
  );
}
async function openMenu(): Promise<void> {
  const trigger = container!.querySelector(
    '[data-testid="composer-add-menu-trigger"]',
  ) as HTMLButtonElement;
  await act(async () => {
    trigger.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
    trigger.dispatchEvent(
      new MouseEvent('click', { bubbles: true, button: 0 }),
    );
  });
}
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}
function menuItem(testId: string): HTMLElement | null {
  return portalRoot!.querySelector(`[data-testid="${testId}"]`);
}
function mobileProps(overrides: Partial<AddMenuProps> = {}): AddMenuProps {
  return baseProps({
    getWorkspaceActions: workspaceActions,
    skills: [],
    onSkillsOpenChange: vi.fn(),
    mobileActions: {
      commands: [{ name: 'goal', description: 'Set a goal' }],
      onHistory: vi.fn(),
      onToggleShell: vi.fn(),
      shellMode: false,
      onLiveVoice: vi.fn(),
    },
    ...overrides,
  });
}
describe('AddMenu shell mode', () => {
  it('renders the desktop Run command entry with description and shortcut', async () => {
    const onToggle = vi.fn();
    renderWith(
      baseProps({
        btw: { onSelect: vi.fn() },
        plan: { checked: false, onToggle: vi.fn() },
        workflow: {
          workflowModeStatus: 'ready',
          workflowMode: { requested: false, available: true, effective: false },
          onWorkflowModeChange: vi.fn(),
        },
        onHistory: vi.fn(),
        shell: { active: false, onToggle },
      }),
    );
    await openMenu();
    const ordered = [
      'composer-add-menu-btw',
      'composer-add-menu-shell',
      'composer-add-menu-history',
      'composer-add-menu-plan',
      'composer-add-menu-workflow',
    ];
    const order = Array.from(
      portalRoot!.querySelectorAll('[data-testid^="composer-add-menu-"]'),
    )
      .map((element) => element.getAttribute('data-testid'))
      .filter((id): id is string => id !== null && ordered.includes(id));
    expect(order).toEqual(ordered);
    const row = menuItem('composer-add-menu-shell')!;
    expect(row).not.toBeNull();
    expect(row.getAttribute('aria-label')).toBe('Run command');
    expect(row.getAttribute('aria-checked')).toBe('false');
    expect(row.textContent).toContain('Run command');
    expect(row.textContent).toContain('Run a shell command directly');
    expect(row.textContent).toContain('!');
    expect(row.querySelector('svg')).not.toBeNull();
    const describedBy = row.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toBe(
      'Run a shell command directly',
    );
    await act(async () => row.click());
    await settle();
    expect(onToggle).toHaveBeenCalledOnce();
  });
  it('shows selected exit state and hides incompatible desktop items in shell mode', async () => {
    const props = baseProps({
      btw: { onSelect: vi.fn() },
      plan: { checked: false, onToggle: vi.fn() },
      workflow: {
        workflowModeStatus: 'ready',
        workflowMode: { requested: false, available: true, effective: false },
        onWorkflowModeChange: vi.fn(),
      },
      onHistory: vi.fn(),
      shell: { active: true, onToggle: vi.fn() },
      getWorkspaceActions: workspaceActions,
      onSkillsOpenChange: vi.fn(),
    });
    renderWith(props);
    await openMenu();
    for (const id of [
      'file',
      'reference-file',
      'sessions',
      'extensions',
      'mcp',
      'skills',
      'btw',
      'plan',
      'workflow',
    ]) {
      expect(menuItem(`composer-add-menu-${id}`)).toBeNull();
    }
    const shell = menuItem('composer-add-menu-shell')!;
    expect(shell.getAttribute('aria-label')).toBe('Exit shell mode');
    expect(shell.getAttribute('aria-checked')).toBe('true');
    expect(shell.textContent).toContain('Exit shell mode');
    expect(menuItem('composer-add-menu-history')).not.toBeNull();
    rerenderWith({ ...props, shell: { active: false, onToggle: vi.fn() } });
    expect(
      menuItem('composer-add-menu-shell')!.getAttribute('aria-label'),
    ).toBe('Run command');
  });
  it('shows the mobile shell entry with the same copy and respects shellEnabled', async () => {
    renderWith(mobileProps());
    await openMenu();
    const shell = menuItem('composer-add-menu-shell')!;
    expect(shell).not.toBeNull();
    expect(shell.getAttribute('aria-label')).toBe('Run command');
    expect(shell.getAttribute('aria-pressed')).toBe('false');
    expect(shell.textContent).toContain('Run command');
    expect(shell.textContent).toContain('Run a shell command directly');
    expect(shell.querySelector('svg')).not.toBeNull();
    expect(portalRoot!.textContent).toContain('Photos');
    unmountAndReset();
    renderWith(
      mobileProps({
        mobileActions: {
          commands: [],
          onHistory: vi.fn(),
          onToggleShell: vi.fn(),
          shellMode: false,
          shellEnabled: false,
        },
      }),
    );
    await openMenu();
    expect(menuItem('composer-add-menu-shell')).toBeNull();
  });
  it('hides incompatible mobile items and shows exit state in shell mode', async () => {
    const onToggle = vi.fn();
    const props = mobileProps({
      btw: { onSelect: vi.fn() },
      plan: { checked: false, onToggle: vi.fn() },
      workflow: {
        workflowModeStatus: 'ready',
        workflowMode: { requested: false, available: true, effective: false },
        onWorkflowModeChange: vi.fn(),
      },
      getWorkspaceActions: workspaceActions,
      onSkillsOpenChange: vi.fn(),
      mobileActions: {
        commands: [{ name: 'goal', description: 'Set a goal' }],
        onHistory: vi.fn(),
        onToggleShell: onToggle,
        shellMode: true,
        onLiveVoice: vi.fn(),
      },
    });
    renderWith(props);
    await openMenu();
    for (const id of [
      'composer-add-menu-reference-file',
      'composer-add-menu-sessions',
      'composer-add-menu-extensions',
      'composer-add-menu-mcp',
      'composer-add-menu-skills',
      'composer-add-menu-btw',
      'composer-add-menu-plan',
      'composer-add-menu-workflow',
    ]) {
      expect(menuItem(id)).toBeNull();
    }
    for (const text of [
      'Photos',
      'Take photo',
      'Attach files',
      'Upload to workspace',
      'All commands',
      'Open Live Voice',
    ]) {
      const row = Array.from(portalRoot!.querySelectorAll('button')).find(
        (button) => button.textContent === text,
      );
      expect(row).toBeUndefined();
    }
    const shell = menuItem('composer-add-menu-shell')!;
    expect(shell.getAttribute('aria-label')).toBe('Exit shell mode');
    expect(shell.getAttribute('aria-pressed')).toBe('true');
    expect(shell.textContent).toContain('Exit shell mode');
    expect(portalRoot!.textContent).toContain('Input history');
    await act(async () => shell.click());
    await settle();
    expect(onToggle).toHaveBeenCalledOnce();
  });
  it('disables the add trigger when disabled shell mode hides the workflow row', async () => {
    const workflow = {
      workflowModeStatus: 'ready' as const,
      workflowMode: { requested: false, available: true, effective: false },
      onWorkflowModeChange: vi.fn(),
    };
    renderWith(
      baseProps({
        disabled: true,
        workflow,
        shell: { active: true, onToggle: vi.fn() },
      }),
    );
    const desktopTrigger = container!.querySelector(
      '[data-testid="composer-add-menu-trigger"]',
    ) as HTMLButtonElement;
    expect(desktopTrigger.disabled).toBe(true);
    unmountAndReset();
    renderWith(
      mobileProps({
        disabled: true,
        workflow,
        mobileActions: {
          commands: [],
          onHistory: vi.fn(),
          onToggleShell: vi.fn(),
          shellMode: true,
        },
      }),
    );
    const mobileTrigger = container!.querySelector(
      '[data-testid="composer-add-menu-trigger"]',
    ) as HTMLButtonElement;
    expect(mobileTrigger.disabled).toBe(true);
  });
  it('keeps the exit row and input history reachable in simple mode while shell mode is active', async () => {
    const onToggle = vi.fn();
    renderWith(
      mobileProps({
        simpleMode: true,
        mobileActions: {
          commands: [],
          onHistory: vi.fn(),
          onToggleShell: onToggle,
          shellMode: true,
        },
        shell: { active: true, onToggle },
      }),
    );
    await openMenu();
    const shell = menuItem('composer-add-menu-shell')!;
    expect(shell).not.toBeNull();
    expect(shell.getAttribute('aria-label')).toBe('Exit shell mode');
    expect(portalRoot!.textContent).toContain('Input history');
  });
  it('hides the mobile empty state alongside shell rows in simple mode', async () => {
    const emptyMobileSimple = (shellMode: boolean) =>
      mobileProps({
        simpleMode: true,
        addFileAvailable: false,
        uploadAvailable: false,
        getWorkspaceActions: () => undefined,
        onSkillsOpenChange: undefined,
        skills: [],
        mobileActions: {
          commands: [],
          onHistory: vi.fn(),
          onToggleShell: vi.fn(),
          shellMode,
        },
      });
    renderWith(emptyMobileSimple(false));
    await openMenu();
    expect(menuItem('composer-add-menu-empty')).not.toBeNull();
    expect(menuItem('composer-add-menu-shell')).toBeNull();
    unmountAndReset();
    renderWith(emptyMobileSimple(true));
    await openMenu();
    expect(menuItem('composer-add-menu-empty')).toBeNull();
    expect(menuItem('composer-add-menu-shell')).not.toBeNull();
    expect(portalRoot!.textContent).toContain('Input history');
  });
  it('hides the desktop Run command row and keeps empty state in the simple composer variant', async () => {
    const onToggle = vi.fn();
    const emptyDesktopSimple = (active: boolean) =>
      baseProps({
        simpleMode: true,
        addFileAvailable: false,
        uploadAvailable: false,
        getWorkspaceActions: () => undefined,
        onSkillsOpenChange: undefined,
        skills: [],
        shell: { active, onToggle },
      });
    renderWith(emptyDesktopSimple(false));
    await openMenu();
    expect(menuItem('composer-add-menu-shell')).toBeNull();
    expect(menuItem('composer-add-menu-empty')).not.toBeNull();
    unmountAndReset();
    renderWith(emptyDesktopSimple(true));
    await openMenu();
    expect(menuItem('composer-add-menu-empty')).toBeNull();
    expect(
      menuItem('composer-add-menu-shell')?.getAttribute('aria-label'),
    ).toBe('Exit shell mode');
  });
});
function unmountAndReset() {
  act(() => root?.unmount());
  container?.remove();
  portalRoot?.remove();
  root = null;
  container = null;
  portalRoot = null;
}
