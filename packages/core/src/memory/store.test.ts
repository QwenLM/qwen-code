/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getAutoMemoryConsolidationLockPath,
  getAutoMemoryExtractCursorPath,
  getAutoMemoryIndexPath,
  getAutoMemoryMetadataPath,
  getAutoMemoryRoot,
  getAutoMemoryTopicPath,
  clearAutoMemoryRootCache,
} from './paths.js';
import {
  acknowledgeLegacyProjectMemoryReconciled,
  createDefaultAutoMemoryIndex,
  createDefaultAutoMemoryMetadata,
  createLegacyProjectMemoryNoticeSlot,
  detectLegacyProjectMemoryDivergence,
  ensureAutoMemoryScaffold,
  type LegacyProjectMemoryNotice,
  readAutoMemoryIndex,
  readAutoMemoryIndexWithStats,
} from './store.js';
import * as store from './store.js';
import * as trustedMemoryFilesystem from './trusted-memory-filesystem.js';
import { Storage } from '../config/storage.js';
import { getProjectKey, sanitizeCwd } from '../utils/paths.js';
import { MAX_SCANNED_MEMORY_FILES } from './structured-scan.js';

const ENV_KEYS = [
  'QWEN_CODE_MEMORY_LOCAL',
  'QWEN_CODE_MEMORY_BASE_DIR',
  'QWEN_CODE_MEMORY_PROJECT_SCOPE',
  'QWEN_RUNTIME_DIR',
];
const originalEnv = ENV_KEYS.map((key) => [key, process.env[key]] as const);

