// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { getTranslator, I18nProvider, type WebShellLanguage } from '../../i18n';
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

function baseProps(overrides: Partial<AddMenuProps> = {}): AddMenuProps {
  return {
    availabilityKey: 'default',
    addFileAvailable: true,
    uploadAvailable: false,
    onAddFiles: vi.fn(),
    onFilePickerCancel: vi.fn(),
    onInsertReference: vi.fn(),
    onPrependSkill: vi.fn(),
    getWorkspaceActions: () => undefined,
    skills: [],
    ...overrides,
  };
}

function render(ui?: ReactNode): AddMenuProps {
  const props = baseProps();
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
          {ui ?? <AddMenu {...props} />}
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    ),
  );
  return props;
}

function renderWith(
  props: AddMenuProps,
  language: WebShellLanguage = 'en',
): void {
  container = document.createElement('div');
  portalRoot = document.createElement('div');
  portalRoot.dataset.webShellPortalRoot = '';
  document.body.appendChild(container);
  document.body.appendChild(portalRoot);
  root = createRoot(container);
  act(() =>
    root!.render(
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <I18nProvider language={language}>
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
  expect(trigger).not.toBeNull();
  await act(async () => {
    trigger.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
    trigger.dispatchEvent(
      new MouseEvent('click', { bubbles: true, button: 0 }),
    );
  });
}

function menuItem(testId: string): HTMLElement | null {
  return portalRoot!.querySelector(`[data-testid="${testId}"]`);
}

async function openSubmenu(triggerTestId: string): Promise<void> {
  const subTrigger = menuItem(triggerTestId);
  expect(subTrigger).not.toBeNull();
  await act(async () => {
    subTrigger!.dispatchEvent(
      new MouseEvent('click', { bubbles: true, button: 0 }),
    );
  });
}

async function typeIntoSearch(testId: string, value: string): Promise<void> {
  const input = menuItem(testId) as HTMLInputElement;
  expect(input).not.toBeNull();
  const setValue = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )!.set!;
  await act(async () => {
    setValue.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  // Let the search debounce and the provider promise settle.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
  });
}

// Wait out an immediate (zero-debounce) provider search, or the menu's
// post-unmount focus-restore timeout.
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

describe('AddMenu', () => {
  it.each([
    ['en', false],
    ['zh-CN', false],
    ['en', true],
    ['zh-CN', true],
  ] as const)(
    'renders visible labels and linked descriptions in %s (mobile: %s)',
    async (language, mobile) => {
      renderWith(
        baseProps({
          getWorkspaceActions: () => ({
            listDirectory: vi.fn().mockResolvedValue([]),
            loadExtensionsStatus: vi.fn(),
            loadMcpStatus: vi.fn(),
          }),
          onSkillsOpenChange: vi.fn(),
          ...(mobile
            ? {
                mobileActions: {
                  commands: [],
                  onHistory: vi.fn(),
                  onToggleShell: vi.fn(),
                  shellMode: false,
                },
              }
            : {}),
        }),
        language,
      );
      await openMenu();
      const t = getTranslator(language);
      for (const [testId, key] of [
        ['file', 'file'],
        ['reference-file', 'referenceFile'],
        ['extensions', 'extensions'],
        ['mcp', 'mcp'],
        ['skills', 'skills'],
      ] as const) {
        if (mobile && key === 'file') continue;
        const row = menuItem(`composer-add-menu-${testId}`)!;
        const label = t(`composerAdd.${key}.label`);
        const description =
          key === 'file'
            ? t('composer.dropChoice.reference')
            : t(`composerAdd.${key}.description`);
        expect(row.textContent).toBe(`${label}${description}`);
        expect(row.getAttribute('aria-label')).toBe(label);
        const descriptionId = row.getAttribute('aria-describedby');
        expect(descriptionId).toBeTruthy();
        expect(document.getElementById(descriptionId!)?.textContent).toBe(
          description,
        );
      }
    },
  );

  it('renders a "+" trigger with an add-to-message label', () => {
    render();
    const trigger = container!.querySelector(
      '[data-testid="composer-add-menu-trigger"]',
    ) as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();
    expect(trigger!.getAttribute('aria-label')).toBe('Add to message');
    expect(trigger!.hasAttribute('data-tooltip')).toBe(false);
  });

  it('is disabled when the composer is disabled', () => {
    renderWith(baseProps({ disabled: true }));
    const trigger = container!.querySelector(
      '[data-testid="composer-add-menu-trigger"]',
    ) as HTMLButtonElement;
    expect(trigger.disabled).toBe(true);
  });

  it('returns keyboard focus to the trigger after Escape', async () => {
    render();
    await openMenu();
    await act(async () => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    // The menu restores focus from a timeout after it unmounts, which a
    // zero-delay wait of our own only sometimes loses to.
    await settle();
    expect(document.activeElement).toBe(
      container!.querySelector('[data-testid="composer-add-menu-trigger"]'),
    );
  });

  it('lets an outside editor click close the menu without restoring trigger focus', async () => {
    render(
      <>
        <textarea data-editor />
        <AddMenu {...baseProps()} />
      </>,
    );
    await openMenu();
    const editor = container!.querySelector<HTMLElement>('[data-editor]')!;
    const trigger = container!.querySelector<HTMLElement>(
      '[data-testid="composer-add-menu-trigger"]',
    )!;
    await act(async () => {
      editor.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      editor.focus();
      editor.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // Long enough to catch a focus restore that arrives from the menu's
    // post-unmount timeout, which is what this asserts does not happen.
    await settle();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(editor);
  });

  it('opens to an empty-state row when no inner capability is available', async () => {
    renderWith(
      baseProps({
        addFileAvailable: false,
        getWorkspaceActions: () => undefined,
        skills: [],
      }),
    );
    await openMenu();
    const empty = menuItem('composer-add-menu-empty');
    expect(empty).not.toBeNull();
    expect(empty!.textContent).toBe('No add actions are available here');
  });

  const planControl = (
    overrides: Partial<NonNullable<AddMenuProps['plan']>> = {},
  ): NonNullable<AddMenuProps['plan']> => ({
    checked: false,
    onToggle: vi.fn(),
    ...overrides,
  });

  it('requests a change without optimistically changing the confirmed value', async () => {
    const onWorkflowModeChange = vi.fn();
    renderWith(
      baseProps({
        workflow: {
          workflowModeStatus: 'ready',
          workflowMode: { requested: false, available: true, effective: false },
          onWorkflowModeChange,
        },
      }),
    );
    await openMenu();
    expect(
      menuItem('composer-add-menu-workflow')!.querySelector(
        '[data-workflow-summary]',
      )?.textContent,
    ).toBe('Let new tasks use workflows');
    await act(async () => menuItem('composer-add-menu-workflow')!.click());
    await settle();
    expect(onWorkflowModeChange).toHaveBeenCalledExactlyOnceWith(true);
    await openMenu();
    expect(
      menuItem('composer-add-menu-workflow')!.getAttribute('aria-checked'),
    ).toBe('false');
  });

  it('labels the workflow menu item in Chinese', async () => {
    renderWith(
      baseProps({
        workflow: {
          workflowModeStatus: 'ready',
          workflowMode: {
            requested: false,
            available: true,
            effective: false,
          },
          onWorkflowModeChange: vi.fn(),
        },
      }),
      'zh-CN',
    );
    await openMenu();
    const row = menuItem('composer-add-menu-workflow')!;
    const label = row.querySelector('.truncate')?.textContent ?? '';
    const aria = row.getAttribute('aria-label') ?? '';
    expect(label).toBe('工作流');
    expect(aria).toBe('工作流模式');
    expect(aria).toContain(label);
  });

  it.each([false, true])(
    'toggles Workflow from the menu (simple: %s)',
    async (simpleMode) => {
      const onWorkflowModeChange = vi.fn();
      renderWith(
        baseProps({
          simpleMode,
          workflow: {
            workflowModeStatus: 'ready',
            workflowMode: {
              requested: true,
              available: false,
              effective: false,
              reason: 'workflow_unavailable',
            },
            onWorkflowModeChange,
          },
        }),
      );
      await openMenu();
      const row = menuItem('composer-add-menu-workflow')!;
      expect(row.getAttribute('role')).toBe('menuitemcheckbox');
      expect(row.getAttribute('aria-checked')).toBe('true');
      expect(row.textContent).toContain('The Workflow tool is unavailable');
      await act(async () => row.click());
      await settle();
      expect(onWorkflowModeChange).toHaveBeenCalledExactlyOnceWith(false);
      expect(menuItem('composer-add-menu-workflow')).toBeNull();
    },
  );

  it.each(['unbound', 'syncing', 'unknown', 'ready'] as const)(
    'keeps %s Workflow state visible and disabled',
    async (workflowModeStatus) => {
      const onWorkflowModeChange = vi.fn();
      renderWith(
        baseProps({
          workflow: {
            workflowModeStatus,
            workflowMode: {
              requested: false,
              available: false,
              effective: false,
            },
            onWorkflowModeChange,
          },
        }),
      );
      await openMenu();
      const row = menuItem('composer-add-menu-workflow')!;
      expect(row.getAttribute('data-disabled')).toBe('');
      await act(async () => row.click());
      expect(onWorkflowModeChange).not.toHaveBeenCalled();
    },
  );

  it('omits unsupported Workflow and keeps pending writes disabled', async () => {
    const props = baseProps({
      workflow: { workflowModeStatus: 'unsupported' },
    });
    renderWith(props);
    await openMenu();
    expect(menuItem('composer-add-menu-workflow')).toBeNull();
    rerenderWith({
      ...props,
      workflow: {
        workflowModeStatus: 'ready',
        workflowModePending: true,
        workflowMode: { requested: true, available: true, effective: true },
        onWorkflowModeChange: vi.fn(),
      },
    });
    const row = menuItem('composer-add-menu-workflow')!;
    expect(row.getAttribute('aria-busy')).toBe('true');
    expect(row.getAttribute('data-disabled')).toBe('');
    expect(row.textContent).toContain('Updating Workflow mode');
  });

  it('omits the Plan entry unless the host supplies one', async () => {
    renderWith(baseProps());
    await openMenu();
    // The menu is open, so the missing entry is not an unopened menu.
    expect(menuItem('composer-add-menu-file')).not.toBeNull();
    expect(menuItem('composer-add-menu-plan')).toBeNull();
  });

  it('hides a host-supplied Plan entry in the simple desktop menu', async () => {
    renderWith(baseProps({ simpleMode: true, plan: planControl() }));
    await openMenu();
    expect(menuItem('composer-add-menu-file')).not.toBeNull();
    expect(menuItem('composer-add-menu-plan')).toBeNull();
  });

  it('keeps the Plan entry when no add action is available', async () => {
    renderWith(
      baseProps({
        addFileAvailable: false,
        getWorkspaceActions: () => undefined,
        skills: [],
        plan: planControl({ checked: true }),
      }),
    );
    await openMenu();
    expect(menuItem('composer-add-menu-empty')).not.toBeNull();
    const plan = menuItem('composer-add-menu-plan')!;
    expect(plan.getAttribute('role')).toBe('menuitemcheckbox');
    expect(plan.getAttribute('aria-checked')).toBe('true');
    expect(plan.textContent).toBe('Plan modePlan first, run after you approve');
    const description = Array.from(plan.querySelectorAll('span')).find(
      (element) => element.textContent === 'Plan first, run after you approve',
    )!;
    expect(description).toBeDefined();
    expect(
      plan.querySelector('[data-checked]')?.getAttribute('data-checked'),
    ).toBe('true');
    expect(plan.querySelector('button, [role="switch"]')).toBeNull();
  });

  it('puts the Plan entry last and states why it is disabled', async () => {
    const onToggle = vi.fn();
    renderWith(
      baseProps({
        skills: [{ name: 'review', description: '' }],
        plan: planControl({ disabled: true, onToggle }),
      }),
    );
    await openMenu();
    const rows = portalRoot!.querySelectorAll('[role^="menuitem"]');
    const plan = menuItem('composer-add-menu-plan')!;
    expect(rows[rows.length - 1]).toBe(plan);
    // A separator keeps the mode row apart from the add actions.
    expect(plan.previousElementSibling?.getAttribute('role')).toBe('separator');
    expect(plan.querySelector('span[style*="mode-icon-url"]')).not.toBeNull();
    expect(plan.hasAttribute('data-disabled')).toBe(true);
    expect(plan.textContent).toContain('Switching mode');
    expect(
      plan.querySelector('[data-checked]')?.getAttribute('data-checked'),
    ).toBe('false');
    await act(async () => {
      plan.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    });
    await settle();
    expect(onToggle).not.toHaveBeenCalled();
    // A disabled row does not close the menu either.
    expect(menuItem('composer-add-menu-plan')).not.toBeNull();
  });

  it('localizes the Plan row, including the reason it is disabled', async () => {
    renderWith(baseProps({ plan: planControl({ disabled: true }) }), 'zh-CN');
    await openMenu();
    // Read from the catalog, so a literal in place of t() goes red.
    const zh = getTranslator('zh-CN');
    // The catalog oracle cannot see a key dropped from zh-CN: the translator
    // falls back to English on both sides. Pin that the keys are translated.
    const en = getTranslator('en');
    for (const key of [
      'composerAdd.plan.label',
      'composerAdd.plan.description',
      'composerAdd.plan.busy',
    ] as const) {
      expect(zh(key)).not.toBe(en(key));
    }
    expect(menuItem('composer-add-menu-plan')!.textContent).toBe(
      `${zh('composerAdd.plan.label')}${zh(
        'composerAdd.plan.description',
      )}${zh('composerAdd.plan.busy')}`,
    );
  });

  it('closes on a Plan choice and toggles once without refocusing the trigger', async () => {
    const onToggle = vi.fn();
    renderWith(baseProps({ plan: planControl({ onToggle }) }));
    await openMenu();
    expect(menuItem('composer-add-menu-plan')!.textContent).not.toContain(
      'Switching mode',
    );
    await act(async () => {
      menuItem('composer-add-menu-plan')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0 }),
      );
    });
    await settle();
    expect(onToggle).toHaveBeenCalledOnce();
    expect(menuItem('composer-add-menu-plan')).toBeNull();
    expect(document.activeElement).not.toBe(
      container!.querySelector('[data-testid="composer-add-menu-trigger"]'),
    );
  });

  it('shows Sessions when it is the only available add action', async () => {
    renderWith(
      baseProps({
        addFileAvailable: false,
        getWorkspaceActions: () => ({ listSessionReferences: async () => [] }),
      }),
    );
    await openMenu();
    expect(menuItem('composer-add-menu-empty')).toBeNull();
    await openSubmenu('composer-add-menu-sessions');
    const search = menuItem('composer-add-menu-sessions-search');
    expect(search?.getAttribute('aria-label')).toBe('Search sessions');
    expect(document.activeElement).toBe(search);
  });

  it('omits Sessions when other add actions are available without it', async () => {
    renderWith(
      baseProps({
        getWorkspaceActions: () => ({
          globWorkspace: async () => ({ matches: [] }),
          loadExtensionsStatus: async () => ({ extensions: [] }),
          loadMcpStatus: async () => ({ servers: [] }),
        }),
        skills: [{ name: 'review', description: '' }],
      }),
    );
    await openMenu();
    expect(menuItem('composer-add-menu-file')).not.toBeNull();
    expect(menuItem('composer-add-menu-reference-file')).not.toBeNull();
    expect(menuItem('composer-add-menu-sessions')).toBeNull();
    expect(menuItem('composer-add-menu-extensions')).not.toBeNull();
    expect(menuItem('composer-add-menu-mcp')).not.toBeNull();
    expect(menuItem('composer-add-menu-skills')).not.toBeNull();
    expect(menuItem('composer-add-menu-empty')).toBeNull();
  });

  it.each([false, true])(
    'keeps the photo picker without offering spreadsheets for image-only hosts (mobile %s)',
    async (mobile) => {
      const props = mobile ? mobileProps : baseProps;
      renderWith(props({ imagesOnly: true }));
      await openMenu();
      expect(portalRoot!.textContent).toContain('Photos');
      expect(portalRoot!.textContent).not.toMatch(/Excel|CSV|Attach files/);
      expect(menuItem('composer-add-menu-file')).toBeNull();
      expect(
        container!.querySelector<HTMLInputElement>('input[type=file]')?.accept,
      ).toBe('image/*');
    },
  );

  it('explains spreadsheets without suggesting an unavailable workspace', async () => {
    renderWith(baseProps({ uploadLimit: 50 * 1024 * 1024 }));
    await openMenu();
    await openSubmenu('composer-add-menu-file');
    expect(portalRoot!.textContent).toContain('UTF-8 CSV/TSV');
    expect(portalRoot!.textContent).not.toContain('50 MiB');
    expect(portalRoot!.textContent).not.toContain('save the file');
  });

  it.each([
    [false, true],
    [false, false],
    [true, true],
    [true, false],
  ])(
    'uses available file destinations (mobile %s, attach %s)',
    async (mobile, attach) => {
      const props = mobile ? mobileProps : baseProps;
      renderWith(
        props({
          addFileAvailable: attach,
          uploadAvailable: true,
          uploadLimit: 3 * 1024 * 1024,
        }),
      );
      await openMenu();
      if (!mobile) {
        const trigger = menuItem('composer-add-menu-file')!;
        const t = getTranslator('en');
        expect(
          document.getElementById(trigger.getAttribute('aria-describedby')!)
            ?.textContent,
        ).toBe(
          t(
            attach
              ? 'composerAdd.file.description'
              : 'composer.dropChoice.upload',
          ),
        );
        await openSubmenu('composer-add-menu-file');
      }
      expect(portalRoot!.textContent).toContain('3 MiB');
      expect(portalRoot!.textContent?.includes('8 MiB per file')).toBe(attach);
    },
  );

  it('picks files through the hidden input and reports them', async () => {
    const props = baseProps();
    renderWith(props);
    await openMenu();
    await openSubmenu('composer-add-menu-file');
    const item = menuItem('composer-add-menu-file-attach') as HTMLElement;
    await act(async () => {
      item.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    });
    const input = container!.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    expect(input).not.toBeNull();
    const file = new File(['hello'], 'a.txt', { type: 'text/plain' });
    Object.defineProperty(input, 'files', {
      value: [file],
      configurable: true,
    });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(props.onAddFiles).toHaveBeenCalledWith([file], 'attach');
  });

  it('routes the upload submenu choice separately', async () => {
    const props = baseProps({ uploadAvailable: true });
    renderWith(props);
    await openMenu();
    await openSubmenu('composer-add-menu-file');
    const item = menuItem('composer-add-menu-file-upload') as HTMLElement;
    await act(async () => {
      item.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    });
    const input = container!.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    const file = new File(['hello'], 'a.txt', { type: 'text/plain' });
    Object.defineProperty(input, 'files', {
      value: [file],
      configurable: true,
    });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(props.onAddFiles).toHaveBeenCalledWith([file], 'upload');
  });

  it('drops a pending attachment when its capability becomes unavailable', async () => {
    const props = baseProps();
    renderWith(props);
    await openMenu();
    await openSubmenu('composer-add-menu-file');
    await act(async () => {
      menuItem('composer-add-menu-file-attach')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0 }),
      );
    });
    const input =
      container!.querySelector<HTMLInputElement>('input[type="file"]')!;

    rerenderWith({ ...props, addFileAvailable: false });
    const file = new File(['hello'], 'a.txt', { type: 'text/plain' });
    Object.defineProperty(input, 'files', {
      value: [file],
      configurable: true,
    });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(props.onAddFiles).not.toHaveBeenCalled();
  });

  it('replaces a pending picker and keeps cancel handling after availability changes', async () => {
    const props = baseProps({ availabilityKey: 'available' });
    renderWith(props);
    await openMenu();
    await openSubmenu('composer-add-menu-file');
    await act(async () => {
      menuItem('composer-add-menu-file-attach')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0 }),
      );
    });
    const staleInput =
      container!.querySelector<HTMLInputElement>('input[type="file"]')!;

    rerenderWith({ ...props, availabilityKey: 'unavailable' });
    expect(staleInput.isConnected).toBe(false);
    expect(props.onFilePickerCancel).toHaveBeenCalledTimes(1);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    });

    await openMenu();
    await openSubmenu('composer-add-menu-file');
    await act(async () => {
      menuItem('composer-add-menu-file-attach')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0 }),
      );
    });
    const currentInput =
      container!.querySelector<HTMLInputElement>('input[type="file"]')!;
    await act(async () => {
      currentInput.dispatchEvent(new Event('cancel'));
    });
    expect(props.onFilePickerCancel).toHaveBeenCalledTimes(2);
  });

  describe('reference-file submenu', () => {
    function renderWithGlob(matches: string[]) {
      const globWorkspace = vi.fn(async () => ({ matches }));
      renderWith(
        baseProps({
          getWorkspaceActions: () => ({ globWorkspace }),
        }),
      );
      return globWorkspace;
    }

    it('keeps the search input mounted while loading the root listing', async () => {
      const focusEditor = vi.fn(() => {
        container!.querySelector<HTMLElement>('[data-editor]')?.focus();
      });
      const props = baseProps({
        getWorkspaceActions: () => ({
          globWorkspace: async () => ({ matches: [] }),
        }),
      });
      render(
        <div onClick={focusEditor}>
          <textarea data-editor />
          <AddMenu {...props} />
        </div>,
      );
      await openMenu();
      expect(focusEditor).not.toHaveBeenCalled();
      await openSubmenu('composer-add-menu-reference-file');
      const search = menuItem(
        'composer-add-menu-reference-file-search',
      ) as HTMLInputElement;
      expect(search.getAttribute('aria-label')).toBe('Search workspace files');
      expect(document.activeElement).toBe(search);
      focusEditor.mockClear();
      await act(async () => {
        search.focus();
        search.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(focusEditor).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(search);
      expect(search.isConnected).toBe(true);
      await settle();
    });

    it('does not focus the search input when the submenu opens on hover', async () => {
      renderWithGlob([]);
      await openMenu();
      const trigger = menuItem('composer-add-menu-reference-file')!;
      const pointerMove = new MouseEvent('pointermove', {
        bubbles: true,
        clientX: 10,
        clientY: 10,
      });
      Object.defineProperty(pointerMove, 'pointerType', { value: 'mouse' });
      await act(async () => {
        trigger.dispatchEvent(pointerMove);
        await new Promise((resolve) => setTimeout(resolve, 150));
      });

      const search = menuItem(
        'composer-add-menu-reference-file-search',
      ) as HTMLInputElement;
      expect(search).not.toBeNull();
      expect(document.activeElement).not.toBe(search);
    });

    it('shows the root listing and browses into folders without closing', async () => {
      const listDirectory = vi.fn(async (path: string) => ({
        kind: 'list' as const,
        path,
        entries:
          path === '.'
            ? [
                {
                  name: 'src',
                  kind: 'directory' as const,
                  ignored: false,
                },
              ]
            : [
                {
                  name: 'index.ts',
                  kind: 'file' as const,
                  ignored: false,
                },
              ],
        truncated: false,
      }));
      renderWith(
        baseProps({
          getWorkspaceActions: () => ({
            listDirectory,
            globWorkspace: async () => ({ matches: [] }),
          }),
        }),
      );
      await openMenu();
      await openSubmenu('composer-add-menu-reference-file');
      await settle();
      const folder = Array.from(
        portalRoot!.querySelectorAll<HTMLElement>(
          '[data-testid="composer-add-menu-reference-file-item"]',
        ),
      ).find((item) => item.textContent?.includes('src/'))!;
      expect(folder.textContent).toBe('src/');
      await act(async () => {
        folder.dispatchEvent(
          new MouseEvent('click', { bubbles: true, button: 0 }),
        );
        await new Promise((resolve) => setTimeout(resolve, 250));
      });
      expect(
        menuItem('composer-add-menu-reference-file-search'),
      ).not.toBeNull();
      expect(
        Array.from(
          portalRoot!.querySelectorAll<HTMLElement>(
            '[data-testid="composer-add-menu-reference-file-item"]',
          ),
        ).some((item) => item.textContent?.includes('index.ts')),
      ).toBe(true);
      expect(listDirectory).toHaveBeenLastCalledWith(
        'src',
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });

    it('searches the workspace and inserts a file reference on select', async () => {
      const globWorkspace = vi.fn(async () => ({ matches: ['src/foo.ts'] }));
      const props = baseProps({
        getWorkspaceActions: () => ({ globWorkspace }),
        onInsertReference: vi.fn(() => {
          container!.querySelector<HTMLElement>('[data-editor]')!.focus();
        }),
      });
      render(
        <>
          <textarea data-editor />
          <AddMenu {...props} />
        </>,
      );
      await openMenu();
      await openSubmenu('composer-add-menu-reference-file');
      await typeIntoSearch('composer-add-menu-reference-file-search', 'foo');
      expect(globWorkspace).toHaveBeenCalledWith(
        '**/*[fF][oO][oO]*',
        expect.objectContaining({ maxResults: 50 }),
      );
      const item = menuItem('composer-add-menu-reference-file-item');
      expect(item).not.toBeNull();
      expect(item!.textContent).toContain('src/foo.ts');
      await act(async () => {
        item!.dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        );
        item!.dispatchEvent(
          new MouseEvent('click', { bubbles: true, button: 0 }),
        );
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(props.onInsertReference).toHaveBeenCalledTimes(1);
      const tag = props.onInsertReference.mock.calls[0][0];
      expect(tag.serialized).toBe('@src/foo.ts');
      expect(tag.kind).toBe('file');
      expect(document.activeElement).toBe(
        container!.querySelector('[data-editor]'),
      );
    });

    it('shows a no-results row when nothing matches', async () => {
      renderWithGlob([]);
      await openMenu();
      await openSubmenu('composer-add-menu-reference-file');
      await typeIntoSearch('composer-add-menu-reference-file-search', 'zzz');
      expect(menuItem('composer-add-menu-reference-file-none')).not.toBeNull();
      expect(menuItem('composer-add-menu-reference-file-item')).toBeNull();
    });

    it('shows a load error instead of an empty result', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      renderWith(
        baseProps({
          getWorkspaceActions: () => ({
            globWorkspace: vi.fn().mockRejectedValue(new Error('boom')),
          }),
        }),
      );
      await openMenu();
      await openSubmenu('composer-add-menu-reference-file');
      await typeIntoSearch('composer-add-menu-reference-file-search', 'foo');
      expect(portalRoot!.textContent).toContain('Failed to load results');
      expect(menuItem('composer-add-menu-reference-file-none')).toBeNull();
      warn.mockRestore();
    });
  });

  describe('extensions submenu', () => {
    it('lists enabled extensions immediately and inserts @ext: on select', async () => {
      const props = baseProps({
        getWorkspaceActions: () => ({
          loadExtensionsStatus: vi.fn(async () => ({
            extensions: [
              {
                name: 'my-ext',
                displayName: 'My Extension',
                description: 'Reviews code',
                isActive: true,
              },
              { name: 'off-ext', isActive: false },
            ],
          })),
        }),
      });
      renderWith(props);
      await openMenu();
      await openSubmenu('composer-add-menu-extensions');
      await settle();
      expect(menuItem('composer-add-menu-extensions-search')).toBeNull();
      const items = portalRoot!.querySelectorAll(
        '[data-testid="composer-add-menu-extensions-item"]',
      );
      expect(items).toHaveLength(1);
      expect(items[0]!.textContent).toContain('my-ext');
      expect(items[0]!.textContent).toContain('My Extension - Reviews code');
      await act(async () => {
        items[0]!.dispatchEvent(
          new MouseEvent('click', { bubbles: true, button: 0 }),
        );
      });
      await settle();
      expect(props.onInsertReference).toHaveBeenCalledTimes(1);
      const tag = props.onInsertReference.mock.calls[0][0];
      expect(tag.serialized).toBe('@ext:my-ext');
      expect(tag.kind).toBe('extension');
    });

    it('shows the empty message when no extension is enabled', async () => {
      renderWith(
        baseProps({
          getWorkspaceActions: () => ({
            loadExtensionsStatus: vi.fn(async () => ({ extensions: [] })),
          }),
        }),
      );
      await openMenu();
      await openSubmenu('composer-add-menu-extensions');
      await settle();
      const empty = menuItem('composer-add-menu-extensions-none');
      expect(empty).not.toBeNull();
      expect(empty!.textContent).toBe('No extensions are enabled');
    });

    it('lists every enabled extension without a filter', async () => {
      renderWith(
        baseProps({
          getWorkspaceActions: () => ({
            loadExtensionsStatus: vi.fn().mockResolvedValue({
              extensions: Array.from({ length: 51 }, (_, index) => ({
                name: `extension-${index}`,
                isActive: true,
              })),
            }),
          }),
        }),
      );
      await openMenu();
      await openSubmenu('composer-add-menu-extensions');
      await settle();

      expect(
        portalRoot!.querySelectorAll(
          '[data-testid="composer-add-menu-extensions-item"]',
        ),
      ).toHaveLength(51);
    });
  });

  describe('MCP submenu', () => {
    it('inserts a server-level reference even for servers with resources', async () => {
      const props = baseProps({
        getWorkspaceActions: () => ({
          loadMcpStatus: vi.fn(async () => ({
            servers: [
              {
                kind: 'mcp_server',
                name: 'with-resources',
                disabled: false,
                resourceCount: 3,
              },
              {
                kind: 'mcp_server',
                name: 'plain',
                disabled: false,
                resourceCount: 0,
              },
            ],
          })),
        }),
      });
      renderWith(props);
      await openMenu();
      await openSubmenu('composer-add-menu-mcp');
      await settle();
      expect(menuItem('composer-add-menu-mcp-search')).toBeNull();
      const items = portalRoot!.querySelectorAll(
        '[data-testid="composer-add-menu-mcp-item"]',
      );
      expect(items).toHaveLength(2);
      await act(async () => {
        items[0]!.dispatchEvent(
          new MouseEvent('click', { bubbles: true, button: 0 }),
        );
      });
      await settle();
      expect(props.onInsertReference).toHaveBeenCalledTimes(1);
      const firstTag = props.onInsertReference.mock.calls[0][0];
      expect(firstTag.serialized).toBe('@mcp:plain');
      expect(firstTag.kind).toBe('mcp');
      await settle();
      await openMenu();
      await openSubmenu('composer-add-menu-mcp');
      await settle();
      const secondItem = Array.from(
        portalRoot!.querySelectorAll(
          '[data-testid="composer-add-menu-mcp-item"]',
        ),
      ).find((node) => node.textContent?.includes('with-resources'));
      expect(secondItem).toBeDefined();
      await act(async () => {
        secondItem!.dispatchEvent(
          new MouseEvent('click', { bubbles: true, button: 0 }),
        );
      });
      await settle();
      expect(props.onInsertReference).toHaveBeenCalledTimes(2);
      const secondTag = props.onInsertReference.mock.calls[1][0];
      expect(secondTag.serialized).toBe('@mcp:with-resources');
      expect(secondTag.kind).toBe('mcp');
    });

    it('lists every MCP server without a filter', async () => {
      renderWith(
        baseProps({
          getWorkspaceActions: () => ({
            loadMcpStatus: vi.fn().mockResolvedValue({
              servers: Array.from({ length: 51 }, (_, index) => ({
                kind: 'mcp_server' as const,
                name: `server-${index}`,
                disabled: false,
                resourceCount: 0,
              })),
            }),
          }),
        }),
      );
      await openMenu();
      await openSubmenu('composer-add-menu-mcp');
      await settle();

      expect(
        portalRoot!.querySelectorAll(
          '[data-testid="composer-add-menu-mcp-item"]',
        ),
      ).toHaveLength(51);
    });
  });

  describe('skills submenu', () => {
    it('opens unloaded Skills and keeps the submenu open when data arrives', async () => {
      const onSkillsOpenChange = vi.fn();
      const props = baseProps({ onSkillsOpenChange, skillsLoading: true });
      renderWith(props);
      await openMenu();
      expect(onSkillsOpenChange).not.toHaveBeenCalledWith(true);
      expect(
        menuItem('composer-add-menu-skills')?.hasAttribute('data-disabled'),
      ).toBe(false);
      await openSubmenu('composer-add-menu-skills');
      expect(onSkillsOpenChange).toHaveBeenLastCalledWith(true);
      expect(portalRoot?.textContent).toContain('Loading skills...');
      rerenderWith({
        ...props,
        skillsLoading: false,
        skills: [{ name: 'review', description: 'Review' }],
      });
      expect(menuItem('composer-add-menu-skills-item')?.textContent).toContain(
        '/review',
      );
      expect(onSkillsOpenChange).toHaveBeenLastCalledWith(true);
    });

    it('shows no empty-state text before the catalog is requested', async () => {
      const props = baseProps({
        onSkillsOpenChange: vi.fn(),
        skills: [],
        skillsLoaded: false,
      });
      renderWith(props);
      await openMenu();
      await openSubmenu('composer-add-menu-skills');
      await settle();
      expect(portalRoot!.querySelector('[role="status"]')).toBeNull();
      rerenderWith({ ...props, skillsLoaded: true });
      await settle();
      expect(portalRoot?.textContent).toContain('No results');
    });

    it('lists skills and prepends the invocation on select', async () => {
      const props = baseProps({
        skills: [
          { name: 'review', description: 'Review code' },
          { name: 'brainstorm', description: '' },
        ],
        onPrependSkill: vi.fn(() => {
          container!.querySelector<HTMLElement>('[data-editor]')!.focus();
        }),
      });
      render(
        <>
          <textarea data-editor />
          <AddMenu {...props} />
        </>,
      );
      await openMenu();
      await openSubmenu('composer-add-menu-skills');
      const items = portalRoot!.querySelectorAll(
        '[data-testid="composer-add-menu-skills-item"]',
      );
      expect(items).toHaveLength(2);
      expect(items[0]!.textContent).toContain('/review');
      expect(items[0]!.querySelector('.sm\\:block')).not.toBeNull();
      await act(async () => {
        items[0]!.dispatchEvent(
          new MouseEvent('click', { bubbles: true, button: 0 }),
        );
      });
      await settle();
      expect(props.onPrependSkill).toHaveBeenCalledWith('/review');
      expect(document.activeElement).toBe(
        container!.querySelector('[data-editor]'),
      );
    });

    it('disables the skills entry when there are no skills', async () => {
      renderWith(baseProps({ skills: [] }));
      await openMenu();
      const subTrigger = menuItem('composer-add-menu-skills');
      expect(subTrigger).not.toBeNull();
      expect(subTrigger!.getAttribute('data-disabled')).toBe('');
    });
  });
});

function mobileProps(overrides: Partial<AddMenuProps> = {}) {
  return baseProps({
    mobileActions: {
      commands: [{ name: 'goal', description: 'Set a goal' }],
      onHistory: vi.fn(),
      onToggleShell: vi.fn(),
      shellMode: false,
    },
    ...overrides,
  });
}

describe('mobile AddMenu', () => {
  async function tap(label: string) {
    const button = Array.from(portalRoot!.querySelectorAll('button')).find(
      (item) =>
        item.textContent === label || item.getAttribute('aria-label') === label,
    );
    expect(button).toBeDefined();
    await act(async () => {
      button!.click();
    });
    await settle();
  }
  it.each(['en', 'zh-CN'] as const)(
    'explains unavailable simple actions in %s and discovers them on the next open',
    async (language) => {
      let actions: ReturnType<AddMenuProps['getWorkspaceActions']> = undefined;
      renderWith(
        mobileProps({
          simpleMode: true,
          addFileAvailable: false,
          getWorkspaceActions: () => actions,
        }),
        language,
      );
      await openMenu();
      expect(menuItem('composer-add-menu-empty')?.textContent).toBe(
        getTranslator(language)('composerAdd.emptyState'),
      );
      const close = portalRoot!.querySelector<HTMLButtonElement>(
        `[aria-label="${getTranslator(language)('common.close')}"]`,
      )!;
      await act(async () => close.click());
      await settle();
      actions = { listDirectory: vi.fn().mockResolvedValue([]) };
      await openMenu();
      expect(menuItem('composer-add-menu-empty')).toBeNull();
      expect(menuItem('composer-add-menu-reference-file')).not.toBeNull();
    },
  );
  it('hides a host-supplied Plan entry in the simple mobile drawer', async () => {
    renderWith(
      mobileProps({
        simpleMode: true,
        plan: { checked: false, onToggle: vi.fn() },
        getWorkspaceActions: () => ({
          listDirectory: vi.fn().mockResolvedValue([]),
        }),
      }),
    );
    await openMenu();
    expect(
      portalRoot!.querySelector('[data-web-shell-mobile-add-menu]'),
    ).not.toBeNull();
    expect(menuItem('composer-add-menu-reference-file')).not.toBeNull();
    expect(menuItem('composer-add-menu-plan')).toBeNull();
  });

  it('uses the scoped bottom drawer and supports reference search and back', async () => {
    const props = mobileProps({
      getWorkspaceActions: () => ({
        globWorkspace: vi.fn().mockResolvedValue({ matches: ['src/main.ts'] }),
      }),
    });
    renderWith(props);
    await openMenu();
    expect(
      portalRoot!.querySelector('[data-web-shell-mobile-add-menu]'),
    ).not.toBeNull();
    await tap('Reference file');
    await typeIntoSearch('composer-add-menu-reference-file-search', 'main');
    expect(menuItem('composer-add-menu-reference-file-item')!.textContent).toBe(
      'src/main.ts',
    );
    await tap('back');
    expect(menuItem('composer-add-menu-reference-file-search')).toBeNull();
    await tap('close');
    expect(
      portalRoot!.querySelector('[data-web-shell-mobile-add-menu]'),
    ).toBeNull();
    expect(props.onInsertReference).not.toHaveBeenCalled();
  });
  it('selects a saved session in the touch composer', async () => {
    const sessionId = '479b3d4a-684d-4645-8e31-2f911021d8d6';
    const props = mobileProps({
      getWorkspaceActions: () => ({
        listSessionReferences: async () => [
          {
            sessionId,
            workspaceCwd: '/workspace',
            displayName: 'Saved review',
            lastUserPromptAt: '2026-12-02T00:00:00.000Z',
          },
        ],
      }),
    });
    renderWith(props);
    await openMenu();
    await tap('Sessions');
    await typeIntoSearch('composer-add-menu-sessions-search', 'review');
    await act(async () => menuItem('composer-add-menu-sessions-item')!.click());
    await settle();
    expect(props.onInsertReference).toHaveBeenCalledExactlyOnceWith({
      id: `@session:${sessionId}`,
      kind: 'session',
      value: 'Saved review',
      serialized: `@session:${sessionId}`,
    });
  });
  it.each([
    ['Photos', 'image/*', null, 'attach'],
    ['Take photo', 'image/*', 'environment', 'attach'],
    ['Attach files', '', null, 'attach'],
    ['Upload to workspace', '', null, 'upload'],
  ] as const)(
    'opens %s with the correct picker and destination',
    async (label, accept, capture, destination) => {
      const props = mobileProps({ uploadAvailable: true });
      renderWith(props);
      await openMenu();
      const input =
        container!.querySelector<HTMLInputElement>('input[type="file"]')!;
      const click = vi
        .spyOn(input, 'click')
        .mockImplementation(() => undefined);
      input.accept = 'video/*';
      input.multiple = label === 'Take photo';
      input.setAttribute('capture', 'user');
      await tap(label);
      expect(input.multiple).toBe(label !== 'Take photo');
      expect(click).toHaveBeenCalledOnce();
      expect(input.accept).toBe(accept);
      expect(input.getAttribute('capture')).toBe(capture);
      const file = new File(['image'], 'photo.png', { type: 'image/png' });
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: [file],
      });
      await act(async () =>
        input.dispatchEvent(new Event('change', { bubbles: true })),
      );
      expect(props.onAddFiles).toHaveBeenCalledWith([file], destination);
    },
  );
  it('waits for the mobile skills catalog before announcing an empty result', async () => {
    const props = mobileProps({
      skills: [],
      skillsLoaded: false,
      onSkillsOpenChange: vi.fn(),
    });
    renderWith(props);
    await openMenu();
    await tap('Skills');
    expect(portalRoot!.querySelector('[role="status"]')).toBeNull();
    rerenderWith({ ...props, skillsLoading: true });
    expect(portalRoot!.querySelector('[role="status"]')!.textContent).toContain(
      'Loading',
    );
    rerenderWith({ ...props, skillsLoaded: true });
    expect(portalRoot!.querySelector('[role="status"]')!.textContent).toContain(
      'No results',
    );
  });

  it.each([false, true])(
    'does not insert slash commands in shell mode (commandsOnly=%s)',
    async (commandsOnly) => {
      const props = mobileProps({ commandsOnly });
      props.mobileActions!.shellMode = true;
      renderWith(props);
      await openMenu();
      const drawer = portalRoot!.querySelector(
        '[data-web-shell-mobile-add-menu]',
      )!;
      expect(
        [...drawer.querySelectorAll('button')].some(
          (b) =>
            b.textContent === 'All commands' ||
            b.textContent?.includes('/goal'),
        ),
      ).toBe(false);
      expect(props.onPrependSkill).not.toHaveBeenCalled();
    },
  );

  it('preserves command metadata, ordering, slash normalization and description search', async () => {
    const props = mobileProps();
    props.mobileActions!.commands = [
      { name: 'later', description: 'Secondary choice', completionPriority: 5 },
      {
        name: 'goal',
        description: 'Plan an objective',
        completionLabel: 'Goal shortcut',
        completionSection: 'Host actions',
        completionPriority: -1,
        argumentHint: '<objective>',
      },
    ];
    renderWith(props);
    await openMenu();
    await tap('All commands');
    const rows = () =>
      [
        ...portalRoot!.querySelectorAll(
          '[data-web-shell-mobile-add-menu] button',
        ),
      ].filter(
        (b) =>
          b.textContent?.includes('Goal shortcut') ||
          b.textContent?.includes('Secondary choice'),
      );
    expect(rows()[0]!.textContent).toContain('Goal shortcut');
    expect(rows()[0]!.textContent).toContain('<objective>');
    const search = portalRoot!.querySelector<HTMLInputElement>(
      '[aria-label="Search commands"]',
    )!;
    for (const query of ['  /goal  ', 'objective']) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(search, query);
        search.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(rows()).toHaveLength(1);
      expect(rows()[0]!.textContent).toContain('Goal shortcut');
    }
    await act(async () => (rows()[0] as HTMLButtonElement).click());
    await settle();
    expect(props.onPrependSkill).toHaveBeenCalledExactlyOnceWith('/goal');
  });

  it('inserts a mobile reference only after the drawer releases focus', async () => {
    const props = mobileProps({
      getWorkspaceActions: () => ({
        globWorkspace: vi.fn().mockResolvedValue({ matches: ['src/main.ts'] }),
      }),
    });
    props.onInsertReference.mockImplementation(() => {
      expect(
        portalRoot!.querySelector('[data-web-shell-mobile-add-menu]'),
      ).toBeNull();
    });
    renderWith(props);
    await openMenu();
    await tap('Reference file');
    await typeIntoSearch('composer-add-menu-reference-file-search', 'main');
    await act(async () =>
      menuItem('composer-add-menu-reference-file-item')!.click(),
    );
    await settle();
    expect(props.onInsertReference).toHaveBeenCalledOnce();
    expect(props.onInsertReference.mock.calls[0]![0].serialized).toContain(
      'src/main.ts',
    );
  });

  it.each([false, true])(
    'closes before toggling shell from shellMode=%s',
    async (shellMode) => {
      const props = mobileProps();
      props.mobileActions!.shellMode = shellMode;
      const onToggle = vi.fn(() => {
        expect(
          portalRoot!.querySelector('[data-web-shell-mobile-add-menu]'),
        ).toBeNull();
      });
      props.mobileActions!.onToggleShell = onToggle;
      renderWith(props);
      await openMenu();
      await tap(shellMode ? 'Exit shell mode' : 'Run command');
      expect(onToggle).toHaveBeenCalledOnce();
    },
  );

  it('prefixes a selected command through the insertion lane and closes', async () => {
    const props = mobileProps();
    renderWith(props);
    await openMenu();
    await tap('All commands');
    const command = Array.from(portalRoot!.querySelectorAll('button')).find(
      (button) => button.textContent?.startsWith('/goal'),
    )!;
    await act(async () => command.click());
    await settle();
    expect(props.onPrependSkill).toHaveBeenCalledExactlyOnceWith('/goal');
    expect(
      portalRoot!.querySelector('[data-web-shell-mobile-add-menu]'),
    ).toBeNull();
  });
  it('opens live voice from a tiled row after closing the drawer and prepares synchronously inside the tap gesture', async () => {
    const props = mobileProps();
    const order: string[] = [];
    const onPrepareLiveVoice = vi.fn(() => {
      order.push('prepare');
      expect(
        portalRoot!.querySelector('[data-web-shell-mobile-add-menu]'),
      ).not.toBeNull();
    });
    const onLiveVoice = vi.fn(() => {
      order.push('open');
      expect(
        portalRoot!.querySelector('[data-web-shell-mobile-add-menu]'),
      ).toBeNull();
    });
    props.mobileActions!.onPrepareLiveVoice = onPrepareLiveVoice;
    props.mobileActions!.onLiveVoice = onLiveVoice;
    renderWith(props);
    await openMenu();
    const row = Array.from(portalRoot!.querySelectorAll('button')).find(
      (button) => button.textContent === 'Open Live Voice',
    )!;
    expect(
      row.querySelector(':scope > span[aria-hidden="true"] svg'),
    ).not.toBeNull();
    await tap('Open Live Voice');
    expect(onPrepareLiveVoice).toHaveBeenCalledOnce();
    expect(onLiveVoice).toHaveBeenCalledOnce();
    expect(order).toEqual(['prepare', 'open']);
  });

  it.each(['en', 'zh-CN'] as const)(
    'localizes the busy mobile Plan row in %s',
    async (language) => {
      const onToggle = vi.fn();
      renderWith(
        mobileProps({ plan: { checked: false, disabled: true, onToggle } }),
        language,
      );
      await openMenu();
      const row = menuItem('composer-add-menu-plan') as HTMLButtonElement;
      const t = getTranslator(language);
      expect(row.textContent).toBe(
        `${t('composerAdd.plan.label')}${t('composerAdd.plan.description')}${t('composerAdd.plan.busy')}`,
      );
      expect(row.disabled).toBe(true);
      expect(
        document.getElementById(row.getAttribute('aria-describedby')!)
          ?.textContent,
      ).toBe(t('composerAdd.plan.busy'));
      await act(async () => row.click());
      expect(onToggle).not.toHaveBeenCalled();
    },
  );

  it('toggles Plan once and notifies history only after closing', async () => {
    const onToggle = vi.fn();
    const props = mobileProps({
      plan: {
        checked: false,
        onToggle,
      },
    });
    props.mobileActions!.onHistory = vi.fn(() => {
      expect(
        portalRoot!.querySelector('[data-web-shell-mobile-add-menu]'),
      ).toBeNull();
    });
    renderWith(props);
    await openMenu();
    await tap('Plan mode');
    expect(onToggle).toHaveBeenCalledOnce();
    await openMenu();
    await tap('Input history');
    expect(props.mobileActions!.onHistory).toHaveBeenCalledOnce();
  });
});

