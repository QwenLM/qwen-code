/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import lockfile from 'proper-lockfile';

export function reportDraftPath(projectDir: string, id: string) {
  if (!/^[0-9a-f-]{32,36}(-agent-[a-z0-9_.-]+)?$/i.test(id))
    throw new Error('Invalid report session');
  const key = id.length === 36 ? id.toLowerCase() : id;
  return path.join(projectDir, 'report-drafts', `${key}.json`);
}

export function reportDirectory(file: string) {
  const dir = path.dirname(file);
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error('Invalid report directory');
  return stat;
}

export async function lockDraft(file: string) {
  const parent = reportDirectory(file);
  if (!parent) throw new Error('Missing report directory');
  let compromised = false;
  const release = await lockfile.lock(file, {
    realpath: false,
    retries: { retries: 20, minTimeout: 10, maxTimeout: 100 },
    onCompromised: () => {
      compromised = true;
    },
  });
  return {
    assertHeld() {
      const current = reportDirectory(file);
      if (
        compromised ||
        current?.dev !== parent.dev ||
        current.ino !== parent.ino
      )
        throw new Error('Report lock lost');
    },
    async release() {
      if (!compromised) await release();
    },
  };
}
