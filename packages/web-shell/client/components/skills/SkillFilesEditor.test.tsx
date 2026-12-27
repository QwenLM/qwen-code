/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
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
  await act(async () => {
    root.unmount();
  });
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

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <SkillFilesEditor
            skill={bundledSkill}
            refreshNonce={0}
            listFiles={listFiles}
            readFile={readFile}
            writeFile={vi.fn()}
            deleteFile={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();

    expect(container.textContent).toContain('Read-only');
    expect(findButton('New file', container)).toBeUndefined();
    expect(findButton('Save', container)).toBeUndefined();
    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="skill-file-editor-textarea"]',
    );
    expect(textarea).not.toBeNull();
    expect(textarea!.readOnly).toBe(true);
    expect(textarea!.value).toContain('builtin-skill');
  });

  it('edits, saves, guards unsaved switches, creates, and deletes companion files', async () => {
    const listFiles = vi.fn().mockResolvedValue({
      skillName: 'demo-skill',
      level: 'project',
      scope: 'workspace',
      writable: true,
      files: [
        { path: 'SKILL.md', size: 50 },
        { path: 'references/guide.md', size: 12 },
      ],
    } satisfies DaemonSkillFilesResult);
    const readFile = vi
      .fn()
      .mockImplementation(async (_name: string, filePath: string) => ({
        skillName: 'demo-skill',
        path: filePath,
        content:
          filePath === 'SKILL.md'
            ? '---\nname: demo-skill\ndescription: Demo\n---\n\nInitial\n'
            : '# Guide\n',
        size: 32,
        writable: true,
      }));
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

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <SkillFilesEditor
            skill={writableSkill}
            refreshNonce={0}
            listFiles={listFiles}
            readFile={readFile}
            writeFile={writeFile}
            deleteFile={deleteFile}
            onDirtyChange={onDirtyChange}
            onManifestSaved={onManifestSaved}
          />
        </I18nProvider>,
      );
    });
    await flush();

    // Edit SKILL.md -> becomes dirty
    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="skill-file-editor-textarea"]',
    )!;
    await act(async () => {
      setInputValue(
        textarea,
        '---\nname: demo-skill\ndescription: Demo\n---\n\nEdited\n',
      );
    });
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);

    // Switching files while dirty triggers confirmation dialog
    const guideBtn = container.querySelector<HTMLButtonElement>(
      '[data-skill-file-path="references/guide.md"]',
    )!;
    await act(async () => {
      guideBtn.click();
    });
    expect(document.body.textContent).toContain('Discard unsaved changes?');
    await act(async () => {
      findButton('Keep editing')!.click();
    });
    expect(readFile).toHaveBeenCalledTimes(1);

    // Save SKILL.md
    await act(async () => {
      findButton('Save', container)!.click();
    });
    await flush();
    expect(writeFile).toHaveBeenCalledWith('demo-skill', {
      scope: 'workspace',
      path: 'SKILL.md',
      content: '---\nname: demo-skill\ndescription: Demo\n---\n\nEdited\n',
    });
    expect(onManifestSaved).toHaveBeenCalledTimes(1);
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);

    // Create a new companion file (invalid path rejected first)
    await act(async () => {
      findButton('New file', container)!.click();
    });
    const newInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="New file"]',
    )!;
    await act(async () => {
      setInputValue(newInput, '../escape.md');
    });
    await act(async () => {
      findButton('Add', container)!.click();
    });
    expect(container.textContent).toContain('relative file path');

    await act(async () => {
      setInputValue(newInput, 'scripts/run.sh');
    });
    await act(async () => {
      findButton('Add', container)!.click();
    });
    await flush();
    expect(writeFile).toHaveBeenLastCalledWith('demo-skill', {
      scope: 'workspace',
      path: 'scripts/run.sh',
      content: '',
      createOnly: true,
    });

    // Delete companion file with confirmation dialog
    const deleteGuideBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Delete file: references/guide.md"]',
    )!;
    await act(async () => {
      deleteGuideBtn.click();
    });
    expect(document.body.textContent).toContain('Delete file?');
    const confirmDelete = Array.from(document.body.querySelectorAll('button'))
      .filter((btn) => btn.textContent?.trim() === 'Delete file')
      .at(-1)!;
    await act(async () => {
      confirmDelete.click();
    });
    await flush();
    expect(deleteFile).toHaveBeenCalledWith(
      'demo-skill',
      'references/guide.md',
      'workspace',
    );
  });

  it('does not let a stale save response overwrite the newly selected file', async () => {
    const listFiles = vi.fn().mockResolvedValue({
      skillName: 'demo-skill',
      level: 'project',
      scope: 'workspace',
      writable: true,
      files: [
        { path: 'SKILL.md', size: 30 },
        { path: 'references/guide.md', size: 8 },
      ],
    } satisfies DaemonSkillFilesResult);
    const readFile = vi
      .fn()
      .mockImplementation(async (_name: string, filePath: string) => ({
        skillName: 'demo-skill',
        path: filePath,
        content:
          filePath === 'SKILL.md'
            ? '---\nname: demo-skill\ndescription: Demo\n---\n\nOld\n'
            : '# Guide\n',
        size: 32,
        writable: true,
      }));
    let resolveWrite!: (value: DaemonSkillFileWriteResult) => void;
    const writeFile = vi.fn(
      () =>
        new Promise<DaemonSkillFileWriteResult>((resolve) => {
          resolveWrite = resolve;
        }),
    );
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <SkillFilesEditor
            skill={writableSkill}
            refreshNonce={0}
            listFiles={listFiles}
            readFile={readFile}
            writeFile={writeFile}
            deleteFile={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();
    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="skill-file-editor-textarea"]',
    )!;
    await act(async () => {
      setInputValue(
        textarea,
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
    const discard = Array.from(document.body.querySelectorAll('button'))
      .filter((button) => button.textContent?.trim() === 'Discard changes')
      .at(-1)!;
    await act(async () => {
      discard.click();
    });
    await flush();
    expect(
      container.querySelector<HTMLTextAreaElement>(
        '[data-testid="skill-file-editor-textarea"]',
      )!.value,
    ).toBe('# Guide\n');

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
    expect(
      container.querySelector<HTMLTextAreaElement>(
        '[data-testid="skill-file-editor-textarea"]',
      )!.value,
    ).toBe('# Guide\n');
    expect(container.textContent).not.toContain('Modified');
    expect(findButton('Save', container)!.disabled).toBe(true);
  });

  it('guards edits made after opening the new-file form', async () => {
    const listFiles = vi.fn().mockResolvedValue({
      skillName: 'demo-skill',
      level: 'project',
      scope: 'workspace',
      writable: true,
      files: [{ path: 'SKILL.md', size: 30 }],
    } satisfies DaemonSkillFilesResult);
    const readFile = vi.fn().mockResolvedValue({
      skillName: 'demo-skill',
      path: 'SKILL.md',
      content: '---\nname: demo-skill\ndescription: Demo\n---\n\nOld\n',
      size: 32,
      writable: true,
    });
    const writeFile = vi.fn().mockResolvedValue({
      skillName: 'demo-skill',
      scope: 'workspace',
      path: 'notes.md',
      size: 0,
      created: true,
    } satisfies DaemonSkillFileWriteResult);
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <SkillFilesEditor
            skill={writableSkill}
            refreshNonce={0}
            listFiles={listFiles}
            readFile={readFile}
            writeFile={writeFile}
            deleteFile={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();
    await act(async () => {
      findButton('New file', container)!.click();
    });
    const pathInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="New file"]',
    )!;
    await act(async () => {
      setInputValue(pathInput, 'notes.md');
      setInputValue(
        container.querySelector<HTMLTextAreaElement>(
          '[data-testid="skill-file-editor-textarea"]',
        )!,
        'edited before creating\n',
      );
    });
    await act(async () => {
      findButton('Add', container)!.click();
    });
    expect(document.body.textContent).toContain('Discard unsaved changes?');
    expect(writeFile).not.toHaveBeenCalled();
    const discard = Array.from(document.body.querySelectorAll('button'))
      .filter((button) => button.textContent?.trim() === 'Discard changes')
      .at(-1)!;
    await act(async () => {
      discard.click();
    });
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
      .mockResolvedValueOnce({
        skillName: 'demo-skill',
        level: 'project',
        scope: 'workspace',
        writable: true,
        files: [{ path: 'SKILL.md', size: 30 }],
      } satisfies DaemonSkillFilesResult)
      .mockResolvedValueOnce({
        skillName: 'demo-skill',
        level: 'project',
        scope: 'workspace',
        writable: true,
        files: [
          { path: 'SKILL.md', size: 30 },
          { path: 'notes.md', size: 7 },
        ],
      } satisfies DaemonSkillFilesResult);
    const writeFile = vi.fn().mockRejectedValue({
      body: { code: 'skill_file_exists', error: 'exists' },
    });
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <SkillFilesEditor
            skill={writableSkill}
            refreshNonce={0}
            listFiles={listFiles}
            readFile={vi.fn().mockResolvedValue({
              skillName: 'demo-skill',
              path: 'SKILL.md',
              content: 'manifest',
              size: 8,
              writable: true,
            })}
            writeFile={writeFile}
            deleteFile={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();
    await act(async () => {
      findButton('New file', container)!.click();
    });
    await act(async () => {
      setInputValue(
        container.querySelector<HTMLInputElement>(
          'input[aria-label="New file"]',
        )!,
        'notes.md',
      );
    });
    await act(async () => {
      findButton('Add', container)!.click();
    });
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
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <SkillFilesEditor
            skill={writableSkill}
            refreshNonce={0}
            listFiles={listFiles}
            readFile={vi.fn()}
            writeFile={vi.fn()}
            deleteFile={vi.fn()}
            onSourceLoaded={onSourceLoaded}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      resolveList({
        skillName: 'demo-skill',
        level: 'project',
        scope: 'workspace',
        writable: true,
        files: [{ path: 'SKILL.md', size: 20 }],
        source: {
          type: 'github',
          url: 'https://raw.githubusercontent.com/o/r/main/demo/SKILL.md',
          installedAt: '2026-12-20T00:00:00.000Z',
        },
      });
    });
    await flush();
    expect(onSourceLoaded).not.toHaveBeenCalled();
  });
});