describe('AddMenu BTW entry', () => {
  it.each(['en', 'zh-CN'] as const)('explains BTW in %s', async (language) => {
    const t = getTranslator(language);
    const props = baseProps({ btw: { onSelect: vi.fn() } });
    renderWith(props, language);
    await openMenu();
    const item = menuItem('composer-add-menu-btw')!;
    expect(item.textContent).toContain(t('composerAdd.btw.label'));
    expect(item.textContent).toContain(t('composerAdd.btw.description'));
    expect(item.textContent).toContain('/btw');
  });

  it('runs the mobile action after the drawer releases focus', async () => {
    const onSelect = vi.fn(() => {
      expect(
        portalRoot!.querySelector('[data-web-shell-mobile-add-menu]'),
      ).toBeNull();
    });
    renderWith(
      baseProps({
        btw: { onSelect },
        mobileActions: {
          commands: [],
          onHistory: vi.fn(),
          onToggleShell: vi.fn(),
          shellMode: false,
        },
      }),
    );
    await openMenu();
    await act(async () => menuItem('composer-add-menu-btw')!.click());
    await settle();
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it('replays a pending mobile close action on immediate reopen before onCloseAutoFocus fires', async () => {
    const onSelect = vi.fn();
    renderWith(
      baseProps({
        btw: { onSelect },
        mobileActions: {
          commands: [],
          onHistory: vi.fn(),
          onToggleShell: vi.fn(),
          shellMode: false,
        },
      }),
    );
    await openMenu();
    await act(async () => {
      menuItem('composer-add-menu-btw')!.click();
    });
    // Reopen before the deferred onCloseAutoFocus timer fires: handleOpenChange
    // must flush the pending action synchronously and clear it so a later close
    // cannot invoke it a second time.
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="composer-add-menu-trigger"]',
        )!
        .click();
    });
    expect(onSelect).toHaveBeenCalledOnce();
    await settle();
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it('offers Input history in the desktop Add menu when onHistory is provided', async () => {
    const onHistory = vi.fn();
    renderWith(baseProps({ onHistory }));
    await openMenu();
    const item = menuItem('composer-add-menu-history');
    expect(item).not.toBeNull();
    expect(item?.textContent).toContain('Input history');
    expect(item?.textContent).toContain('Ctrl+R');
    await act(async () => item!.click());
    await settle();
    expect(onHistory).toHaveBeenCalledOnce();
  });
});
