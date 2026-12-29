/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSkillFileContent,
  DaemonSkillFilesResult,
  DaemonSkillFileWriteResult,
  DaemonSkillSourceRefreshResult,
  DaemonWorkspaceSkillStatus,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { SkillCreateDialog } from './SkillCreateDialog';
import { SkillFilesEditor } from './SkillFilesEditor';
import { SkillRefreshDialog } from './SkillRefreshDialog';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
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
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  descriptor?.set?.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
  element.dispatchEvent(new Event('change', { bubbles: true }));
}
function findButton(label: string, scope: ParentNode = document.body) {
  return Array.from(scope.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === label,
  );
}
function pressKey(
  element: Element,
  key: string,
  init: { isComposing?: boolean; keyCode?: number } = {},
): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    isComposing: init.isComposing ?? false,
  });
  if (init.keyCode !== undefined) {
    Object.defineProperty(event, 'keyCode', { get: () => init.keyCode });
  }
  element.dispatchEvent(event);
  return event;
}
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});
const writableSkill: DaemonWorkspaceSkillStatus = {
  kind: 'skill',
  status: 'ok',
  name: 'demo-skill',
  description: 'Demo',
  level: 'project',
  modelInvocable: true,
};
const bundledSkill: DaemonWorkspaceSkillStatus = {
  kind: 'skill',
  status: 'ok',
  name: 'builtin-skill',
  description: 'Builtin',
  level: 'bundled',
  modelInvocable: true,
};
const filesResult = (
  files = [{ path: 'SKILL.md', size: 20 }],
  extra: Record<string, unknown> = {},
): DaemonSkillFilesResult =>
  ({
    skillName: 'demo-skill',
    level: 'project',
    scope: 'workspace',
    writable: true,
    files,
    ...extra,
  }) as DaemonSkillFilesResult;
const fileContent = (content = 'manifest', filePath = 'SKILL.md') => ({
  skillName: 'demo-skill',
  path: filePath,
  content,
  size: content.length,
  writable: true,
});
const writeResult = (path: string, created = true) => ({
  skillName: 'demo-skill',
  scope: 'workspace',
  path,
  size: 0,
  created,
});
const editorTextarea = () =>
  container.querySelector<HTMLTextAreaElement>(
    '[data-testid="skill-file-editor-textarea"]',
  );
const newFileInput = () =>
  container.querySelector<HTMLInputElement>('input[aria-label="New file"]')!;
