/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Topic-split sibling of workspace-file-system.test.ts covering lazy ignore-rule
// loading, keeping the parent suite under the test-file size gate.
import { describe, it, expect } from 'vitest';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createWorkspaceFileSystemFactory } from './index.js';
import { canonicalizeWorkspace } from './paths.js';

describe('workspace filesystem lazy ignore rules', () => {
  it('defers .gitignore reads until the first forRequest() call and caches loaded rules', async () => {
    const scratch = await fsp.mkdtemp(
      path.join(
        os.tmpdir(),
        `qwen-wfs-lazy-ignore-${randomBytes(4).toString('hex')}-`,
      ),
    );
    try {
      const ws = canonicalizeWorkspace(scratch);
      await fsp.writeFile(path.join(ws, 'skip.ignored'), 'x');
      await fsp.writeFile(path.join(ws, 'keep.ts'), 'y');

      // Construct factory BEFORE .gitignore exists: if construction eagerly
      // loaded ignore rules, skip.ignored would NOT be excluded later.
      const factory = createWorkspaceFileSystemFactory({
        boundWorkspaces: [ws],
        trusted: true,
        emit: () => undefined,
      });

      await fsp.writeFile(path.join(ws, '.gitignore'), '*.ignored\n');

      const reqFs1 = factory.forRequest({ route: 'TEST /glob-1' });
      const hits1 = await reqFs1.glob('*');
      expect(hits1).toContain(path.join(ws, 'keep.ts'));
      expect(hits1).not.toContain(path.join(ws, 'skip.ignored'));

      // Once loaded and frozen on first forRequest(), modifying .gitignore
      // does not alter the cached frozen ignore rules for subsequent requests.
      await fsp.writeFile(path.join(ws, '.gitignore'), '');
      const reqFs2 = factory.forRequest({ route: 'TEST /glob-2' });
      const hits2 = await reqFs2.glob('*');
      expect(hits2).toContain(path.join(ws, 'keep.ts'));
      expect(hits2).not.toContain(path.join(ws, 'skip.ignored'));
    } finally {
      await fsp.rm(scratch, { recursive: true, force: true });
    }
  });
});
