/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_EDITABLE_SKILL_FILE_BYTES,
  MAX_SKILL_TREE_FILES,
  createWorkspaceSkill,
  writeWorkspaceSkillFile,
} from './workspace-skill-files.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('workspace-skill-files write limits', () => {
  it('rejects writes that exceed the 16 MiB total skill size limit', async () => {
    const workspace = await makeTempDir('qwen-skill-total-');
    const created = await createWorkspaceSkill(workspace, {
      name: 'large-skill',
      description: 'Large skill',
      scope: 'workspace',
    });
    const skillDir = path.dirname(created.installedPath!);
    const chunk = 'a'.repeat(MAX_EDITABLE_SKILL_FILE_BYTES);
    for (let index = 0; index < 15; index += 1) {
      await fs.writeFile(path.join(skillDir, `chunk-${index}.txt`), chunk);
    }
    await expect(
      writeWorkspaceSkillFile(
        workspace,
        {
          name: 'large-skill',
          level: 'project',
          installedPath: created.installedPath,
        },
        'workspace',
        'overflow.txt',
        chunk,
      ),
    ).rejects.toMatchObject({
      code: 'skill_package_too_large',
      statusCode: 413,
    });
  });

  it('rejects creating a file once the skill tree reaches 4096 entries', async () => {
    const workspace = await makeTempDir('qwen-skill-count-');
    const created = await createWorkspaceSkill(workspace, {
      name: 'many-files',
      description: 'Many files',
      scope: 'workspace',
    });
    const skillDir = path.dirname(created.installedPath!);
    const names = Array.from(
      { length: MAX_SKILL_TREE_FILES - 1 },
      (_, index) => `f-${index}.txt`,
    );
    for (let offset = 0; offset < names.length; offset += 256) {
      await Promise.all(
        names
          .slice(offset, offset + 256)
          .map((name) => fs.writeFile(path.join(skillDir, name), 'x')),
      );
    }
    await expect(
      writeWorkspaceSkillFile(
        workspace,
        {
          name: 'many-files',
          level: 'project',
          installedPath: created.installedPath,
        },
        'workspace',
        'overflow.txt',
        'x',
      ),
    ).rejects.toMatchObject({
      code: 'skill_too_many_files',
      statusCode: 400,
    });
  }, 30_000);
});
