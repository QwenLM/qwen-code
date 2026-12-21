/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import { createMemoryScopedAgentConfig } from '../memory/memory-scoped-agent-config.js';
import {
  clearAutoMemoryRootCache,
  getAutoMemoryRoot,
} from '../memory/paths.js';
import { parseRule } from './rule-parser.js';
import { PermissionManager } from './permission-manager.js';
import { ToolNames } from '../tools/tool-names.js';

const { WRITE_FILE } = ToolNames;

/** An initialised manager; `hostAdded` names the denies the host added. */
function makePm(
  rules: { deny?: string[]; ask?: string[]; coreTools?: string[] } = {},
  hostAdded: string[] = [],
): PermissionManager {
  const pm = new PermissionManager({
    getPermissionsAllow: () => [],
    getPermissionsAsk: () => rules.ask,
    getPermissionsDeny: () => rules.deny,
    getCoreTools: () => rules.coreTools,
    getImplicitExcludeTools: () => hostAdded,
    getProjectRoot: () => '/project',
    getCwd: () => '/project',
  });
  pm.initialize();
  return pm;
}

const denies = (pm: PermissionManager, toolName: string) =>
  pm
    .listMatchingDenyRules({ toolName })
    .map(({ rule, scope, hostAdded }) => [rule.raw, scope, hostAdded]);

describe('PermissionManager host-added deny rules', () => {
  it('reports the rules the host added as host-added, and only those', () => {
    const pm = makePm({ deny: ['Write', 'write_file'] }, ['write_file']);
    expect(denies(pm, WRITE_FILE)).toEqual([
      ['Write', 'user', false],
      ['write_file', 'user', true],
    ]);
  });

  it('reports no rule as host-added without the host list', () => {
    expect(denies(makePm({ deny: ['write_file'] }), WRITE_FILE)).toEqual([
      ['write_file', 'user', false],
    ]);
  });

  it('reports a deny persisted later, in a spelling that covers the tool', () => {
    const pm = makePm({ deny: ['write_file'] }, ['write_file']);
    pm.addPersistentRule('Edit', 'deny');
    expect(denies(pm, WRITE_FILE)).toEqual([
      ['write_file', 'user', true],
      ['Edit', 'user', false],
    ]);
  });

  it('stops calling a deny host-added once the user adds it in the same words', () => {
    const pm = makePm({ deny: ['write_file'] }, ['write_file']);
    pm.addPersistentRule('write_file', 'deny');
    expect(denies(pm, WRITE_FILE)).toEqual([['write_file', 'user', false]]);
  });

  it('keeps a rule host-added through a replacement only by identity', () => {
    const pm = makePm({ deny: ['write_file'] }, ['write_file']);
    const [kept] = pm.listMatchingDenyRules({ toolName: WRITE_FILE });
    pm.updatePersistentRules({ deny: [kept!.rule] });
    expect(denies(pm, WRITE_FILE)).toEqual([['write_file', 'user', true]]);
    pm.updatePersistentRules({ deny: [parseRule('write_file')] });
    expect(denies(pm, WRITE_FILE)).toEqual([['write_file', 'user', false]]);
  });

  it('never reports a session rule as host-added', () => {
    const pm = makePm({ deny: ['write_file'] }, ['write_file']);
    pm.addSessionDenyRule('write_file');
    expect(denies(pm, WRITE_FILE)).toEqual([
      ['write_file', 'session', false],
      ['write_file', 'user', true],
    ]);
  });
});

// The memory worker's scoped manager over a real base manager: what the
// worker is told for a write inside the memory roots (#15597).
describe('memory worker writes over a real permission manager', () => {
  const originalMemoryBase = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
  let tempDir: string;
  let projectRoot: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-worker-'));
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.join(tempDir, 'memory');
    clearAutoMemoryRootCache();
    await fs.mkdir(path.join(getAutoMemoryRoot(projectRoot), 'project'), {
      recursive: true,
    });
  });

  afterEach(async () => {
    if (originalMemoryBase === undefined) {
      delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    } else {
      process.env['QWEN_CODE_MEMORY_BASE_DIR'] = originalMemoryBase;
    }
    clearAutoMemoryRootCache();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  const worker = (pm: PermissionManager) => {
    const scoped = createMemoryScopedAgentConfig(
      { getPermissionManager: () => pm } as Config,
      projectRoot,
    ).getPermissionManager?.();
    if (!scoped) {
      throw new Error('the scoped config exposes no permission manager');
    }
    return scoped;
  };
  const memoryWrite = () => ({
    toolName: WRITE_FILE,
    filePath: path.join(getAutoMemoryRoot(projectRoot), 'project', 'a.md'),
  });

  it('may write over the host deny alone', async () => {
    const scoped = worker(makePm({ deny: ['write_file'] }, ['write_file']));
    await expect(scoped.evaluate(memoryWrite())).resolves.toBe('allow');
  });

  it('may not write over a rule the user configured that asks', async () => {
    const scoped = worker(
      makePm({ deny: ['write_file'], ask: ['write_file'] }, ['write_file']),
    );
    await expect(scoped.evaluate(memoryWrite())).resolves.toBe('deny');
  });

  it('may not write with a writer the core tool allowlist leaves out', async () => {
    const scoped = worker(
      makePm({ deny: ['write_file'], coreTools: ['read_file'] }, [
        'write_file',
      ]),
    );
    await expect(scoped.evaluate(memoryWrite())).resolves.toBe('deny');
    await expect(scoped.isToolEnabled(WRITE_FILE)).resolves.toBe(false);
    await expect(scoped.getToolRegistrationStatus(WRITE_FILE)).resolves.toBe(
      'disabled',
    );
  });

  it('keeps the writer when no host deny covers it, allowlist or not', async () => {
    const scoped = worker(makePm({ coreTools: ['read_file'] }));
    await expect(scoped.evaluate(memoryWrite())).resolves.toBe('allow');
    await expect(scoped.isToolEnabled(WRITE_FILE)).resolves.toBe(true);
    await expect(scoped.getToolRegistrationStatus(WRITE_FILE)).resolves.toBe(
      'registered',
    );
  });

  it('stops writing once a deny is persisted during the run', async () => {
    const pm = makePm({ deny: ['write_file'] }, ['write_file']);
    const scoped = worker(pm);
    await expect(scoped.evaluate(memoryWrite())).resolves.toBe('allow');
    pm.addPersistentRule('write_file', 'deny');
    await expect(scoped.evaluate(memoryWrite())).resolves.toBe('deny');
  });
});
