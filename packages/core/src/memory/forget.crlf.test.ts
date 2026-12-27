/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  forgetManagedAutoMemoryMatches,
  selectManagedAutoMemoryForgetCandidates,
} from './forget.js';
import {
  clearAutoMemoryRootCache,
  getAutoMemoryRoot,
  getUserAutoMemoryRoot,
} from './paths.js';

const NOW = new Date('2026-07-03T00:00:00.000Z');
const MEMORY_BASE = 'QWEN_CODE_MEMORY_BASE_DIR';

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

async function inTempDir(
  prefix: string,
  fn: (projectRoot: string) => Promise<void>,
): Promise<void> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const previousBaseDir = process.env[MEMORY_BASE];
  process.env[MEMORY_BASE] = path.join(tempDir, 'memory-base');
  clearAutoMemoryRootCache();
  try {
    const projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    await fn(projectRoot);
  } finally {
    if (previousBaseDir === undefined) {
      delete process.env[MEMORY_BASE];
    } else {
      process.env[MEMORY_BASE] = previousBaseDir;
    }
    clearAutoMemoryRootCache();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

describe('managed auto-memory forget CRLF and frontmatter guards', () => {
  beforeEach(() => {
    clearAutoMemoryRootCache();
  });

  it('removes one entry from a CRLF project topic file via full scan and preserves CRLF line endings', async () => {
    await inTempDir('forget-crlf-full-', async (projectRoot) => {
      const filePath = path.join(
        getAutoMemoryRoot(projectRoot),
        'project',
        'notes.md',
      );
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const content = [
        '---',
        'name: Project memory',
        'description: Project notes',
        'type: project',
        '---',
        '',
        '# Project Memory',
        '',
        '- Keep this entry',
        '  - Why: unrelated',
        '- Forget this entry',
        '  - Why: requested',
        '',
      ].join('\r\n');
      await fs.writeFile(filePath, content, 'utf-8');

      const selection = await selectManagedAutoMemoryForgetCandidates(
        projectRoot,
        'Forget this entry',
      );
      expect(selection.matches).toHaveLength(1);
      expect(selection.matches[0]?.summary).toBe('Forget this entry');
      expect(selection.matches[0]?.entryIndex).toBe(1);

      const result = await forgetManagedAutoMemoryMatches(
        projectRoot,
        selection.matches,
        NOW,
      );

      expect(result.removedEntries).toHaveLength(1);
      const updated = await fs.readFile(filePath, 'utf-8');
      expect(updated).toContain('Keep this entry');
      expect(updated).toContain('Why: unrelated');
      expect(updated).not.toContain('Forget this entry');
      expect(updated).not.toContain('Why: requested');
      expect(updated).toContain('\r\n');
      expect(updated.replace(/\r\n/g, '')).not.toContain('\n');
    });
  });

  it('is idempotent when the same CRLF match is forgotten twice', async () => {
    await inTempDir('forget-crlf-idempotent-', async (projectRoot) => {
      const filePath = path.join(getAutoMemoryRoot(projectRoot), 'project.md');
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const content = [
        '---',
        'title: Project memory',
        '---',
        '',
        '# Project Memory',
        '',
        '- Keep this entry',
        '  - Why: unrelated',
        '- Forget this entry',
        '  - Why: requested',
        '',
      ].join('\r\n');
      await fs.writeFile(filePath, content, 'utf-8');

      const first = await forgetManagedAutoMemoryMatches(
        projectRoot,
        [
          {
            topic: 'project',
            summary: 'Forget this entry',
            filePath,
            entryIndex: 1,
            sourceHash: sha256(content),
          },
        ],
        NOW,
      );
      expect(first.removedEntries).toHaveLength(1);

      const afterFirst = await fs.readFile(filePath, 'utf-8');
      const statBefore = await fs.stat(filePath);

      const second = await forgetManagedAutoMemoryMatches(
        projectRoot,
        [
          {
            topic: 'project',
            summary: 'Forget this entry',
            filePath,
            entryIndex: 1,
            sourceHash: sha256(afterFirst),
          },
        ],
        NOW,
      );
      expect(second.removedEntries).toHaveLength(0);
      await expect(fs.readFile(filePath, 'utf-8')).resolves.toBe(afterFirst);
      const statAfter = await fs.stat(filePath);
      expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs);
    });
  });

  it('removes one entry from a user-scope CRLF file and preserves CRLF endings', async () => {
    await inTempDir('forget-crlf-user-', async (projectRoot) => {
      const filePath = path.join(getUserAutoMemoryRoot(), 'user', 'prefs.md');
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const content = [
        '---',
        'name: User prefs',
        'type: user',
        '---',
        '',
        '- Keep user pref',
        '  - Why: still needed',
        '- Drop user pref',
        '  - Why: outdated',
        '',
      ].join('\r\n');
      await fs.writeFile(filePath, content, 'utf-8');

      const result = await forgetManagedAutoMemoryMatches(
        projectRoot,
        [
          {
            topic: 'user',
            summary: 'Drop user pref',
            filePath,
            entryIndex: 1,
          },
        ],
        NOW,
      );

      expect(result.removedEntries).toHaveLength(1);
      const updated = await fs.readFile(filePath, 'utf-8');
      expect(updated).toContain('Keep user pref');
      expect(updated).toContain('Why: still needed');
      expect(updated).not.toContain('Drop user pref');
      expect(updated).not.toContain('Why: outdated');
      expect(updated).toContain('\r\n');
      expect(updated.replace(/\r\n/g, '')).not.toContain('\n');
    });
  });

  it('keeps an LF file LF when its body contains a stray CRLF line', async () => {
    await inTempDir('forget-lf-stray-crlf-', async (projectRoot) => {
      const filePath = path.join(getAutoMemoryRoot(projectRoot), 'project.md');
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const content =
        '---\ntitle: Project memory\n---\n\n# Project Memory\n\n' +
        '- Keep this entry\n  - Why: unrelated\n' +
        '- Forget this entry\r\n  - Why: requested\r\n';
      await fs.writeFile(filePath, content, 'utf-8');

      const result = await forgetManagedAutoMemoryMatches(
        projectRoot,
        [
          {
            topic: 'project',
            summary: 'Forget this entry',
            filePath,
            entryIndex: 1,
            sourceHash: sha256(content),
          },
        ],
        NOW,
      );

      expect(result.removedEntries).toHaveLength(1);
      const updated = await fs.readFile(filePath, 'utf-8');
      expect(updated).not.toContain('\r');
      expect(updated).toContain('Keep this entry');
      expect(updated).toContain('Why: unrelated');
      expect(updated).not.toContain('Forget this entry');
      expect(updated).not.toContain('Why: requested');
    });
  });

  it.each([
    [
      'UTF-8 BOM',
      '\uFEFF---\ntitle: Project memory\n---\n\n- Keep\n- Forget\n',
    ],
    [
      'leading blank line',
      '\n---\ntitle: Project memory\n---\n\n- Keep\n- Forget\n',
    ],
    ['unclosed block', '---\ntitle: Project memory\n- Keep\n- Forget\n'],
  ])(
    'does not delete a file whose frontmatter has %s',
    async (_label, malformedContent) => {
      await inTempDir('forget-malformed-', async (projectRoot) => {
        const filePath = path.join(
          getAutoMemoryRoot(projectRoot),
          'project.md',
        );
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, malformedContent, 'utf-8');

        const result = await forgetManagedAutoMemoryMatches(
          projectRoot,
          [
            {
              topic: 'project',
              summary: 'Forget',
              filePath,
              sourceHash: sha256(malformedContent),
            },
          ],
          NOW,
        );

        expect(result.removedEntries).toHaveLength(0);
        await expect(fs.readFile(filePath, 'utf-8')).resolves.toBe(
          malformedContent,
        );
      });
    },
  );

  it('continues processing subsequent valid files when an earlier file has malformed frontmatter', async () => {
    await inTempDir('forget-malformed-then-valid-', async (projectRoot) => {
      const root = getAutoMemoryRoot(projectRoot);
      const malformedPath = path.join(root, 'a-malformed.md');
      const validPath = path.join(root, 'b-valid.md');
      await fs.mkdir(root, { recursive: true });

      const malformedContent = '\uFEFF---\ntitle: Broken\n---\n\n- Keep me\n';
      const validContent = [
        '---',
        'title: Valid',
        '---',
        '',
        '- Stay intact',
        '- Remove me',
        '',
      ].join('\r\n');
      await fs.writeFile(malformedPath, malformedContent, 'utf-8');
      await fs.writeFile(validPath, validContent, 'utf-8');

      const result = await forgetManagedAutoMemoryMatches(
        projectRoot,
        [
          {
            topic: 'project',
            summary: 'Keep me',
            filePath: malformedPath,
            sourceHash: sha256(malformedContent),
          },
          {
            topic: 'project',
            summary: 'Remove me',
            filePath: validPath,
            entryIndex: 1,
            sourceHash: sha256(validContent),
          },
        ],
        NOW,
      );

      expect(result.removedEntries).toHaveLength(1);
      expect(result.removedEntries[0]?.filePath).toBe(validPath);
      await expect(fs.readFile(malformedPath, 'utf-8')).resolves.toBe(
        malformedContent,
      );
      const validAfter = await fs.readFile(validPath, 'utf-8');
      expect(validAfter).toContain('Stay intact');
      expect(validAfter).not.toContain('Remove me');
      expect(validAfter).toContain('\r\n');
      expect(validAfter.replace(/\r\n/g, '')).not.toContain('\n');
    });
  });

  it('still deletes a file that genuinely has no frontmatter', async () => {
    await inTempDir('forget-no-frontmatter-', async (projectRoot) => {
      const filePath = path.join(getAutoMemoryRoot(projectRoot), 'plain.md');
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const content = '- Legacy note without frontmatter\n';
      await fs.writeFile(filePath, content, 'utf-8');

      const result = await forgetManagedAutoMemoryMatches(
        projectRoot,
        [
          {
            topic: 'project',
            summary: 'Legacy note without frontmatter',
            filePath,
            sourceHash: sha256(content),
          },
        ],
        NOW,
      );

      expect(result.removedEntries).toHaveLength(1);
      await expect(fs.stat(filePath)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });
});
