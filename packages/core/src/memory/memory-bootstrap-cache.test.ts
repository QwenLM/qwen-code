/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { Storage } from '../config/storage.js';
import {
  clearMemoryBootstrapCache,
  collectDirectoryTreePathsForWatch,
  getMemoryBootstrapCacheStats,
  isStatRacy,
  MIN_RACY_FILE_AGE_MS,
  storeHierarchicalMemorySnapshot,
} from './memory-bootstrap-cache.js';
import {
  loadServerHierarchicalMemory,
  type InstructionsLoadedNotification,
} from './memoryDiscovery.js';
import { scanMemoryMetadataCorpusStatus } from './metadata-migration.js';

function ageTreeBack(targetPath: string, ageMs = 5_000): void {
  const past = new Date(Date.now() - ageMs);
  const walk = (p: string): void => {
    const st = fs.lstatSync(p);
    if (st.isDirectory()) {
      for (const entry of fs.readdirSync(p)) {
        walk(path.join(p, entry));
      }
    }
    if (!st.isSymbolicLink()) {
      fs.utimesSync(p, past, past);
    }
  };
  walk(targetPath);
}

/**
 * utimes backdates mtime but the kernel stamps ctime with "now"; yield past the
 * minimum load-start coherence window (50 ms clock skew) so a later load
 * starts strictly after the fixture was aged.
 */
async function ageTreeBackAndSettle(targetPath: string): Promise<void> {
  ageTreeBack(targetPath);
  await new Promise((resolve) =>
    setTimeout(resolve, MIN_RACY_FILE_AGE_MS + 25),
  );
}

