/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yargs from 'yargs';
import { startupWorkspaceCwds } from './daemon-discovery.js';
import { serveCommand } from './support/commands/serve.js';
import { WorkspaceRegistrationStore } from './workspace-registration-store.js';
import type { WorkspaceEntry } from './workspace-registry.js';

const capturedRestarter = vi.hoisted(() => ({
  fn: undefined as ((launcher: string) => Promise<void>) | undefined,
  options: undefined as Record<string, unknown> | undefined,
}));

vi.mock('./daemon-update-restart.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./daemon-update-restart.js')>();
  return {
    ...actual,
    createDaemonUpdateRestarter: vi.fn((options) => {
      capturedRestarter.options = options as Record<string, unknown>;
      const restarter = actual.createDaemonUpdateRestarter(options);
      capturedRestarter.fn = restarter;
      return restarter;
    }),
  };
});

import { createDaemonUpdateRestarter } from './daemon-update-restart.js';
import {
  runQwenServe,
  validateAndCanonicalizeWorkspaceInput,
  type RunHandle,
} from './run-qwen-serve.js';
import { createRestartWorkspaceValidator } from './serve-option-validation.js';
// Preload modules dynamically imported by runQwenServe so Vitest transforms
// them during collection instead of inside the first test body.
import './server.js';
import './core-runtime.js';
import '@qwen-code/settings/config/settings.js';

const execve = vi.fn<NonNullable<typeof process.execve>>();

function stubProcessExecve(): PropertyDescriptor | undefined {
  const original = Object.getOwnPropertyDescriptor(process, 'execve');
  Object.defineProperty(process, 'execve', {
    value: execve,
    configurable: true,
    writable: true,
  });
  return original;
}

function restoreProcessExecve(original: PropertyDescriptor | undefined): void {
  if (original) {
    Object.defineProperty(process, 'execve', original);
  } else {
    Reflect.deleteProperty(process, 'execve');
  }
}

function makeEntry(
  overrides: Partial<WorkspaceEntry> & { workspaceCwd: string },
): WorkspaceEntry {
  return {
    workspaceId: `ws-${path.basename(overrides.workspaceCwd)}`,
    primary: false,
    removable: true,
    startup: true,
    internal: false,
    registrationIds: [],
    lastGenerationId: 1,
    state: 'active',
    configuredRevision: 'rev-1',
    appliedRevision: 'rev-1',
    ...overrides,
  };
}

function extractWorkspaceArgs(argv: readonly string[]): string[] {
  const values: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--workspace' && i + 1 < argv.length) {
      values.push(argv[++i]!);
    } else if (arg.startsWith('--workspace=')) {
      values.push(arg.slice('--workspace='.length));
    }
  }
  return values;
}

function parseServeArgv(argv: readonly string[]): unknown {
  let captured: unknown;
  yargs([])
    .exitProcess(false)
    .fail(false)
    .locale('en')
    .strict()
    .command({
      ...serveCommand,
      handler: (parsed) => {
        captured = parsed;
      },
    })
    .parseSync([...argv]);
  return captured;
}

describe('startupWorkspaceCwds', () => {
  it('returns primary first followed by active/draining startup secondaries only', () => {
    const entries: WorkspaceEntry[] = [
      makeEntry({ workspaceCwd: '/ws/sec-a', startup: true }),
      makeEntry({
        workspaceCwd: '/ws/primary',
        primary: true,
        removable: false,
        startup: true,
      }),
      makeEntry({ workspaceCwd: '/ws/dynamic', startup: false }),
      makeEntry({ workspaceCwd: '/ws/dynamic-undef', startup: undefined }),
      makeEntry({
        workspaceCwd: '/ws/conversations',
        internal: true,
        startup: true,
      }),
      makeEntry({
        workspaceCwd: '/ws/removed',
        startup: true,
        state: 'removed',
      }),
      makeEntry({
        workspaceCwd: '/ws/draining',
        startup: true,
        state: 'draining',
      }),
      makeEntry({
        workspaceCwd: '/ws/blocked',
        startup: true,
        state: 'blocked',
      }),
    ];

    expect(startupWorkspaceCwds({ listEntries: () => entries })).toEqual([
      '/ws/primary',
      '/ws/sec-a',
      '/ws/draining',
      '/ws/blocked',
    ]);
  });

  it('includes a primary entry even when startup is omitted', () => {
    const entries: WorkspaceEntry[] = [
      makeEntry({
        workspaceCwd: '/ws/primary',
        primary: true,
        removable: false,
        startup: undefined,
      }),
    ];
    expect(startupWorkspaceCwds({ listEntries: () => entries })).toEqual([
      '/ws/primary',
    ]);
  });
});

