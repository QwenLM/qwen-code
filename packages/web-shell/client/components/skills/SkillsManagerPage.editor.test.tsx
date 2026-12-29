/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonWorkspaceSkillStatus } from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonCapabilities,
  DaemonSkillMutationResult,
  DaemonSkillSourceRefreshResult,
} from '@qwen-code/sdk/daemon';
import {
  runNavigationWithGuard,
  runNavigationWithGuardAsync,
} from '../../unsaved-navigation-guard';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const githubSource = {
  type: 'github' as const,
  url: 'https://raw.githubusercontent.com/o/r/main/SKILL.md',
  installedAt: '2026-12-21T00:00:00.000Z',
};
const { connectionState, skillsState, workspaceState } = vi.hoisted(() => ({
  connectionState: {
    current: {
      clientId: 'client-1',
      sessionId: undefined as string | undefined,
      workspaceCwd: '/workspace/demo' as string | undefined,
    },
  },
  skillsState: {
    current: {
      status: undefined,
      skills: [] as DaemonWorkspaceSkillStatus[],
      loading: false,
      error: undefined,
      ensureRuntime: vi.fn().mockResolvedValue(undefined),
      reload: vi.fn(),
      reloadConfig: vi.fn(),
      setEnabled: vi.fn(),
      install: vi.fn(),
      installArchive: vi.fn(),
      lookupInstallAttempt: vi.fn(),
      remove: vi.fn(),
      listFiles: vi.fn(),
      readFile: vi.fn(),
      create: vi.fn(),
      writeFile: vi.fn(),
      deleteFile: vi.fn(),
      refreshFromSource: vi.fn(),
    },
  },
  workspaceState: {
    current: {
      workspaceCwd: '/workspace/demo',
      client: {},
      capabilities: {
        features: [
          'workspace_skill_settings_toggle',
          'workspace_skill_manage',
          'workspace_skill_files',
        ],
        limits: undefined as DaemonCapabilities['limits'],
        workspaces: undefined as DaemonCapabilities['workspaces'],
      },
    },
  },
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => connectionState.current,
  useSkills: () => ({
    ...skillsState.current,
    configStatus: { skills: skillsState.current.skills },
  }),
  useWorkspace: () => workspaceState.current,
}));
const { SkillsManagerPage } = await import('./SkillsManagerPage');
const { I18nProvider } = await import('../../i18n');
let container: HTMLDivElement;
let root: Root;
function setInputValue(
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const proto =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
  element.dispatchEvent(new Event('change', { bubbles: true }));
}
function findButton(label: string, scope: ParentNode = document.body) {
  return Array.from(scope.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === label,
  );
}
async function submitCreateDialog(
  name: string,
  description: string,
): Promise<void> {
  await act(async () => findButton('New skill', container)!.click());
  await act(async () => {
    setInputValue(
      document.body.querySelector<HTMLInputElement>(
        'input[placeholder="e.g. code-review"]',
      )!,
      name,
    );
    setInputValue(
      document.body.querySelector<HTMLInputElement>(
        'input[placeholder="What this skill helps the agent do"]',
      )!,
      description,
    );
  });
  await act(async () => findButton('Create skill')!.click());
}
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}
async function renderPage(onUseSkill = vi.fn()): Promise<void> {
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <SkillsManagerPage onClose={vi.fn()} onUseSkill={onUseSkill} />
      </I18nProvider>,
    );
  });
}
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  workspaceState.current.client = {};
  workspaceState.current.capabilities.features = [
    'workspace_skill_settings_toggle',
    'workspace_skill_manage',
    'workspace_skill_files',
  ];
  workspaceState.current.capabilities.workspaces = undefined;
  skillsState.current.skills = [
    {
      kind: 'skill',
      status: 'ok',
      name: 'gh-skill',
      description: 'From GitHub',
      level: 'project',
      modelInvocable: true,
    },
    {
      kind: 'skill',
      status: 'ok',
      name: 'local-skill',
      description: 'Local only',
      level: 'project',
      modelInvocable: true,
    },
  ];
  skillsState.current.reload.mockReset();
  skillsState.current.reloadConfig.mockReset().mockResolvedValue({
    skills: skillsState.current.skills,
  });
  skillsState.current.listFiles.mockReset();
  skillsState.current.readFile.mockReset();
  skillsState.current.create.mockReset();
  skillsState.current.writeFile.mockReset();
  skillsState.current.deleteFile.mockReset();
  skillsState.current.refreshFromSource.mockReset();
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});
const editorTextarea = () =>
  container.querySelector<HTMLTextAreaElement>(
    '[data-testid="skill-file-editor-textarea"]',
  );
