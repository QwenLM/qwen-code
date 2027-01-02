/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { sessionIdContext } from '../utils/sessionIdContext.js';
import { SkillManager } from './skill-manager.js';
import {
  discoverWorkspaceSkills,
  invalidateWorkspaceSkillDir,
} from './workspace-discovery-cache.js';

let root: string;
let dir: string;
let runtime: string;
const content =
  '---\nname: one\ndescription: first\nallowedTools: [read_file]\n---\nhello';
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-skills-'));
  runtime = Storage.getRuntimeBaseDir();
  Storage.setRuntimeBaseDir(path.join(root, 'runtime'));
  dir = path.join(root, '.qwen', 'skills');
  fs.mkdirSync(path.join(dir, 'one'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'one', 'SKILL.md'), content);
});
afterEach(() => {
  Storage.setRuntimeBaseDir(runtime);
  fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});
function session(cwd = root, customSkillDirs: string[] = [], disabled = false) {
  const config = makeFakeConfig({
    cwd,
    targetDir: root,
    customSkillDirs,
    mcpServers: disabled ? { privateServer: { command: 'private' } } : {},
    disabledSkillLevels: ['bundled', 'extension', 'user'],
    disabledSkillNamesProvider: () => new Set(disabled ? ['one'] : []),
  });
  const manager = new SkillManager(config);
  const scan = vi.spyOn(manager, 'loadSkillsFromDir');
  const list = (force = false) =>
    sessionIdContext.run(config.getSessionId(), () =>
      manager.listSkills({ level: 'project', force }),
    );
  return {
    config,
    manager,
    list,
    listOutsideSession: () => manager.listSkills({ level: 'project' }),
    scans: () => scan.mock.calls.filter(([d]) => d === dir).length,
  };
}
it('skips the whole project directory scan without sharing tool permissions or enabled state', async () => {
  const a = session(root, [], true);
  const [one] = await a.list();
  expect(a.scans()).toBe(1);
  expect(a.config.isSkillEnabled(one)).toBe(false);
  expect(one.allowedTools).toEqual(['read_file']);
  one.allowedTools?.push('other');
  one.body = 'local';
  const b = session();
  const [two] = await b.list();
  expect(b.scans()).toBe(0);
  expect(a.config.getMcpServers()?.['privateServer']).toBeDefined();
  expect(b.config.getMcpServers()?.['privateServer']).toBeUndefined();
  expect(two.body).toBe('hello');
  expect(two.allowedTools).toEqual(['read_file']);
  expect(b.config.isSkillEnabled(two)).toBe(true);
  two.allowedTools?.pop();
  expect((await session().list())[0].allowedTools).toEqual(['read_file']);
  await b.list(true);
  expect(b.scans()).toBe(1);
});
it('does not reuse a warm snapshot outside a session context', async () => {
  const warm = session();
  await warm.list();
  expect(warm.scans()).toBe(1);
  const outside = session();
  await outside.listOutsideSession();
  expect(outside.scans()).toBe(1);
});
it('partitions a common discovery root by cwd, settings and runtime', async () => {
  await session().list();
  for (const s of [session(dir), session(root, [dir])]) {
    expect((await s.list())[0].body).toBe('hello');
    expect(s.scans()).toBe(1);
  }
  Storage.setRuntimeBaseDir(path.join(root, 'other'));
  const changed = session();
  await changed.list();
  expect(changed.scans()).toBe(1);
});
it('detects missing manifests appearing, edits, parse failures, repair and removal', async () => {
  fs.mkdirSync(path.join(dir, 'two'));
  const file = path.join(dir, 'two', 'SKILL.md');
  const names = async () => (await session().list()).map((s) => s.name).sort();
  expect(await names()).toEqual(['one']);
  fs.writeFileSync(file, content.replace('one', 'two'));
  expect(await names()).toEqual(['one', 'two']);
  fs.writeFileSync(file, 'bad');
  expect(await names()).toEqual(['one']);
  const retry = session();
  await retry.list();
  expect(retry.scans()).toBe(1);
  fs.writeFileSync(file, content.replace('one', 'third'));
  expect(await names()).toEqual(['one', 'third']);
  fs.unlinkSync(file);
  expect(await names()).toEqual(['one']);
});
it('rechecks a previously absent provider directory before reusing an empty result', async () => {
  const missing = path.join(root, 'missing');
  const scan = vi.fn(async () => []);
  const load = () =>
    discoverWorkspaceSkills(missing, missing, true, scan, vi.fn());
  await load();
  await load();
  expect(scan).toHaveBeenCalledTimes(1);
  fs.mkdirSync(missing);
  await load();
  expect(scan).toHaveBeenCalledTimes(2);
});

