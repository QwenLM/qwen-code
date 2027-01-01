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
import { MemoryImportService } from './service.js';
import { previewSource } from './source.js';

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
              '# Notes\nI always use pnpm.\n\n# Deploy\nStaging is frozen until 2027-02-01.',
          },
        ],
      };
      const preview = previewSource(source);
      const selectable = preview.sections.filter((s) => s.selectable);
      expect(selectable.length).toBeGreaterThanOrEqual(2);
      const userSection = selectable[0]!;
      const projectSection = selectable[1]!;

      const propose = vi.fn(async (input: MemoryImportModelInput) => ({
        items: input.sources.map((s) => ({
          id: s.id,
          decision: 'new' as const,
          reason: 'New fact',
          documents: [input.scope === 'user' ? USER_DOC : PROJECT_DOC],
        })),
      }));

      const svc = new MemoryImportService({
        projectRoot: projectDir,
        target: {
          layout: 'harness',
          userDir: userMemoryDir,
          projectDir: projectMemoryDir,
          anchorDir: configHome,
        },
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
      for (let i = 2; i <= 250; i++) {
        seededLines.push(`- [keep-${i}](keep-${i}.md) — ${padding} #${i}`);
      }
      await fs.writeFile(
        path.join(userMemoryDir, 'MEMORY.md'),
        `${seededLines.join('\n')}\n`,
        'utf8',
      );

      const source = {
        version: 1,
        source: 'codex',
        files: [{ path: 'MEMORY.md', content: '# Notes\nI always use pnpm.' }],
      };
      const preview = previewSource(source);
      const userSection = preview.sections.find((s) => s.selectable)!;

      const svc = new MemoryImportService({
        projectRoot: projectDir,
        target: {
          layout: 'harness',
          userDir: userMemoryDir,
          projectDir: projectMemoryDir,
          anchorDir: configHome,
        },
        assertActive: () => {},
        propose: vi.fn(async (input: MemoryImportModelInput) => ({
          items: input.sources.map((s) => ({
            id: s.id,
            decision: 'new' as const,
            reason: 'New fact',
            documents: [USER_DOC],
          })),
        })),
      });

      const task = await svc.submit(
        source,
        [{ id: userSection.id, scope: 'user' }],
        'harness-overcap-1',
      );
      const done = await svc.idle(task.id);
      expect(done.status).toBe('completed');

      const index = await fs.readFile(
        path.join(userMemoryDir, 'MEMORY.md'),
        'utf8',
      );
      expect(index).not.toContain('> WARNING:');
      expect(index).toContain(
        '# Section 1\n- [keep-1](keep-1.md) — Keep first\n\n# Section 2\n',
      );
      expect(index).toContain('- [keep-250](keep-250.md)');
      expect(index).toContain('Prefers pnpm');
    }));
});