const mockRead = (
  content = '---\nname: gh-skill\ndescription: From GitHub\n---\n',
) => {
  skillsState.current.readFile.mockResolvedValue({
    skillName: 'gh-skill',
    path: 'SKILL.md',
    content,
    size: content.length,
    writable: true,
  });
};
const refreshResult = (updated: boolean): DaemonSkillSourceRefreshResult => ({
  skillName: 'gh-skill',
  scope: 'workspace',
  source: githubSource,
  changes: updated
    ? { added: [], updated: ['SKILL.md'], removed: [], unchanged: 0 }
    : { added: [], updated: [], removed: [], unchanged: 1 },
});
const mockSkillFiles = (source?: Record<string, unknown>) => {
  skillsState.current.listFiles.mockResolvedValue({
    skillName: 'gh-skill',
    level: 'project',
    scope: 'workspace',
    writable: true,
    files: [{ path: 'SKILL.md', size: 30 }],
    ...(source ? { source } : {}),
  });
  mockRead();
};
const renderAndOpenSkill = async () => {
  await renderPage();
  await act(async () => {
    container.querySelector<HTMLElement>('[aria-label="gh-skill"]')!.click();
  });
  await flush();
  return editorTextarea()!;
};
describe('SkillsManagerPage inline editor, create, and refresh integration', () => {
  it('shows Refresh from source only for skills with GitHub metadata and guards unsaved leave', async () => {
    skillsState.current.listFiles.mockImplementation(async (name: string) => ({
      skillName: name,
      level: 'project',
      scope: 'workspace',
      writable: true,
      files: [{ path: 'SKILL.md', size: 30 }],
      ...(name === 'gh-skill' ? { source: githubSource } : {}),
    }));
    mockRead();
    await renderPage();
    expect(findButton('New skill', container)).toBeDefined();
    await act(async () => {
      container
        .querySelector<HTMLElement>('[aria-label="local-skill"]')!
        .click();
    });
    await flush();
    expect(findButton('Refresh from source', container)).toBeUndefined();
    await act(async () => findButton('Skills', container)!.click());
    await act(async () => {
      container.querySelector<HTMLElement>('[aria-label="gh-skill"]')!.click();
    });
    await flush();
    expect(findButton('Refresh from source', container)).toBeDefined();
    const editor = editorTextarea()!;
    await act(async () => {
      setInputValue(editor, `${editor.value}\nunsaved change`);
    });
    await act(async () => findButton('Skills', container)!.click());
    expect(document.body.textContent).toContain('Discard unsaved changes?');
    expect(editorTextarea()).not.toBeNull();
    await act(async () => findButton('Discard changes')!.click());
    expect(editorTextarea()).toBeNull();
  });
  it('does not open a shadowing higher-priority skill after creating a global duplicate', async () => {
    skillsState.current.create.mockResolvedValue({
      skillName: 'gh-skill',
      scope: 'global',
      installedPath: '/home/demo/.qwen/skills/gh-skill/SKILL.md',
    });
    await renderPage();
    await submitCreateDialog('gh-skill', 'Shadowed global copy');
    await flush();
    expect(document.body.textContent).toContain(
      'hidden by a higher-priority skill',
    );
    expect(editorTextarea()).toBeNull();
  });
  it('hides create and inline editor surfaces when daemon lacks workspace_skill_files', async () => {
    workspaceState.current.capabilities.features = ['workspace_skill_manage'];
    await renderPage();
    expect(findButton('New skill', container)).toBeUndefined();
    await act(async () => {
      container.querySelector<HTMLElement>('[aria-label="gh-skill"]')!.click();
    });
    expect(skillsState.current.listFiles).not.toHaveBeenCalled();
    expect(editorTextarea()).toBeNull();
    expect(findButton('New file', container)).toBeUndefined();
  });
  it('guards dirty edits before Run and hides the editor in an untrusted workspace', async () => {
    mockSkillFiles();
    const onUseSkill = vi.fn();
    await renderPage(onUseSkill);
    await act(async () => {
      container.querySelector<HTMLElement>('[aria-label="gh-skill"]')!.click();
    });
    await flush();
    const editor = editorTextarea()!;
    await act(async () => {
      setInputValue(editor, `${editor.value}\nunsaved change`);
    });
    await act(async () => findButton('Reference skill', container)!.click());
    expect(document.body.textContent).toContain('Discard unsaved changes?');
    expect(onUseSkill).not.toHaveBeenCalled();
    await act(async () => findButton('Discard changes')!.click());
    expect(onUseSkill).toHaveBeenCalledWith('gh-skill');
    await act(async () => root.unmount());
    root = createRoot(container);
    workspaceState.current.capabilities.workspaces = [
      {
        id: 'ws-demo',
        cwd: '/workspace/demo',
        primary: true,
        trusted: false,
      },
    ];
    await renderPage();
    await act(async () => {
      container.querySelector<HTMLElement>('[aria-label="gh-skill"]')!.click();
    });
    await flush();
    expect(editorTextarea()).toBeNull();
    expect(skillsState.current.listFiles).toHaveBeenCalledTimes(1);
  });
  it('guards app-level navigation while the editor is dirty', async () => {
    mockSkillFiles();
    const editor = await renderAndOpenSkill();
    await act(async () => {
      setInputValue(editor, `${editor.value}\nunsaved sidebar navigation`);
    });
    const proceed = vi.fn();
    await act(async () => expect(runNavigationWithGuard(proceed)).toBe(true));
    expect(proceed).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Discard unsaved changes?');
    await act(async () => findButton('Discard changes')!.click());
    expect(proceed).toHaveBeenCalledTimes(1);
  });
  it('cancels a pending async guarded action when the user keeps editing', async () => {
    mockSkillFiles();
    const editor = await renderAndOpenSkill();
    await act(async () => {
      setInputValue(editor, `${editor.value}\nunsaved async change`);
    });
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = runNavigationWithGuardAsync(async () => 'continued').catch(
        (error) => error,
      );
    });
    expect(document.body.textContent).toContain('Discard unsaved changes?');
    await act(async () => findButton('Keep editing')!.click());
    expect(await pending).toMatchObject({ name: 'AbortError' });
    expect(editor.value).toContain('unsaved async change');
  });
  it('does not intercept navigation while adding a file with a clean buffer', async () => {
    mockSkillFiles();
    let resolveWrite!: (value: {
      skillName: string;
      scope: 'workspace';
      path: string;
      size: number;
      created: boolean;
    }) => void;
    skillsState.current.writeFile.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveWrite = resolve;
        }),
    );
    await renderAndOpenSkill();
    await act(async () => findButton('New file', container)!.click());
    await act(async () => {
      setInputValue(
        container.querySelector<HTMLInputElement>(
          'input[aria-label="New file"]',
        )!,
        'notes.md',
      );
      findButton('Add', container)!.click();
    });
    expect(skillsState.current.writeFile).toHaveBeenCalled();
    const proceed = vi.fn();
    await act(async () => expect(runNavigationWithGuard(proceed)).toBe(false));
    expect(proceed).toHaveBeenCalledOnce();
    expect(document.body.textContent).not.toContain('Discard unsaved changes?');
    await act(async () => {
      resolveWrite({
        skillName: 'gh-skill',
        scope: 'workspace',
        path: 'notes.md',
        size: 0,
        created: true,
      });
    });
    await flush();
  });
  it('cancels a pending leave when the selected skill disappears', async () => {
    mockSkillFiles();
    const editor = await renderAndOpenSkill();
    await act(async () => {
      setInputValue(editor, `${editor.value}\nunsaved selection`);
    });
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = runNavigationWithGuardAsync(async () => 'continued').catch(
        (error) => error,
      );
    });
    expect(document.body.textContent).toContain('Discard unsaved changes?');
    skillsState.current.skills = [];
    await renderPage();
    expect(await pending).toMatchObject({ name: 'AbortError' });
    expect(document.body.textContent).not.toContain('Discard unsaved changes?');
  });
  it('cancels a pending leave when a workspace switch resets the dialog', async () => {
    mockSkillFiles();
    const editor = await renderAndOpenSkill();
    await act(async () => {
      setInputValue(editor, `${editor.value}\nunsaved reset`);
    });
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = runNavigationWithGuardAsync(async () => 'continued').catch(
        (error) => error,
      );
    });
    expect(document.body.textContent).toContain('Discard unsaved changes?');
    const skills = skillsState.current.skills;
    skillsState.current.skills = [];
    workspaceState.current.client = { switched: true };
    await renderPage();
    expect(await pending).toMatchObject({ name: 'AbortError' });
    expect(document.body.textContent).not.toContain('Discard unsaved changes?');
    skillsState.current.skills = skills;
    await renderPage();
    await act(async () => {
      container.querySelector<HTMLElement>('[aria-label="gh-skill"]')!.click();
    });
    await flush();
    const reopened = editorTextarea()!;
    await act(async () => {
      setInputValue(reopened, `${reopened.value}\nunsaved again`);
    });
    const proceed = vi.fn();
    await act(async () => expect(runNavigationWithGuard(proceed)).toBe(true));
    expect(document.body.textContent).toContain('Discard unsaved changes?');
    await act(async () => findButton('Discard changes')!.click());
    expect(proceed).toHaveBeenCalledOnce();
  });
  it('keeps the dirty draft when a source refresh makes no changes', async () => {
    mockSkillFiles(githubSource);
    skillsState.current.refreshFromSource.mockResolvedValue(
      refreshResult(false),
    );
    const editor = await renderAndOpenSkill();
    await act(async () =>
      setInputValue(editor, `${editor.value}\nlocal draft`),
    );
    await act(async () =>
      findButton('Refresh from source', container)!.click(),
    );
    await act(async () => findButton('Refresh now')!.click());
    await flush();
    expect(document.body.textContent).toContain('Already up to date');
    await act(async () => findButton('Done')!.click());
    await flush();
    expect(editor.value).toContain('local draft');
    expect(skillsState.current.listFiles).toHaveBeenCalledTimes(1);
  });
  it('reloads the editor after a source refresh that changes SKILL.md', async () => {
    mockSkillFiles(githubSource);
    const updated =
      '---\nname: gh-skill\ndescription: From GitHub\n---\n\nRefreshed body\n';
    skillsState.current.refreshFromSource.mockResolvedValue(
      refreshResult(true),
    );
    const editor = await renderAndOpenSkill();
    await act(async () => {
      setInputValue(editor, `${editor.value}\nlocal draft`);
    });
    mockRead(updated);
    await act(async () =>
      findButton('Refresh from source', container)!.click(),
    );
    expect(document.body.textContent).toContain(
      'You have unsaved edits in the editor.',
    );
    await act(async () => findButton('Refresh now')!.click());
    await flush();
    await flush();
    expect(skillsState.current.listFiles).toHaveBeenCalledTimes(2);
    expect(skillsState.current.readFile).toHaveBeenCalledTimes(2);
    await act(async () => findButton('Done')!.click());
    await flush();
    expect(editorTextarea()!.value).toBe(updated);
  });
  it('ignores a create response that resolves after a workspace switch', async () => {
    mockSkillFiles();
    let resolveCreate!: (value: DaemonSkillMutationResult) => void;
    skillsState.current.create.mockReturnValue(
      new Promise<DaemonSkillMutationResult>((resolve) => {
        resolveCreate = resolve;
      }),
    );
    await renderPage();
    await submitCreateDialog('gh-skill', 'Stale create');
    workspaceState.current.client = { switched: true };
    await renderPage();
    skillsState.current.reloadConfig.mockClear();
    await act(async () => {
      resolveCreate({
        skillName: 'gh-skill',
        scope: 'workspace',
        installedPath: '/workspace/other/.qwen/skills/gh-skill/SKILL.md',
      });
    });
    await flush();
    expect(skillsState.current.reloadConfig).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('created.');
    expect(findButton('New skill', container)).toBeDefined();
    expect(editorTextarea()).toBeNull();
    expect(skillsState.current.listFiles).not.toHaveBeenCalled();
  });
  it('ignores a refresh response that resolves after a workspace switch', async () => {
    mockSkillFiles(githubSource);
    let resolveRefresh!: (value: DaemonSkillSourceRefreshResult) => void;
    skillsState.current.refreshFromSource.mockReturnValue(
      new Promise<DaemonSkillSourceRefreshResult>((resolve) => {
        resolveRefresh = resolve;
      }),
    );
    await renderAndOpenSkill();
    await act(async () =>
      findButton('Refresh from source', container)!.click(),
    );
    await act(async () => findButton('Refresh now')!.click());
    workspaceState.current.client = { switched: true };
    await renderPage();
    skillsState.current.reloadConfig.mockClear();
    skillsState.current.listFiles.mockClear();
    await act(async () => resolveRefresh(refreshResult(true)));
    await flush();
    expect(skillsState.current.reloadConfig).not.toHaveBeenCalled();
    expect(skillsState.current.listFiles).not.toHaveBeenCalled();
  });
  it('ignores a create reload that resolves after a workspace switch', async () => {
    mockSkillFiles();
    skillsState.current.create.mockResolvedValue({
      skillName: 'gh-skill',
      scope: 'workspace',
    });
    let resolveReload!: (value: {
      skills: DaemonWorkspaceSkillStatus[];
    }) => void;
    skillsState.current.reloadConfig.mockReturnValue(
      new Promise<{ skills: DaemonWorkspaceSkillStatus[] }>((resolve) => {
        resolveReload = resolve;
      }),
    );
    await renderPage();
    await submitCreateDialog('gh-skill', 'Reload race');
    await flush();
    workspaceState.current.client = { switched: true };
    await renderPage();
    await act(async () => {
      resolveReload({ skills: skillsState.current.skills });
    });
    await flush();
    expect(skillsState.current.listFiles).not.toHaveBeenCalled();
    expect(editorTextarea()).toBeNull();
    expect(findButton('New skill', container)).toBeDefined();
  });
  it('ignores a refresh response after the selected skill changes', async () => {
    mockSkillFiles(githubSource);
    let resolveRefresh!: (value: DaemonSkillSourceRefreshResult) => void;
    skillsState.current.refreshFromSource.mockReturnValue(
      new Promise<DaemonSkillSourceRefreshResult>((resolve) => {
        resolveRefresh = resolve;
      }),
    );
    await renderAndOpenSkill();
    await act(async () =>
      findButton('Refresh from source', container)!.click(),
    );
    await act(async () => findButton('Refresh now')!.click());
    skillsState.current.skills = skillsState.current.skills.filter(
      (skill) => skill.name !== 'gh-skill',
    );
    await renderPage();
    await act(async () => {
      container
        .querySelector<HTMLElement>('[aria-label="local-skill"]')!
        .click();
    });
    await flush();
    const editor = editorTextarea()!;
    await act(async () =>
      setInputValue(editor, `${editor.value}\nlocal draft`),
    );
    skillsState.current.listFiles.mockClear();
    await act(async () => resolveRefresh(refreshResult(true)));
    await flush();
    expect(editorTextarea()!.value).toContain('local draft');
    expect(skillsState.current.listFiles).not.toHaveBeenCalled();
  });
});
