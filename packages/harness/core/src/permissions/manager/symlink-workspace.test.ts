/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPermissionManager } from '../../test-utils/config.js';
import { captureDirectoryTargets } from './decision/config-snapshot.js';

describe('file permissions through a symlinked workspace', () => {
  let root: string;
  let alias: string;
  let real: string;
  let outside: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'workspace-alias-')));
    real = join(root, 'actual', 'ws');
    alias = join(root, 'link', 'ws');
    outside = join(root, 'outside', 'ws');
    for (const dir of [real, outside]) {
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(join(dir, 'src', 'file.ts'), 'sample');
    }
    symlinkSync(join(root, 'actual'), join(root, 'link'), 'junction');
    symlinkSync(outside, join(real, 'external'), 'junction');
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function setup(
    cwd = alias,
    additionalDirectories: string[] = [],
    getWorkingDir = () => cwd,
  ) {
    const ask = vi.fn(async () => ({ kind: 'rejected' as const }));
    const permission = createPermissionManager({
      cwd,
      getWorkingDir,
      additionalDirectories,
      permissionMode: 'acceptEdits',
      askHandler: ask,
      checkerDeps: {
        skill: {
          isAllowedForMainSession: () => true,
          isDisabled: () => false,
          hasOnlySafeProperties: () => true,
        },
        mcpCall: { isKnownTool: () => false, parseQualifiedName: () => ({}) },
      },
    });
    const check = (toolName: string, path: string) =>
      permission.check({
        toolName,
        toolUseId: toolName + path,
        input:
          toolName === 'Glob' || toolName === 'Grep'
            ? { path, pattern: 'sample' }
            : { file_path: path },
      });
    return { permission, check, ask };
  }

  it('allows search, read and safe edits through either spelling', async () => {
    const { check, ask } = setup();
    for (const dir of [alias, real]) {
      expect((await check('Glob', join(dir, 'src'))).kind).toBe('allow');
      expect((await check('Grep', join(dir, 'src'))).kind).toBe('allow');
      expect((await check('Read', join(dir, 'src/file.ts'))).kind).toBe(
        'allow',
      );
      expect((await check('Write', join(dir, 'new/file.ts'))).kind).toBe(
        'allow',
      );
    }
    expect(ask).not.toHaveBeenCalled();
  });

  it.each(['Read', 'Write'])(
    'asks before %s follows a nested link outside the workspace',
    async (tool) => {
      const { check, ask } = setup();
      expect(
        (await check(tool, join(alias, 'external/src/file.ts'))).kind,
      ).toBe('deny');
      expect(ask).toHaveBeenCalledOnce();
    },
  );

  it('reuses unchanged roots, drops removed grants and resolves again only on re-add', async () => {
    const first = captureDirectoryTargets(outside, [alias]);
    expect(await first.get(alias)).toBe(real);
    expect(captureDirectoryTargets(outside, [alias], first)).toBe(first);
    const switched = captureDirectoryTargets(real, [alias], first);
    expect(switched.get(alias)).toBe(first.get(alias));
    expect(switched.has(outside)).toBe(false);
    const removed = captureDirectoryTargets(real, [], switched);
    expect(removed.has(alias)).toBe(false);
    unlinkSync(join(root, 'link'));
    symlinkSync(join(root, 'outside'), join(root, 'link'), 'junction');
    const added = captureDirectoryTargets(real, [alias], removed);
    expect(await added.get(alias)).toBe(outside);
    expect(await first.get(alias)).toBe(real);
  });

  it('does not follow a new destination when a workspace link changes', async () => {
    const { check, ask, permission } = setup();
    expect((await check('Read', join(alias, 'src/file.ts'))).kind).toBe(
      'allow',
    );
    unlinkSync(join(root, 'link'));
    symlinkSync(join(root, 'outside'), join(root, 'link'), 'junction');
    permission.addDirectory(join(root, 'actual'));
    expect((await check('Read', join(alias, 'src/file.ts'))).kind).toBe('deny');
    expect(ask).toHaveBeenCalledOnce();
  });

  it('applies project deny and ask rules even to direct real paths', async () => {
    const { check, permission, ask } = setup();
    permission.setRules({
      deny: { projectSettings: ['Read(/src/**)'] },
      ask: { projectSettings: ['Edit(/src/**)'] },
      allow: {},
    });
    for (const dir of [alias, real]) {
      expect((await check('Read', join(dir, 'src/file.ts'))).kind).toBe('deny');
    }
    expect(ask).not.toHaveBeenCalled();
    expect((await check('Write', join(real, 'src/file.ts'))).kind).toBe('deny');
    expect(ask).toHaveBeenCalledOnce();
  });

  it('applies project edit grants to either spelling, but not a nested link out', async () => {
    const { permission, check, ask } = setup();
    permission.setPermissionMode('default');
    permission.setRules({
      allow: { projectSettings: ['Edit(/src/**)', 'Edit(/external/**)'] },
      deny: {},
      ask: {},
    });
    for (const dir of [alias, real]) {
      expect((await check('Write', join(dir, 'src/file.ts'))).kind).toBe(
        'allow',
      );
    }
    expect(ask).not.toHaveBeenCalled();
    for (const dir of [alias, real]) {
      expect(
        (await check('Write', join(dir, 'external/src/file.ts'))).kind,
      ).toBe('deny');
    }
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('does not transfer an edit grant when the root is retargeted', async () => {
    const { permission, check, ask } = setup();
    permission.setRules({
      allow: { projectSettings: ['Edit(/src/**)'] },
      deny: {},
      ask: {},
    });
    expect((await check('Write', join(alias, 'src/file.ts'))).kind).toBe(
      'allow',
    );
    unlinkSync(join(root, 'link'));
    symlinkSync(join(root, 'outside'), join(root, 'link'), 'junction');
    expect((await check('Write', join(alias, 'src/file.ts'))).kind).toBe(
      'deny',
    );
    expect(ask).toHaveBeenCalledOnce();
  });

  it('keeps the original cwd target on approval rechecks across worktree changes', async () => {
    let cwd = alias;
    const { permission, check } = setup(alias, [], () => cwd);
    permission.setPermissionMode('default');
    permission.setAskHandler(async () => {
      cwd = outside;
      permission.addDirectory(join(root, 'extra'));
      return { kind: 'rejected' as const };
    });
    const decision = await check('Write', join(alias, 'src/file.ts'));
    expect(decision.history).toMatchObject([
      { kind: 'ask', reason: { decisionPoint: 'fs_write.default.ask' } },
    ]);
    expect((await check('Read', join(outside, 'src/file.ts'))).kind).toBe(
      'allow',
    );
    expect((await check('Read', join(real, 'src/file.ts'))).kind).toBe('deny');
    cwd = alias;
    expect((await check('Read', join(real, 'src/file.ts'))).kind).toBe('allow');
  });

  it('limits a new directory override to that check', async () => {
    const { permission, check, ask } = setup(outside);
    const file = join(real, 'src/file.ts');
    const decision = await permission.check(
      { toolName: 'Read', toolUseId: 'once', input: { file_path: file } },
      { additionalDirectories: [alias] },
    );
    expect(decision.kind).toBe('allow');
    expect(ask).not.toHaveBeenCalled();
    expect((await check('Read', file)).kind).toBe('deny');
  });

  it.runIf(process.platform === 'darwin')(
    'matches macOS short paths for workspace access and restrictions',
    async () => {
      const { permission, check, ask } = setup();
      const file = join(real, 'src/file.ts').replace(
        /^\/private\/(tmp|var)\//,
        '/$1/',
      );
      expect((await check('Read', file)).kind).toBe('allow');
      permission.setRules({
        deny: { projectSettings: ['Read(/src/**)'] },
        ask: {},
        allow: {},
      });
      expect((await check('Read', file)).kind).toBe('deny');
      expect(ask).not.toHaveBeenCalled();
    },
  );

  it('keeps the default write prompt and allows ordinary reads', async () => {
    const { check, permission, ask } = setup();
    permission.setPermissionMode('default');
    expect((await check('Read', 'src/file.ts')).kind).toBe('allow');
    expect((await check('Write', 'src/file.ts')).kind).toBe('deny');
    expect(ask).toHaveBeenCalledOnce();
  });

  it('only grants the real path while its additional directory is active', async () => {
    const { check, permission, ask } = setup(outside, [alias]);
    expect((await check('Read', join(alias, 'src/file.ts'))).kind).toBe(
      'allow',
    );
    permission.setAdditionalDirectories([]);
    expect((await check('Read', join(real, 'src/file.ts'))).kind).toBe('deny');
    expect(ask).toHaveBeenCalledOnce();
  });

  it('honors an override that excludes the additional directory', async () => {
    const { permission, ask } = setup(outside, [alias]);
    const result = await permission.check(
      {
        toolName: 'Read',
        toolUseId: 'scoped',
        input: { file_path: join(real, 'src/file.ts') },
      },
      { additionalDirectories: [] },
    );
    expect(result.kind).toBe('deny');
    expect(ask).toHaveBeenCalledOnce();
  });
});
