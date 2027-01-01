/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  readPidNamespaceId,
  readProcStartToken,
} from '@qwen-code/qwen-code-core/utils/process-liveness.js';
import { describe, expect, it, vi } from 'vitest';
import { prepareManagedNpmUpdate } from './managed-npm-update.js';

interface OwnerRecord {
  version: string;
  pid: number;
  pidNs: number | null;
  procStart: string;
}

function baseBootstrap(root: string): string {
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: '@qwen-code/qwen-code', version: '1.0.0' }),
  );
  const bootstrap = path.join(root, 'cli-entry.js');
  fs.writeFileSync(bootstrap, '');
  return bootstrap;
}

function previousStartToken(): string {
  const current = readProcStartToken(process.pid);
  expect(current).not.toBeNull();
  const separator = current!.lastIndexOf(':');
  const previousTicks = Math.max(1, Number(current!.slice(separator + 1)) - 1);
  return `${current!.slice(0, separator)}:${previousTicks}`;
}

describe('managed npm staging ownership', () => {
  it.skipIf(process.platform !== 'linux')(
    'uses the directory creator identity instead of a stale PID lease',
    () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-owner-record-'));
      vi.stubEnv('QWEN_HOME', path.join(root, 'home'));
      vi.stubEnv('NPM_CONFIG_GLOBALCONFIG', path.join(root, 'npmrc'));
      fs.writeFileSync(path.join(root, 'npmrc'), '');
      try {
        const version = '3.0.0';
        const bootstrap = baseBootstrap(root);
        const updateRoot = path.join(root, 'updates');
        const fresh = prepareManagedNpmUpdate(version, bootstrap, updateRoot);
        const previous = previousStartToken();
        const leasesDir = path.join(fresh.launcherRoot, 'leases');
        fs.mkdirSync(leasesDir, { recursive: true });
        fs.writeFileSync(
          path.join(leasesDir, `${process.pid}.json`),
          JSON.stringify({
            version,
            pid: process.pid,
            pidNs: readPidNamespaceId(),
            procStart: previous,
          }),
        );

        // A previous PID generation left a valid stale lease, but this new
        // staging belongs to the live current process, not that predecessor.
        prepareManagedNpmUpdate(version, bootstrap, updateRoot);
        expect(fs.existsSync(fresh.stagingDir)).toBe(true);
        const ownerFile = path.join(fresh.stagingDir, '.qwen-owner.json');
        const owner = JSON.parse(
          fs.readFileSync(ownerFile, 'utf8'),
        ) as OwnerRecord;
        expect(owner).toEqual({
          version,
          pid: process.pid,
          pidNs: readPidNamespaceId(),
          procStart: readProcStartToken(process.pid),
        });

        const oldStaging = path.join(
          path.dirname(fresh.stagingDir),
          `.${version}-${process.pid}-abc123`,
        );
        fs.cpSync(fresh.stagingDir, oldStaging, { recursive: true });
        const olderOwner = JSON.parse(
          fs.readFileSync(path.join(oldStaging, '.qwen-owner.json'), 'utf8'),
        ) as OwnerRecord;
        olderOwner.procStart = previous;
        fs.writeFileSync(
          path.join(oldStaging, '.qwen-owner.json'),
          JSON.stringify(olderOwner),
        );

        prepareManagedNpmUpdate(version, bootstrap, updateRoot);
        expect(fs.existsSync(oldStaging)).toBe(false);
        expect(fs.existsSync(fresh.stagingDir)).toBe(true);
      } finally {
        vi.unstubAllEnvs();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
