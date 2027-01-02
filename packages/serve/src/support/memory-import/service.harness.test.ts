/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { MemoryImportModelInput } from '@qwen-code/qwen-code-core/memory/import-model.js';
import { MemoryImportService, withHarnessMemoryIndexLock } from './service.js';
import { previewSource } from './source.js';

const fsInterceptors = vi.hoisted(() => ({
  rename: null as
    | ((
        oldPath: string,
        newPath: string,
        realRename: typeof import('node:fs/promises').rename,
      ) => Promise<void>)
    | null,
  writeFile: null as
    | ((
        file: Parameters<typeof import('node:fs/promises').writeFile>[0],
        data: Parameters<typeof import('node:fs/promises').writeFile>[1],
        options: Parameters<typeof import('node:fs/promises').writeFile>[2],
        realWriteFile: typeof import('node:fs/promises').writeFile,
      ) => Promise<void>)
    | null,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: async (
      oldPath: Parameters<typeof actual.rename>[0],
      newPath: Parameters<typeof actual.rename>[1],
    ) => {
      if (fsInterceptors.rename) {
        return fsInterceptors.rename(
          String(oldPath),
          String(newPath),
          actual.rename,
        );
      }
      return actual.rename(oldPath, newPath);
    },
    writeFile: async (
      file: Parameters<typeof actual.writeFile>[0],
      data: Parameters<typeof actual.writeFile>[1],
      options?: Parameters<typeof actual.writeFile>[2],
    ) => {
      if (fsInterceptors.writeFile) {
        return fsInterceptors.writeFile(file, data, options, actual.writeFile);
      }
      return actual.writeFile(file, data, options);
    },
  };
});

const USER_DOC = [
  '---',
  'name: Prefers pnpm',
  'description: "Prefers pnpm for JS packages"',
  'type: user',
  'category: tech_stack',
  'keywords:',
  '  - "pnpm manager"',
  '  - "js packages"',
  'usage_scenarios:',
  '  - "installing js deps"',
  '---',
  '',
  'Always use pnpm.',
  '',
].join('\n');

const PROJECT_DOC = [
  '---',
  'name: Release freeze',
  'description: "Staging deploys frozen until 2027-02-01"',
  'type: project',
  'category: important_decision',
  'keywords:',
  '  - "staging deploy"',
  '  - "release freeze"',
  'usage_scenarios:',
  '  - "planning staging deploys"',
  '---',
  '',
  'Staging deploys are frozen until 2027-02-01.',
  '',
].join('\n');

