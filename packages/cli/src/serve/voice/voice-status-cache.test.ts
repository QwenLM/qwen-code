/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetHomeEnvBootstrapForTesting } from '@qwen-code/settings/config/settings.js';
import type { WorkspaceVoiceStatus } from '@qwen-code/serve/support/services/voice-service.js';
import { WorkspaceVoiceStatusCache } from './voice-status-cache.js';

const originalQwenHome = process.env['QWEN_HOME'];

function makeStatus(
  workspaceCwd: string,
  includeModels: boolean,
  enabled = false,
): WorkspaceVoiceStatus {
  return {
    v: 1,
    workspaceCwd,
    enabled,
    mode: 'tap',
    language: 'en',
    voiceModel: null,
    availableVoiceModels: includeModels
      ? [{ id: 'qwen3-asr-flash', transport: 'qwen-asr-chat' }]
      : [],
  };
}

describe('WorkspaceVoiceStatusCache', () => {
  let scratch: string;
  let home: string;
  let workspace: string;

  beforeEach(async () => {
    scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-voice-cache-'));
    home = path.join(scratch, 'home');
    workspace = path.join(scratch, 'workspace');
    await fsp.mkdir(home, { recursive: true });
    await fsp.mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await fsp.writeFile(path.join(home, 'settings.json'), '{}', 'utf8');
    process.env['QWEN_HOME'] = home;
    resetHomeEnvBootstrapForTesting();
  });

  afterEach(async () => {
    await fsp.rm(scratch, { recursive: true, force: true });
    if (originalQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = originalQwenHome;
    }
    resetHomeEnvBootstrapForTesting();
  });

  it('reuses cached basic and full projections across repeated reads and derives basic from full without recomputing', () => {
    const cache = new WorkspaceVoiceStatusCache();
    const computeFull = vi.fn(() => makeStatus(workspace, true, true));
    const computeBasic = vi.fn(() => makeStatus(workspace, false, true));

    const first = cache.read({
      workspaceCwd: workspace,
      workspaceTrusted: true,
      includeModels: true,
      catalogKey: '0\0',
      compute: computeFull,
    });
    const second = cache.read({
      workspaceCwd: workspace,
      workspaceTrusted: true,
      includeModels: true,
      catalogKey: '0\0',
      compute: computeFull,
    });
    const basic = cache.read({
      workspaceCwd: workspace,
      workspaceTrusted: true,
      includeModels: false,
      compute: computeBasic,
    });

    expect(computeFull).toHaveBeenCalledTimes(1);
    expect(computeBasic).not.toHaveBeenCalled();
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(basic.availableVoiceModels).toEqual([]);
    expect(basic.enabled).toBe(true);
  });

  it('invalidates on explicit invalidate(), external version bump, trust change, catalog key change, and file edit', async () => {
    const cache = new WorkspaceVoiceStatusCache();
    let seq = 0;
    const read = (overrides: {
      workspaceTrusted?: boolean;
      includeModels?: boolean;
      externalVersion?: number;
      catalogKey?: string;
    }) =>
      cache.read({
        workspaceCwd: workspace,
        workspaceTrusted: overrides.workspaceTrusted ?? true,
        includeModels: overrides.includeModels ?? true,
        externalVersion: overrides.externalVersion ?? 0,
        catalogKey: overrides.catalogKey ?? '0\0',
        compute: () => {
          seq += 1;
          return makeStatus(workspace, overrides.includeModels ?? true, true);
        },
      });

    read({});
    read({});
    expect(seq).toBe(1);

    cache.invalidate();
    read({});
    expect(seq).toBe(2);

    read({ externalVersion: 1 });
    expect(seq).toBe(3);

    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ general: { voice: { mode: 'hold' } } }),
      'utf8',
    );
    read({ externalVersion: 1 });
    expect(seq).toBe(4);

    await fsp.writeFile(
      path.join(home, 'subscription_credentials.json'),
      JSON.stringify({ revision: 'rev-1' }),
      'utf8',
    );
    read({ externalVersion: 1 });
    expect(seq).toBe(5);

    read({ externalVersion: 1, workspaceTrusted: false });
    expect(seq).toBe(6);

    read({
      externalVersion: 1,
      workspaceTrusted: false,
      catalogKey: '1\0user',
    });
    expect(seq).toBe(7);

    await fsp.writeFile(
      path.join(home, 'settings.json'),
      JSON.stringify({ general: { voice: { enabled: true } } }),
      'utf8',
    );
    read({
      externalVersion: 1,
      workspaceTrusted: false,
      catalogKey: '1\0user',
    });
    expect(seq).toBe(8);
  });
});