describe('memory-bootstrap-cache', () => {
  const tempRoots: string[] = [];
  let prevRuntimeBaseDir: string | undefined;

  beforeEach(() => {
    clearMemoryBootstrapCache();
    prevRuntimeBaseDir = Storage.getRuntimeBaseDir();
  });

  afterEach(() => {
    clearMemoryBootstrapCache();
    Storage.setRuntimeBaseDir(prevRuntimeBaseDir);
    vi.restoreAllMocks();
    for (const root of tempRoots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  function createWorkspaceFixture(): {
    root: string;
    qwenHome: string;
    projectA: string;
    projectB: string;
  } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-boot-cache-'));
    tempRoots.push(root);
    const qwenHome = path.join(root, '.qwen-home');
    const projectA = path.join(root, 'repo-a');
    const projectB = path.join(root, 'repo-b');
    fs.mkdirSync(qwenHome, { recursive: true });
    fs.mkdirSync(path.join(projectA, '.git'), { recursive: true });
    fs.mkdirSync(path.join(projectB, '.git'), { recursive: true });
    Storage.setRuntimeBaseDir(qwenHome);
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(qwenHome);
    return { root, qwenHome, projectA, projectB };
  }

  it('caches immutable hierarchical memory snapshots, replays InstructionsLoaded callbacks, and invalidates on file/dir edits', async () => {
    const { root, qwenHome, projectA } = createWorkspaceFixture();
    const globalFile = path.join(qwenHome, 'QWEN.md');
    const importedFile = path.join(projectA, 'imported.md');
    const projectFile = path.join(projectA, 'QWEN.md');
    fs.writeFileSync(globalFile, 'Global instructions\n', 'utf8');
    fs.writeFileSync(importedFile, 'Imported rule v1\n', 'utf8');
    fs.writeFileSync(
      projectFile,
      'Project instructions\n@./imported.md\n',
      'utf8',
    );
    await ageTreeBackAndSettle(root);

    const fileService = new FileDiscoveryService(projectA);
    const firstNotices: InstructionsLoadedNotification[] = [];
    const first = await loadServerHierarchicalMemory(
      projectA,
      [],
      fileService,
      [],
      true,
      'tree',
      [],
      {
        loadReason: 'session_start',
        onInstructionsLoaded: (n) => {
          firstNotices.push(n);
        },
      },
    );

    expect(first.memoryContent).toContain('Global instructions');
    expect(first.memoryContent).toContain('Imported rule v1');
    expect(getMemoryBootstrapCacheStats().hierarchicalSnapshots).toBe(1);

    // Second call with aged files hits cache and replays
    // InstructionsLoaded notifications with the caller's loadReason.
    const hitsBefore = getMemoryBootstrapCacheStats().hierarchicalHits;
    const secondNotices: InstructionsLoadedNotification[] = [];
    const second = await loadServerHierarchicalMemory(
      projectA,
      [],
      fileService,
      [],
      true,
      'tree',
      [],
      {
        loadReason: 'refresh',
        onInstructionsLoaded: (n) => {
          secondNotices.push(n);
        },
      },
    );

    expect(getMemoryBootstrapCacheStats().hierarchicalHits).toBe(
      hitsBefore + 1,
    );
    expect(Object.is(second.memoryContent, first.memoryContent)).toBe(true);
    expect(secondNotices.map((n) => [n.filePath, n.loadReason])).toEqual(
      firstNotices.map((n) => [
        n.filePath,
        n.loadReason === 'include' ? 'include' : 'refresh',
      ]),
    );

    // Mutating an @import target invalidates the snapshot immediately.
    fs.writeFileSync(importedFile, 'Imported rule v2\n', 'utf8');
    const afterImportEdit = await loadServerHierarchicalMemory(
      projectA,
      [],
      fileService,
      [],
      true,
      'tree',
      [],
    );
    expect(afterImportEdit.memoryContent).toContain('Imported rule v2');

    // Adding a new .qwen/rules file invalidates the snapshot immediately.
    await ageTreeBackAndSettle(root);
    await loadServerHierarchicalMemory(projectA, [], fileService, [], true);
    const rulesDir = path.join(projectA, '.qwen', 'rules');
    fs.mkdirSync(rulesDir, { recursive: true });
    fs.writeFileSync(
      path.join(rulesDir, 'baseline.md'),
      'Always verify invariants.\n',
      'utf8',
    );
    const afterRuleAdd = await loadServerHierarchicalMemory(
      projectA,
      [],
      fileService,
      [],
      true,
    );
    expect(afterRuleAdd.ruleCount).toBe(1);
    expect(afterRuleAdd.memoryContent).toContain('Always verify invariants.');
  });

  it('strictly isolates folderTrust, explicitOnly (bareMode), and worktree cwd boundaries', async () => {
    const { root, qwenHome, projectA, projectB } = createWorkspaceFixture();
    fs.writeFileSync(path.join(qwenHome, 'QWEN.md'), 'Global shared\n', 'utf8');
    fs.writeFileSync(
      path.join(projectA, 'QWEN.md'),
      'Secret workspace A instructions\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(projectB, 'QWEN.md'),
      'Workspace B instructions\n',
      'utf8',
    );
    await ageTreeBackAndSettle(root);

    const svcA = new FileDiscoveryService(projectA);
    const svcB = new FileDiscoveryService(projectB);

    const trustedA = await loadServerHierarchicalMemory(
      projectA,
      [],
      svcA,
      [],
      true,
    );
    const untrustedA = await loadServerHierarchicalMemory(
      projectA,
      [],
      svcA,
      [],
      false,
    );
    const bareA = await loadServerHierarchicalMemory(
      projectA,
      [],
      svcA,
      [],
      true,
      'tree',
      [],
      { explicitOnly: true },
    );
    const trustedB = await loadServerHierarchicalMemory(
      projectB,
      [],
      svcB,
      [],
      true,
    );

    expect(trustedA.memoryContent).toContain('Secret workspace A instructions');
    expect(untrustedA.memoryContent).not.toContain(
      'Secret workspace A instructions',
    );
    expect(untrustedA.memoryContent).toContain('Global shared');
    expect(bareA.memoryContent).toBe('');
    expect(trustedB.memoryContent).toContain('Workspace B instructions');
    expect(trustedB.memoryContent).not.toContain(
      'Secret workspace A instructions',
    );
  });

  it('shares repository context across linked worktrees while isolating repos, trust, and edits', async () => {
    const { root, qwenHome } = createWorkspaceFixture();
    fs.writeFileSync(path.join(qwenHome, 'QWEN.md'), 'Global shared\n', 'utf8');
    const repoA = path.join(root, 'repo-a-real');
    const repoB = path.join(root, 'repo-b-real');
    const initRepo = (dir: string, instructions: string): void => {
      fs.mkdirSync(path.join(dir, '.qwen', 'rules'), { recursive: true });
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
      execFileSync('git', ['config', 'user.email', 't@e.com'], { cwd: dir });
      execFileSync('git', ['config', 'user.name', 't'], { cwd: dir });
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });
      fs.writeFileSync(path.join(dir, 'QWEN.md'), instructions, 'utf8');
      fs.writeFileSync(
        path.join(dir, '.qwen', 'rules', 'conditional.md'),
        '---\npaths: ["src/**/*.ts"]\n---\nConditional rule body\n',
        'utf8',
      );
      execFileSync('git', ['add', '.'], { cwd: dir });
      execFileSync('git', ['commit', '-q', '-m', 'init', '--no-verify'], {
        cwd: dir,
      });
    };
    fs.mkdirSync(repoA);
    fs.mkdirSync(repoB);
    initRepo(repoA, 'REPO_A_INSTRUCTIONS\n');
    initRepo(repoB, 'REPO_B_INSTRUCTIONS\n');
    const wt1 = path.join(root, 'wt-1');
    const wt2 = path.join(root, 'wt-2');
    execFileSync('git', ['worktree', 'add', '--detach', wt1, 'HEAD'], {
      cwd: repoA,
    });
    execFileSync('git', ['worktree', 'add', '--detach', wt2, 'HEAD'], {
      cwd: repoA,
    });
    await ageTreeBackAndSettle(root);

    const load = (dir: string, trusted = true) =>
      loadServerHierarchicalMemory(
        dir,
        [],
        new FileDiscoveryService(dir),
        [],
        trusted,
        'tree',
      );

    const mainResult = await load(repoA);
    expect(mainResult.memoryContent).toContain('REPO_A_INSTRUCTIONS');
    expect(mainResult.projectRoot).toBe(repoA);
    expect(getMemoryBootstrapCacheStats().hierarchicalSnapshots).toBe(1);

    const hitsBeforeWorktrees = getMemoryBootstrapCacheStats().hierarchicalHits;
    const wt1Result = await load(wt1);
    const wt2Result = await load(wt2);
    expect(getMemoryBootstrapCacheStats().hierarchicalHits).toBe(
      hitsBeforeWorktrees + 2,
    );
    expect(getMemoryBootstrapCacheStats().hierarchicalSnapshots).toBe(1);
    expect(wt1Result.memoryContent).toContain('REPO_A_INSTRUCTIONS');
    expect(wt1Result.projectRoot).toBe(wt1);
    expect(wt2Result.projectRoot).toBe(wt2);
    expect(wt1Result.conditionalRules[0]?.filePath.startsWith(wt1)).toBe(true);
    expect(wt2Result.conditionalRules[0]?.filePath.startsWith(wt2)).toBe(true);

    const repoBResult = await load(repoB);
    expect(repoBResult.memoryContent).toContain('REPO_B_INSTRUCTIONS');
    expect(repoBResult.memoryContent).not.toContain('REPO_A_INSTRUCTIONS');
    expect(getMemoryBootstrapCacheStats().hierarchicalSnapshots).toBe(2);

    const untrusted = await load(wt1, false);
    expect(untrusted.memoryContent).not.toContain('REPO_A_INSTRUCTIONS');
    expect(untrusted.memoryContent).toContain('Global shared');
    expect(getMemoryBootstrapCacheStats().hierarchicalSnapshots).toBe(3);

    // Editing a linked worktree's context file invalidates the shared snapshot
    // and reloads the edited content.
    fs.writeFileSync(
      path.join(wt1, 'QWEN.md'),
      'REPO_A_INSTRUCTIONS_EDITED\n',
      'utf8',
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    const hitsBeforeEdit = getMemoryBootstrapCacheStats().hierarchicalHits;
    const editedResult = await load(wt1);
    expect(editedResult.memoryContent).toContain('REPO_A_INSTRUCTIONS_EDITED');
    expect(editedResult.memoryContent).not.toContain('REPO_A_INSTRUCTIONS\n');
    expect(getMemoryBootstrapCacheStats().hierarchicalHits).toBe(
      hitsBeforeEdit,
    );

    // Adding a rules file in another worktree also invalidates the shared
    // entry through the rules directory signature.
    fs.writeFileSync(
      path.join(wt1, '.qwen', 'rules', 'added.md'),
      'ADDED_RULE_BODY\n',
      'utf8',
    );
    const addedRuleResult = await load(wt1);
    expect(addedRuleResult.memoryContent).toContain('ADDED_RULE_BODY');
  }, 30000);

  it('protects against same-tick same-length racy edits (MIN_RACY_FILE_AGE_MS)', async () => {
    const { projectA } = createWorkspaceFixture();
    const projectFile = path.join(projectA, 'QWEN.md');
    fs.writeFileSync(projectFile, 'TOKEN_AAAA\n', 'utf8');
    const fileService = new FileDiscoveryService(projectA);

    const first = await loadServerHierarchicalMemory(
      projectA,
      [],
      fileService,
      [],
      true,
    );
    expect(first.memoryContent).toContain('TOKEN_AAAA');
    // Racy window is clock-based, so pin the predicate with explicit times.
    const fixedNow = 10_000_000;
    const ns = (ms: number) => BigInt(ms) * 1_000_000n;
    expect(
      isStatRacy(
        { mtimeNs: ns(fixedNow - MIN_RACY_FILE_AGE_MS + 1) },
        fixedNow,
      ),
    ).toBe(true);
    expect(
      isStatRacy({ mtimeNs: ns(fixedNow - MIN_RACY_FILE_AGE_MS) }, fixedNow),
    ).toBe(false);

    // Immediately overwrite with exact same byte length inside the racy window.
    fs.writeFileSync(projectFile, 'TOKEN_BBBB\n', 'utf8');
    const second = await loadServerHierarchicalMemory(
      projectA,
      [],
      fileService,
      [],
      true,
    );
    expect(second.memoryContent).toContain('TOKEN_BBBB');
  });

  it('rejects watched fingerprints within the clock-skew window of load start', async () => {
    const { root, projectA } = createWorkspaceFixture();
    const projectFile = path.join(projectA, 'QWEN.md');
    fs.writeFileSync(projectFile, 'SKEW instructions\n', 'utf8');
    ageTreeBack(root);
    const stat = fs.statSync(projectFile, { bigint: true });
    const ctimeMs = Number(stat.ctimeNs / 1_000_000n);
    const mtimeMs = Number(stat.mtimeNs / 1_000_000n);
    const payload = {
      memoryContent: 'SKEW instructions\n',
      fileCount: 1,
      contextFilePaths: ['QWEN.md'],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: projectA,
    };

    // Derive the start from the fixture's real ctime instead of wall-clock
    // offsets: a start 25 ms after ctime models a coarse clock lagging
    // Date.now(), which the skew window must reject.
    const skewedStart = ctimeMs + MIN_RACY_FILE_AGE_MS - 25;
    const stored = await storeHierarchicalMemorySnapshot(
      'clock-skew-key',
      new Set([projectFile]),
      [],
      payload,
      skewedStart,
      skewedStart + 100,
    );
    expect(stored).toBe(false);
    expect(getMemoryBootstrapCacheStats().hierarchicalSnapshots).toBe(0);

    const acceptedStart = Math.max(ctimeMs, mtimeMs) + 2_100;
    const accepted = await storeHierarchicalMemorySnapshot(
      'clock-skew-key',
      new Set([projectFile]),
      [],
      payload,
      acceptedStart,
      acceptedStart + 100,
    );
    expect(accepted).toBe(true);
    expect(getMemoryBootstrapCacheStats().hierarchicalSnapshots).toBe(1);
  });

  it('rejects whole-second-quantized fingerprints within their coarse quantum of load start', async () => {
    const { projectA } = createWorkspaceFixture();
    const projectFile = path.join(projectA, 'QWEN.md');
    fs.writeFileSync(projectFile, 'COARSE instructions\n', 'utf8');
    const wholeSecondTarget = Math.floor((Date.now() + 1_000) / 1_000) * 1_000;
    fs.utimesSync(
      projectFile,
      new Date(wholeSecondTarget),
      new Date(wholeSecondTarget),
    );
    const stat = fs.statSync(projectFile, { bigint: true });
    const mtimeMs = Number(stat.mtimeNs / 1_000_000n);
    const ctimeMs = Number(stat.ctimeNs / 1_000_000n);
    expect(stat.mtimeNs % 1_000_000_000n).toBe(0n);
    const payload = {
      memoryContent: 'COARSE instructions\n',
      fileCount: 1,
      contextFilePaths: ['QWEN.md'],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: projectA,
    };

    // 1.5 s after a whole-second timestamp is outside the 50 ms clock window
    // but inside the 2 s quantum a 1-2 s granularity filesystem can truncate.
    const coarseStart = mtimeMs + 1_500;
    expect(coarseStart).toBeGreaterThan(ctimeMs + 50);
    const rejected = await storeHierarchicalMemorySnapshot(
      'coarse-key',
      new Set([projectFile]),
      [],
      payload,
      coarseStart,
      coarseStart + 100,
    );
    expect(rejected).toBe(false);
    expect(getMemoryBootstrapCacheStats().hierarchicalSnapshots).toBe(0);

    // Clock lag adds to the 2 s quantization: 2.025 s after the timestamp is
    // still inside the quantum plus racy window, not outside it.
    const laggedCoarseStart = mtimeMs + 2_000 + MIN_RACY_FILE_AGE_MS - 25;
    expect(laggedCoarseStart).toBeGreaterThan(ctimeMs + 50);
    const laggedRejected = await storeHierarchicalMemorySnapshot(
      'coarse-key',
      new Set([projectFile]),
      [],
      payload,
      laggedCoarseStart,
      laggedCoarseStart + 100,
    );
    expect(laggedRejected).toBe(false);
    expect(getMemoryBootstrapCacheStats().hierarchicalSnapshots).toBe(0);

    const acceptedStart = Math.max(ctimeMs, mtimeMs) + 2_100;
    const accepted = await storeHierarchicalMemorySnapshot(
      'coarse-key',
      new Set([projectFile]),
      [],
      payload,
      acceptedStart,
      acceptedStart + 100,
    );
    expect(accepted).toBe(true);
    expect(getMemoryBootstrapCacheStats().hierarchicalSnapshots).toBe(1);
  });

  it('rejects subsecond-quantized fingerprints within their alignment quantum of load start', async () => {
    const { projectA } = createWorkspaceFixture();
    const projectFile = path.join(projectA, 'QWEN.md');
    fs.writeFileSync(projectFile, 'SUBSECOND instructions\n', 'utf8');
    const halfSecondTarget =
      Math.floor((Date.now() + 1_000) / 1_000) * 1_000 + 500;
    fs.utimesSync(
      projectFile,
      new Date(halfSecondTarget),
      new Date(halfSecondTarget),
    );
    const stat = fs.statSync(projectFile, { bigint: true });
    const mtimeMs = Number(stat.mtimeNs / 1_000_000n);
    const ctimeMs = Number(stat.ctimeNs / 1_000_000n);
    expect(stat.mtimeNs % 500_000_000n).toBe(0n);
    const payload = {
      memoryContent: 'SUBSECOND instructions\n',
      fileCount: 1,
      contextFilePaths: ['QWEN.md'],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: projectA,
    };

    // A 500 ms-aligned timestamp 300 ms before load start sits outside the
    // 50 ms window but inside the 500 ms quantization quantum.
    const quantizedStart = mtimeMs + 300;
    expect(quantizedStart).toBeGreaterThan(ctimeMs + 50);
    const rejected = await storeHierarchicalMemorySnapshot(
      'subsecond-key',
      new Set([projectFile]),
      [],
      payload,
      quantizedStart,
      quantizedStart + 100,
    );
    expect(rejected).toBe(false);
    expect(getMemoryBootstrapCacheStats().hierarchicalSnapshots).toBe(0);

    // Quantization and clock lag add: 525 ms after a 500 ms-aligned timestamp
    // is still inside the quantum plus racy window, not outside it.
    const laggedQuantizedStart = mtimeMs + 500 + MIN_RACY_FILE_AGE_MS - 25;
    expect(laggedQuantizedStart).toBeGreaterThan(ctimeMs + 50);
    const laggedRejected = await storeHierarchicalMemorySnapshot(
      'subsecond-key',
      new Set([projectFile]),
      [],
      payload,
      laggedQuantizedStart,
      laggedQuantizedStart + 100,
    );
    expect(laggedRejected).toBe(false);
    expect(getMemoryBootstrapCacheStats().hierarchicalSnapshots).toBe(0);

    const acceptedStart = Math.max(ctimeMs, mtimeMs) + 2_100;
    const accepted = await storeHierarchicalMemorySnapshot(
      'subsecond-key',
      new Set([projectFile]),
      [],
      payload,
      acceptedStart,
      acceptedStart + 100,
    );
    expect(accepted).toBe(true);
    expect(getMemoryBootstrapCacheStats().hierarchicalSnapshots).toBe(1);
  });

  it('refuses watch coverage when a directory tree cannot be enumerated', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-watch-refuse-'));
    tempRoots.push(root);
    const linkA = path.join(root, 'a');
    const linkB = path.join(root, 'b');
    fs.symlinkSync(linkB, linkA);
    fs.symlinkSync(linkA, linkB);

    const watched = new Set<string>();
    await expect(
      collectDirectoryTreePathsForWatch(linkA, watched),
    ).resolves.toBe(false);
  });

  it('caches structured auto-memory file validation and skips fs.readFile until a file changes', async () => {
    const { root, qwenHome, projectA } = createWorkspaceFixture();
    const userMemDir = path.join(qwenHome, 'memories', 'common_pitfall');
    fs.mkdirSync(userMemDir, { recursive: true });
    for (let i = 0; i < 20; i++) {
      fs.writeFileSync(
        path.join(userMemDir, `topic-${i}.md`),
        [
          '---',
          `name: Topic ${i}`,
          `description: Description ${i}`,
          'type: feedback',
          'category: common_pitfall',
          'keywords:',
          `  - "kw-${i}"`,
          '  - "cache"',
          'usage_scenarios:',
          `  - "scenario-${i}"`,
          '---',
          '',
          `Body ${i}`,
        ].join('\n'),
        'utf8',
      );
    }
    await ageTreeBackAndSettle(root);

    const first = await scanMemoryMetadataCorpusStatus({
      projectRoot: projectA,
      trustedProject: true,
      teamMemoryEnabled: false,
    });
    expect(first.ready).toBe(true);
    expect(first.files).toBe(20);
    expect(getMemoryBootstrapCacheStats().structuredFiles).toBe(20);

    // Second scan hits stat-validated cache for all 20 files.
    const structuredHitsBefore = getMemoryBootstrapCacheStats().structuredHits;
    const second = await scanMemoryMetadataCorpusStatus({
      projectRoot: projectA,
      trustedProject: true,
      teamMemoryEnabled: false,
    });
    expect(getMemoryBootstrapCacheStats().structuredHits).toBe(
      structuredHitsBefore + 20,
    );
    expect(second).toEqual(first);

    // Editing one file invalidates only that file and updates revision/legacy status.
    const targetFile = path.join(userMemDir, 'topic-0.md');
    fs.writeFileSync(
      targetFile,
      '---\nname: Topic 0\ndescription: Legacy without required structured fields\ntype: feedback\n---\nBody\n',
      'utf8',
    );
    const third = await scanMemoryMetadataCorpusStatus({
      projectRoot: projectA,
      trustedProject: true,
      teamMemoryEnabled: false,
    });
    expect(third.ready).toBe(false);
    expect(third.legacyFiles).toBe(1);
    expect(third.revision).not.toBe(first.revision);
  });

  it('never caches a snapshot whose imported file was deleted during the load', async () => {
    const { root, projectA } = createWorkspaceFixture();
    const subDir = path.join(projectA, 'docs', 'nested');
    fs.mkdirSync(subDir, { recursive: true });
    const importedFile = path.join(subDir, 'imported.md');
    fs.writeFileSync(importedFile, 'IMPORTED_BODY instructions\n', 'utf8');
    fs.writeFileSync(
      path.join(projectA, 'QWEN.md'),
      'ROOT instructions\n@./docs/nested/imported.md\n',
      'utf8',
    );
    await ageTreeBackAndSettle(root);
    const fileService = new FileDiscoveryService(projectA);

    let removed = false;
    const first = await loadServerHierarchicalMemory(
      projectA,
      [],
      fileService,
      [],
      true,
      'tree',
      [],
      {
        onInstructionsLoaded: async (n) => {
          if (removed || !n.filePath.endsWith('imported.md')) return;
          removed = true;
          fs.unlinkSync(importedFile);
          await new Promise((resolve) => setTimeout(resolve, 120));
        },
      },
    );
    expect(first.memoryContent).toContain('IMPORTED_BODY');
    expect(removed).toBe(true);

    const second = await loadServerHierarchicalMemory(
      projectA,
      [],
      fileService,
      [],
      true,
    );
    expect(second.memoryContent).not.toContain('IMPORTED_BODY');
  });

  it('invalidates when a previously missing @import target is created', async () => {
    const { root, projectA } = createWorkspaceFixture();
    const docsDir = path.join(projectA, 'docs');
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(
      path.join(projectA, 'QWEN.md'),
      'ROOT\n@./docs/later.md\n',
      'utf8',
    );
    await ageTreeBackAndSettle(root);
    const fileService = new FileDiscoveryService(projectA);

    const first = await loadServerHierarchicalMemory(
      projectA,
      [],
      fileService,
      [],
      true,
    );
    expect(first.memoryContent).not.toContain('LATER_TARGET');
    expect(getMemoryBootstrapCacheStats().hierarchicalSnapshots).toBe(1);

    fs.writeFileSync(
      path.join(docsDir, 'later.md'),
      'LATER_TARGET body\n',
      'utf8',
    );
    const second = await loadServerHierarchicalMemory(
      projectA,
      [],
      fileService,
      [],
      true,
    );
    expect(second.memoryContent).toContain('LATER_TARGET');
  });

  it('invalidates when a dangling context symlink target is created', async () => {
    const { root, projectA } = createWorkspaceFixture();
    const linkPath = path.join(projectA, 'QWEN.md');
    const targetPath = path.join(projectA, 'real-instructions.md');
    fs.symlinkSync(targetPath, linkPath);
    await ageTreeBackAndSettle(root);
    const fileService = new FileDiscoveryService(projectA);

    const first = await loadServerHierarchicalMemory(
      projectA,
      [],
      fileService,
      [],
      true,
    );
    expect(first.memoryContent).not.toContain('SYMLINK_TARGET');

    fs.writeFileSync(targetPath, 'SYMLINK_TARGET instructions\n', 'utf8');
    const second = await loadServerHierarchicalMemory(
      projectA,
      [],
      fileService,
      [],
      true,
    );
    expect(second.memoryContent).toContain('SYMLINK_TARGET');
  });

  it('never caches a snapshot whose watched file changed after its content was read', async () => {
    const { root, projectA } = createWorkspaceFixture();
    const projectFile = path.join(projectA, 'QWEN.md');
    fs.writeFileSync(projectFile, 'VERSION_ONE instructions\n', 'utf8');
    await ageTreeBackAndSettle(root);
    const fileService = new FileDiscoveryService(projectA);

    // The hook fires after the content read, so this edit lands between the
    // read and the post-load fingerprint capture, well outside the racy window.
    let edited = false;
    const first = await loadServerHierarchicalMemory(
      projectA,
      [],
      fileService,
      [],
      true,
      'tree',
      [],
      {
        onInstructionsLoaded: async () => {
          if (edited) return;
          edited = true;
          fs.writeFileSync(projectFile, 'VERSION_TWO instructions\n', 'utf8');
          await new Promise((resolve) => setTimeout(resolve, 120));
        },
      },
    );
    expect(first.memoryContent).toContain('VERSION_ONE');
    expect(edited).toBe(true);
    expect(getMemoryBootstrapCacheStats().hierarchicalSnapshots).toBe(0);

    const second = await loadServerHierarchicalMemory(
      projectA,
      [],
      fileService,
      [],
      true,
    );
    expect(second.memoryContent).toContain('VERSION_TWO');
    expect(second.memoryContent).not.toContain('VERSION_ONE');
  });

  it('remaps external global context relative paths in memoryContent across checkouts at different depths', async () => {
    const { root, qwenHome, projectA } = createWorkspaceFixture();
    fs.writeFileSync(
      path.join(qwenHome, 'QWEN.md'),
      'GLOBAL_SHARED instructions\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(projectA, 'QWEN.md'),
      'REPO_SHARED instructions\n',
      'utf8',
    );
    execFileSync('git', ['init'], { cwd: projectA, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: projectA,
      stdio: 'ignore',
    });
    execFileSync('git', ['config', 'user.name', 'Test'], {
      cwd: projectA,
      stdio: 'ignore',
    });
    execFileSync('git', ['add', 'QWEN.md'], { cwd: projectA, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], {
      cwd: projectA,
      stdio: 'ignore',
    });
    const deepWorktree = path.join(projectA, '.qwen', 'worktrees', 'wt-deep');
    fs.mkdirSync(path.dirname(deepWorktree), { recursive: true });
    execFileSync('git', ['worktree', 'add', '--detach', deepWorktree], {
      cwd: projectA,
      stdio: 'ignore',
    });
    await ageTreeBackAndSettle(root);

    const first = await loadServerHierarchicalMemory(
      projectA,
      [],
      new FileDiscoveryService(projectA),
      [],
      true,
    );
    const second = await loadServerHierarchicalMemory(
      deepWorktree,
      [],
      new FileDiscoveryService(deepWorktree),
      [],
      true,
    );

    const expectedMainRel = path.relative(
      projectA,
      path.join(qwenHome, 'QWEN.md'),
    );
    const expectedDeepRel = path.relative(
      deepWorktree,
      path.join(qwenHome, 'QWEN.md'),
    );
    expect(expectedDeepRel).not.toBe(expectedMainRel);
    expect(first.memoryContent).toContain(
      `--- Context from: ${expectedMainRel} ---`,
    );
    expect(second.memoryContent).toContain(
      `--- Context from: ${expectedDeepRel} ---`,
    );
    expect(second.memoryContent).not.toContain(
      `--- Context from: ${expectedMainRel} ---`,
    );
    expect(second.projectRoot).toBe(deepWorktree);
    expect(getMemoryBootstrapCacheStats().hierarchicalHits).toBe(1);
  });

  it('remaps multiple external relative context headers in one pass without chained double-replacement', async () => {
    const { root } = createWorkspaceFixture();
    // Place repo 3 levels below root and deepWorktree 3 levels below repo so
    // ext1's remapped path from deepWorktree (`../../../../COLLIDE.md`) is
    // byte-for-byte identical to ext2's origin path from repo
    // (`../../../../COLLIDE.md`). Sequential replaceAll would corrupt ext1 into
    // ext2's remapped path (`../../../../../../../COLLIDE.md`).
    const repoDir = path.join(root, 'a', 'b', 'c', 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const ext1 = path.join(root, 'a', 'b', 'c', 'COLLIDE.md');
    const ext2 = path.join(root, 'COLLIDE.md');
    fs.writeFileSync(ext1, 'EXT_1_CONTENT\n', 'utf8');
    fs.writeFileSync(ext2, 'EXT_2_CONTENT\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'QWEN.md'), 'REPO_ROOT\n', 'utf8');
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repoDir,
      stdio: 'ignore',
    });
    execFileSync('git', ['config', 'user.name', 'Test'], {
      cwd: repoDir,
      stdio: 'ignore',
    });
    execFileSync('git', ['add', 'QWEN.md'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], {
      cwd: repoDir,
      stdio: 'ignore',
    });
    const deepWorktree = path.join(repoDir, '.qwen', 'worktrees', 'wt-multi');
    fs.mkdirSync(path.dirname(deepWorktree), { recursive: true });
    execFileSync('git', ['worktree', 'add', '--detach', deepWorktree], {
      cwd: repoDir,
      stdio: 'ignore',
    });
    await ageTreeBackAndSettle(root);

    const ext1DeepRel = path.relative(deepWorktree, ext1);
    const ext2RepoRel = path.relative(repoDir, ext2);
    const ext2DeepRel = path.relative(deepWorktree, ext2);
    expect(ext1DeepRel).toBe(ext2RepoRel);

    await loadServerHierarchicalMemory(
      repoDir,
      [],
      new FileDiscoveryService(repoDir),
      [ext1, ext2],
      true,
    );
    const second = await loadServerHierarchicalMemory(
      deepWorktree,
      [],
      new FileDiscoveryService(deepWorktree),
      [ext1, ext2],
      true,
    );
    expect(second.memoryContent).toContain(
      `--- Context from: ${ext1DeepRel} ---`,
    );
    expect(second.memoryContent).toContain(
      `--- Context from: ${ext2DeepRel} ---`,
    );
    expect(second.memoryContent).toContain(
      `--- End of Context from: ${ext1DeepRel} ---`,
    );
    expect(second.memoryContent).toContain(
      `--- End of Context from: ${ext2DeepRel} ---`,
    );
    expect(getMemoryBootstrapCacheStats().hierarchicalHits).toBe(1);
  });
});
