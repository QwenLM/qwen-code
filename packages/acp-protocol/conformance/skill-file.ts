/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** Writes a skill below this directory of skills and returns its file. */
export async function writeSkill(
  skillsDir: string,
  name: string,
  /** Lines to add to its name and description. */
  ...frontmatter: string[]
): Promise<string> {
  const file = path.join(skillsDir, name, 'SKILL.md');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(
    file,
    [
      '---',
      `name: ${name}`,
      `description: About ${name}`,
      ...frontmatter,
      '---',
      'Say PONG.',
    ].join('\n'),
  );
  return file;
}
