/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { resetJsInterpreterCacheForTests } from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import { ManagedExtensionProcessOwners } from './managed-extension-process.js';
import { ManagedRuntimeLedger } from './managed-runtime-ledger.js';

it.skipIf(!['darwin', 'linux'].includes(process.platform))(
  'does not recover a live owner when the bundled AOT interpreter is missing',
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'extension-aot-'));
    const ledger = ManagedRuntimeLedger.create({
      workFile: path.join(root, 'ledger.json'),
      worker: {
        pid: process.pid,
        pgid: process.pid,
        incarnation: 'test',
        startedAt: Date.now(),
        groupOwned: false,
      },
    });
    const open = () =>
      new ManagedExtensionProcessOwners('developer-process-group', {
        directory: path.join(root, 'owners'),
        ledger,
      });
    try {
      const owners = open();
      resetJsInterpreterCacheForTests();
      vi.stubGlobal('process', {
        ...process,
        versions: { bun: '1.5.0' },
        execPath: path.join(root, 'lib', 'qwen-aot'),
      });
      vi.stubGlobal('Bun', { isStandaloneExecutable: true });
      await expect(
        owners.start({
          sessionId: 'session',
          configRevision: 1,
          executable: 'unused',
          args: [],
          env: {},
          cwd: root,
        }),
      ).rejects.toThrow('bundled bun/bin/bun');
      vi.unstubAllGlobals();
      expect(await open().hasLiveSessionOwners('session')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      resetJsInterpreterCacheForTests();
      await rm(root, { recursive: true, force: true });
    }
  },
);
