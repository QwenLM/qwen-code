/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { parseAgentPluginSkill } from '../extension/agent-plugins-v1/skills.js';
import { SkillTool } from '../tools/skill.js';
import { SkillManager } from './skill-manager.js';
import {
  getTurnSkillSourcePath,
  prepareTurnSkillSnapshot,
  runWithTurnSkillSnapshot,
  type TurnSkillSnapshotLease,
} from './turn-skill-snapshot.js';
import type { SkillConfig } from './types.js';

const runFile = promisify(execFile);

describe('turn skill snapshot shared immutable extension packages', () => {
  let root: string;
  let extensionDir: string;
  let snapshotsDir: string;
  let cacheDir: string;
  let leases: TurnSkillSnapshotLease[];

  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(tmpdir(), 'turn-ext-pkg-test-')),
    );
    extensionDir = path.join(root, 'installed-ext');
    snapshotsDir = path.join(root, 'snapshots');
    cacheDir = path.join(root, 'pkg-cache');
    await fs.mkdir(extensionDir, { recursive: true });
    leases = [];
  });

  afterEach(async () => {
    await Promise.all(leases.map((lease) => lease.dispose()));
    await fs.rm(root, { recursive: true, force: true });
  });

  async function writeExtensionFixture(
    dir: string,
    commonValue: string,
    options?: {
      includeDisabledSkill?: boolean;
      extraFiles?: Record<string, string | Buffer>;
    },
  ): Promise<{ reportSkill: SkillConfig; disabledSkill?: SkillConfig }> {
    const reportDir = path.join(dir, 'skills', 'report');
    const commonDir = path.join(dir, 'common');
    await fs.mkdir(reportDir, { recursive: true });
    await fs.mkdir(commonDir, { recursive: true });

    const reportFile = path.join(reportDir, 'SKILL.md');
    const reportBody = 'Generate formatted report.';
    await fs.writeFile(
      reportFile,
      `---\nname: report\ndescription: Report skill\n---\n${reportBody}\n`,
    );
    await fs.writeFile(
      path.join(reportDir, 'run.cjs'),
      "const fmt = require('../../common/format.cjs');\nprocess.stdout.write(fmt.format('ok'));\n",
    );
    await fs.writeFile(
      path.join(commonDir, 'format.cjs'),
      `module.exports = { format: (x) => ${JSON.stringify(commonValue)} + ':' + x };\n`,
    );
    await fs.writeFile(
      path.join(dir, 'qwen-extension.json'),
      JSON.stringify({ name: 'suite', version: '1.0.0' }),
    );

    const reportSkill: SkillConfig = {
      name: 'suite:report',
      authoredName: 'report',
      extensionName: 'suite',
      extensionPackageRoot: dir,
      level: 'extension',
      description: 'Report skill',
      body: reportBody,
      filePath: reportFile,
    };

    let disabledSkill: SkillConfig | undefined;
    if (options?.includeDisabledSkill) {
      const disabledDir = path.join(dir, 'skills', 'secret');
      await fs.mkdir(disabledDir, { recursive: true });
      const disabledFile = path.join(disabledDir, 'SKILL.md');
      await fs.writeFile(
        disabledFile,
        '---\nname: secret\ndescription: Disabled skill\n---\nDisabled body\n',
      );
      disabledSkill = {
        name: 'suite:secret',
        authoredName: 'secret',
        extensionName: 'suite',
        extensionPackageRoot: dir,
        level: 'extension',
        description: 'Disabled skill',
        body: 'Disabled body',
        filePath: disabledFile,
      };
    }

    if (options?.extraFiles) {
      for (const [relPath, content] of Object.entries(options.extraFiles)) {
        const fullPath = path.join(dir, relPath);
        await fs.mkdir(path.dirname(fullPath), { recursive: true });
        await fs.writeFile(fullPath, content);
      }
    }

    return { reportSkill, disabledSkill };
  }

  async function pin(
    skills: readonly SkillConfig[],
    overrides?: Parameters<typeof prepareTurnSkillSnapshot>[1],
  ): Promise<TurnSkillSnapshotLease> {
    const lease = await prepareTurnSkillSnapshot(skills, {
      baseDirectory: snapshotsDir,
      packageCacheDirectory: cacheDir,
      pinExtensionPackages: true,
      ...overrides,
    });
    leases.push(lease);
    return lease;
  }

  it('resolves arbitrary package-relative dependencies matching an unpinned invocation', async () => {
    const { reportSkill } = await writeExtensionFixture(extensionDir, 'v1');

    const unpinned = await runFile(process.execPath, [
      path.join(path.dirname(reportSkill.filePath), 'run.cjs'),
    ]);
    const lease = await pin([reportSkill]);
    const stagedSkill = lease.snapshot.skills[0]!;
    const pinned = await runFile(process.execPath, [
      path.join(path.dirname(stagedSkill.filePath), 'run.cjs'),
    ]);

    expect(unpinned.stdout).toBe('v1:ok');
    expect(pinned.stdout).toBe('v1:ok');
    expect(stagedSkill.skillRoot).not.toBe(path.dirname(reportSkill.filePath));
  });

  it('shares immutable files across concurrent turns without copying the package per prompt', async () => {
    const { reportSkill } = await writeExtensionFixture(extensionDir, 'shared');

    const [leaseA, leaseB] = await Promise.all([
      pin([reportSkill]),
      pin([reportSkill]),
    ]);
    const leaseC = await pin([reportSkill]);

    expect(leaseA.snapshot.digest).toBe(leaseB.snapshot.digest);
    expect(leaseA.snapshot.digest).toBe(leaseC.snapshot.digest);

    const dirA = path.dirname(leaseA.snapshot.skills[0]!.filePath);
    const dirB = path.dirname(leaseB.snapshot.skills[0]!.filePath);
    const dirC = path.dirname(leaseC.snapshot.skills[0]!.filePath);
    expect(dirA).toBe(dirB);
    expect(dirA).toBe(dirC);

    const [statA, statC] = await Promise.all([
      fs.lstat(path.join(dirA, '..', '..', 'common', 'format.cjs')),
      fs.lstat(path.join(dirC, '..', '..', 'common', 'format.cjs')),
    ]);
    expect(statA.ino).toBe(statC.ino);
    expect(statA.mode & 0o222).toBe(0);

    // Only one immutable package directory was materialized in the shared cache.
    const cachedPackages = await fs.readdir(path.join(cacheDir, 'packages'));
    expect(cachedPackages).toHaveLength(1);

    // Per-turn private directories contain no copied package files.
    const turnDirA = path.join(snapshotsDir, leaseA.snapshot.id);
    expect(await fs.readdir(turnDirA)).toEqual([]);
  });

  it('supports extensions larger than the 64 MiB per-turn Skill snapshot budget without per-turn copies', async () => {
    const largePayload = Buffer.alloc(65 * 1024 * 1024, 0x61);
    const { reportSkill } = await writeExtensionFixture(extensionDir, 'big', {
      extraFiles: { 'assets/model.bin': largePayload },
    });

    const lease1 = await pin([reportSkill]);
    const lease2 = await pin([reportSkill]);

    expect(lease1.snapshot.skills[0]!.skillRoot).toBe(
      lease2.snapshot.skills[0]!.skillRoot,
    );
    const cachedPackages = await fs.readdir(path.join(cacheDir, 'packages'));
    expect(cachedPackages).toHaveLength(1);

    const out = await runFile(process.execPath, [
      path.join(lease2.snapshot.skills[0]!.skillRoot!, 'run.cjs'),
    ]);
    expect(out.stdout).toBe('big:ok');
  });

  it('isolates active turns from direct writes to the live install and invalidates stale digests', async () => {
    const { reportSkill } = await writeExtensionFixture(extensionDir, 'v1');
    const lease1 = await pin([reportSkill]);

    // Direct file write to the live installation (same byte length to exercise
    // same-tick coarse timestamp protection as well).
    await fs.writeFile(
      path.join(extensionDir, 'common', 'format.cjs'),
      'module.exports = { format: (x) => "v2" + \':\' + x };\n',
    );

    // Active turn 1 still reads v1 from its immutable cached package.
    const out1 = await runFile(process.execPath, [
      path.join(lease1.snapshot.skills[0]!.skillRoot!, 'run.cjs'),
    ]);
    expect(out1.stdout).toBe('v1:ok');

    // A new turn with the stale v1 digest is rejected.
    await expect(
      pin([reportSkill], { expectedDigest: lease1.snapshot.digest }),
    ).rejects.toThrow(
      'The active skill revision differs from the expected digest',
    );

    // A new turn without the stale digest sees v2 and gets a distinct digest.
    const lease2 = await pin([reportSkill]);
    expect(lease2.snapshot.digest).not.toBe(lease1.snapshot.digest);
    const out2 = await runFile(process.execPath, [
      path.join(lease2.snapshot.skills[0]!.skillRoot!, 'run.cjs'),
    ]);
    expect(out2.stdout).toBe('v2:ok');
  });

  it('keeps disabled Skills disabled and excludes them from permission aliasing while aliasing shared files', async () => {
    const { reportSkill, disabledSkill } = await writeExtensionFixture(
      extensionDir,
      'v1',
      { includeDisabledSkill: true },
    );

    const lease = await pin([reportSkill]);
    expect(lease.snapshot.skills.map((s) => s.name)).toEqual(['suite:report']);

    const config = {
      getProjectRoot: () => root,
      getUsageStatisticsEnabled: () => false,
      getSessionId: () => 'disabled-skill-check',
      getDisabledSkillNames: () => new Set(['suite:secret']),
      getModelInvocableCommandsProvider: () => null,
      getModelInvocableCommandsExecutor: () => null,
      getPermissionManager: () => null,
      getHookSystem: () => null,
      isExplicitlyTrustedFolder: () => true,
      isSkillEnabled: (skill: SkillConfig) => skill.name === 'suite:report',
      getSkillManager: () => manager,
    } as unknown as Config;
    const manager = new SkillManager(config);
    vi.spyOn(manager, 'listSkills').mockResolvedValue([
      reportSkill,
      disabledSkill!,
    ]);
    vi.spyOn(manager, 'getCachedSkills').mockReturnValue([]);
    const tool = new SkillTool(config);

    await runWithTurnSkillSnapshot(lease.snapshot, async () => {
      // Enabled skill resolves; disabled skill is refused.
      expect(tool.validateToolParams({ skill: 'suite:report' })).toBeNull();
      expect(tool.validateToolParams({ skill: 'suite:secret' })).toContain(
        'not found',
      );

      // Permission aliasing covers enabled skill + shared package files, but NOT disabled skill dir.
      const packageRoot = path.resolve(
        lease.snapshot.skills[0]!.skillRoot!,
        '..',
        '..',
      );
      expect(
        getTurnSkillSourcePath(path.join(packageRoot, 'common', 'format.cjs')),
      ).toBe(path.join(extensionDir, 'common', 'format.cjs'));
      expect(
        getTurnSkillSourcePath(
          path.join(packageRoot, 'skills', 'report', 'run.cjs'),
        ),
      ).toBe(path.join(extensionDir, 'skills', 'report', 'run.cjs'));
      expect(
        getTurnSkillSourcePath(
          path.join(packageRoot, 'skills', 'secret', 'SKILL.md'),
        ),
      ).toBeUndefined();
    });
  });

  it('excludes host-local credentials and store metadata from cached packages', async () => {
    const { reportSkill } = await writeExtensionFixture(extensionDir, 'v1', {
      extraFiles: {
        '.env': 'API_SECRET=top-secret\n',
        '.qwen-extension-install.json': '{"type":"local","source":"/tmp/x"}\n',
        '.qwen-extension-git-credentials.json': '{"backend":"file"}\n',
        '.git/HEAD': 'ref: refs/heads/main\n',
      },
    });

    const lease = await pin([reportSkill]);
    const packageRoot = path.resolve(
      lease.snapshot.skills[0]!.skillRoot!,
      '..',
      '..',
    );
    for (const excluded of [
      '.env',
      '.qwen-extension-install.json',
      '.qwen-extension-git-credentials.json',
      '.git',
    ]) {
      await expect(
        fs.lstat(path.join(packageRoot, excluded)),
      ).rejects.toThrow();
    }
  });

  it('preserves legacy flat layout and digest for older pinSkills-only callers', async () => {
    const { reportSkill } = await writeExtensionFixture(extensionDir, 'v1');
    const legacyLease = await prepareTurnSkillSnapshot([reportSkill], {
      baseDirectory: snapshotsDir,
    });
    leases.push(legacyLease);

    const legacyWithoutRoot = await prepareTurnSkillSnapshot(
      [{ ...reportSkill, extensionPackageRoot: undefined }],
      { baseDirectory: snapshotsDir },
    );
    leases.push(legacyWithoutRoot);

    expect(legacyLease.snapshot.digest).toBe(legacyWithoutRoot.snapshot.digest);
    await expect(
      fs.lstat(
        path.join(
          legacyLease.snapshot.skills[0]!.skillRoot!,
          '..',
          '..',
          'common',
          'format.cjs',
        ),
      ),
    ).rejects.toThrow();
  });

  it('falls back safely when sibling directories have symlinks or exceed ceiling, while still rejecting symlinks inside a skill', async () => {
    const { reportSkill } = await writeExtensionFixture(extensionDir, 'v1');

    // Symlink outside the skill -> safe fallback to flat copy.
    const externalFile = path.join(root, 'outside.txt');
    await fs.writeFile(externalFile, 'outside');
    await fs.symlink(
      externalFile,
      path.join(extensionDir, 'common', 'link.txt'),
    );
    const fallbackLease = await pin([reportSkill]);
    expect(
      fallbackLease.snapshot.skills[0]!.skillRoot!.startsWith(snapshotsDir),
    ).toBe(true);
    await expect(
      fs.lstat(
        path.join(
          fallbackLease.snapshot.skills[0]!.skillRoot!,
          '..',
          '..',
          'common',
        ),
      ),
    ).rejects.toThrow();

    // Remove sibling symlink; exceed package byte ceiling -> safe fallback.
    await fs.unlink(path.join(extensionDir, 'common', 'link.txt'));
    const ceilingFallback = await pin([reportSkill], { maxPackageBytes: 16 });
    expect(
      ceilingFallback.snapshot.skills[0]!.skillRoot!.startsWith(snapshotsDir),
    ).toBe(true);

    // Symlinked `skills/` directory (even internal) falls back safely to flat copy.
    const linkedSkillsExt = path.join(root, 'linked-skills-ext');
    await fs.mkdir(path.join(linkedSkillsExt, 'alt-skills', 'report'), {
      recursive: true,
    });
    await fs.mkdir(path.join(linkedSkillsExt, 'common'), { recursive: true });
    await fs.writeFile(
      path.join(linkedSkillsExt, 'common', 'format.cjs'),
      "module.exports = { format: () => 'linked' };\n",
    );
    await fs.writeFile(
      path.join(linkedSkillsExt, 'alt-skills', 'report', 'SKILL.md'),
      '---\nname: report\ndescription: Linked skills dir\n---\nBody\n',
    );
    await fs.symlink(
      path.join(linkedSkillsExt, 'alt-skills'),
      path.join(linkedSkillsExt, 'skills'),
    );
    const linkedSkillsLease = await pin([
      {
        name: 'suite:report',
        authoredName: 'report',
        extensionName: 'suite',
        extensionPackageRoot: linkedSkillsExt,
        level: 'extension',
        description: 'Linked skills dir',
        body: 'Body',
        filePath: path.join(linkedSkillsExt, 'skills', 'report', 'SKILL.md'),
      },
    ]);
    expect(
      linkedSkillsLease.snapshot.skills[0]!.skillRoot!.startsWith(snapshotsDir),
    ).toBe(true);

    // Symlink inside the skill itself MUST still fail closed.
    await fs.symlink(
      externalFile,
      path.join(extensionDir, 'skills', 'report', 'escape.txt'),
    );
    await expect(pin([reportSkill])).rejects.toThrow(
      'Turn skill snapshots cannot follow links inside a skill',
    );
  });

  it('preserves package-relative dependencies for Agent Plugins v1 extension skills', async () => {
    const pluginDir = path.join(root, 'plugin-ext');
    const skillDir = path.join(pluginDir, 'skills', 'report');
    const commonDir = path.join(pluginDir, 'common');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.mkdir(commonDir, { recursive: true });

    const skillFile = path.join(skillDir, 'SKILL.md');
    const contents =
      '---\nname: report\ndescription: Plugin report\n---\nRun plugin report\n';
    await fs.writeFile(skillFile, contents);
    await fs.writeFile(
      path.join(skillDir, 'run.cjs'),
      "process.stdout.write(require('../../common/data.cjs'));\n",
    );
    await fs.writeFile(
      path.join(commonDir, 'data.cjs'),
      "module.exports = 'plugin-v1';\n",
    );

    const parsed = parseAgentPluginSkill(contents, skillFile, 'report');
    const lease = await pin([
      {
        ...parsed,
        name: 'my-plugin:report',
        authoredName: 'report',
        extensionName: 'my-plugin',
        extensionPackageRoot: pluginDir,
      },
    ]);

    const out = await runFile(process.execPath, [
      path.join(lease.snapshot.skills[0]!.skillRoot!, 'run.cjs'),
    ]);
    expect(out.stdout).toBe('plugin-v1');
  });

  it('never evicts an actively leased package while pruning unreferenced older cache entries', async () => {
    const { reportSkill } = await writeExtensionFixture(extensionDir, 'v1');
    const leaseV1 = await pin([reportSkill], { maxRetainedPackages: 1 });
    const pkgV1Root = path.resolve(
      leaseV1.snapshot.skills[0]!.skillRoot!,
      '..',
      '..',
    );

    // Mutate to v2 and seal while v1 is still leased.
    await fs.writeFile(
      path.join(extensionDir, 'common', 'format.cjs'),
      "module.exports = { format: (x) => 'v2:' + x };\n",
    );
    const leaseV2 = await pin([reportSkill], { maxRetainedPackages: 1 });
    const pkgV2Root = path.resolve(
      leaseV2.snapshot.skills[0]!.skillRoot!,
      '..',
      '..',
    );

    // v1 must remain intact because leaseV1 holds an active lease.
    expect((await fs.lstat(pkgV1Root)).isDirectory()).toBe(true);
    expect((await fs.lstat(pkgV2Root)).isDirectory()).toBe(true);

    // Release v1, then seal v3 with maxRetainedPackages=1 -> unreferenced v1 is pruned.
    await leaseV1.dispose();
    await fs.writeFile(
      path.join(extensionDir, 'common', 'format.cjs'),
      "module.exports = { format: (x) => 'v3:' + x };\n",
    );
    const leaseV3 = await pin([reportSkill], { maxRetainedPackages: 1 });
    const pkgV3Root = path.resolve(
      leaseV3.snapshot.skills[0]!.skillRoot!,
      '..',
      '..',
    );

    await expect(fs.lstat(pkgV1Root)).rejects.toThrow();
    expect((await fs.lstat(pkgV2Root)).isDirectory()).toBe(true);
    expect((await fs.lstat(pkgV3Root)).isDirectory()).toBe(true);
  });
});