it('reuses the warm snapshot when another session starts its watchers', async () => {
  const warm = session();
  await warm.list();
  expect(warm.scans()).toBe(1);
  const next = session();
  try {
    await sessionIdContext.run(next.config.getSessionId(), () =>
      next.manager.startWatching(),
    );
    expect(next.scans()).toBe(0);
  } finally {
    next.manager.stopWatching();
  }
});
it('rescans when an already-warm manager starts its watchers', async () => {
  const warm = session();
  await warm.list();
  expect(warm.scans()).toBe(1);
  try {
    await sessionIdContext.run(warm.config.getSessionId(), () =>
      warm.manager.startWatching(),
    );
    expect(warm.scans()).toBe(2);
  } finally {
    warm.manager.stopWatching();
  }
});
it('rescans on a no-argument refresh even when the snapshot is warm', async () => {
  const warm = session();
  await warm.list();
  expect(warm.scans()).toBe(1);
  await sessionIdContext.run(warm.config.getSessionId(), () =>
    warm.manager.refreshCache(),
  );
  expect(warm.scans()).toBe(2);
});
it('invalidates a snapshot whose file changed during the scan', async () => {
  const file = path.join(dir, 'one', 'SKILL.md');
  const scan = vi.fn(async (observe: (p: string) => Promise<void>) => {
    await observe(file);
    fs.appendFileSync(file, 'x');
    return [];
  });
  await discoverWorkspaceSkills(dir, dir, true, scan, vi.fn());
  await discoverWorkspaceSkills(dir, dir, true, scan, vi.fn());
  expect(scan).toHaveBeenCalledTimes(2);
});
it('detects a same-size edit whose mtime is restored, because ctime moved', async () => {
  const file = path.join(dir, 'one', 'SKILL.md');
  // Integer seconds survive utimes exactly, so size and mtimeNs are identical
  // across the edit and only ctimeNs can expose it. The kernel stamps ctime
  // from a coarse clock, so the edit has to land in a later tick.
  const epoch = 1_700_000_000;
  fs.utimesSync(file, epoch, epoch);
  const scan = vi.fn(async (observe: (p: string) => Promise<void>) => {
    await observe(file);
    return [];
  });
  const load = () => discoverWorkspaceSkills(dir, dir, true, scan, vi.fn());
  await load();
  await load();
  expect(scan).toHaveBeenCalledTimes(1);
  const before = fs.statSync(file, { bigint: true });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  fs.writeFileSync(file, content.replace('hello', 'world'));
  fs.utimesSync(file, epoch, epoch);
  const after = fs.statSync(file, { bigint: true });
  expect(after.size).toBe(before.size);
  expect(after.mtimeNs).toBe(before.mtimeNs);
  expect(after.ctimeNs).not.toBe(before.ctimeNs);
  await load();
  expect(scan).toHaveBeenCalledTimes(2);
});
it('evicts the least recently used directory, not the recently hit one', async () => {
  const scan = vi.fn(async () => []);
  const load = (id: number) =>
    discoverWorkspaceSkills(`${dir}:${id}`, dir, true, scan, vi.fn());
  for (let i = 0; i < 64; i++) await load(i);
  await load(0);
  await load(64);
  await load(0);
  expect(scan).toHaveBeenCalledTimes(65);
  await load(1);
  expect(scan).toHaveBeenCalledTimes(66);
});
it('still caches a directory holding a symlink to a regular file', async () => {
  const target = path.join(root, 'plain.txt');
  fs.writeFileSync(target, 'not a skill');
  fs.symlinkSync(target, path.join(dir, 'linked'));
  const first = session();
  expect((await first.list()).map((s) => s.name)).toEqual(['one']);
  expect(first.scans()).toBe(1);
  const second = session();
  expect((await second.list()).map((s) => s.name)).toEqual(['one']);
  expect(second.scans()).toBe(0);
});
it('notices a skipped symlink whose target becomes a skill directory', async () => {
  // The link and the skills directory are untouched: only the target path
  // changes from a file to a directory, so the directory stamp cannot see it.
  const target = path.join(root, 'promoted');
  fs.writeFileSync(target, 'not a skill');
  fs.symlinkSync(target, path.join(dir, 'linked'));
  expect((await session().list()).map((s) => s.name)).toEqual(['one']);
  fs.unlinkSync(target);
  fs.mkdirSync(target);
  fs.writeFileSync(
    path.join(target, 'SKILL.md'),
    content.replace('one', 'two'),
  );
  expect((await session().list()).map((s) => s.name).sort()).toEqual([
    'one',
    'two',
  ]);
});
it('coalesces concurrent reusable scans for the same key into a single scan', async () => {
  let releaseScan!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseScan = resolve;
  });
  const scan = vi.fn(async () => {
    await gate;
    return [
      {
        name: 'shared-one',
        description: 'first',
        level: 'project' as const,
        filePath: path.join(dir, 'one', 'SKILL.md'),
        body: 'hello',
      },
    ];
  });
  const key = `coalesce:${dir}`;
  const first = discoverWorkspaceSkills(key, dir, true, scan, vi.fn());
  const second = discoverWorkspaceSkills(key, dir, true, scan, vi.fn());
  releaseScan();
  const [a, b] = await Promise.all([first, second]);
  expect(scan).toHaveBeenCalledTimes(1);
  expect(a[0]?.name).toBe('shared-one');
  expect(b[0]?.name).toBe('shared-one');
  expect(a[0]).not.toBe(b[0]);
});
it('drops published snapshots for the invalidated directory only', async () => {
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  const scan = vi.fn(async () => []);
  const load = (target: string) =>
    discoverWorkspaceSkills(target, target, true, scan, vi.fn());
  await load(dir);
  await load(other);
  invalidateWorkspaceSkillDir(dir);
  await load(other);
  expect(scan).toHaveBeenCalledTimes(2);
  await load(dir);
  expect(scan).toHaveBeenCalledTimes(3);
});
it('reports scan errors to all waiters and retries instead of caching a partial scan', async () => {
  const error = new Error('incomplete skill');
  const scan = vi.fn<Parameters<typeof discoverWorkspaceSkills>[3]>(
    async (_observe, report) => {
      report(error);
      return [];
    },
  );
  const first = vi.fn();
  const second = vi.fn();
  await Promise.all([
    discoverWorkspaceSkills(dir, dir, true, scan, first),
    discoverWorkspaceSkills(dir, dir, true, scan, second),
  ]);
  expect(scan).toHaveBeenCalledTimes(1);
  expect(first).toHaveBeenCalledWith(error);
  expect(second).toHaveBeenCalledWith(error);
  await discoverWorkspaceSkills(dir, dir, true, scan, vi.fn());
  expect(scan).toHaveBeenCalledTimes(2);
});
it('does not publish a scan invalidated during final stamp validation', async () => {
  const scan = vi
    .fn(async () => [])
    .mockImplementationOnce(
      () =>
        new Promise<never[]>((resolve) => {
          queueMicrotask(() => {
            resolve([]);
            // The scan continuation starts the final stat before this invalidation.
            queueMicrotask(() => invalidateWorkspaceSkillDir(dir));
          });
        }),
    );
  const load = () => discoverWorkspaceSkills(dir, dir, true, scan, vi.fn());
  await load();
  await load();
  expect(scan).toHaveBeenCalledTimes(2);
  await load();
  expect(scan).toHaveBeenCalledTimes(2);
});