function resetMemoryState() {
  clearAutoMemoryRootCache();
  Storage.setRuntimeBaseDir(null);
  for (const [key, value] of originalEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

/** `<base>/projects/<project key>/memory`, the managed memory root. */
const managedRoot = (base: string, dir: string) =>
  path.join(base, 'projects', getProjectKey(dir), 'memory');

/** The pre-injective `<base>/projects/<sanitizeCwd dir>/memory` root. */
const legacyRoot = (base: string, dir: string) =>
  path.join(base, 'projects', sanitizeCwd(dir), 'memory');

describe('auto-memory storage scaffold', () => {
  let tempDir: string;
  let projectRoot: string;

  beforeEach(async () => {
    resetMemoryState();

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'auto-memory-'));
    tempDir = await fs.realpath(tempDir);
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
  });

  afterEach(async () => {
    resetMemoryState();
    await fs.rm(tempDir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 10,
    });
  });

  /** Drops the local-memory override and points managed memory at `name`. */
  const useRuntimeDir = (name = 'runtime-output') => {
    delete process.env['QWEN_CODE_MEMORY_LOCAL'];
    const runtimeDir = path.join(tempDir, name);
    Storage.setRuntimeBaseDir(runtimeDir);
    return runtimeDir;
  };
  /**
   * Creates a git checkout at `<tempDir>/repo` with nested
   * `workspaces/<name>` dirs; returns `[repo, ...workspaces]`.
   */
  const makeCheckout = async (...names: string[]) => {
    const repo = path.join(tempDir, 'repo');
    const workspaces = names.map((name) => path.join(repo, 'workspaces', name));
    await fs.mkdir(repo);
    execFileSync('git', ['init', '--quiet', repo], { stdio: 'pipe' });
    for (const workspace of workspaces) {
      await fs.mkdir(workspace, { recursive: true });
    }
    return [repo, ...workspaces];
  };
  const readIndex = () =>
    fs.readFile(getAutoMemoryIndexPath(projectRoot), 'utf-8');
  const writeIndex = (content: string) =>
    fs.writeFile(getAutoMemoryIndexPath(projectRoot), content, 'utf-8');

  it('builds stable auto-memory paths under project .qwen directory', () => {
    expect(getAutoMemoryRoot(projectRoot)).toBe(
      path.join(projectRoot, '.qwen', 'memory'),
    );
    expect(getAutoMemoryIndexPath(projectRoot)).toBe(
      path.join(projectRoot, '.qwen', 'memory', 'MEMORY.md'),
    );
    expect(getAutoMemoryMetadataPath(projectRoot)).toBe(
      path.join(projectRoot, '.qwen', 'meta.json'),
    );
    expect(getAutoMemoryExtractCursorPath(projectRoot)).toBe(
      path.join(projectRoot, '.qwen', 'extract-cursor.json'),
    );
    expect(getAutoMemoryConsolidationLockPath(projectRoot)).toBe(
      path.join(projectRoot, '.qwen', 'consolidation.lock'),
    );
    expect(getAutoMemoryTopicPath(projectRoot, 'feedback')).toBe(
      path.join(projectRoot, '.qwen', 'memory', 'feedback.md'),
    );
  });

  it('uses the runtime output directory for managed auto-memory', () => {
    const runtimeDir = useRuntimeDir();
    clearAutoMemoryRootCache();

    expect(getAutoMemoryRoot(projectRoot)).toBe(
      managedRoot(runtimeDir, path.resolve(projectRoot)),
    );
  });

  it.each([undefined, 'workspace', 'git-root'])(
    'keys nested workspaces by their exact path with legacy scope %s',
    async (legacyScope) => {
      vi.stubEnv('QWEN_CODE_MEMORY_PROJECT_SCOPE', legacyScope);
      const runtimeDir = useRuntimeDir();
      const [repo, workspaceA, workspaceB] = await makeCheckout(
        'agent',
        'nambz',
      );

      expect(getAutoMemoryRoot(repo)).toBe(managedRoot(runtimeDir, repo));
      expect(getAutoMemoryRoot(workspaceA)).toBe(
        managedRoot(runtimeDir, workspaceA),
      );
      expect(getAutoMemoryRoot(workspaceB)).toBe(
        managedRoot(runtimeDir, workspaceB),
      );
    },
  );

  it('applies the explicit owner and its runtime base to managed memory', () => {
    useRuntimeDir();
    const owner = {
      cwd: path.join(tempDir, 'owner'),
      memoryBaseDir: path.join(tempDir, 'owner-runtime'),
    };
    const worktree = path.join(tempDir, 'worktree');
    expect(getAutoMemoryRoot(worktree, owner)).toBe(
      managedRoot(owner.memoryBaseDir, owner.cwd),
    );
    vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '1');
    expect(getAutoMemoryRoot(worktree, owner)).toBe(
      path.join(worktree, '.qwen', 'memory'),
    );
  });

  it('keeps unverified linked worktrees separate from the purported main checkout', async () => {
    const runtimeDir = useRuntimeDir();
    clearAutoMemoryRootCache();

    const main = path.join(tempDir, 'main-repo');
    const worktree = path.join(tempDir, 'wt');
    const worktreeGitDir = path.join(main, '.git', 'worktrees', 'wt');
    await fs.mkdir(worktreeGitDir, { recursive: true });
    await fs.mkdir(worktree, { recursive: true });
    await fs.writeFile(
      path.join(worktree, '.git'),
      `gitdir: ${worktreeGitDir}`,
    );
    await fs.writeFile(path.join(worktreeGitDir, 'commondir'), '../..');
    await fs.writeFile(
      path.join(worktreeGitDir, 'gitdir'),
      path.join(worktree, '.git'),
    );

    expect(getAutoMemoryRoot(worktree)).toBe(managedRoot(runtimeDir, worktree));
    expect(getAutoMemoryRoot(worktree)).not.toBe(getAutoMemoryRoot(main));
  });

  it('uses QWEN_RUNTIME_DIR for managed auto-memory', () => {
    useRuntimeDir('settings-runtime-output');
    const envRuntimeDir = path.join(tempDir, 'env-runtime-output');
    process.env['QWEN_RUNTIME_DIR'] = envRuntimeDir;
    clearAutoMemoryRootCache();

    expect(getAutoMemoryRoot(projectRoot)).toBe(
      managedRoot(envRuntimeDir, path.resolve(projectRoot)),
    );
  });

  it('does not reuse cached roots across runtime output dirs', () => {
    delete process.env['QWEN_CODE_MEMORY_LOCAL'];
    const runtimeA = path.join(tempDir, 'runtime-a');
    const runtimeB = path.join(tempDir, 'runtime-b');

    const rootA = Storage.runWithRuntimeBaseDir(runtimeA, undefined, () =>
      getAutoMemoryRoot(projectRoot),
    );
    const rootB = Storage.runWithRuntimeBaseDir(runtimeB, undefined, () =>
      getAutoMemoryRoot(projectRoot),
    );

    expect(rootA).toBe(managedRoot(runtimeA, path.resolve(projectRoot)));
    expect(rootB).toBe(managedRoot(runtimeB, path.resolve(projectRoot)));
  });

  it('keeps QWEN_CODE_MEMORY_BASE_DIR ahead of the runtime output directory', () => {
    useRuntimeDir();
    const memoryBaseDir = path.join(tempDir, 'memory-base');
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = memoryBaseDir;
    clearAutoMemoryRootCache();

    expect(getAutoMemoryRoot(projectRoot)).toBe(
      managedRoot(memoryBaseDir, path.resolve(projectRoot)),
    );
  });

  it('resolves QWEN_CODE_MEMORY_BASE_DIR before using it', () => {
    delete process.env['QWEN_CODE_MEMORY_LOCAL'];
    const memoryBaseDir = path.join(tempDir, 'relative-memory-base');
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.relative(
      process.cwd(),
      memoryBaseDir,
    );
    clearAutoMemoryRootCache();

    expect(getAutoMemoryRoot(projectRoot)).toBe(
      managedRoot(memoryBaseDir, path.resolve(projectRoot)),
    );
  });

  it('creates a complete managed auto-memory scaffold', async () => {
    const now = new Date('2026-04-01T08:00:00.000Z');
    await ensureAutoMemoryScaffold(projectRoot, now);

    expect(await readIndex()).toBe(createDefaultAutoMemoryIndex());

    const metadata = JSON.parse(
      await fs.readFile(getAutoMemoryMetadataPath(projectRoot), 'utf-8'),
    );
    expect(metadata).toEqual(createDefaultAutoMemoryMetadata(now));

    const cursor = JSON.parse(
      await fs.readFile(getAutoMemoryExtractCursorPath(projectRoot), 'utf-8'),
    );
    expect(cursor).toEqual({
      updatedAt: '2026-04-01T08:00:00.000Z',
    });

    await expect(
      fs.stat(getAutoMemoryRoot(projectRoot)),
    ).resolves.toBeDefined();
    await expect(
      fs.access(getAutoMemoryTopicPath(projectRoot, 'user')),
    ).rejects.toThrow();
  });

  it('is idempotent and preserves existing index content', async () => {
    await ensureAutoMemoryScaffold(
      projectRoot,
      new Date('2026-04-01T08:00:00.000Z'),
    );
    const customIndex = '# Existing Index\n\n- keep me\n';
    await writeIndex(customIndex);

    await ensureAutoMemoryScaffold(
      projectRoot,
      new Date('2026-04-02T08:00:00.000Z'),
    );

    await expect(readIndex()).resolves.toBe(customIndex);
  });

  it('returns null when the auto-memory index does not exist yet', async () => {
    await expect(readAutoMemoryIndex(projectRoot)).resolves.toBeNull();
  });

  it('gives sibling CJK workspaces distinct memory roots', async () => {
    const runtimeDir = useRuntimeDir();
    const [repo] = await makeCheckout('过山车', '热气球');
    const coaster = path.join(repo, 'workspaces', '过山车');
    const balloon = path.join(repo, 'workspaces', '热气球');

    expect(legacyRoot(runtimeDir, coaster)).toBe(
      legacyRoot(runtimeDir, balloon),
    );
    expect(getAutoMemoryRoot(coaster)).not.toBe(getAutoMemoryRoot(balloon));
  });

  /** Seeds `<root>/<name>.md` with the frontmatter a managed topic needs. */
  const seedTopic = async (root: string, name: string, body = 'Fact.\n') => {
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(
      path.join(root, `${name}.md`),
      `---\nname: ${name}\ndescription: ${name} topic\ntype: project\n---\n\n${body}`,
      'utf-8',
    );
  };

  it('imports a legacy topic into the current root instead of serving its index', async () => {
    const runtimeDir = useRuntimeDir();
    const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
    const legacy = legacyRoot(runtimeDir, projectRoot);
    await seedTopic(legacy, 'pnpm', 'Use pnpm.\n');
    await fs.writeFile(
      path.join(legacy, 'MEMORY.md'),
      '# Legacy\n\n- [Pnpm](pnpm.md) — package manager preference\n',
      'utf-8',
    );

    // Every consumer renders the index under the current root, so the entry
    // has to resolve there: the topic moves, the legacy index does not.
    await expect(readAutoMemoryIndex(projectRoot, owner)).resolves.toContain(
      '(pnpm.md)',
    );
    const current = getAutoMemoryRoot(projectRoot, owner);
    await expect(
      fs.readFile(path.join(current, 'pnpm.md'), 'utf-8'),
    ).resolves.toContain('Use pnpm');
    await expect(
      fs.readFile(path.join(legacy, 'pnpm.md'), 'utf-8'),
    ).resolves.toContain('Use pnpm');

    // The migration the section recommends must not resurrect what it moved.
    await ensureAutoMemoryScaffold(projectRoot, new Date(), owner);
    await expect(
      fs.readFile(getAutoMemoryIndexPath(projectRoot, owner), 'utf-8'),
    ).resolves.toContain('(pnpm.md)');
  });

  it('imports the legacy topics when a scaffold precedes the first read (R4-1)', async () => {
    const runtimeDir = useRuntimeDir();
    const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
    await seedTopic(legacyRoot(runtimeDir, projectRoot), 'old', 'Old fact.\n');
    // A daemon/dream session scaffolds before any read. The old timestamp gate
    // compared a cursor and a `meta.json` written from the same instant, so it
    // treated the scaffold as a written project and lost the whole library.
    await ensureAutoMemoryScaffold(projectRoot, new Date(), owner);

    await expect(readAutoMemoryIndex(projectRoot, owner)).resolves.toContain(
      '(old.md)',
    );

    // The import is recorded, so clearing the index later is not re-imported.
    await fs.writeFile(getAutoMemoryIndexPath(projectRoot, owner), '', 'utf-8');
    await expect(readAutoMemoryIndex(projectRoot, owner)).resolves.toBe('');
  });

  it('keeps the current root topic over a same-named legacy topic (R4-4)', async () => {
    const runtimeDir = useRuntimeDir();
    const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
    await seedTopic(
      legacyRoot(runtimeDir, projectRoot),
      'role',
      'Legacy role.\n',
    );
    await seedTopic(
      getAutoMemoryRoot(projectRoot, owner),
      'role',
      'Current role.\n',
    );

    await expect(readAutoMemoryIndex(projectRoot, owner)).resolves.toContain(
      '(role.md)',
    );
    const current = getAutoMemoryRoot(projectRoot, owner);
    await expect(
      fs.readFile(path.join(current, 'role.md'), 'utf-8'),
    ).resolves.toContain('Current role');
    await expect(
      fs.readFile(
        path.join(legacyRoot(runtimeDir, projectRoot), 'role.md'),
        'utf-8',
      ),
    ).resolves.toContain('Legacy role');
  });

  it.runIf(process.platform !== 'win32')(
    'does not import a topic through a symlinked kind directory (R4-2)',
    async () => {
      const runtimeDir = useRuntimeDir();
      const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
      const legacy = legacyRoot(runtimeDir, projectRoot);
      await fs.mkdir(path.join(legacy, 'user'), { recursive: true });
      await fs.writeFile(
        path.join(legacy, 'user', 'role.md'),
        '---\nname: role\ndescription: t\ntype: user\n---\n\nRole fact.\n',
        'utf-8',
      );
      // Sorts after the escaping kind directory: skipping one topic must not
      // abort the rest of the walk (`continue`, not `break`).
      await seedTopic(path.join(legacy, 'zeta'), 'notes', 'Kept fact.\n');
      const current = getAutoMemoryRoot(projectRoot, owner);
      const outside = path.join(tempDir, 'outside');
      await fs.mkdir(current, { recursive: true });
      await fs.mkdir(outside, { recursive: true });
      await fs.symlink(outside, path.join(current, 'user'), 'dir');

      // `commitProjectMemoryWrite` refuses a topic that resolves outside the
      // memory root; the import must not accept the same shape and report a
      // successful copy whose bytes landed at the link target.
      await expect(readAutoMemoryIndex(projectRoot, owner)).resolves.toContain(
        '(zeta/notes.md)',
      );
      await expect(fs.readdir(outside)).resolves.toEqual([]);
    },
  );

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'degrades to a read-only result when the memory base cannot be written (R4-3)',
    async () => {
      const runtimeDir = useRuntimeDir();
      const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
      await seedTopic(
        legacyRoot(runtimeDir, projectRoot),
        'old',
        'Old fact.\n',
      );
      const projects = path.join(runtimeDir, 'projects');
      await fs.chmod(projects, 0o555);
      try {
        // The legacy directory is readable but the import cannot create the
        // current root; the read must resolve rather than reject.
        await expect(
          readAutoMemoryIndex(projectRoot, owner),
        ).resolves.toBeNull();
      } finally {
        await fs.chmod(projects, 0o755);
      }
    },
  );

  it('imports the kind-nested topics a shipped release wrote (R3-1)', async () => {
    const runtimeDir = useRuntimeDir();
    const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
    const legacy = legacyRoot(runtimeDir, projectRoot);
    // The layout the extraction/recall prompts have always asked for: one file
    // per kind directory, plus the protected `pinned/`.
    for (const [relative, body] of [
      ['pinned/architecture.md', 'Pinned fact.\n'],
      ['project/repo-workspaces.md', 'Workspace fact.\n'],
      ['user/role.md', 'Role fact.\n'],
    ]) {
      const file = path.join(legacy, relative);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(
        file,
        `---\nname: ${path.basename(relative, '.md')}\ndescription: t\ntype: project\n---\n\n${body}`,
        'utf-8',
      );
    }

    // The recursive scan indexes nested paths, so the import has to carry them
    // rather than flatten them — and it must not stop at "no top-level topic".
    const read = await readAutoMemoryIndexWithStats(projectRoot, owner);
    expect(read?.content).toContain('(pinned/architecture.md)');
    expect(read?.content).toContain('(project/repo-workspaces.md)');
    expect(read?.content).toContain('(user/role.md)');
    const current = getAutoMemoryRoot(projectRoot, owner);
    await expect(
      fs.readFile(path.join(current, 'pinned', 'architecture.md'), 'utf-8'),
    ).resolves.toContain('Pinned fact');
    // Source stays read-only.
    await expect(
      fs.readFile(path.join(legacy, 'pinned', 'architecture.md'), 'utf-8'),
    ).resolves.toContain('Pinned fact');
  });

  it('imports from the owner cwd the readers resolve, not the worktree path (R3-2)', async () => {
    const runtimeDir = useRuntimeDir();
    // A `--worktree` session: the launch checkout is the memory identity, the
    // worktree path is what getProjectRoot() reports.
    const launchCheckout = path.join(tempDir, 'launch');
    await fs.mkdir(launchCheckout, { recursive: true });
    const worktree = path.join(tempDir, 'worktree');
    await fs.mkdir(worktree, { recursive: true });
    const owner = { cwd: launchCheckout, memoryBaseDir: runtimeDir };
    const legacy = legacyRoot(runtimeDir, launchCheckout);
    await fs.mkdir(path.join(legacy, 'user'), { recursive: true });
    await fs.writeFile(
      path.join(legacy, 'user', 'launch.md'),
      '---\nname: launch\ndescription: t\ntype: user\n---\n\nLaunch fact.\n',
      'utf-8',
    );

    // The read gates on owner.cwd, so the import has to import INTO and FROM
    // that same identity; keying either end on the worktree path imports into a
    // root no reader consults and reports null here.
    await expect(readAutoMemoryIndex(worktree, owner)).resolves.toContain(
      '(user/launch.md)',
    );
    await expect(
      fs.readFile(
        path.join(getAutoMemoryRoot(worktree, owner), 'user', 'launch.md'),
        'utf-8',
      ),
    ).resolves.toContain('Launch fact');
  });

  it('keeps the topics of two sibling projects apart on import', async () => {
    const runtimeDir = useRuntimeDir();
    const coasterRoot = path.join(tempDir, 'cases', '过山车');
    const balloonRoot = path.join(tempDir, 'cases', '热气球');
    const coaster = { cwd: coasterRoot, memoryBaseDir: runtimeDir };
    const balloon = { cwd: balloonRoot, memoryBaseDir: runtimeDir };
    const legacy = legacyRoot(runtimeDir, coasterRoot);
    await seedTopic(legacy, 'coaster', 'Only the coaster.\n');
    await fs.writeFile(
      path.join(legacy, 'MEMORY.md'),
      '- [Coaster](coaster.md)\n',
      'utf-8',
    );

    // Premise: both CJK paths collapse to one pre-injective directory.
    expect(legacyRoot(runtimeDir, balloonRoot)).toBe(legacy);
    expect(getAutoMemoryRoot(balloonRoot, balloon)).not.toBe(
      getAutoMemoryRoot(coasterRoot, coaster),
    );
    // The shared directory records no owner, so the balloon imports the
    // coaster's topic into its own root; what must never happen is either
    // project being served the shared directory's raw index, or the source
    // being written or deleted.
    const balloonIndex = await readAutoMemoryIndex(balloonRoot, balloon);
    expect(balloonIndex).not.toBe('- [Coaster](coaster.md)\n');
    expect(balloonIndex).toContain('(coaster.md)');
    await expect(readAutoMemoryIndex(coasterRoot, coaster)).resolves.toContain(
      '(coaster.md)',
    );
    await expect(
      fs.readFile(path.join(legacy, 'coaster.md'), 'utf-8'),
    ).resolves.toContain('Only the coaster');
    await expect(
      fs.readFile(path.join(legacy, 'MEMORY.md'), 'utf-8'),
    ).resolves.toBe('- [Coaster](coaster.md)\n');
    expect(
      await fs
        .readdir(getAutoMemoryRoot(coasterRoot, coaster))
        .then((names) => names.sort()),
    ).toEqual(['MEMORY.md', 'coaster.md']);
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'does not record a partial legacy scan as the final import (R5-1)',
    async () => {
      const runtimeDir = useRuntimeDir();
      const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
      const legacy = legacyRoot(runtimeDir, projectRoot);
      const kindDir = path.join(legacy, 'user');
      await seedTopic(kindDir, 'role', 'Role fact.\n');
      const metadataFile = getAutoMemoryMetadataPath(projectRoot);

      await fs.chmod(kindDir, 0o000);
      try {
        await expect(
          readAutoMemoryIndex(projectRoot, owner),
        ).resolves.toBeNull();
      } finally {
        await fs.chmod(kindDir, 0o755);
      }
      const first = await fs.readFile(metadataFile, 'utf-8').catch(() => '{}');
      expect(JSON.parse(first).legacyMemoryImport).toBeUndefined();

      // Restoring permission must let the next read import what it could not
      // see; a recorded 'empty' would short-circuit that forever.
      await expect(readAutoMemoryIndex(projectRoot, owner)).resolves.toContain(
        '(user/role.md)',
      );
      await expect(fs.readFile(metadataFile, 'utf-8')).resolves.toContain(
        '"legacyMemoryImport": "imported"',
      );
    },
  );

  it.runIf(process.platform !== 'win32')(
    'does not create the memory root through a symlinked state directory (R5-8)',
    async () => {
      const runtimeDir = useRuntimeDir();
      const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
      await seedTopic(
        legacyRoot(runtimeDir, projectRoot),
        'old',
        'Old fact.\n',
      );
      const outside = path.join(tempDir, 'outside');
      await fs.mkdir(outside, { recursive: true });
      const stateDir = path.dirname(getAutoMemoryRoot(projectRoot, owner));
      await fs.mkdir(path.dirname(stateDir), { recursive: true });
      await fs.symlink(outside, stateDir, 'dir');

      await expect(readAutoMemoryIndex(projectRoot, owner)).resolves.toBeNull();
      // Creating the root before the commit would follow the link and leave
      // `memory/` in the untrusted tree on every read.
      await expect(fs.readdir(outside)).resolves.toEqual([]);
    },
  );

  it('imports from the owner memory base, not the process base (R5-12)', async () => {
    const processBase = useRuntimeDir('process-base');
    const ownerBase = path.join(tempDir, 'owner-base');
    const owner = { cwd: projectRoot, memoryBaseDir: ownerBase };
    await seedTopic(
      legacyRoot(ownerBase, projectRoot),
      'owner-topic',
      'Owner fact.\n',
    );
    await seedTopic(
      legacyRoot(processBase, projectRoot),
      'process-topic',
      'Process fact.\n',
    );

    const index = await readAutoMemoryIndex(projectRoot, owner);
    expect(index).toContain('(owner-topic.md)');
    expect(index).not.toContain('process-topic');
    // The process base is not this workspace's source; nothing was written
    // under it.
    await expect(
      fs.access(getAutoMemoryRoot(projectRoot)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not import when local memory mode is enabled (R5-12)', async () => {
    const runtimeDir = useRuntimeDir();
    const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
    await seedTopic(legacyRoot(runtimeDir, projectRoot), 'old', 'Old fact.\n');
    vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '1');

    await expect(readAutoMemoryIndex(projectRoot, owner)).resolves.toBeNull();
    await expect(
      fs.access(path.join(projectRoot, '.qwen', 'memory')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps imported topic timestamps so index order is preserved (R5-11)', async () => {
    const runtimeDir = useRuntimeDir();
    const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
    const legacy = legacyRoot(runtimeDir, projectRoot);
    await seedTopic(legacy, 'old', 'Old fact.\n');
    const current = getAutoMemoryRoot(projectRoot, owner);
    await seedTopic(current, 'newer', 'Newer fact.\n');
    const oldTime = new Date('2020-01-01T00:00:00Z');
    const newerTime = new Date('2025-01-01T00:00:00Z');
    await fs.utimes(path.join(legacy, 'old.md'), oldTime, oldTime);
    await fs.utimes(path.join(current, 'newer.md'), newerTime, newerTime);

    const index = await readAutoMemoryIndex(projectRoot, owner);
    expect(index).toContain('(old.md)');
    expect(index).toContain('(newer.md)');
    expect(index!.indexOf('(newer.md)')).toBeLessThan(
      index!.indexOf('(old.md)'),
    );
    // `copyFile` would stamp the destination with "now" and outrank `newer.md`.
    const imported = await fs.stat(path.join(current, 'old.md'));
    expect(Math.floor(imported.mtimeMs / 1000)).toBe(
      Math.floor(oldTime.getTime() / 1000),
    );
  });

  it('bounds the one-time import by the index file cap (R5-10)', async () => {
    const runtimeDir = useRuntimeDir();
    const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
    const legacy = legacyRoot(runtimeDir, projectRoot);
    for (let i = 0; i < MAX_SCANNED_MEMORY_FILES + 2; i += 1) {
      await seedTopic(legacy, `topic-${String(i).padStart(3, '0')}`);
    }
    // An oversized topic beyond the byte bound is skipped, not copied.
    const huge = path.join(legacy, 'huge.md');
    await fs.writeFile(huge, '', 'utf-8');
    await fs.truncate(huge, 17 * 1024 * 1024);
    const future = new Date(Date.now() + 60_000);
    await fs.utimes(huge, future, future);

    await readAutoMemoryIndex(projectRoot, owner);

    const current = getAutoMemoryRoot(projectRoot, owner);
    const names = (await fs.readdir(current)).filter(
      (name) => name.endsWith('.md') && name !== 'MEMORY.md',
    );
    expect(names).not.toContain('huge.md');
    expect(names.length).toBeLessThanOrEqual(MAX_SCANNED_MEMORY_FILES);
    expect(names.length).toBeGreaterThan(0);
  });

  it('names the un-imported topics and withholds the removal advice when the bound skips some', async () => {
    const runtimeDir = useRuntimeDir();
    const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
    const legacy = legacyRoot(runtimeDir, projectRoot);
    for (let i = 0; i < MAX_SCANNED_MEMORY_FILES + 1; i += 1) {
      await seedTopic(legacy, `topic-${String(i).padStart(3, '0')}`);
    }

    const slot = createLegacyProjectMemoryNoticeSlot();
    await readAutoMemoryIndexWithStats(projectRoot, owner, slot);

    // The skipped topic exists only under `legacy`, so the notice must not
    // invite the user to delete that directory.
    expect(slot.current?.kind).toBe('imported');
    expect(slot.current?.message).toContain(
      '1 topic file(s) were beyond the import bound and were not copied.',
    );
    expect(slot.current?.message).not.toContain(
      'once rollback is no longer needed',
    );
    expect(slot.current?.message).toContain(
      `/memory migrate-worktree ${legacy}`,
    );
  });

  it('does not serve a legacy index whose topics are gone', async () => {
    const runtimeDir = useRuntimeDir();
    const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
    const legacyIndex = path.join(
      legacyRoot(runtimeDir, projectRoot),
      'MEMORY.md',
    );
    await fs.mkdir(path.dirname(legacyIndex), { recursive: true });
    await fs.writeFile(
      legacyIndex,
      '# Legacy\n\n- [Gone](gone.md) — deleted topic\n',
      'utf-8',
    );

    // A stale scaffold would still report an index for memories that no longer
    // have a topic file to point at; so would a raw read of its MEMORY.md.
    await expect(readAutoMemoryIndex(projectRoot, owner)).resolves.toBeNull();
  });

  it('rebuilds the current index from the imported topics alone', async () => {
    const runtimeDir = useRuntimeDir();
    const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
    const legacy = legacyRoot(runtimeDir, projectRoot);
    await seedTopic(legacy, 'old', 'Old fact.\n');
    // A legacy index listing a topic that is not on disk: importing the index
    // would carry a pointer to nothing.
    await fs.writeFile(path.join(legacy, 'MEMORY.md'), '- [Gone](gone.md)\n');

    const read = await readAutoMemoryIndexWithStats(projectRoot, owner);

    expect(read?.content).toContain('(old.md)');
    expect(read?.content).not.toContain('(gone.md)');
    await expect(store.readAutoMemoryIndex(projectRoot, owner)).resolves.toBe(
      read?.content,
    );
  });

  it('keeps a deleted last topic deleted instead of resurrecting it', async () => {
    const runtimeDir = useRuntimeDir();
    const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
    const legacy = legacyRoot(runtimeDir, projectRoot);
    await seedTopic(legacy, 'old', 'Old fact.\n');
    // Settle the import first, then delete the imported topic: the recorded
    // import is what keeps a now-empty root empty.
    await expect(readAutoMemoryIndex(projectRoot, owner)).resolves.toContain(
      '(old.md)',
    );
    await fs.rm(path.join(getAutoMemoryRoot(projectRoot, owner), 'old.md'));
    await fs.writeFile(
      getAutoMemoryIndexPath(projectRoot, owner),
      createDefaultAutoMemoryIndex(),
      'utf-8',
    );

    await expect(readAutoMemoryIndex(projectRoot, owner)).resolves.toBe('');
  });

  it('keeps a whitespace-only current index that was written to', async () => {
    const runtimeDir = useRuntimeDir();
    const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
    const legacy = legacyRoot(runtimeDir, projectRoot);
    await seedTopic(legacy, 'old', 'Old fact.\n');
    await ensureAutoMemoryScaffold(projectRoot, new Date(), owner);
    // The first read settles the import decision; the blank index written
    // afterwards is the user's clearing, not a never-migrated project.
    await expect(readAutoMemoryIndex(projectRoot, owner)).resolves.toContain(
      '(old.md)',
    );
    await fs.writeFile(
      getAutoMemoryIndexPath(projectRoot, owner),
      '\n',
      'utf-8',
    );

    // The cursor records that this root was written, so a blank index is the
    // user's clearing, not a project that never migrated.
    await expect(store.readAutoMemoryIndex(projectRoot, owner)).resolves.toBe(
      '\n',
    );
  });

  it.runIf(process.platform !== 'win32')(
    'finds the legacy memories when the memory base is reached through a symlink',
    async () => {
      const runtimeDir = useRuntimeDir();
      const owner = {
        cwd: projectRoot,
        memoryBaseDir: path.join(tempDir, 'runtime-link'),
      };
      await fs.symlink(runtimeDir, owner.memoryBaseDir, 'dir');
      const legacy = legacyRoot(runtimeDir, projectRoot);
      await seedTopic(legacy, 'old', 'Old fact.\n');
      await fs.writeFile(path.join(legacy, 'MEMORY.md'), '- [Old](old.md)\n');

      // An anchor resolved through the symlink throws out of the import, which
      // every caller reads as "no memory at all".
      await expect(
        store.readAutoMemoryIndex(projectRoot, owner),
      ).resolves.toContain('(old.md)');
    },
  );

  it.runIf(process.platform !== 'win32')(
    'does not fall back past a dangling current index symlink',
    async () => {
      const runtimeDir = useRuntimeDir();
      const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
      await seedTopic(legacyRoot(runtimeDir, projectRoot), 'old');
      await fs.mkdir(getAutoMemoryRoot(projectRoot, owner), {
        recursive: true,
      });
      await fs.symlink(
        path.join(tempDir, 'missing.md'),
        getAutoMemoryIndexPath(projectRoot, owner),
      );

      // A fallback into the legacy index would resolve instead of throwing.
      await expect(readAutoMemoryIndex(projectRoot, owner)).rejects.toThrow();
    },
  );

  it('prefers a populated current index over the legacy root', async () => {
    const runtimeDir = useRuntimeDir();
    const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
    const legacyIndex = path.join(
      legacyRoot(runtimeDir, projectRoot),
      'MEMORY.md',
    );
    await fs.mkdir(path.dirname(legacyIndex), { recursive: true });
    await fs.writeFile(legacyIndex, '# Legacy\n', 'utf-8');
    await ensureAutoMemoryScaffold(projectRoot, new Date(), owner);
    await fs.writeFile(
      getAutoMemoryIndexPath(projectRoot, owner),
      '# Current\n',
      'utf-8',
    );

    await expect(readAutoMemoryIndex(projectRoot, owner)).resolves.toBe(
      '# Current\n',
    );
  });

  it('reads the managed auto-memory index after scaffold creation', async () => {
    await ensureAutoMemoryScaffold(projectRoot);
    await expect(readAutoMemoryIndex(projectRoot)).resolves.toBe('');
  });

  it('returns content and stats for an existing auto-memory index', async () => {
    await ensureAutoMemoryScaffold(projectRoot);
    const indexContent = '# Existing Index\n\n- keep me\n';
    await writeIndex(indexContent);

    const result = await readAutoMemoryIndexWithStats(projectRoot);

    expect(result?.content).toBe(indexContent);
    expect(result?.stats.size).toBe(Buffer.byteLength(indexContent));
    expect(result?.stats.mtimeMs).toBeGreaterThan(0);
  });

  it('returns null when reading auto-memory index with stats before creation', async () => {
    await expect(readAutoMemoryIndexWithStats(projectRoot)).resolves.toBeNull();
  });

  it('emits an import notice with paths and avoids false-positive divergence on untouched or deleted topics', async () => {
    const runtimeDir = useRuntimeDir();
    const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
    const legacy = legacyRoot(runtimeDir, projectRoot);
    const current = getAutoMemoryRoot(projectRoot, owner);
    await seedTopic(path.join(legacy, 'project'), 'deploy', 'Deploy steps.\n');
    // Future-skewed mtime must still be captured in the import watermark.
    const future = new Date(Date.now() + 60_000);
    await fs.utimes(path.join(legacy, 'project', 'deploy.md'), future, future);

    const slot = createLegacyProjectMemoryNoticeSlot();
    await readAutoMemoryIndexWithStats(projectRoot, owner, slot);

    expect(slot.current?.kind).toBe('imported');
    expect(slot.current?.message).toContain(legacy);
    expect(slot.current?.message).toContain(current);
    expect(slot.current?.message).toContain(
      `/memory migrate-worktree ${legacy}`,
    );
    // Nothing was skipped, so the legacy directory really is only a backup.
    expect(slot.current?.message).toContain(
      'once rollback is no longer needed',
    );
    const metadata = JSON.parse(
      await fs.readFile(getAutoMemoryMetadataPath(projectRoot), 'utf-8'),
    );
    expect(metadata.legacyMemoryImport).toBe('imported');
    expect(typeof metadata.legacyMemoryImportedAt).toBe('string');

    // Deleting an imported topic in current must not flag the untouched legacy copy as diverged.
    await fs.unlink(path.join(current, 'project', 'deploy.md'));
    await expect(
      detectLegacyProjectMemoryDivergence(projectRoot, owner),
    ).resolves.toBeNull();
    // Same-session re-read preserves the one-time 'imported' notice.
    await readAutoMemoryIndexWithStats(projectRoot, owner, slot);
    expect(slot.current?.kind).toBe('imported');
  });

  it('detects post-import rollback writes to legacy memory and clears after acknowledgement', async () => {
    const runtimeDir = useRuntimeDir();
    const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
    const legacy = legacyRoot(runtimeDir, projectRoot);
    await seedTopic(path.join(legacy, 'user'), 'prefs', 'Original prefs.\n');

    await readAutoMemoryIndexWithStats(projectRoot, owner);
    expect(
      await detectLegacyProjectMemoryDivergence(projectRoot, owner),
    ).toBeNull();

    // Simulate a rolled-back 0.28.7 client writing a new topic into legacy.
    const rollbackFile = path.join(legacy, 'project', 'rollback_note.md');
    await seedTopic(
      path.join(legacy, 'project'),
      'rollback_note',
      'Rollback note.\n',
    );
    const later = new Date(Date.now() + 5_000);
    await fs.utimes(rollbackFile, later, later);

    const slot = createLegacyProjectMemoryNoticeSlot();
    await readAutoMemoryIndexWithStats(projectRoot, owner, slot);
    expect(slot.current?.kind).toBe('diverged');
    expect(slot.current?.message).toContain('1 topic file(s)');
    expect(slot.current?.message).toContain(legacy);

    // Reconciling advances the watermark and clears the divergence notice.
    await acknowledgeLegacyProjectMemoryReconciled(
      projectRoot,
      owner,
      later.getTime(),
    );
    await readAutoMemoryIndexWithStats(projectRoot, owner, slot);
    expect(slot.current).toBeUndefined();
  });

  it('detects divergence after an empty legacy directory later receives rollback writes', async () => {
    const runtimeDir = useRuntimeDir();
    const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
    const legacy = legacyRoot(runtimeDir, projectRoot);
    await fs.mkdir(legacy, { recursive: true });
    await fs.writeFile(path.join(legacy, 'MEMORY.md'), '# Empty\n', 'utf-8');

    const firstSlot = createLegacyProjectMemoryNoticeSlot();
    await expect(
      readAutoMemoryIndexWithStats(projectRoot, owner, firstSlot),
    ).resolves.toBeNull();
    expect(firstSlot.current).toBeUndefined();

    // Rollback writes a topic to legacy while current root still has no index.
    const rollbackFile = path.join(legacy, 'project', 'after_empty.md');
    await seedTopic(
      path.join(legacy, 'project'),
      'after_empty',
      'Written after empty import.\n',
    );
    const later = new Date(Date.now() + 5_000);
    await fs.utimes(rollbackFile, later, later);

    const secondSlot = createLegacyProjectMemoryNoticeSlot();
    await expect(
      readAutoMemoryIndexWithStats(projectRoot, owner, secondSlot),
    ).resolves.toBeNull();
    expect(secondSlot.current?.kind).toBe('diverged');
    expect(secondSlot.current?.message).toContain('1 topic file(s)');
  });

  it('detects divergence against pre-fix 0.29.8 metadata lacking legacyMemoryImportedAt', async () => {
    const runtimeDir = useRuntimeDir();
    const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
    const legacy = legacyRoot(runtimeDir, projectRoot);
    const current = getAutoMemoryRoot(projectRoot, owner);
    await seedTopic(path.join(legacy, 'user'), 'prefs', 'Legacy prefs.\n');
    await readAutoMemoryIndexWithStats(projectRoot, owner);

    // Rewrite meta.json to the pre-fix 0.29.8 shape (no legacyMemoryImportedAt).
    const metaPath = getAutoMemoryMetadataPath(projectRoot);
    const meta = JSON.parse(await fs.readFile(metaPath, 'utf-8'));
    delete meta.legacyMemoryImportedAt;
    meta.createdAt = new Date(Date.now() - 10_000).toISOString();
    await fs.writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf-8');

    // Untouched legacy file with preserved mtime must not false-positive.
    await expect(
      detectLegacyProjectMemoryDivergence(projectRoot, owner),
    ).resolves.toBeNull();

    // Modifying legacy prefs.md past current's mtime triggers fallback detection.
    const later = new Date(Date.now() + 5_000);
    await fs.utimes(path.join(legacy, 'user', 'prefs.md'), later, later);
    const editedNotice = await detectLegacyProjectMemoryDivergence(
      projectRoot,
      owner,
    );
    expect(editedNotice?.kind).toBe('diverged');
    expect(editedNotice?.currentRoot).toBe(current);
  });

  it('surfaces EEXIST collisions during late import and deduplicates concurrent imports', async () => {
    const runtimeDir = useRuntimeDir();
    const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
    const legacy = legacyRoot(runtimeDir, projectRoot);
    const current = getAutoMemoryRoot(projectRoot, owner);

    // Current root already has a file before legacy appears (no legacyMemoryImport yet).
    await seedTopic(path.join(current, 'project'), 'shared', 'Current copy.\n');
    await seedTopic(path.join(legacy, 'project'), 'shared', 'Legacy copy.\n');

    const notices: LegacyProjectMemoryNotice[] = [];
    const [firstRead, secondRead] = await Promise.all([
      readAutoMemoryIndexWithStats(projectRoot, owner, {
        onLegacyNotice: (n) => {
          if (n) notices.push(n);
        },
      }),
      readAutoMemoryIndexWithStats(projectRoot, owner, {
        onLegacyNotice: (n) => {
          if (n) notices.push(n);
        },
      }),
    ]);

    expect(firstRead?.content).toContain('(project/shared.md)');
    expect(secondRead?.content).toContain('(project/shared.md)');
    const importNotices = notices.filter((n) => n.kind === 'imported');
    expect(importNotices).toHaveLength(1);
    expect(importNotices[0]!.message).toContain('already existed');
    expect(
      await fs.readFile(path.join(current, 'project', 'shared.md'), 'utf-8'),
    ).toContain('Current copy');
  });

  it('serves the index a peer imported after this read resolved an absent root', async () => {
    const runtimeDir = useRuntimeDir();
    const owner = { cwd: projectRoot, memoryBaseDir: runtimeDir };
    const current = getAutoMemoryRoot(projectRoot, owner);
    // A peer already settled the one-time import: its topic, index and the
    // `meta.json` record are on disk.
    await seedTopic(path.join(current, 'project'), 'deploy', 'Deploy steps.\n');
    await fs.writeFile(
      getAutoMemoryIndexPath(projectRoot, owner),
      '- [Deploy](project/deploy.md) — deploy steps\n',
      'utf-8',
    );
    const metadata = createDefaultAutoMemoryMetadata();
    metadata.legacyMemoryImport = 'imported';
    metadata.legacyMemoryImportedAt = new Date().toISOString();
    await fs.writeFile(
      getAutoMemoryMetadataPath(projectRoot),
      `${JSON.stringify(metadata, null, 2)}\n`,
      'utf-8',
    );

    // This reader resolved the root before the peer's import landed, so its own
    // read found no index. The recorded import must not serve that stale
    // result: the index exists by the time the decision is made.
    const resolveTrustedRoot = vi
      .spyOn(trustedMemoryFilesystem, 'resolveTrustedMemoryRoot')
      .mockResolvedValueOnce(undefined);
    try {
      const read = await readAutoMemoryIndexWithStats(projectRoot, owner);
      expect(read?.content).toContain('deploy.md');
    } finally {
      resolveTrustedRoot.mockRestore();
    }
  });
});