describe('MemoryImportService with harness layout target', () => {
  let root: string;
  let runtimeDir: string;
  let configHome: string;
  let projectDir: string;
  let userMemoryDir: string;
  let projectMemoryDir: string;

  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'serve-mem-import-harness-')),
    );
    runtimeDir = path.join(root, 'runtime');
    configHome = path.join(root, 'home', '.qwen');
    projectDir = path.join(root, 'project');
    userMemoryDir = path.join(configHome, 'memory');
    projectMemoryDir = path.join(configHome, 'projects', 'project', 'memory');
    await Promise.all([
      fs.mkdir(runtimeDir, { recursive: true }),
      fs.mkdir(configHome, { recursive: true }),
      fs.mkdir(projectDir, { recursive: true }),
    ]);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  function inRuntime<T>(fn: () => Promise<T>): Promise<T> {
    return Storage.runWithResolvedRuntimeBaseDir(runtimeDir, fn);
  }

  function harnessTarget() {
    return {
      layout: 'harness' as const,
      userDir: userMemoryDir,
      projectDir: projectMemoryDir,
      anchorDir: configHome,
    };
  }

  function makeHarnessService(
    getDocs: () => string[],
    reason = 'New fact',
  ): MemoryImportService {
    return new MemoryImportService({
      projectRoot: projectDir,
      target: harnessTarget(),
      assertActive: () => {},
      propose: vi.fn(async (input: MemoryImportModelInput) => ({
        items: input.sources.map((s) => ({
          id: s.id,
          decision: 'new' as const,
          reason,
          documents: getDocs(),
        })),
      })),
    });
  }

  it('writes flat files to harness roots, preserves native metadata.type files and MEMORY.md entries, and works when runtimeDir != configHome', () =>
    inRuntime(async () => {
      await fs.mkdir(userMemoryDir, { recursive: true });
      const nativeFile = path.join(userMemoryDir, 'existing-native.md');
      await fs.writeFile(
        nativeFile,
        [
          '---',
          'name: editor-choice',
          'description: Uses Neovim',
          'metadata:',
          '  type: user',
          '---',
          '',
          'Uses Neovim for editing.',
          '',
        ].join('\n'),
        'utf8',
      );
      await fs.writeFile(
        path.join(userMemoryDir, 'plain-note.md'),
        'Plain markdown note without frontmatter.\n',
        'utf8',
      );
      await fs.writeFile(
        path.join(userMemoryDir, 'pnpm.md'),
        '---\nname: pnpm\ndescription: JavaScript pnpm workspace tooling\nmetadata:\n  type: user\n---\n\nPrefer pnpm in workspaces.\n',
        'utf8',
      );
      await fs.writeFile(
        path.join(userMemoryDir, 'literal-desc.md'),
        [
          '---',
          'name: literal-desc',
          'description: |',
          '  Always deploy via staging first',
          'metadata:',
          '  type: user',
          '---',
          '',
          'Deploy staging first.',
          '',
        ].join('\n'),
        'utf8',
      );
      await fs.writeFile(
        path.join(userMemoryDir, 'quoted-desc.md'),
        '---\nname: quoted-desc\ndescription: "Use \\"bun\\" for scripts"\nmetadata:\n  type: user\n---\n\nUse bun for scripts.\n',
        'utf8',
      );
      await fs.writeFile(
        path.join(userMemoryDir, 'MEMORY.md'),
        '- [editor-choice](existing-native.md) — Uses Neovim\n',
        'utf8',
      );

      const source = {
        version: 1,
        source: 'codex',
        files: [
          {
            path: 'MEMORY.md',
            content:
              '# Notes\nI always use pnpm for JavaScript tooling.\n\n# Deploy\nStaging is frozen until 2027-02-01.',
          },
        ],
      };
      const preview = previewSource(source);
      const selectable = preview.sections.filter((s) => s.selectable);
      expect(selectable.length).toBeGreaterThanOrEqual(2);
      const userSection = selectable[0]!;
      const projectSection = selectable[1]!;

      const propose = vi.fn(async (input: MemoryImportModelInput) => {
        if (input.scope === 'user') {
          const pnpmEntry = input.existing.find(
            (e) => e.ref === 'user:pnpm.md',
          );
          expect(pnpmEntry?.indexOnly).toBe(false);
          const literalEntry = input.existing.find(
            (e) => e.ref === 'user:literal-desc.md',
          );
          expect(literalEntry?.content).toContain(
            'Always deploy via staging first',
          );
          expect(literalEntry?.content).not.toContain('"description":"|"');
          const quotedEntry = input.existing.find(
            (e) => e.ref === 'user:quoted-desc.md',
          );
          expect(quotedEntry?.content).toContain('Use \\"bun\\" for scripts');
          expect(quotedEntry?.content).not.toContain('\\\\\\"bun\\\\\\"');
        }
        return {
          items: input.sources.map((s) => ({
            id: s.id,
            decision: 'new' as const,
            reason: 'New fact',
            documents: [input.scope === 'user' ? USER_DOC : PROJECT_DOC],
          })),
        };
      });

      const svc = new MemoryImportService({
        projectRoot: projectDir,
        target: harnessTarget(),
        assertActive: () => {},
        propose,
      });

      const task = await svc.submit(
        source,
        [
          { id: userSection.id, scope: 'user' },
          { id: projectSection.id, scope: 'project' },
        ],
        'harness-batch-1',
      );
      const done = await svc.idle(task.id);
      expect(done.status).toBe('completed');
      expect(done.result?.newDocuments).toBe(2);

      // Existing harness memory was scanned and sent to propose without crashing.
      const userCall = propose.mock.calls.find(([i]) => i.scope === 'user');
      expect(userCall?.[0].existing).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ ref: 'user:existing-native.md' }),
        ]),
      );

      // Files landed flat in harness user & project memory directories.
      const userFiles = await fs.readdir(userMemoryDir);
      const importedUserFile = userFiles.find((f) =>
        f.startsWith('imported-'),
      )!;
      expect(importedUserFile).toBeDefined();
      expect(
        await fs.readFile(path.join(userMemoryDir, importedUserFile), 'utf8'),
      ).toContain('Always use pnpm.');

      // Original MEMORY.md line is preserved alongside the newly imported line.
      const userIndex = await fs.readFile(
        path.join(userMemoryDir, 'MEMORY.md'),
        'utf8',
      );
      expect(userIndex).toContain(
        '- [editor-choice](existing-native.md) — Uses Neovim',
      );
      expect(userIndex).toContain(`](${importedUserFile})`);

      const projectFiles = await fs.readdir(projectMemoryDir);
      const importedProjectFile = projectFiles.find((f) =>
        f.startsWith('imported-'),
      )!;
      expect(importedProjectFile).toBeDefined();
      expect(
        await fs.readFile(path.join(projectMemoryDir, 'MEMORY.md'), 'utf8'),
      ).toContain(`](${importedProjectFile})`);

      // Legacy runtime memory directories were NOT written.
      await expect(
        fs.access(path.join(runtimeDir, 'memories')),
      ).rejects.toMatchObject({ code: 'ENOENT' });

      // Re-importing the same source after user edits the imported file reports conflict.
      await fs.writeFile(
        path.join(userMemoryDir, importedUserFile),
        'modified by user',
        'utf8',
      );
      const second = await svc.submit(
        source,
        [{ id: userSection.id, scope: 'user' }],
        'harness-batch-2',
      );
      const secondDone = await svc.idle(second.id);
      expect(secondDone.items[0]?.status).toBe('conflict');
    }));

  it('preserves over-cap MEMORY.md entries and blank-line grouping when importing into harness layout', () =>
    inRuntime(async () => {
      await fs.mkdir(userMemoryDir, { recursive: true });
      const padding = 'y'.repeat(140);
      const seededLines: string[] = [
        '# Section 1',
        '- [keep-1](keep-1.md) — Keep first',
        '',
        '# Section 2',
      ];
      for (let i = 2; i <= 192; i++) {
        seededLines.push(`- [keep-${i}](keep-${i}.md) — ${padding} #${i}`);
      }
      await fs.writeFile(
        path.join(userMemoryDir, 'MEMORY.md'),
        `${seededLines.join('\n')}\n`,
        'utf8',
      );
      // Seed 26 large soft-matched + 14 unrelated native memories (40 total,
      // >32 KiB combined): all 40 must stay visible via indexOnly metadata while
      // remaining budget upgrades soft matches to full content (F1).
      const largeBody = 'Details about workspace build pipeline. '.repeat(45);
      await Promise.all([
        ...Array.from({ length: 26 }, (_, i) =>
          fs.writeFile(
            path.join(userMemoryDir, `native-${i}.md`),
            `---\nname: native-${i}\ndescription: Notes pnpm tooling ${i}\nmetadata:\n  type: user\n---\n\n${largeBody}#${i}\n`,
            'utf8',
          ),
        ),
        ...Array.from({ length: 14 }, (_, i) =>
          fs.writeFile(
            path.join(userMemoryDir, `other-${i}.md`),
            `---\nname: other-${i}\ndescription: Unrelated archive ${i}\nmetadata:\n  type: user\n---\n\n${largeBody}other-${i}\n`,
            'utf8',
          ),
        ),
      ]);

      const source = {
        version: 1,
        source: 'codex',
        files: [
          {
            path: 'MEMORY.md',
            content: '# Notes\nI always use pnpm for tooling projects.',
          },
        ],
      };
      const preview = previewSource(source);
      const userSection = preview.sections.find((s) => s.selectable)!;
      // R5-1: 8 docs crossing the 200-line cap must all land inside the loaded prefix.
      const batchDocs = Array.from({ length: 8 }, (_, idx) =>
        USER_DOC.replace('Prefers pnpm', `Batch fact ${idx}`).replace(
          'Always use pnpm.',
          `Always follow rule ${idx}.`,
        ),
      );

      let sawFullSoft = false;
      let sawDegradedSoft = false;
      let visibleCount = 0;
      const svc = new MemoryImportService({
        projectRoot: projectDir,
        target: harnessTarget(),
        assertActive: () => {},
        propose: vi.fn(async (input: MemoryImportModelInput) => {
          visibleCount = input.existing.length;
          sawFullSoft = input.existing.some(
            (e) => e.ref.startsWith('user:native-') && e.indexOnly === false,
          );
          sawDegradedSoft = input.existing.some(
            (e) => e.ref.startsWith('user:native-') && e.indexOnly === true,
          );
          return {
            items: input.sources.map((s) => ({
              id: s.id,
              decision: 'new' as const,
              reason: 'New facts',
              documents: batchDocs,
            })),
          };
        }),
      });

      const task = await svc.submit(
        source,
        [{ id: userSection.id, scope: 'user' }],
        'harness-overcap-1',
      );
      const done = await svc.idle(task.id);
      expect(done.status).toBe('completed');
      expect(visibleCount).toBe(40);
      expect(sawFullSoft).toBe(true);
      expect(sawDegradedSoft).toBe(true);

      const index = await fs.readFile(
        path.join(userMemoryDir, 'MEMORY.md'),
        'utf8',
      );
      expect(index).not.toContain('> WARNING:');
      expect(index).toContain(
        '# Section 1\n- [keep-1](keep-1.md) — Keep first\n\n# Section 2\n',
      );
      expect(index).toContain('- [keep-192](keep-192.md)');
      // Every imported doc in the batch lands inside the first 200 lines.
      const loadedPrefix = index.split('\n').slice(0, 200).join('\n');
      for (let idx = 0; idx < 8; idx++) {
        expect(loadedPrefix).toContain(`Batch fact ${idx}`);
      }
    }));

  it('supports dotfiles symlinked config-home anchor and user memory root while rejecting symlinked project root and MEMORY.md', () =>
    inRuntime(async () => {
      const realAnchor = path.join(root, 'real-qwen-home');
      const linkedAnchor = path.join(root, 'linked-qwen-home');
      const realUserMem = path.join(root, 'dotfiles-user-mem');
      const linkedUserMem = path.join(linkedAnchor, 'memory');
      const realProjectMem = path.join(root, 'outside-project-mem');
      const linkedProjectMem = path.join(
        linkedAnchor,
        'projects',
        'project',
        'memory',
      );
      await Promise.all([
        fs.mkdir(realAnchor, { recursive: true }),
        fs.mkdir(realUserMem, { recursive: true }),
        fs.mkdir(realProjectMem, { recursive: true }),
        fs.mkdir(path.join(realAnchor, 'projects', 'project'), {
          recursive: true,
        }),
      ]);
      await fs.symlink(realAnchor, linkedAnchor);
      await fs.symlink(realUserMem, path.join(realAnchor, 'memory'));
      await fs.symlink(
        realProjectMem,
        path.join(realAnchor, 'projects', 'project', 'memory'),
      );

      const source = {
        version: 1,
        source: 'codex',
        files: [
          {
            path: 'MEMORY.md',
            content:
              '# Notes\nI always use pnpm.\n\n# Deploy\nStaging is frozen until 2027-02-01.',
          },
        ],
      };
      const preview = previewSource(source);
      const selectable = preview.sections.filter((s) => s.selectable);

      let nextUserDoc = USER_DOC;
      const svc = new MemoryImportService({
        projectRoot: projectDir,
        target: {
          layout: 'harness',
          userDir: linkedUserMem,
          projectDir: linkedProjectMem,
          anchorDir: linkedAnchor,
        },
        assertActive: () => {},
        propose: vi.fn(async (input: MemoryImportModelInput) => ({
          items: input.sources.map((s) => ({
            id: s.id,
            decision: 'new' as const,
            reason: 'New fact',
            documents: [input.scope === 'user' ? nextUserDoc : PROJECT_DOC],
          })),
        })),
      });

      const okTask = await svc.submit(
        source,
        [{ id: selectable[0]!.id, scope: 'user' }],
        'dotfiles-user-ok',
      );
      const okDone = await svc.idle(okTask.id);
      expect(okDone.items).toEqual([
        expect.objectContaining({ status: 'added' }),
      ]);
      expect(okDone.status).toBe('completed');
      const userFiles = await fs.readdir(realUserMem);
      expect(userFiles.some((f) => f.startsWith('imported-'))).toBe(true);

      const badProjectTask = await svc.submit(
        source,
        [{ id: selectable[1]!.id, scope: 'project' }],
        'dotfiles-project-reject',
      );
      const badProjectDone = await svc.idle(badProjectTask.id);
      expect(badProjectDone.items[0]?.status).toBe('failed');
      expect(await fs.readdir(realProjectMem)).toEqual([]);

      // Symlinked MEMORY.md fails before moving any topic file.
      nextUserDoc = USER_DOC.replace('Prefers pnpm', 'Prefers ripgrep').replace(
        'Always use pnpm.',
        'Always use ripgrep.',
      );
      await fs.rm(path.join(realUserMem, 'MEMORY.md'), { force: true });
      const outsideIdx = path.join(root, 'outside-index.md');
      await fs.writeFile(outsideIdx, 'outside', 'utf8');
      await fs.symlink(outsideIdx, path.join(realUserMem, 'MEMORY.md'));
      const beforeFiles = (await fs.readdir(realUserMem)).sort();
      const symlinkIndexTask = await svc.submit(
        {
          version: 1,
          source: 'codex',
          files: [
            { path: 'MEMORY.md', content: '# Extra\nAnother user fact.' },
          ],
        },
        [
          {
            id: previewSource({
              version: 1,
              source: 'codex',
              files: [
                { path: 'MEMORY.md', content: '# Extra\nAnother user fact.' },
              ],
            }).sections.find((s) => s.selectable)!.id,
            scope: 'user',
          },
        ],
        'symlink-index-reject',
      );
      const symlinkIndexDone = await svc.idle(symlinkIndexTask.id);
      expect(symlinkIndexDone.items[0]?.status).toBe('failed');
      expect((await fs.readdir(realUserMem)).sort()).toEqual(beforeFiles);
    }));

  it('pre-checks all destinations before publishing any file and prevents partial publish on retry', () =>
    inRuntime(async () => {
      await fs.mkdir(userMemoryDir, { recursive: true });
      const source = {
        version: 1,
        source: 'codex',
        files: [{ path: 'MEMORY.md', content: '# Trio\nThree user facts.' }],
      };
      const section = previewSource(source).sections.find((s) => s.selectable)!;
      const doc1 = USER_DOC;
      const doc2 = USER_DOC.replace('Prefers pnpm', 'Prefers vitest').replace(
        'Always use pnpm.',
        'Always use vitest.',
      );
      const doc3 = USER_DOC.replace(
        'Prefers pnpm',
        'Prefers strict TS',
      ).replace('Always use pnpm.', 'Always enable strict TypeScript.');

      // Occupy the second destination filename ahead of publication.
      const occupiedPath = path.join(
        userMemoryDir,
        `imported-${section.id}-1.md`,
      );
      await fs.writeFile(occupiedPath, 'pre-existing file', 'utf8');

      const svc = new MemoryImportService({
        projectRoot: projectDir,
        target: harnessTarget(),
        assertActive: () => {},
        propose: vi.fn(async (input: MemoryImportModelInput) => ({
          items: input.sources.map((s) => ({
            id: s.id,
            decision: 'new' as const,
            reason: 'Three facts',
            documents: [doc1, doc2, doc3],
          })),
        })),
      });

      const first = await svc.submit(
        source,
        [{ id: section.id, scope: 'user' }],
        'trio-batch-1',
      );
      const firstDone = await svc.idle(first.id);
      expect(firstDone.items[0]?.status).toBe('failed');
      // Neither doc 0 nor doc 2 was moved into the memory root.
      expect(await fs.readdir(userMemoryDir)).toEqual([
        `imported-${section.id}-1.md`,
      ]);

      // Retry without changing baseline exercises the intent recovery
      // destinationConflict guard: returns conflict and moves zero extra files.
      const resumed = await svc.submit(
        source,
        [{ id: section.id, scope: 'user' }],
        'trio-batch-2',
      );
      const resumedDone = await svc.idle(resumed.id);
      expect(resumedDone.items[0]?.status).toBe('conflict');
      expect(await fs.readdir(userMemoryDir)).toEqual([
        `imported-${section.id}-1.md`,
      ]);

      // Mutating baseline before a fresh attempt takes the discard path and
      // fails closed at pre-check without moving any file.
      await fs.writeFile(
        path.join(userMemoryDir, 'baseline-change.md'),
        '---\nname: changed\ndescription: changed\nmetadata:\n  type: user\n---\n\nChanged.\n',
        'utf8',
      );
      const freshAttempt = await svc.submit(
        source,
        [{ id: section.id, scope: 'user' }],
        'trio-batch-3',
      );
      const freshDone = await svc.idle(freshAttempt.id);
      expect(freshDone.items[0]?.status).toBe('failed');
      expect((await fs.readdir(userMemoryDir)).sort()).toEqual([
        'baseline-change.md',
        `imported-${section.id}-1.md`,
      ]);
    }));

  it('recovers cleanly when the second rename fails mid-publish and allows unrelated sections and packed siblings (R1-10, R3-5)', () =>
    inRuntime(async () => {
      await fs.mkdir(userMemoryDir, { recursive: true });
      const source = {
        version: 1,
        source: 'codex',
        files: [
          {
            path: 'MEMORY.md',
            content:
              '# Pair\nTwo user facts.\n\n# Sibling\nAn independent third user fact.',
          },
        ],
      };
      const selectable = previewSource(source).sections.filter(
        (s) => s.selectable,
      );
      const section = selectable[0]!;
      const siblingSection = selectable[1]!;
      const doc1 = USER_DOC;
      const doc2 = USER_DOC.replace('Prefers pnpm', 'Prefers vitest').replace(
        'Always use pnpm.',
        'Always use vitest.',
      );
      const doc3 = USER_DOC.replace('Prefers pnpm', 'Prefers ripgrep').replace(
        'Always use pnpm.',
        'Always use ripgrep.',
      );

      let failSecondOnce = true;
      fsInterceptors.rename = async (oldPath, newPath, realRename) => {
        if (failSecondOnce && newPath.endsWith(`imported-${section.id}-1.md`)) {
          failSecondOnce = false;
          const err = new Error('ENOSPC') as NodeJS.ErrnoException;
          err.code = 'ENOSPC';
          throw err;
        }
        return realRename(oldPath, newPath);
      };

      let proposeDocs: string[] = [doc1, doc2];
      const svc = new MemoryImportService({
        projectRoot: projectDir,
        target: harnessTarget(),
        assertActive: () => {},
        propose: vi.fn(async (input: MemoryImportModelInput) => ({
          items: input.sources.map((s) => ({
            id: s.id,
            decision: 'new' as const,
            reason: 'Facts',
            documents: s.id === siblingSection.id ? [doc3] : proposeDocs,
          })),
        })),
      });

      try {
        const first = await svc.submit(
          source,
          [
            { id: section.id, scope: 'user' },
            { id: siblingSection.id, scope: 'user' },
          ],
          'pair-mid-crash-1',
        );
        const firstDone = await svc.idle(first.id);
        expect(firstDone.items.find((i) => i.id === section.id)?.status).toBe(
          'failed',
        );
        // R1-10: packed sibling in the same batch must still publish ('added')
        // instead of failing baseline reconciliation against the landed intent.
        expect(
          firstDone.items.find((i) => i.id === siblingSection.id)?.status,
        ).toBe('added');
        // Doc 0 survived on disk alongside the sibling's published doc.
        const afterFirst = (await fs.readdir(userMemoryDir)).sort();
        expect(afterFirst).toContain(`imported-${section.id}-0.md`);
        expect(afterFirst).toContain(`imported-${siblingSection.id}-0.md`);

        // R3-5: an unrelated source proposing doc2 (which never landed) must
        // NOT be blocked as "Previously edited or forgotten".
        const otherSource = {
          version: 1,
          source: 'codex',
          files: [
            {
              path: 'memory_summary.md',
              content: '# Testing\nAlways use vitest.',
            },
          ],
        };
        const otherSection = previewSource(otherSource).sections.find(
          (s) => s.selectable,
        )!;
        proposeDocs = [doc2];
        const otherTask = await svc.submit(
          otherSource,
          [{ id: otherSection.id, scope: 'user' }],
          'unrelated-vitest-1',
        );
        const otherDone = await svc.idle(otherTask.id);
        expect(otherDone.items[0]?.status).toBe('added');

        // Retrying the original batch resumes the partial publish and indexes both.
        proposeDocs = [doc1, doc2];
        const retried = await svc.retry(first.id);
        const retriedDone = await svc.idle(retried.id);
        expect(retriedDone.status).toBe('completed');
        expect(retriedDone.items[0]?.status).toBe('added');
        const files = (await fs.readdir(userMemoryDir)).sort();
        expect(files).toContain(`imported-${section.id}-0.md`);
        expect(files).toContain(`imported-${section.id}-1.md`);
        const index = await fs.readFile(
          path.join(userMemoryDir, 'MEMORY.md'),
          'utf8',
        );
        expect(index).toContain(`(imported-${section.id}-0.md)`);
        expect(index).toContain(`(imported-${section.id}-1.md)`);
      } finally {
        fsInterceptors.rename = null;
      }
    }));

  it('re-kicks a running task on a fresh service recover() after mid-publish crash and times out on unremovable lock file (R3-3, R3-14)', () =>
    inRuntime(async () => {
      await fs.mkdir(userMemoryDir, { recursive: true });
      const source = {
        version: 1,
        source: 'codex',
        files: [{ path: 'MEMORY.md', content: '# Crash\nTwo facts.' }],
      };
      const section = previewSource(source).sections.find((s) => s.selectable)!;
      const doc1 = USER_DOC;
      const doc2 = USER_DOC.replace('Prefers pnpm', 'Prefers vitest').replace(
        'Always use pnpm.',
        'Always use vitest.',
      );

      let failOnce = true;
      fsInterceptors.rename = async (oldPath, newPath, realRename) => {
        if (failOnce && newPath.endsWith(`imported-${section.id}-1.md`)) {
          failOnce = false;
          const err = new Error('ENOSPC') as NodeJS.ErrnoException;
          err.code = 'ENOSPC';
          throw err;
        }
        return realRename(oldPath, newPath);
      };

      const makeSvc = () =>
        new MemoryImportService({
          projectRoot: projectDir,
          target: harnessTarget(),
          assertActive: () => {},
          propose: vi.fn(async (input: MemoryImportModelInput) => ({
            items: input.sources.map((s) => ({
              id: s.id,
              decision: 'new' as const,
              reason: 'Two facts',
              documents: [doc1, doc2],
            })),
          })),
        });

      try {
        const svc1 = makeSvc();
        const task = await svc1.submit(
          source,
          [{ id: section.id, scope: 'user' }],
          'fresh-recover-1',
        );
        await svc1.idle(task.id);

        // Rewind persisted task.json to mid-flight 'running' state (as after SIGKILL).
        const batchesRoot = path.join(runtimeDir, 'memory-import', 'batches');
        const owners = await fs.readdir(batchesRoot);
        const taskJsonPath = path.join(
          batchesRoot,
          owners[0]!,
          task.id,
          'task.json',
        );
        const persisted = JSON.parse(await fs.readFile(taskJsonPath, 'utf8'));
        persisted.status = 'running';
        persisted.items[0].status = 'pending';
        delete persisted.items[0].reason;
        await fs.writeFile(taskJsonPath, JSON.stringify(persisted), 'utf8');

        // Fresh service process calls recover() and finishes publishing + indexing both.
        const svc2 = makeSvc();
        await svc2.recover();
        const recovered = await svc2.idle(task.id);
        expect(recovered.status).toBe('completed');
        expect(recovered.items[0]?.status).toBe('added');
        const index = await fs.readFile(
          path.join(userMemoryDir, 'MEMORY.md'),
          'utf8',
        );
        expect(index).toContain(`(imported-${section.id}-0.md)`);
        expect(index).toContain(`(imported-${section.id}-1.md)`);
      } finally {
        fsInterceptors.rename = null;
      }

      // R3-3: backdated regular-file .memory-index.lock times out instead of spinning.
      const lockPath = path.join(userMemoryDir, '.memory-index.lock');
      await fs.writeFile(lockPath, 'stale regular file', 'utf8');
      const oldTime = new Date(Date.now() - 60_000);
      await fs.utimes(lockPath, oldTime, oldTime);
      await expect(
        withHarnessMemoryIndexLock(userMemoryDir, async () => 'ok', {
          staleMs: 20,
          timeoutMs: 80,
        }),
      ).rejects.toThrow(/Timed out waiting for MEMORY\.md index lock/);
      await fs.rm(lockPath, { force: true });
    }));

  it('merges competing MEMORY.md edits via CAS retry before rename (R2-3)', () =>
    inRuntime(async () => {
      await fs.mkdir(userMemoryDir, { recursive: true });
      const source = {
        version: 1,
        source: 'codex',
        files: [{ path: 'MEMORY.md', content: '# Notes\nI always use pnpm.' }],
      };
      const section = previewSource(source).sections.find((s) => s.selectable)!;

      let injectedRace = false;
      fsInterceptors.writeFile = async (file, data, options, realWriteFile) => {
        await realWriteFile(file, data, options);
        if (
          !injectedRace &&
          String(file).startsWith(userMemoryDir) &&
          path.basename(String(file)).startsWith('.MEMORY.md.')
        ) {
          injectedRace = true;
          await realWriteFile(
            path.join(userMemoryDir, 'MEMORY.md'),
            '- [competing](competing.md) — Added concurrently\n',
            'utf8',
          );
        }
      };

      try {
        const svc = makeHarnessService(() => [USER_DOC]);

        const task = await svc.submit(
          source,
          [{ id: section.id, scope: 'user' }],
          'cas-race-batch-1',
        );
        const done = await svc.idle(task.id);
        expect(done.status).toBe('completed');
        expect(injectedRace).toBe(true);
        const index = await fs.readFile(
          path.join(userMemoryDir, 'MEMORY.md'),
          'utf8',
        );
        expect(index).toContain('- [competing](competing.md)');
        expect(index).toContain('Prefers pnpm');
      } finally {
        fsInterceptors.writeFile = null;
      }
    }));

  it('exercises EXDEV cross-device copy fallback with 0600 permissions and clean stage removal', () =>
    inRuntime(async () => {
      await fs.mkdir(userMemoryDir, { recursive: true });
      const source = {
        version: 1,
        source: 'codex',
        files: [{ path: 'MEMORY.md', content: '# Notes\nI always use pnpm.' }],
      };
      const section = previewSource(source).sections.find((s) => s.selectable)!;

      let injectedExdev = false;
      fsInterceptors.rename = async (oldPath, newPath, realRename) => {
        if (
          !injectedExdev &&
          newPath.startsWith(userMemoryDir) &&
          newPath.includes('imported-') &&
          !newPath.endsWith('.tmp')
        ) {
          injectedExdev = true;
          const err = new Error('EXDEV') as NodeJS.ErrnoException;
          err.code = 'EXDEV';
          throw err;
        }
        return realRename(oldPath, newPath);
      };

      try {
        const svc = makeHarnessService(() => [USER_DOC]);

        const task = await svc.submit(
          source,
          [{ id: section.id, scope: 'user' }],
          'exdev-batch-1',
        );
        const done = await svc.idle(task.id);
        expect(done.status).toBe('completed');
        expect(injectedExdev).toBe(true);

        const files = await fs.readdir(userMemoryDir);
        const imported = files.find((f) => f.startsWith('imported-'))!;
        expect(imported).toBeDefined();
        expect(files.some((f) => f.endsWith('.tmp'))).toBe(false);
        const stat = await fs.stat(path.join(userMemoryDir, imported));
        expect(stat.mode & 0o777).toBe(0o600);
      } finally {
        fsInterceptors.rename = null;
      }
    }));

  it('blocks recreating a landed-then-edited or landed-then-deleted partial-intent output and rejects type: user in project scope (R4-1, R3-2)', () =>
    inRuntime(async () => {
      await fs.mkdir(userMemoryDir, { recursive: true });
      const source = {
        version: 1,
        source: 'codex',
        files: [{ path: 'MEMORY.md', content: '# Pair\nTwo user facts.' }],
      };
      const section = previewSource(source).sections.find((s) => s.selectable)!;
      const doc1 = USER_DOC;
      const doc2 = USER_DOC.replace('Prefers pnpm', 'Prefers vitest').replace(
        'Always use pnpm.',
        'Always use vitest.',
      );

      let failSecondOnce = true;
      fsInterceptors.rename = async (oldPath, newPath, realRename) => {
        if (failSecondOnce && newPath.endsWith(`imported-${section.id}-1.md`)) {
          failSecondOnce = false;
          const err = new Error('ENOSPC') as NodeJS.ErrnoException;
          err.code = 'ENOSPC';
          throw err;
        }
        return realRename(oldPath, newPath);
      };

      let proposeDocs = [doc1, doc2];
      const svc = makeHarnessService(() => proposeDocs, 'Facts');

      try {
        const first = await svc.submit(
          source,
          [{ id: section.id, scope: 'user' }],
          'r4-1-mid-crash',
        );
        expect((await svc.idle(first.id)).items[0]?.status).toBe('failed');
        const landedPath = path.join(
          userMemoryDir,
          `imported-${section.id}-0.md`,
        );
        expect(await fs.readdir(userMemoryDir)).toEqual([
          `imported-${section.id}-0.md`,
        ]);

        // User edits landed output: unrelated import and fresh retry must both conflict.
        await fs.writeFile(
          landedPath,
          doc1.replace('Always use pnpm.', 'Edited by user: use yarn.'),
          'utf8',
        );
        const otherSource = {
          version: 1,
          source: 'codex',
          files: [{ path: 'memory_summary.md', content: '# Other\nUse pnpm.' }],
        };
        const otherSection = previewSource(otherSource).sections.find(
          (s) => s.selectable,
        )!;
        proposeDocs = [doc1];
        const editConflict = await svc.idle(
          (
            await svc.submit(
              otherSource,
              [{ id: otherSection.id, scope: 'user' }],
              'r4-1-edit-other',
            )
          ).id,
        );
        expect(editConflict.items[0]?.status).toBe('conflict');
        expect(editConflict.items[0]?.reason).toContain(
          'Previously edited or forgotten',
        );
        expect(await fs.readdir(userMemoryDir)).toEqual([
          `imported-${section.id}-0.md`,
        ]);

        const freshRetry = await svc.idle(
          (
            await svc.submit(
              source,
              [{ id: section.id, scope: 'user' }],
              'r4-1-edit-fresh',
            )
          ).id,
        );
        expect(freshRetry.items[0]?.status).toBe('conflict');
        expect(freshRetry.items[0]?.reason).toContain(
          'Previously imported memory was edited or forgotten',
        );

        // User deletes landed output: neither unrelated import nor re-submitting
        // original source may resurrect or publish the remaining staged sibling (R4-1, R5-4).
        await fs.unlink(landedPath);
        const delConflict = await svc.idle(
          (
            await svc.submit(
              otherSource,
              [{ id: otherSection.id, scope: 'user' }],
              'r4-1-del-other',
            )
          ).id,
        );
        expect(delConflict.items[0]?.status).toBe('conflict');
        const delRetry = await svc.idle(
          (
            await svc.submit(
              source,
              [{ id: section.id, scope: 'user' }],
              'r5-4-del-retry',
            )
          ).id,
        );
        expect(delRetry.items[0]?.status).toBe('conflict');
        expect(await fs.readdir(userMemoryDir)).toEqual([]);

        // R3-2: daemon respectsImportScope rejects type: user in project scope.
        const projSource = {
          version: 1,
          source: 'codex',
          files: [{ path: 'MEMORY.md', content: '# UserPref\nUse pnpm.' }],
        };
        const projSection = previewSource(projSource).sections.find(
          (s) => s.selectable,
        )!;
        proposeDocs = [USER_DOC];
        const badProj = await svc.idle(
          (
            await svc.submit(
              projSource,
              [{ id: projSection.id, scope: 'project' }],
              'r3-2-user-in-proj',
            )
          ).id,
        );
        expect(badProj.items[0]?.status).toBe('failed');
        expect(badProj.items[0]?.reason).toContain('user-only knowledge');
      } finally {
        fsInterceptors.rename = null;
      }
    }));
});
