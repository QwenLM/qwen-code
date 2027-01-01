/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyInheritedEnvProvenanceFromEnv,
  resetEnvironmentTrackingForTesting,
} from '@qwen-code/settings/config/environment.js';
import { PRIVATE_RELAUNCH_ENV_PROVENANCE } from '@qwen-code/settings/utils/env-provenance.js';
import type { DaemonDiscoveryRecord } from '../../daemon-discovery.js';
import { buildDaemonRestartPlan, buildDaemonStartEnv } from './daemon.js';
import { prepareManagedStartChildEnv } from './daemon-managed.js';

const cross = 'QWEN_MANAGED_LOCAL_CROSS_WORKSPACE_DELEGATION_ENABLED';
const local = 'QWEN_MANAGED_LOCAL_SAME_WORKSPACE_WORKTREE_DELEGATION_ENABLED';
const dir = os.tmpdir();
const record: DaemonDiscoveryRecord = {
  v: 1,
  pid: 123,
  port: 5010,
  hostname: '127.0.0.1',
  url: 'http://127.0.0.1:5010',
  workspaces: [dir],
  primaryWorkspace: dir,
  startedAt: '2026-12-31T00:00:00.000Z',
  auth: 'none',
};

describe.each([cross, local])('managed daemon handoffs: %s', (key) => {
  const other = key === cross ? local : cross;
  afterEach(resetEnvironmentTrackingForTesting);

  it.each(['workspace', 'dotEnv', 'settingsEnv', 'unrelated', 'operator'])(
    'preserves only operator opt-in across start and restart (%s)',
    async (source) => {
      const alias = key.toLowerCase();
      const parent: NodeJS.ProcessEnv = {
        [key]: 'true',
        [alias]: 'true',
        [other]: 'true',
      };
      if (source !== 'operator') {
        parent[PRIVATE_RELAUNCH_ENV_PROVENANCE] = JSON.stringify({
          dotEnv: source === 'dotEnv' ? [key] : [],
          settingsEnv: source === 'settingsEnv' ? [key] : [],
          workspace: source === 'workspace' ? [key] : ['UNRELATED'],
        });
        applyInheritedEnvProvenanceFromEnv(parent);
      }
      const expected =
        source === 'operator' || source === 'unrelated' ? 'true' : undefined;
      const restart = buildDaemonRestartPlan(
        { ...record, managedLocal: { enabled: true, managedOnly: true } },
        {},
        'qwen',
        [],
        parent,
      );
      expect(restart.error).toBeUndefined();
      expect(restart.env![key]).toBe(expected);
      expect(restart.env![alias]).toBe(expected);
      expect(restart.env![other]).toBe('true');

      const child = buildDaemonStartEnv(parent, undefined);
      expect(child[PRIVATE_RELAUNCH_ENV_PROVENANCE]).toBeUndefined();
      expect(child[key]).toBe('true');
      await prepareManagedStartChildEnv(
        child,
        { managed: true, managedOnly: true, effectiveDataDir: dir },
        undefined,
        dir,
        { readSettings: () => ({}) },
      );
      expect(child[PRIVATE_RELAUNCH_ENV_PROVENANCE]).toBeUndefined();
      expect(child[alias]).toBe(expected);
      expect(child[other]).toBe('true');
      const received = execFileSync(
        process.execPath,
        ['-p', 'process.env[process.argv[1]]', key],
        { env: child, encoding: 'utf8' },
      );
      expect(received.trim()).toBe(String(expected));
      expect(parent[key]).toBe('true');
      expect(
        buildDaemonRestartPlan(record, {}, 'qwen', [], parent).env,
      ).toEqual(parent);
    },
  );
});