function lastButton(label: string): HTMLButtonElement {
  return Array.from(document.body.querySelectorAll('button'))
    .filter((button) => button.textContent?.trim() === label)
    .at(-1)!;
}
async function renderEditor(
  props: Partial<ComponentProps<typeof SkillFilesEditor>> &
    Pick<ComponentProps<typeof SkillFilesEditor>, 'listFiles' | 'readFile'>,
): Promise<void> {
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <SkillFilesEditor
          skill={writableSkill}
          refreshNonce={0}
          writeFile={vi.fn()}
          deleteFile={vi.fn()}
          {...props}
        />
      </I18nProvider>,
    );
  });
  await flush();
}
describe('SkillFilesEditor', () => {
  it('renders a read-only file tree and editor for bundled skills', async () => {
    const listFiles = vi.fn().mockResolvedValue({
      skillName: 'builtin-skill',
      level: 'bundled',
      writable: false,
      files: [{ path: 'SKILL.md', size: 24 }],
    } satisfies DaemonSkillFilesResult);
    const readFile = vi.fn().mockResolvedValue({
      skillName: 'builtin-skill',
      path: 'SKILL.md',
      content: '---\nname: builtin-skill\ndescription: Builtin\n---\n',
      size: 48,
      writable: false,
    } satisfies DaemonSkillFileContent);
    await renderEditor({ skill: bundledSkill, listFiles, readFile });
    expect(container.textContent).toContain('Read-only');
    expect(findButton('New file', container)).toBeUndefined();
    expect(findButton('Save', container)).toBeUndefined();
    expect(editorTextarea()).not.toBeNull();
    expect(editorTextarea()!.readOnly).toBe(true);
    expect(editorTextarea()!.value).toContain('builtin-skill');
  });
  it('edits, saves, guards unsaved switches, creates, and deletes companion files', async () => {
    const listFiles = vi.fn().mockResolvedValue(
      filesResult([
        { path: 'SKILL.md', size: 50 },
        { path: 'references/guide.md', size: 12 },
      ]),
    );
    const readFile = vi
      .fn()
      .mockImplementation(async (_name: string, filePath: string) =>
        fileContent(
          filePath === 'SKILL.md'
            ? '---\nname: demo-skill\ndescription: Demo\n---\n\nInitial\n'
            : '# Guide\n',
          filePath,
        ),
      );
    const writeFile = vi
      .fn()
      .mockImplementation(
        async (_name: string, req: { path: string; content: string }) => ({
          skillName: 'demo-skill',
          scope: 'workspace' as const,
          path: req.path,
          size: req.content.length,
          created: req.path === 'scripts/run.sh',
        }),
      );
    const deleteFile = vi.fn().mockResolvedValue({
      skillName: 'demo-skill',
      scope: 'workspace' as const,
      path: 'references/guide.md',
      deleted: true as const,
    });
    const onDirtyChange = vi.fn();
    const onManifestSaved = vi.fn();
    await renderEditor({
      listFiles,
      readFile,
      writeFile,
      deleteFile,
      onDirtyChange,
      onManifestSaved,
    });
    await act(async () => {
      setInputValue(
        editorTextarea()!,
        '---\nname: demo-skill\ndescription: Demo\n---\n\nEdited\n',
      );
    });
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    const guideBtn = container.querySelector<HTMLButtonElement>(
      '[data-skill-file-path="references/guide.md"]',
    )!;
    await act(async () => guideBtn.click());
    expect(document.body.textContent).toContain('Discard unsaved changes?');
    await act(async () => findButton('Keep editing')!.click());
    expect(readFile).toHaveBeenCalledTimes(1);
    await act(async () => findButton('Save', container)!.click());
    await flush();
    expect(writeFile).toHaveBeenCalledWith('demo-skill', {
      scope: 'workspace',
      path: 'SKILL.md',
      content: '---\nname: demo-skill\ndescription: Demo\n---\n\nEdited\n',
    });
    expect(onManifestSaved).toHaveBeenCalledTimes(1);
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    await act(async () => findButton('New file', container)!.click());
    const newInput = newFileInput();
    await act(async () => setInputValue(newInput, '../escape.md'));
    await act(async () => findButton('Add', container)!.click());
    expect(container.textContent).toContain('relative file path');
    await act(async () => setInputValue(newInput, 'scripts/run.sh'));
    await act(async () => findButton('Add', container)!.click());
    await flush();
    expect(writeFile).toHaveBeenLastCalledWith('demo-skill', {
      scope: 'workspace',
      path: 'scripts/run.sh',
      content: '',
      createOnly: true,
    });
    const deleteGuideBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Delete file: references/guide.md"]',
    )!;
    await act(async () => deleteGuideBtn.click());
    expect(document.body.textContent).toContain('Delete file?');
    await act(async () => lastButton('Delete file').click());
    await flush();
    expect(deleteFile).toHaveBeenCalledWith(
      'demo-skill',
      'references/guide.md',
      'workspace',
    );
  });
  it('does not let a stale save response overwrite the newly selected file', async () => {
    const listFiles = vi.fn().mockResolvedValue(
      filesResult([
        { path: 'SKILL.md', size: 30 },
        { path: 'references/guide.md', size: 8 },
      ]),
    );
    const readFile = vi
      .fn()
      .mockImplementation(async (_name: string, filePath: string) =>
        fileContent(
          filePath === 'SKILL.md'
            ? '---\nname: demo-skill\ndescription: Demo\n---\n\nOld\n'
            : '# Guide\n',
          filePath,
        ),
      );
    let resolveWrite!: (value: DaemonSkillFileWriteResult) => void;
    const writeFile = vi.fn(
      () =>
        new Promise<DaemonSkillFileWriteResult>((resolve) => {
          resolveWrite = resolve;
        }),
    );
    await renderEditor({ listFiles, readFile, writeFile });
    await act(async () => {
      setInputValue(
        editorTextarea()!,
        '---\nname: demo-skill\ndescription: Demo\n---\n\nEdited\n',
      );
      findButton('Save', container)!.click();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-skill-file-path="references/guide.md"]',
        )!
        .click();
    });
    await act(async () => lastButton('Discard changes').click());
    await flush();
    expect(editorTextarea()!.value).toBe('# Guide\n');
    await act(async () => {
      resolveWrite({
        skillName: 'demo-skill',
        scope: 'workspace',
        path: 'SKILL.md',
        size: 60,
        created: false,
      });
    });
    await flush();
    expect(editorTextarea()!.value).toBe('# Guide\n');
    expect(container.textContent).not.toContain('Unsaved');
    expect(findButton('Save', container)!.disabled).toBe(true);
  });
  it('guards edits made after opening the new-file form', async () => {
    const listFiles = vi.fn().mockResolvedValue(filesResult());
    const readFile = vi
      .fn()
      .mockResolvedValue(
        fileContent('---\nname: demo-skill\ndescription: Demo\n---\n\nOld\n'),
      );
    const writeFile = vi.fn().mockResolvedValue(writeResult('notes.md'));
    await renderEditor({ listFiles, readFile, writeFile });
    await act(async () => findButton('New file', container)!.click());
    const pathInput = newFileInput();
    await act(async () => {
      setInputValue(pathInput, 'notes.md');
      setInputValue(editorTextarea()!, 'edited before creating\n');
    });
    await act(async () => findButton('Add', container)!.click());
    expect(document.body.textContent).toContain('Discard unsaved changes?');
    expect(writeFile).not.toHaveBeenCalled();
    await act(async () => lastButton('Discard changes').click());
    await flush();
    expect(writeFile).toHaveBeenCalledWith('demo-skill', {
      scope: 'workspace',
      path: 'notes.md',
      content: '',
      createOnly: true,
    });
  });
  it('refreshes the file tree when create-only finds an existing file', async () => {
    const listFiles = vi
      .fn()
      .mockResolvedValueOnce(filesResult([{ path: 'SKILL.md', size: 30 }]))
      .mockResolvedValueOnce(
        filesResult([
          { path: 'SKILL.md', size: 30 },
          { path: 'notes.md', size: 7 },
        ]),
      );
    const writeFile = vi.fn().mockRejectedValue({
      body: { code: 'skill_file_exists', error: 'exists' },
    });
    await renderEditor({
      listFiles,
      readFile: vi.fn().mockResolvedValue(fileContent()),
      writeFile,
    });
    await act(async () => findButton('New file', container)!.click());
    await act(async () => {
      setInputValue(newFileInput(), 'notes.md');
    });
    await act(async () => findButton('Add', container)!.click());
    await flush();
    expect(writeFile).toHaveBeenCalledWith('demo-skill', {
      scope: 'workspace',
      path: 'notes.md',
      content: '',
      createOnly: true,
    });
    expect(container.textContent).toContain(
      'A file with this path already exists.',
    );
    expect(listFiles).toHaveBeenCalledTimes(2);
    expect(
      container.querySelector('[data-skill-file-path="notes.md"]'),
    ).not.toBeNull();
  });
  it('ignores a file-list response that arrives after unmount', async () => {
    let resolveList!: (value: DaemonSkillFilesResult) => void;
    const listFiles = vi.fn(
      () =>
        new Promise<DaemonSkillFilesResult>((resolve) => {
          resolveList = resolve;
        }),
    );
    const onSourceLoaded = vi.fn();
    await renderEditor({ listFiles, readFile: vi.fn(), onSourceLoaded });
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () =>
      resolveList(
        filesResult([{ path: 'SKILL.md', size: 20 }], {
          source: {
            type: 'github',
            url: 'https://github.com/o/r',
            installedAt: '2026-12-20T00:00:00.000Z',
          },
        }),
      ),
    );
    expect(onSourceLoaded).not.toHaveBeenCalled();
  });
  it('ignores stale create responses after the skill changes', async () => {
    let rejectCreate!: (error: unknown) => void;
    const listFiles = vi.fn().mockResolvedValue(filesResult());
    const readFile = vi.fn().mockResolvedValue(fileContent());
    const onSourceLoaded = vi.fn();
    const writeFile = vi.fn(
      () =>
        new Promise<never>((_resolve, reject) => {
          rejectCreate = reject;
        }),
    );
    await renderEditor({ listFiles, readFile, writeFile, onSourceLoaded });
    await act(async () => findButton('New file', container)!.click());
    await act(async () => {
      setInputValue(newFileInput(), 'notes.md');
      findButton('Add', container)!.click();
    });
    await renderEditor({
      skill: { ...writableSkill, name: 'other-skill' },
      listFiles,
      readFile,
      writeFile,
      onSourceLoaded,
    });
    listFiles.mockClear();
    onSourceLoaded.mockClear();
    await act(async () => {
      rejectCreate({ body: { code: 'skill_file_exists', error: 'exists' } });
    });
    await flush();
    expect(listFiles).not.toHaveBeenCalled();
    expect(onSourceLoaded).not.toHaveBeenCalled();
  });
});
describe('SkillCreateDialog & SkillRefreshDialog', () => {
  const renderCreateDialog = async (
    onCreate: ComponentProps<typeof SkillCreateDialog>['onCreate'],
    onOpenChange: (open: boolean) => void = vi.fn(),
  ) => {
    const renderDialog = async (open: boolean) => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <SkillCreateDialog
              open={open}
              onOpenChange={onOpenChange}
              onCreate={onCreate}
            />
          </I18nProvider>,
        );
      });
    };
    await renderDialog(true);
    return renderDialog;
  };
  it('validates bounds, clears errors, maps description rejection, and creates a new skill', async () => {
    const onCreate = vi
      .fn()
      .mockRejectedValueOnce({
        body: { code: 'skill_file_too_large', error: 'too large' },
      })
      .mockRejectedValueOnce({
        body: { code: 'invalid_skill_description', error: 'invalid' },
      })
      .mockResolvedValueOnce({ skillName: 'valid-name', scope: 'workspace' });
    const onOpenChange = vi.fn();
    await renderCreateDialog(onCreate, onOpenChange);
    const inputs = document.body.querySelectorAll('input');
    expect(inputs[0]!.getAttribute('maxlength')).toBe('256');
    expect(inputs[1]!.getAttribute('maxlength')).toBe('1024');
    const submit = findButton('Create skill')!;
    await act(async () => submit.click());
    expect(document.body.textContent).toContain('Enter the skill name.');
    const body = document.body.querySelector('textarea')!;
    await act(async () => setInputValue(body, 'Instructions'));
    expect(document.body.textContent).not.toContain('Enter the skill name.');
    await act(async () => submit.click());
    expect(document.body.textContent).toContain('Enter the skill name.');
    await act(async () => {
      setInputValue(inputs[0]!, 'a'.repeat(300));
      setInputValue(inputs[1]!, 'Valid description');
      submit.click();
    });
    expect(document.body.textContent).toContain('at most 256');
    expect(onCreate).not.toHaveBeenCalled();
    await act(async () => {
      setInputValue(inputs[0]!, 'valid-name');
      setInputValue(body, 'x'.repeat(1024 * 1024));
      submit.click();
    });
    expect(document.body.textContent).toContain(
      'instructions exceed the size limit',
    );
    expect(document.body.textContent).not.toContain('inline editor');
    expect(onCreate).not.toHaveBeenCalled();
    await act(async () => {
      setInputValue(body, 'Instructions');
      submit.click();
    });
    await flush();
    expect(document.body.textContent).toContain(
      'instructions exceed the size limit',
    );
    expect(document.body.textContent).not.toContain('inline editor');
    expect(onCreate).toHaveBeenCalledWith({
      name: 'valid-name',
      description: 'Valid description',
      body: 'Instructions',
      scope: 'workspace',
    });
    await act(async () => submit.click());
    await flush();
    expect(document.body.textContent).toContain('1 to 1024');
    await act(async () => submit.click());
    await flush();
    expect(onCreate).toHaveBeenCalledTimes(3);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
  it('ignores IME Enter and Escape in the create dialog', async () => {
    const onCreate = vi.fn().mockResolvedValue({
      skillName: 'new-skill',
      scope: 'workspace',
    });
    const onOpenChange = vi.fn();
    await renderCreateDialog(onCreate, onOpenChange);
    const inputs = document.body.querySelectorAll('input');
    await act(async () => {
      setInputValue(inputs[0]!, 'new-skill');
      setInputValue(inputs[1]!, 'Desc');
    });
    expect(
      pressKey(inputs[0]!, 'Enter', { isComposing: true }).defaultPrevented,
    ).toBe(true);
    expect(
      pressKey(inputs[1]!, 'Enter', { keyCode: 229 }).defaultPrevented,
    ).toBe(true);
    await act(async () => {
      pressKey(inputs[0]!, 'Escape', { isComposing: true });
    });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(inputs[0]!.isConnected).toBe(true);
    expect(pressKey(inputs[0]!, 'Enter').defaultPrevented).toBe(false);
    expect(onCreate).not.toHaveBeenCalled();
  });
  it('resets a pending create submission when the dialog closes and reopens', async () => {
    let resolveCreate!: (value: {
      skillName: string;
      scope: 'workspace';
    }) => void;
    const onCreate = vi.fn(
      () =>
        new Promise<{ skillName: string; scope: 'workspace' }>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    const onOpenChange = vi.fn();
    const renderDialog = await renderCreateDialog(onCreate, onOpenChange);
    const inputs = document.body.querySelectorAll('input');
    await act(async () => {
      setInputValue(inputs[0]!, 'new-skill');
      setInputValue(inputs[1]!, 'Desc');
      findButton('Create skill')!.click();
    });
    expect(onCreate).toHaveBeenCalledTimes(1);
    await renderDialog(false);
    await renderDialog(true);
    expect(findButton('Create skill')!.disabled).toBe(false);
    await act(async () => {
      resolveCreate({ skillName: 'new-skill', scope: 'workspace' });
    });
    await flush();
    expect(onOpenChange).not.toHaveBeenCalled();
  });
  it('shows unsaved warning and displays diff summary in SkillRefreshDialog', async () => {
    const refreshResult: DaemonSkillSourceRefreshResult = {
      skillName: 'remote-skill',
      scope: 'workspace',
      source: {
        type: 'github',
        url: 'https://github.com/org/repo/blob/main/skills/remote/SKILL.md',
        installedAt: '2026-12-20T00:00:00.000Z',
        refreshedAt: '2026-12-22T01:00:00.000Z',
      },
      changes: {
        added: ['scripts/new.sh'],
        updated: ['SKILL.md'],
        removed: ['old.md'],
        unchanged: 2,
      },
    };
    const onRefresh = vi.fn().mockResolvedValue(refreshResult);
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <SkillRefreshDialog
            open
            onOpenChange={vi.fn()}
            skillName="remote-skill"
            source={{
              type: 'github',
              url: 'https://github.com/org/repo/blob/main/skills/remote/SKILL.md',
              installedAt: '2026-12-20T00:00:00.000Z',
            }}
            hasUnsavedChanges
            onRefresh={onRefresh}
          />
        </I18nProvider>,
      );
    });
    expect(document.body.textContent).toContain('unsaved edits');
    await act(async () => findButton('Refresh now')!.click());
    await flush();
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain(
      '1 added, 1 updated, 1 removed, 2 unchanged',
    );
    expect(document.body.textContent).toContain('+ scripts/new.sh');
    expect(document.body.textContent).toContain('~ SKILL.md');
    expect(document.body.textContent).toContain('- old.md');
  });
});
describe('SkillFilesEditor review regressions', () => {
  it('preserves the draft when opening a new file and when create fails after discard', async () => {
    const listFiles = vi.fn().mockResolvedValue(filesResult());
    const readFile = vi.fn().mockResolvedValue(fileContent('original'));
    const writeFile = vi.fn().mockRejectedValue({
      body: { code: 'skill_file_exists', error: 'exists' },
    });
    await renderEditor({ listFiles, readFile, writeFile });
    await act(async () => {
      setInputValue(editorTextarea()!, 'my local draft');
      findButton('New file', container)!.click();
    });
    expect(document.body.textContent).not.toContain('Discard unsaved changes?');
    await act(async () => {
      setInputValue(newFileInput(), 'notes.md');
      findButton('Add', container)!.click();
    });
    expect(document.body.textContent).toContain('Discard unsaved changes?');
    await act(async () => lastButton('Discard changes').click());
    await flush();
    expect(writeFile).toHaveBeenCalledWith('demo-skill', {
      scope: 'workspace',
      path: 'notes.md',
      content: '',
      createOnly: true,
    });
    expect(editorTextarea()!.value).toBe('my local draft');
  });
  it('ignores composing Enter and Escape in the new-file input', async () => {
    const listFiles = vi.fn().mockResolvedValue(filesResult());
    const readFile = vi.fn().mockResolvedValue(fileContent());
    const writeFile = vi.fn().mockResolvedValue(writeResult('cankao.md'));
    await renderEditor({ listFiles, readFile, writeFile });
    await act(async () => findButton('New file', container)!.click());
    const input = newFileInput();
    await act(async () => setInputValue(input, 'cankao.md'));
    await act(async () => {
      pressKey(input, 'Enter', { isComposing: true });
      pressKey(input, 'Enter', { keyCode: 229 });
      pressKey(input, 'Escape', { isComposing: true });
    });
    expect(writeFile).not.toHaveBeenCalled();
    expect(input.isConnected).toBe(true);
    expect(input.value).toBe('cankao.md');
    await act(async () => pressKey(input, 'Enter'));
    await flush();
    expect(writeFile).toHaveBeenCalledWith('demo-skill', {
      scope: 'workspace',
      path: 'cankao.md',
      content: '',
      createOnly: true,
    });
  });
  it('exposes an ARIA tree with keyboard navigation and touch-visible delete controls', async () => {
    const listFiles = vi.fn().mockResolvedValue(
      filesResult([
        { path: 'SKILL.md', size: 20 },
        { path: 'references/guide.md', size: 8 },
      ]),
    );
    const readFile = vi.fn().mockResolvedValue(fileContent());
    const deleteFile = vi.fn();
    await renderEditor({ listFiles, readFile, writeFile: vi.fn(), deleteFile });
    const tree = container.querySelector<HTMLElement>('[role="tree"]')!;
    let items = Array.from(
      tree.querySelectorAll<HTMLElement>('[role="treeitem"]'),
    );
    expect(items).toHaveLength(3);
    expect(items[1]?.getAttribute('aria-expanded')).toBe('true');
    expect(items[2]?.getAttribute('aria-level')).toBe('2');
    const deleteButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Delete file: references/guide.md"]',
    )!;
    expect(deleteButton.className).toContain(
      '[@media(hover:none),(pointer:coarse)]:opacity-100',
    );
    expect(deleteButton.className).toContain('max-md:size-9');
    await act(async () => {
      items[1]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }),
      );
    });
    items = Array.from(tree.querySelectorAll<HTMLElement>('[role="treeitem"]'));
    expect(items).toHaveLength(2);
    expect(items[1]?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      items[1]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }),
      );
    });
    expect(document.body.textContent).not.toContain('cannot be undone');
    expect(deleteFile).not.toHaveBeenCalled();
  });
});