describe('SkillCreateDialog & SkillRefreshDialog', () => {
  it('validates inputs and creates a new skill via SkillCreateDialog', async () => {
    const onCreate = vi.fn().mockResolvedValue({
      skillName: 'code-audit',
      scope: 'workspace',
    });
    const onOpenChange = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <SkillCreateDialog
            open
            onOpenChange={onOpenChange}
            onCreate={onCreate}
          />
        </I18nProvider>,
      );
    });

    const submit = findButton('Create skill')!;
    await act(async () => {
      submit.click();
    });
    expect(document.body.textContent).toContain('Enter the skill name.');

    const inputs = document.body.querySelectorAll('input');
    await act(async () => {
      setInputValue(inputs[0]!, 'code-audit');
      setInputValue(inputs[1]!, 'Audits code for bugs');
    });
    await act(async () => {
      submit.click();
    });
    await flush();

    expect(onCreate).toHaveBeenCalledWith({
      name: 'code-audit',
      description: 'Audits code for bugs',
      scope: 'workspace',
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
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
    await act(async () => {
      findButton('Refresh now')!.click();
    });
    await flush();

    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain(
      '1 added, 1 updated, 1 removed, 2 unchanged',
    );
    expect(document.body.textContent).toContain('+ scripts/new.sh');
    expect(document.body.textContent).toContain('~ SKILL.md');
    expect(document.body.textContent).toContain('- old.md');
  });

  it('shows refresh failures and the up-to-date state', async () => {
    const source = {
      type: 'github' as const,
      url: 'https://github.com/org/repo/blob/main/skills/remote/SKILL.md',
      installedAt: '2026-12-20T00:00:00.000Z',
    };
    const onRefresh = vi
      .fn()
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce({
        skillName: 'remote-skill',
        scope: 'workspace',
        source,
        changes: {
          added: [],
          updated: [],
          removed: [],
          unchanged: 3,
        },
      } satisfies DaemonSkillSourceRefreshResult);

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <SkillRefreshDialog
            open
            onOpenChange={vi.fn()}
            skillName="remote-skill"
            source={source}
            hasUnsavedChanges={false}
            onRefresh={onRefresh}
          />
        </I18nProvider>,
      );
    });

    await act(async () => {
      findButton('Refresh now')!.click();
    });
    await flush();
    expect(document.body.textContent).toContain('network down');

    await act(async () => {
      findButton('Refresh now')!.click();
    });
    await flush();
    expect(document.body.textContent).toContain(
      'Already up to date. No files changed.',
    );
  });

  it('validates name/description bounds, clears errors on field changes, and maps server description errors', async () => {
    const onCreate = vi.fn().mockRejectedValue({
      body: { code: 'invalid_skill_description', error: 'invalid' },
    });
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <SkillCreateDialog open onOpenChange={vi.fn()} onCreate={onCreate} />
        </I18nProvider>,
      );
    });

    const inputs = document.body.querySelectorAll('input');
    expect(inputs[0]!.getAttribute('maxlength')).toBe('256');
    expect(inputs[1]!.getAttribute('maxlength')).toBe('1024');
    const submit = findButton('Create skill')!;
    await act(async () => {
      submit.click();
    });
    expect(document.body.textContent).toContain('Enter the skill name.');

    const body = document.body.querySelector('textarea')!;
    await act(async () => {
      setInputValue(body, 'Instructions');
    });
    expect(document.body.textContent).not.toContain('Enter the skill name.');

    await act(async () => {
      submit.click();
    });
    expect(document.body.textContent).toContain('Enter the skill name.');
    const scopeTrigger =
      document.body.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    await act(async () => {
      scopeTrigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const globalOption = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((option) => option.textContent?.trim() === 'Global');
    expect(globalOption).toBeDefined();
    await act(async () => {
      globalOption!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.body.textContent).not.toContain('Enter the skill name.');

    await act(async () => {
      setInputValue(inputs[0]!, 'a'.repeat(300));
      setInputValue(inputs[1]!, 'Valid description');
      submit.click();
    });
    expect(document.body.textContent).toContain('at most 256');
    expect(onCreate).not.toHaveBeenCalled();

    await act(async () => {
      setInputValue(inputs[0]!, 'valid-name');
      submit.click();
    });
    await flush();
    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'valid-name', scope: 'global' }),
    );
    expect(document.body.textContent).toContain('1 to 1024');
  });
});