it('does not coalesce onto or publish a scan invalidated while in flight', async () => {
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let call = 0;
  const scan = vi.fn(async () => {
    call += 1;
    if (call === 1) {
      await firstGate;
      return [
        {
          name: 'stale-one',
          description: 'first',
          level: 'project' as const,
          filePath: path.join(dir, 'one', 'SKILL.md'),
          body: 'v1',
        },
      ];
    }
    return [
      {
        name: 'fresh-two',
        description: 'second',
        level: 'project' as const,
        filePath: path.join(dir, 'one', 'SKILL.md'),
        body: 'v2',
      },
    ];
  });
  const key = `in-flight-invalidate:${dir}`;
  const firstPromise = discoverWorkspaceSkills(key, dir, true, scan, vi.fn());
  invalidateWorkspaceSkillDir(dir);
  const secondResult = await discoverWorkspaceSkills(
    key,
    dir,
    true,
    scan,
    vi.fn(),
  );
  releaseFirst();
  await firstPromise;
  expect(scan).toHaveBeenCalledTimes(2);
  expect(secondResult[0]?.name).toBe('fresh-two');
  // Subsequent call reuses the fresh snapshot, not the stale invalidated one.
  const thirdResult = await discoverWorkspaceSkills(
    key,
    dir,
    true,
    scan,
    vi.fn(),
  );
  expect(scan).toHaveBeenCalledTimes(2);
  expect(thirdResult[0]?.name).toBe('fresh-two');
});
it('does not invalidate an in-flight scan when a different directory changes', async () => {
  const other = path.join(root, 'other-skills');
  fs.mkdirSync(other);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const scan = vi.fn<Parameters<typeof discoverWorkspaceSkills>[3]>(
    async (observe) => {
      calls += 1;
      await observe(path.join(dir, 'one', 'SKILL.md'));
      if (calls === 1) await gate;
      return [
        {
          name: 'one',
          description: 'first',
          level: 'project' as const,
          filePath: path.join(dir, 'one', 'SKILL.md'),
          body: 'hello',
        },
      ];
    },
  );
  const key = `scoped:${dir}`;
  const first = discoverWorkspaceSkills(key, dir, true, scan, vi.fn());
  invalidateWorkspaceSkillDir(other);
  release();
  await first;
  expect(scan).toHaveBeenCalledTimes(1);
  await discoverWorkspaceSkills(key, dir, true, scan, vi.fn());
  expect(scan).toHaveBeenCalledTimes(1);
});
it('propagates shared scan parse diagnostics to waiting managers', async () => {
  const broken = path.join(dir, 'broken');
  fs.mkdirSync(broken);
  fs.writeFileSync(path.join(broken, 'SKILL.md'), 'bad');
  const mk = () => {
    const config = makeFakeConfig({
      cwd: root,
      targetDir: root,
      disabledSkillLevels: ['bundled', 'extension', 'user'],
    });
    return { config, manager: new SkillManager(config) };
  };
  const a = mk();
  const b = mk();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const enteredGate = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const original = a.manager.loadSkillsFromDir.bind(a.manager);
  vi.spyOn(a.manager, 'loadSkillsFromDir').mockImplementation(
    async (...args) => {
      if (args[0] === dir) {
        entered();
        await gate;
      }
      return original(...args);
    },
  );
  const spyB = vi.spyOn(b.manager, 'loadSkillsFromDir');
  const run = (x: typeof a) =>
    sessionIdContext.run(x.config.getSessionId(), () =>
      x.manager.listSkills({ level: 'project' }),
    );
  const first = run(a);
  await enteredGate;
  const second = run(b);
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await Promise.all([first, second]);
  expect(spyB.mock.calls.filter(([d]) => d === dir)).toHaveLength(0);
  expect(a.manager.hasDiscoveryErrors()).toBe(true);
  expect(b.manager.hasDiscoveryErrors()).toBe(true);
  const errorsA = a.manager.getParseErrors();
  const errorsB = b.manager.getParseErrors();
  const brokenPath = path.join(broken, 'SKILL.md');
  expect(errorsA.get(brokenPath)).toBeDefined();
  expect(errorsB.get(brokenPath)?.message).toBe(
    errorsA.get(brokenPath)?.message,
  );
  expect(errorsB.get(brokenPath)?.code).toBe(errorsA.get(brokenPath)?.code);
});
it('shares user-level skill discovery across different worktree cwds while isolating project skills', async () => {
  const userHome = path.join(root, 'global-qwen');
  const prevQwenHome = process.env['QWEN_HOME'];
  process.env['QWEN_HOME'] = userHome;
  const userSkillsDir = path.join(userHome, 'skills');
  fs.mkdirSync(path.join(userSkillsDir, 'user-shared'), { recursive: true });
  fs.writeFileSync(
    path.join(userSkillsDir, 'user-shared', 'SKILL.md'),
    '---\nname: user-shared\ndescription: User skill\n---\nuser body',
  );
  const wtA = path.join(root, 'wt-a');
  const wtB = path.join(root, 'wt-b');
  fs.mkdirSync(path.join(wtA, '.qwen', 'skills', 'only-a'), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(wtA, '.qwen', 'skills', 'only-a', 'SKILL.md'),
    '---\nname: only-a\ndescription: A\n---\na body',
  );
  fs.mkdirSync(path.join(wtB, '.qwen', 'skills', 'only-b'), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(wtB, '.qwen', 'skills', 'only-b', 'SKILL.md'),
    '---\nname: only-b\ndescription: B\n---\nb body',
  );
  try {
    const mk = (cwd: string) => {
      const cfg = makeFakeConfig({
        cwd,
        targetDir: cwd,
        disabledSkillLevels: ['bundled', 'extension'],
      });
      const mgr = new SkillManager(cfg);
      const spy = vi.spyOn(mgr, 'loadSkillsFromDir');
      return { cfg, mgr, spy };
    };
    const a = mk(wtA);
    const b = mk(wtB);
    const skillsA = await sessionIdContext.run(a.cfg.getSessionId(), () =>
      a.mgr.listSkills(),
    );
    const skillsB = await sessionIdContext.run(b.cfg.getSessionId(), () =>
      b.mgr.listSkills(),
    );
    expect(skillsA.map((s) => s.name).sort()).toEqual([
      'only-a',
      'user-shared',
    ]);
    expect(skillsB.map((s) => s.name).sort()).toEqual([
      'only-b',
      'user-shared',
    ]);
    expect(a.spy.mock.calls.filter(([d]) => d === userSkillsDir).length).toBe(
      1,
    );
    expect(b.spy.mock.calls.filter(([d]) => d === userSkillsDir).length).toBe(
      0,
    );
  } finally {
    if (prevQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = prevQwenHome;
    }
  }
});