describe('createRestartWorkspaceValidator', () => {
  it.skipIf(process.platform === 'win32')(
    'rejects workspaces that resolve into the reserved Conversations root',
    async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-ws-validator-'));
      const conversationsRoot = path.join(dir, 'conversations');
      const nested = path.join(conversationsRoot, 'nested');
      const workspace = path.join(dir, 'workspace');
      const alias = path.join(dir, 'alias');
      await mkdir(nested, { recursive: true });
      await mkdir(workspace);
      await symlink(conversationsRoot, alias);
      try {
        const validate = createRestartWorkspaceValidator(
          validateAndCanonicalizeWorkspaceInput,
          conversationsRoot,
        );
        expect(validate(workspace)).toBe(fs.realpathSync.native(workspace));
        expect(() => validate(conversationsRoot)).toThrow(
          'is reserved for Conversations',
        );
        expect(() => validate(nested)).toThrow('is reserved for Conversations');
        expect(() => validate(alias)).toThrow('is reserved for Conversations');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

describe('createDaemonUpdateRestarter workspace synchronization and preflight', () => {
  let tmpDir: string;
  let launcher: string;
  let originalExecve: PropertyDescriptor | undefined;

  beforeEach(async () => {
    execve.mockReset();
    execve.mockReturnValue(undefined as never);
    originalExecve = stubProcessExecve();
    vi.spyOn(os, 'platform').mockReturnValue('darwin');
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'qwen-update-ws-'));
    launcher = path.join(tmpDir, 'cli-entry.js');
    await writeFile(launcher, '');
  });

  afterEach(async () => {
    restoreProcessExecve(originalExecve);
    vi.restoreAllMocks();
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('uses live startup workspaces at restart time so removed secondaries are neither resurrected nor fatal when deleted', async () => {
    const primary = path.join(tmpDir, 'primary');
    const removedStillOnDisk = path.join(tmpDir, 'removed-still-on-disk');
    const removedAndDeleted = path.join(tmpDir, 'removed-and-deleted');
    const kept = path.join(tmpDir, 'kept');
    await mkdir(primary);
    await mkdir(removedStillOnDisk);
    await mkdir(removedAndDeleted);
    await mkdir(kept);

    let liveStartup = [primary, removedStillOnDisk, removedAndDeleted, kept];
    const warnings: string[] = [];
    const close = vi.fn(async () => {});

    const restart = createDaemonUpdateRestarter({
      argv: [
        'serve',
        '--hostname',
        '0.0.0.0',
        '--workspace',
        primary,
        `--workspace=${removedStillOnDisk}`,
        '--workspace',
        removedAndDeleted,
        kept,
        '--require-auth',
        '--port',
        '4170',
      ],
      env: {},
      getPort: () => 4170,
      getStartupWorkspaces: () => liveStartup,
      validateWorkspace: validateAndCanonicalizeWorkspaceInput,
      logWarning: (msg) => warnings.push(msg),
      close,
    });

    // Simulate runtime removal of two startup secondaries and disk deletion of one.
    liveStartup = [primary, kept];
    await rm(removedAndDeleted, { recursive: true, force: true });
    expect(fs.existsSync(removedAndDeleted)).toBe(false);
    expect(fs.existsSync(removedStillOnDisk)).toBe(true);

    await restart!(launcher);

    expect(close).toHaveBeenCalledTimes(1);
    expect(execve).toHaveBeenCalledTimes(1);
    expect(warnings).toEqual([]);
    const [, execArgs] = execve.mock.calls[0] as [string, string[]];
    const canonicalPrimary = fs.realpathSync.native(primary);
    const canonicalKept = fs.realpathSync.native(kept);
    expect(extractWorkspaceArgs(execArgs)).toEqual([
      canonicalPrimary,
      canonicalKept,
    ]);
    // Greedy `--workspace removedAndDeleted kept` left no stray positional tokens.
    expect(execArgs).toEqual([
      process.execPath,
      ...process.execArgv,
      launcher,
      'serve',
      '--hostname',
      '0.0.0.0',
      '--require-auth',
      '--workspace',
      canonicalPrimary,
      '--workspace',
      canonicalKept,
      '--port',
      '4170',
    ]);
  });

  it('drops secondary workspaces that were deleted, turned into files, or lost their parent dir with a warning', async () => {
    const primary = path.join(tmpDir, 'primary');
    const deletedSec = path.join(tmpDir, 'deleted-sec');
    const fileSec = path.join(tmpDir, 'file-sec');
    const parentAsFile = path.join(tmpDir, 'parent-file');
    const underFileSec = path.join(parentAsFile, 'child');
    const survivingSec = path.join(tmpDir, 'surviving-sec');
    await mkdir(primary);
    await mkdir(survivingSec);
    await writeFile(fileSec, 'not-a-directory');
    await writeFile(parentAsFile, 'parent-is-file');

    const warnings: string[] = [];
    const close = vi.fn(async () => {});
    const restart = createDaemonUpdateRestarter({
      argv: [
        'serve',
        '--workspace',
        primary,
        '--workspace',
        deletedSec,
        '--workspace',
        fileSec,
        '--workspace',
        underFileSec,
        '--workspace',
        survivingSec,
        '--port',
        '4170',
      ],
      env: {},
      getPort: () => 4170,
      getStartupWorkspaces: () => [
        primary,
        deletedSec,
        fileSec,
        underFileSec,
        survivingSec,
      ],
      validateWorkspace: validateAndCanonicalizeWorkspaceInput,
      logWarning: (msg) => warnings.push(msg),
      close,
    });

    await restart!(launcher);

    expect(close).toHaveBeenCalledTimes(1);
    expect(execve).toHaveBeenCalledTimes(1);
    const [, execArgs] = execve.mock.calls[0] as [string, string[]];
    expect(extractWorkspaceArgs(execArgs)).toEqual([
      fs.realpathSync.native(primary),
      fs.realpathSync.native(survivingSec),
    ]);
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toContain('deleted-sec');
    expect(warnings[1]).toContain('file-sec');
    expect(warnings[2]).toContain('child');
  });

  it.skipIf(process.platform === 'win32')(
    'drops secondary workspaces whose symlink target now duplicates or nests with an earlier surviving workspace',
    async () => {
      const primary = path.join(tmpDir, 'primary');
      const primaryChild = path.join(primary, 'sub');
      const dupLink = path.join(tmpDir, 'dup-link');
      const nestedLink = path.join(tmpDir, 'nested-link');
      const validSec = path.join(tmpDir, 'valid-sec');
      const secDupLink = path.join(tmpDir, 'sec-dup-link');
      await mkdir(primaryChild, { recursive: true });
      await mkdir(validSec);
      await symlink(primary, dupLink);
      await symlink(primaryChild, nestedLink);
      await symlink(validSec, secDupLink);

      const warnings: string[] = [];
      const close = vi.fn(async () => {});
      const restart = createDaemonUpdateRestarter({
        argv: [
          'serve',
          '--workspace',
          primary,
          '--workspace',
          dupLink,
          '--workspace',
          nestedLink,
          '--workspace',
          validSec,
          '--workspace',
          secDupLink,
        ],
        env: {},
        getPort: () => 4170,
        validateWorkspace: validateAndCanonicalizeWorkspaceInput,
        logWarning: (msg) => warnings.push(msg),
        close,
      });

      await restart!(launcher);

      expect(close).toHaveBeenCalledTimes(1);
      expect(execve).toHaveBeenCalledTimes(1);
      const [, execArgs] = execve.mock.calls[0] as [string, string[]];
      expect(extractWorkspaceArgs(execArgs)).toEqual([
        fs.realpathSync.native(primary),
        fs.realpathSync.native(validSec),
      ]);
      expect(warnings).toHaveLength(3);
      expect(warnings[0]).toContain('conflicting secondary');
      expect(warnings[1]).toContain('conflicting secondary');
      expect(warnings[2]).toContain('conflicting secondary');
      expect(warnings[2]).toContain(fs.realpathSync.native(validSec));
    },
  );

  it('strips yargs greedy values after --workspace=value and rewrites parseable serve args', async () => {
    const primary = path.join(tmpDir, 'primary');
    const secondary = path.join(tmpDir, 'secondary');
    await mkdir(primary);
    await mkdir(secondary);
    const close = vi.fn(async () => {});
    let live = [primary, secondary];
    const restart = createDaemonUpdateRestarter({
      argv: [
        'serve',
        `--workspace=${primary}`,
        secondary,
        '--hostname',
        '127.0.0.1',
        '--port',
        '4170',
      ],
      env: {},
      getPort: () => 4170,
      getStartupWorkspaces: () => live,
      validateWorkspace: validateAndCanonicalizeWorkspaceInput,
      close,
    });

    await restart!(launcher);
    const [, firstExecArgs] = execve.mock.calls[0] as [string, string[]];
    const firstCliArgs = firstExecArgs.slice(
      firstExecArgs.indexOf(launcher) + 1,
    );
    expect(parseServeArgv(firstCliArgs)).toMatchObject({
      workspace: [
        fs.realpathSync.native(primary),
        fs.realpathSync.native(secondary),
      ],
      hostname: '127.0.0.1',
      port: 4170,
    });

    execve.mockClear();
    live = [primary];
    await restart!(launcher);
    const [, secondExecArgs] = execve.mock.calls[0] as [string, string[]];
    expect(secondExecArgs).not.toContain(secondary);
    const secondCliArgs = secondExecArgs.slice(
      secondExecArgs.indexOf(launcher) + 1,
    );
    expect(parseServeArgv(secondCliArgs)).toMatchObject({
      workspace: [fs.realpathSync.native(primary)],
      hostname: '127.0.0.1',
      port: 4170,
    });
  });

  it('drops a startup secondary removed while close() settles an in-flight deletion', async () => {
    const primary = path.join(tmpDir, 'primary');
    const secondary = path.join(tmpDir, 'secondary');
    await mkdir(primary);
    await mkdir(secondary);
    let live = [primary, secondary];
    const close = vi.fn(async () => {
      live = [primary];
    });
    const restart = createDaemonUpdateRestarter({
      argv: ['serve', '--workspace', primary, '--workspace', secondary],
      env: {},
      getPort: () => 4170,
      getStartupWorkspaces: () => live,
      validateWorkspace: validateAndCanonicalizeWorkspaceInput,
      close,
    });

    await restart!(launcher);

    const [, execArgs] = execve.mock.calls[0] as [string, string[]];
    expect(extractWorkspaceArgs(execArgs)).toEqual([
      fs.realpathSync.native(primary),
    ]);
  });

  it.each(['inline', 'separate'])(
    'checks the %s scratch root before close and leaves creation to the replacement',
    async (format) => {
      const root = path.join(tmpDir, 'scratch=root');
      const flag =
        format === 'inline'
          ? [`--scratch-root=${root}`]
          : ['--scratch-root', root];
      const close = vi.fn(async () => {});
      await mkdir(root, { mode: 0o700 });
      const restart = createDaemonUpdateRestarter({
        argv: ['serve', ...flag],
        env: { QWEN_HOME: tmpDir },
        getPort: () => 4170,
        close,
      });

      await rename(root, path.join(tmpDir, 'old-root'));
      await writeFile(root, '');
      await expect(restart!(launcher)).rejects.toThrow(
        /scratch root.*directory/i,
      );
      expect(close).not.toHaveBeenCalled();
      expect(execve).not.toHaveBeenCalled();

      await rm(root);
      await restart!(launcher);
      expect(close).toHaveBeenCalledOnce();
      expect(fs.existsSync(root)).toBe(false);
      expect(execve).toHaveBeenCalledOnce();
      expect(execve).toHaveBeenCalledWith(
        process.execPath,
        [
          process.execPath,
          ...process.execArgv,
          launcher,
          'serve',
          ...flag,
          '--port',
          '4170',
        ],
        expect.any(Object),
      );
    },
  );

  it('checks the replayed Conversations override with yargs camel-case options', async () => {
    const dir = path.join(tmpDir, 'reserved');
    const root = path.join(dir, 'scratch');
    const argv = ['serve', '--conversationsDir', dir, `--scratchRoot=${root}`];
    expect(parseServeArgv(argv)).toMatchObject({
      'scratch-root': root,
      'conversations-dir': dir,
    });
    const close = vi.fn(async () => {});
    const restart = createDaemonUpdateRestarter({
      argv,
      env: { QWEN_CONVERSATIONS_DIR: path.join(tmpDir, 'other') },
      getPort: () => 4170,
      close,
    });

    await expect(restart!(launcher)).rejects.toThrow(
      /reserved for Conversations/,
    );
    expect(close).not.toHaveBeenCalled();
    expect(execve).not.toHaveBeenCalled();
  });

  it.each(['live', 'restored', 'boot'])(
    'refuses a scratch root inside a %s workspace before close',
    async (source) => {
      const primary = path.join(tmpDir, 'primary');
      const other = path.join(tmpDir, 'other');
      const root = path.join(other, 'scratch');
      await mkdir(primary);
      await mkdir(other);
      const close = vi.fn(async () => {});
      const restart = createDaemonUpdateRestarter({
        argv: [
          'serve',
          '--workspace',
          primary,
          ...(source === 'boot' ? [other] : []),
          '--scratch-root',
          root,
        ],
        env: { QWEN_HOME: tmpDir },
        getPort: () => 4170,
        getStartupWorkspaces: () =>
          source === 'live' ? [primary, other] : [primary],
        validateWorkspace:
          source === 'boot' ? undefined : validateAndCanonicalizeWorkspaceInput,
        close,
      });
      if (source === 'restored') {
        const store = new WorkspaceRegistrationStore(
          fs.realpathSync.native(primary),
          tmpDir,
        );
        await store.add(fs.realpathSync.native(other));
      }

      await expect(restart!(launcher)).rejects.toThrow(
        /scratch root.*conflict/i,
      );
      expect(close).not.toHaveBeenCalled();
      expect(execve).not.toHaveBeenCalled();
      expect(fs.existsSync(root)).toBe(false);
    },
  );

  it('aborts before close() when the primary workspace no longer exists', async () => {
    const primary = path.join(tmpDir, 'missing-primary');
    const secondary = path.join(tmpDir, 'existing-secondary');
    await mkdir(secondary);

    const close = vi.fn(async () => {});
    const restart = createDaemonUpdateRestarter({
      argv: ['serve', '--workspace', primary, '--workspace', secondary],
      env: {},
      getPort: () => 4170,
      getStartupWorkspaces: () => [primary, secondary],
      validateWorkspace: validateAndCanonicalizeWorkspaceInput,
      close,
    });

    await expect(restart!(launcher)).rejects.toThrow(
      'directory does not exist',
    );
    expect(close).not.toHaveBeenCalled();
    expect(execve).not.toHaveBeenCalled();
  });

  it('aborts before close() when a secondary workspace fails with permission denied instead of silently dropping it', async () => {
    const primary = path.join(tmpDir, 'primary');
    const unreadable = path.join(tmpDir, 'unreadable');
    await mkdir(primary);
    await mkdir(unreadable);

    const close = vi.fn(async () => {});
    const validateWorkspace = vi.fn((raw: string) => {
      if (raw === unreadable) {
        throw new Error(
          `Invalid --workspace "${raw}": permission denied (EACCES).`,
        );
      }
      return validateAndCanonicalizeWorkspaceInput(raw);
    });
    const restart = createDaemonUpdateRestarter({
      argv: ['serve', '--workspace', primary, '--workspace', unreadable],
      env: {},
      getPort: () => 4170,
      getStartupWorkspaces: () => [primary, unreadable],
      validateWorkspace,
      close,
    });

    await expect(restart!(launcher)).rejects.toThrow('permission denied');
    expect(close).not.toHaveBeenCalled();
    expect(execve).not.toHaveBeenCalled();
  });

  it('preserves implicit-cwd argv when no --workspace flag was passed, yet still aborts before close() if primary disappears', async () => {
    const primary = path.join(tmpDir, 'implicit-primary');
    await mkdir(primary);
    const close = vi.fn(async () => {});
    const restart = createDaemonUpdateRestarter({
      argv: ['serve', '--port', '4170'],
      env: {},
      getPort: () => 4170,
      getStartupWorkspaces: () => [primary],
      validateWorkspace: validateAndCanonicalizeWorkspaceInput,
      close,
    });

    // When implicit primary exists, no `--workspace` flag is injected.
    await restart!(launcher);
    expect(close).toHaveBeenCalledTimes(1);
    const [, execArgs] = execve.mock.calls[0] as [string, string[]];
    expect(extractWorkspaceArgs(execArgs)).toEqual([]);

    // Once implicit primary is deleted, restart aborts before close().
    close.mockClear();
    execve.mockClear();
    await rm(primary, { recursive: true, force: true });
    await expect(restart!(launcher)).rejects.toThrow(
      'directory does not exist',
    );
    expect(close).not.toHaveBeenCalled();
    expect(execve).not.toHaveBeenCalled();
  });

  it('replays boot --workspace argv when validateWorkspace is not supplied', async () => {
    const primary = path.join(tmpDir, 'primary');
    const removedSec = path.join(tmpDir, 'removed-sec');
    await mkdir(primary);
    await mkdir(removedSec);
    const restart = createDaemonUpdateRestarter({
      argv: ['serve', '--workspace', primary, '--workspace', removedSec],
      env: {},
      getPort: () => 4170,
      getStartupWorkspaces: () => [primary],
      close: vi.fn(async () => {}),
    });

    await restart!(launcher);

    const [, execArgs] = execve.mock.calls[0] as [string, string[]];
    expect(extractWorkspaceArgs(execArgs)).toEqual([primary, removedSec]);
  });

  it.skipIf(process.platform === 'win32')(
    'aborts before close() on real EACCES secondary directory for non-root users',
    async () => {
      if (typeof process.getuid === 'function' && process.getuid() === 0) {
        return;
      }
      const primary = path.join(tmpDir, 'primary');
      const blockedParent = path.join(tmpDir, 'blocked-parent');
      const blockedSec = path.join(blockedParent, 'sec');
      await mkdir(primary);
      await mkdir(blockedSec, { recursive: true });
      await chmod(blockedParent, 0o000);
      const close = vi.fn(async () => {});
      try {
        const restart = createDaemonUpdateRestarter({
          argv: ['serve', '--workspace', primary, '--workspace', blockedSec],
          env: {},
          getPort: () => 4170,
          validateWorkspace: validateAndCanonicalizeWorkspaceInput,
          close,
        });
        await expect(restart!(launcher)).rejects.toThrow(
          /permission denied|EACCES/,
        );
        expect(close).not.toHaveBeenCalled();
        expect(execve).not.toHaveBeenCalled();
      } finally {
        await chmod(blockedParent, 0o700);
      }
    },
  );
});

describe.skipIf(process.platform === 'win32')(
  'runQwenServe update restart workspace wiring (integration)',
  () => {
    let tmpDir: string;
    let launcher: string;
    let handle: RunHandle | undefined;
    let originalExecve: PropertyDescriptor | undefined;

    beforeEach(async () => {
      execve.mockReset();
      execve.mockReturnValue(undefined as never);
      capturedRestarter.fn = undefined;
      capturedRestarter.options = undefined;
      originalExecve = stubProcessExecve();
      vi.stubEnv('QWEN_SERVE_NO_PERSISTENT_REGISTRATION', '1');
      tmpDir = await mkdtemp(path.join(os.tmpdir(), 'qws-update-ws-int-'));
      vi.stubEnv('QWEN_RUNTIME_DIR', path.join(tmpDir, 'runtime'));
      launcher = path.join(tmpDir, 'cli-entry.js');
      await writeFile(launcher, '');
    });

    afterEach(async () => {
      if (handle) {
        await handle.close().catch(() => undefined);
        handle = undefined;
      }
      restoreProcessExecve(originalExecve);
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await rm(tmpDir, { recursive: true, force: true });
    });

    async function startDaemon(
      workspaces: string[],
      extraOptions: { conversationsDir?: string } = {},
      extraDeps: NonNullable<Parameters<typeof runQwenServe>[1]> = {},
    ): Promise<RunHandle> {
      handle = await runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace: workspaces,
          conversationsDir: extraOptions.conversationsDir,
          serveWebShell: false,
        },
        {
          preheatBridge: false,
          daemonLogBaseDir: path.join(tmpDir, 'debug'),
          updateRestartArgv: [
            'serve',
            ...workspaces.flatMap((w) => ['--workspace', w]),
            '--port',
            '0',
          ],
          ...extraDeps,
        },
      );
      await handle.runtimeReady;
      return handle;
    }

    it('excludes runtime-removed and disk-deleted secondary workspaces from execve argv during update restart', async () => {
      const primary = path.join(tmpDir, 'primary');
      const removedSec = path.join(tmpDir, 'removed-sec');
      const deletedSec = path.join(tmpDir, 'deleted-sec');
      const dynamicSec = path.join(tmpDir, 'dynamic-sec');
      await mkdir(primary);
      await mkdir(removedSec);
      await mkdir(deletedSec);
      await mkdir(dynamicSec);

      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

      const daemon = await startDaemon([primary, removedSec, deletedSec]);
      handle = daemon;

      const canonicalPrimary = fs.realpathSync.native(primary);
      const canonicalRemoved = fs.realpathSync.native(removedSec);
      const canonicalDeleted = fs.realpathSync.native(deletedSec);

      // Precondition: all three startup workspaces are live initially.
      expect(handle.getStartupWorkspaces?.()).toEqual([
        canonicalPrimary,
        canonicalRemoved,
        canonicalDeleted,
      ]);

      // A dynamically registered workspace must not be promoted to a startup
      // workspace across an update restart.
      const dynamicRes = await fetch(`${handle.url}/workspaces`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cwd: fs.realpathSync.native(dynamicSec),
          persist: false,
        }),
      });
      expect(dynamicRes.status).toBe(201);
      expect(handle.getStartupWorkspaces?.()).toEqual([
        canonicalPrimary,
        canonicalRemoved,
        canonicalDeleted,
      ]);

      // 1. Remove `removedSec` via API and delete its directory from disk.
      const delRes = await fetch(
        `${handle.url}/workspaces/${encodeURIComponent(canonicalRemoved)}`,
        {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        },
      );
      expect(delRes.status).toBe(200);
      await rm(removedSec, { recursive: true, force: true });
      expect(handle.getStartupWorkspaces?.()).toEqual([
        canonicalPrimary,
        canonicalDeleted,
      ]);

      // 2. Delete `deletedSec` directly on disk without calling DELETE API.
      await rm(deletedSec, { recursive: true, force: true });
      expect(fs.existsSync(deletedSec)).toBe(false);

      // 3. Trigger update restart: succeeds, only primary survives in execve argv.
      expect(capturedRestarter.fn).toBeTypeOf('function');
      await capturedRestarter.fn!(launcher);
      handle = undefined;

      expect(execve).toHaveBeenCalledTimes(1);
      const [, execArgs] = execve.mock.calls[0] as [string, string[]];
      expect(extractWorkspaceArgs(execArgs)).toEqual([canonicalPrimary]);

      const dropLines = stderr.mock.calls
        .flatMap(([chunk]) => String(chunk).split('\n'))
        .filter((line) =>
          line.includes('dropping unavailable secondary --workspace'),
        );
      expect(dropLines).toHaveLength(1);
      expect(dropLines[0]).toContain('deleted-sec');
      expect(dropLines[0]).not.toContain('removed-sec');
    });

    it('keeps the live daemon listening if the primary workspace disappears before update restart', async () => {
      const primary = path.join(tmpDir, 'primary');
      const secondary = path.join(tmpDir, 'secondary');
      await mkdir(primary);
      await mkdir(secondary);

      const handleRef = await startDaemon([primary, secondary]);

      await rm(primary, { recursive: true, force: true });
      expect(fs.existsSync(primary)).toBe(false);

      expect(capturedRestarter.fn).toBeTypeOf('function');
      await expect(capturedRestarter.fn!(launcher)).rejects.toThrow(
        'directory does not exist',
      );
      expect(execve).not.toHaveBeenCalled();
      expect(handleRef.server.listening).toBe(true);
      expect((await fetch(`${handleRef.url}/health`)).status).toBe(200);
    });

    it('keeps the live daemon listening if a secondary workspace resolves to the reserved Conversations root before update restart', async () => {
      const primary = path.join(tmpDir, 'primary');
      const secondary = path.join(tmpDir, 'secondary');
      const conversations = path.join(tmpDir, 'conversations');
      await mkdir(primary);
      await mkdir(secondary);
      await mkdir(conversations);
      await chmod(conversations, 0o700);

      const handleRef = await startDaemon([primary, secondary], {
        conversationsDir: conversations,
      });
      expect(handleRef.getConversationsRootPath?.()).toBe(conversations);

      await rm(secondary, { recursive: true, force: true });
      await symlink(conversations, secondary);

      expect(capturedRestarter.fn).toBeTypeOf('function');
      await expect(capturedRestarter.fn!(launcher)).rejects.toThrow(
        'is reserved for Conversations',
      );
      expect(execve).not.toHaveBeenCalled();
      expect(handleRef.server.listening).toBe(true);
      expect((await fetch(`${handleRef.url}/health`)).status).toBe(200);
    });

    it('excludes a secondary workspace whose DELETE completes while restart close() is draining', async () => {
      const primary = path.join(tmpDir, 'primary');
      const secondary = path.join(tmpDir, 'secondary');
      const qwenHome = path.join(tmpDir, 'qwen-home');
      await mkdir(primary);
      await mkdir(secondary);
      await mkdir(qwenHome);
      const canonicalPrimary = fs.realpathSync.native(primary);
      const canonicalSecondary = fs.realpathSync.native(secondary);

      const store = new WorkspaceRegistrationStore(canonicalPrimary, qwenHome);
      let releaseRemove: (() => void) | undefined;
      let markRemoveEntered!: () => void;
      const removeEntered = new Promise<void>((resolve) => {
        markRemoveEntered = resolve;
      });
      const originalRemoveByIds = store.removeByIds.bind(store);
      vi.spyOn(store, 'removeByIds').mockImplementation(async (ids) => {
        markRemoveEntered();
        await new Promise<void>((resolve) => {
          releaseRemove = resolve;
        });
        return originalRemoveByIds(ids);
      });

      handle = await startDaemon(
        [primary, secondary],
        {},
        { workspaceRegistrationStore: store },
      );

      const deletePromise = fetch(
        `${handle.url}/workspaces/${encodeURIComponent(canonicalSecondary)}`,
        {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        },
      );
      await removeEntered;

      expect(capturedRestarter.fn).toBeTypeOf('function');
      const restartPromise = capturedRestarter.fn!(launcher);
      const deadline = Date.now() + 10_000;
      while (handle.server.listening && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(handle.server.listening).toBe(false);

      releaseRemove?.();
      const deleteRes = await deletePromise;
      expect(deleteRes.status).toBe(200);
      expect((await deleteRes.json()) as { removed?: boolean }).toMatchObject({
        removed: true,
      });

      await restartPromise;
      handle = undefined;
      expect(execve).toHaveBeenCalledTimes(1);
      const [, execArgs] = execve.mock.calls[0] as [string, string[]];
      expect(extractWorkspaceArgs(execArgs)).toEqual([canonicalPrimary]);
    });

    it('keeps peer B when conflicting secondary A is deleted before preflight or during close()', async () => {
      for (const deleteBeforePreflight of [true, false]) {
        execve.mockClear();
        const runDir = path.join(
          tmpDir,
          deleteBeforePreflight ? 'early' : 'in-close',
        );
        const primary = path.join(runDir, 'P');
        const conflictA = path.join(runDir, 'A');
        const peerB = path.join(runDir, 'B');
        const qwenHome = path.join(runDir, 'qwen-home');
        await mkdir(path.join(peerB, 'child'), { recursive: true });
        await mkdir(primary);
        await mkdir(conflictA);
        await mkdir(qwenHome);

        const canonicalPrimary = fs.realpathSync.native(primary);
        const canonicalPeerB = fs.realpathSync.native(peerB);
        const canonicalConflictA = fs.realpathSync.native(conflictA);
        const store = new WorkspaceRegistrationStore(
          canonicalPrimary,
          qwenHome,
        );
        await store.add(canonicalConflictA);

        const daemon = await startDaemon(
          [primary, conflictA, peerB],
          {},
          {
            workspaceRegistrationStore: store,
            daemonLogBaseDir: path.join(runDir, 'debug'),
          },
        );

        await rename(conflictA, `${conflictA}-moved`);
        await symlink(path.join(peerB, 'child'), conflictA);

        let releaseRemove: (() => void) | undefined;
        let markRemoveEntered!: () => void;
        const removeEntered = new Promise<void>((resolve) => {
          markRemoveEntered = resolve;
        });
        const originalRemoveByIds = store.removeByIds.bind(store);
        vi.spyOn(store, 'removeByIds').mockImplementation(async (ids) => {
          markRemoveEntered();
          await new Promise<void>((resolve) => {
            releaseRemove = resolve;
          });
          return originalRemoveByIds(ids);
        });

        const deletePromise = fetch(
          `${daemon.url}/workspaces/${encodeURIComponent(canonicalConflictA)}`,
          {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          },
        );
        await removeEntered;

        expect(capturedRestarter.fn).toBeTypeOf('function');
        if (deleteBeforePreflight) {
          releaseRemove?.();
          expect((await deletePromise).status).toBe(200);
          await capturedRestarter.fn!(launcher);
        } else {
          const restartPromise = capturedRestarter.fn!(launcher);
          const deadline = Date.now() + 10_000;
          while (daemon.server.listening && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          expect(daemon.server.listening).toBe(false);
          releaseRemove?.();
          expect((await deletePromise).status).toBe(200);
          await restartPromise;
        }
        handle = undefined;

        expect(execve).toHaveBeenCalledTimes(1);
        const [, execArgs] = execve.mock.calls[0] as [string, string[]];
        expect(extractWorkspaceArgs(execArgs)).toEqual([
          canonicalPrimary,
          canonicalPeerB,
        ]);
      }
    });
  },
);
