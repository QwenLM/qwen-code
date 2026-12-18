import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';
import { expect } from 'vitest';
import {
  createWorktreeSessionMarkerExclusive,
  GitWorktreeService,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  writeWorktreeSession,
  type WorktreeSession,
  readWorktreeSessionStrict,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import {
  readWorktreeSnapshotMeta,
  WORKTREE_SNAPSHOT_SCHEMA_VERSION,
} from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import type { AcpSessionBridge } from '../serve/acp-session-bridge.js';
import type { SessionArchiveState } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  createWorkspaceGenerationGuard,
  type WorkspaceRuntime,
} from '../serve/workspace-registry.js';

export interface RetentionTestRuntime {
  runtime: WorkspaceRuntime;
  repo: string;
  head: string;
  service: SessionService;
  git: GitWorktreeService;
  home: string;
}

export async function expectRetainedSnapshot(
  target: RetentionTestRuntime,
  session: Awaited<ReturnType<typeof makeRetainedSession>>,
): Promise<void> {
  expect(fs.existsSync(session.worktreePath)).toBe(false);
  const read = await readWorktreeSessionStrict(session.sidecarPath);
  expect(read.state).toBe('valid');
  if (read.state !== 'valid') return;
  const key = read.session.worktreeRemoved?.archiveKey;
  expect(key).toBeDefined();
  expect(key).not.toContain('/');
  const archive = path.join(path.dirname(session.sidecarPath), key!);
  const header = await readWorktreeSnapshotMeta(
    archive.replace(/\.tar\.gz$/, '.json'),
  );
  await expect(fs.promises.lstat(archive)).resolves.toBeDefined();
  expect(header.version).toBe(WORKTREE_SNAPSHOT_SCHEMA_VERSION);
  expect(header.sessionId).toBe(session.id);
  expect(header.slug).toBe(session.sidecar.slug);
  expect(header.headCommit).toBe(target.head);
  expect(fs.existsSync(session.transcriptPath)).toBe(true);
}

function git(cwd: string, home: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'],
      HOME: home,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
  }).trim();
}

interface CachedRetentionRepoTemplate {
  repoDir: string;
}

interface RetentionTemplateStore {
  rootDir: string;
  byName: Map<string, CachedRetentionRepoTemplate>;
}

const RETENTION_TEMPLATE_STORE_KEY = Symbol.for(
  'qwen.cli.testUtils.retentionRepoTemplates',
);
const MAX_CACHED_RETENTION_TEMPLATES = 16;

function getRetentionTemplateStore(): RetentionTemplateStore {
  const globalStore = globalThis as Record<PropertyKey, unknown>;
  let store = globalStore[RETENTION_TEMPLATE_STORE_KEY] as
    | RetentionTemplateStore
    | undefined;
  if (!store || !fs.existsSync(store.rootDir)) {
    const rootDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-retention-repo-tpl-'),
    );
    store = { rootDir, byName: new Map() };
    globalStore[RETENTION_TEMPLATE_STORE_KEY] = store;
    process.once('exit', () => {
      try {
        fs.rmSync(rootDir, { recursive: true, force: true });
      } catch {
        // Best-effort worker-exit cleanup.
      }
    });
  }
  return store;
}

function initRetentionRepo(
  repoDir: string,
  homeDir: string,
  name: string,
): string {
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  git(repoDir, homeDir, 'init', '-q');
  git(repoDir, homeDir, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(repoDir, homeDir, 'config', 'user.name', 'Retention Test');
  git(repoDir, homeDir, 'config', 'user.email', 'retention@example.invalid');
  git(repoDir, homeDir, 'config', 'commit.gpgsign', 'false');
  git(repoDir, homeDir, 'config', 'core.fileMode', 'true');
  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), `base-${name}\n`);
  fs.writeFileSync(
    path.join(repoDir, 'delete-me.txt'),
    'removed-in-snapshot\n',
  );
  git(repoDir, homeDir, 'add', '.');
  git(repoDir, homeDir, 'commit', '-qm', 'initial', '--no-verify');
  return git(repoDir, homeDir, 'rev-parse', 'HEAD');
}