describe('SkillFilesEditor review regressions', () => {
  it('preserves the draft when opening a new file and when create fails after discard', async () => {
    const listFiles = vi.fn().mockResolvedValue({
      skillName: 'demo-skill',
      level: 'project',
      scope: 'workspace',
      writable: true,
      files: [{ path: 'SKILL.md', size: 20 }],
    } satisfies DaemonSkillFilesResult);
    const readFile = vi.fn().mockResolvedValue({
      skillName: 'demo-skill',
      path: 'SKILL.md',
      content: 'original',
      size: 8,
      writable: true,
    });
    const writeFile = vi.fn().mockRejectedValue({
      body: { code: 'skill_file_exists', error: 'exists' },
    });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <SkillFilesEditor
            skill={writableSkill}
            refreshNonce={0}
            listFiles={listFiles}
            readFile={readFile}
            writeFile={writeFile}
            deleteFile={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();
    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="skill-file-editor-textarea"]',
    )!;
    await act(async () => {
      setInputValue(textarea, 'my local draft');
      findButton('New file', container)!.click();
    });
    expect(document.body.textContent).not.toContain('Discard unsaved changes?');
    expect(textarea.value).toBe('my local draft');
    await act(async () => {
      setInputValue(
        container.querySelector<HTMLInputElement>(
          'input[aria-label="New file"]',
        )!,
        'notes.md',
      );
      findButton('Add', container)!.click();
    });
    expect(document.body.textContent).toContain('Discard unsaved changes?');
    const discard = Array.from(document.body.querySelectorAll('button'))
      .filter((button) => button.textContent?.trim() === 'Discard changes')
      .at(-1)!;
    await act(async () => {
      discard.click();
    });
    await flush();
    expect(writeFile).toHaveBeenCalledWith('demo-skill', {
      scope: 'workspace',
      path: 'notes.md',
      content: '',
      createOnly: true,
    });
    expect(
      container.querySelector<HTMLTextAreaElement>(
        '[data-testid="skill-file-editor-textarea"]',
      )!.value,
    ).toBe('my local draft');
  });

  it('shows list and file read errors with retry controls instead of an empty state', async () => {
    const listFiles = vi
      .fn()
      .mockRejectedValueOnce(new Error('list failed'))
      .mockResolvedValueOnce({
        skillName: 'demo-skill',
        level: 'project',
        scope: 'workspace',
        writable: true,
        files: [{ path: 'SKILL.md', size: 20 }],
      } satisfies DaemonSkillFilesResult);
    const readFile = vi
      .fn()
      .mockRejectedValueOnce(new Error('read failed'))
      .mockResolvedValueOnce({
        skillName: 'demo-skill',
        path: 'SKILL.md',
        content: '# Recovered\n',
        size: 12,
        writable: true,
      });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <SkillFilesEditor
            skill={writableSkill}
            refreshNonce={0}
            listFiles={listFiles}
            readFile={readFile}
            writeFile={vi.fn()}
            deleteFile={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();
    expect(container.textContent).toContain('list failed');
    expect(container.textContent).not.toContain(
      'No files found in this skill directory.',
    );
    await act(async () => {
      findButton('Try again', container)!.click();
    });
    await flush();
    expect(listFiles).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('read failed');
    expect(container.querySelector('[role="tree"]')).not.toBeNull();
    await act(async () => {
      findButton('Try again', container)!.click();
    });
    await flush();
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(
      container.querySelector<HTMLTextAreaElement>(
        '[data-testid="skill-file-editor-textarea"]',
      )!.value,
    ).toBe('# Recovered\n');
  });

  it('exposes an ARIA tree with keyboard navigation and touch-visible delete controls', async () => {
    const listFiles = vi.fn().mockResolvedValue({
      skillName: 'demo-skill',
      level: 'project',
      scope: 'workspace',
      writable: true,
      files: [
        { path: 'SKILL.md', size: 20 },
        { path: 'references/guide.md', size: 8 },
      ],
    } satisfies DaemonSkillFilesResult);
    const readFile = vi
      .fn()
      .mockImplementation(async (_name: string, filePath: string) => ({
        skillName: 'demo-skill',
        path: filePath,
        content: filePath === 'SKILL.md' ? 'manifest' : '# Guide\n',
        size: 8,
        writable: true,
      }));

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <SkillFilesEditor
            skill={writableSkill}
            refreshNonce={0}
            listFiles={listFiles}
            readFile={readFile}
            writeFile={vi.fn()}
            deleteFile={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();

    const tree = container.querySelector<HTMLElement>('[role="tree"]')!;
    const items = Array.from(
      tree.querySelectorAll<HTMLElement>('[role="treeitem"]'),
    );
    expect(items).toHaveLength(3);
    expect(items[1]?.getAttribute('aria-expanded')).toBe('true');
    expect(items[2]?.getAttribute('aria-level')).toBe('2');

    const deleteButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Delete file: references/guide.md"]',
    )!;
    expect(deleteButton).not.toBeNull();
    expect(deleteButton.className).toContain(
      '[@media(hover:none),(pointer:coarse)]:opacity-100',
    );
    expect(deleteButton.className).toContain('max-md:size-9');

    await act(async () => {
      items[0]!.focus();
      items[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(items[1]);
    await act(async () => {
      items[1]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }),
      );
    });
    const collapsedItems =
      tree.querySelectorAll<HTMLElement>('[role="treeitem"]');
    expect(collapsedItems).toHaveLength(2);
    expect(collapsedItems[1]?.getAttribute('aria-expanded')).toBe('false');
  });
});
