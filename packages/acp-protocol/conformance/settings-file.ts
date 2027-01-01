/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Changes these top-level settings of the user or of the project, whose
 * directory this is, as the daemon does.
 */
export async function changeSettings(
  dir: string,
  changes: Record<string, unknown>,
): Promise<void> {
  const file = path.join(dir, '.qwen', 'settings.json');
  const settings = JSON.parse(await readFile(file, 'utf8').catch(() => '{}'));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ ...settings, ...changes }));
}