function getOrCreateRetentionTemplate(
  name: string,
): CachedRetentionRepoTemplate | undefined {
  const store = getRetentionTemplateStore();
  const cached = store.byName.get(name);
  if (cached && fs.existsSync(cached.repoDir)) {
    return cached;
  }
  if (store.byName.size >= MAX_CACHED_RETENTION_TEMPLATES) {
    return undefined;
  }
  const safeKey = `${store.byName.size}-${name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
  const repoDir = path.join(store.rootDir, `repo-${safeKey}`);
  const homeDir = path.join(store.rootDir, `home-${safeKey}`);
  initRetentionRepo(repoDir, homeDir, name);
  const entry = { repoDir };
  store.byName.set(name, entry);
  return entry;
}

export function makeRetentionRepo(
  root: string,
  name: string,
): RetentionTestRuntime {
  const repo = path.join(root, `repo-${name}`);
  const home = path.join(root, `home-${name}`);
  const runtimeBaseDir = path.join(root, `storage-${name}`);
  fs.mkdirSync(home, { recursive: true });
  const template = getOrCreateRetentionTemplate(name);
  let head: string;
  if (template) {
    fs.cpSync(template.repoDir, repo, {
      recursive: true,
      preserveTimestamps: true,
    });
    head = git(repo, home, 'rev-parse', 'HEAD');
  } else {
    head = initRetentionRepo(repo, home, name);
  }
  const runtimeBase = runtimeBaseDir;
  const runtime = {
    workspaceId: name,
    workspaceCwd: repo,
    primary: name === 'primary',
    trusted: true,
    removable: true,
    sessionRuntimeBaseDir: runtimeBase,
    generationGuard: createWorkspaceGenerationGuard(),
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: {
        PATH: process.env['PATH'],
        HOME: home,
        QWEN_HOME: path.join(home, '.qwen'),
        QWEN_RUNTIME_DIR: runtimeBase,
        LC_ALL: 'C.UTF-8',
      },
    },
    bridge: {
      getSessionSummary: () => {
        const error = new Error('Offline retained session');
        Object.assign(error, {
          name: 'SessionNotFoundError',
          code: 'session_not_found',
        });
        throw error;
      },
    } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;
  return {
    runtime,
    repo,
    head,
    service: new SessionService(repo, { runtimeBaseDir }),
    git: new GitWorktreeService(repo),
    home,
  };
}

export async function makeRetainedSession(
  target: RetentionTestRuntime,
  options: {
    slug: string;
    sessionId?: string;
    dirty?: boolean;
    branch?: string;
    activity?: string;
    archiveState?: SessionArchiveState;
  },
): Promise<{
  id: string;
  worktreePath: string;
  sidecarPath: string;
  transcriptPath: string;
  sidecar: WorktreeSession;
}> {
  const { repo, head, home, git: serviceRoot, service } = target;
  const slug = options.slug;
  const created = await serviceRoot.createUserWorktree(slug, head, {
    detached: true,
  });
  if (!created.success || !created.worktree) {
    throw new Error(created.error ?? `Could not create fixture ${slug}`);
  }
  const worktreePath = created.worktree.path;
  const sessionId = options.sessionId ?? randomUUID();
  const archiveState = options.archiveState ?? 'active';
  const branch = options.branch ?? '';
  if (branch) git(worktreePath, home, 'checkout', '-b', branch);
  if (options.dirty) {
    const tracked = path.join(worktreePath, 'tracked.txt');
    fs.writeFileSync(tracked, `dirty-${slug}\n`);
    fs.chmodSync(tracked, 0o755);
    fs.writeFileSync(
      path.join(worktreePath, 'untracked.bin'),
      Buffer.from([0, 1, 2, 255]),
    );
    fs.rmSync(path.join(worktreePath, 'delete-me.txt'));
  }
  await createWorktreeSessionMarkerExclusive(worktreePath, sessionId);
  const sidecar: WorktreeSession = {
    slug,
    worktreePath,
    worktreeBranch: branch,
    originalCwd: repo,
    workspaceCwd: repo,
    originalBranch: 'main',
    originalHeadCommit: head,
    worktreeBase: head,
  };
  const sidecarPath = service.getWorktreeSessionPathForArchiveState(
    sessionId,
    archiveState,
  );
  await writeWorktreeSession(sidecarPath, sidecar);
  const transcriptPath = path.join(
    path.dirname(sidecarPath),
    `${sessionId}.jsonl`,
  );
  const activity = options.activity ?? new Date().toISOString();
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.writeFileSync(
    transcriptPath,
    JSON.stringify({
      version: 1,
      sessionId,
      cwd: worktreePath,
      type: 'user',
      role: 'user',
      timestamp: activity,
      content: `fixture prompt for ${slug}`,
    }) + '\n',
  );
  if (archiveState === 'active') {
    await service.setLastUserPromptAt(sessionId, activity);
  }
  fs.utimesSync(transcriptPath, new Date(activity), new Date(activity));
  fs.utimesSync(sidecarPath, new Date(activity), new Date(activity));
  return { id: sessionId, worktreePath, sidecarPath, transcriptPath, sidecar };
}

export function configureRetention(
  target: RetentionTestRuntime,
  value: unknown,
): void {
  const dir = path.join(target.repo, '.qwen');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'settings.json'),
    value === 'raw'
      ? '{not-json'
      : JSON.stringify({ $version: 4, worktree: { maxRetained: value } }),
  );
}
