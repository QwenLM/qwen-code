/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment node
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  LocalProcessRuntimeActivator,
  managedWorkerEnvironment,
} from './local-process-runtime-activator.js';
import {
  ProcessRegistry,
  ProcessTreeExitTimeoutError,
} from '@qwen-code/acp-bridge';
import type { WorkspaceRuntime } from './workspace-registry.js';
import { arePermissionBitsEnforced } from './support/test-utils/permission-bits.js';

const fixture = `
process.on('message', b => {
  if (b.type === 'shutdown') process.exit(0);
  if (b.type === 'boot') setTimeout(() => process.send({ ...b, token: undefined, type: 'ready', url: 'http://127.0.0.1:12345' }), 50);
});
process.on('disconnect', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
`;
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rm: vi.fn(actual.rm) };
});

function pauseNextRemoval() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const pending = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  const started = new Promise<void>((start) => {
    vi.mocked(rm).mockImplementationOnce(() => {
      start();
      return pending;
    });
  });
  return { started, resolve, reject };
}

const active: LocalProcessRuntimeActivator[] = [];
const dirs: string[] = [];
afterEach(async () => {
  vi.mocked(rm).mockReset();
  await Promise.all(active.splice(0).map((a) => a.close()));
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});
async function setup(
  maxWorkers = 4,
  code: string | ((stateDir: string) => string) = fixture,
  startupMs = 3000,
  env: NodeJS.ProcessEnv = process.env,
) {
  const stateDir = await mkdtemp(
    path.join(os.tmpdir(), 'qwen-activator-test-'),
  );
  dirs.push(stateDir);
  const log = vi.fn();
  const activator = new LocalProcessRuntimeActivator({
    stateDir,
    cliEntry: process.execPath,
    launcher: ['-e', typeof code === 'function' ? code(stateDir) : code],
    env,
    maxWorkers,
    startupMs,
    log,
  });
  active.push(activator);
  return { activator, log, stateDir };
}
function scope(id = 'a') {
  return {
    tenantId: 'tenant',
    runtime: {
      workspaceId: id,
      workspaceCwd: os.tmpdir(),
      trusted: true,
    } as WorkspaceRuntime,
  };
}

// A timeout can precede registry release. A failed tree cleanup can also
// be reported after the registry has already released the direct child.
function stubFailingTerminate(failureAfterRelease?: Error) {
  let exitWorker: (() => Promise<void>) | undefined;
  const originalReserve = ProcessRegistry.prototype.reserve;
  const reserveSpy = vi
    .spyOn(ProcessRegistry.prototype, 'reserve')
    .mockImplementation(function (this: ProcessRegistry) {
      const reservation = originalReserve.call(this);
      return {
        ...reservation,
        attach: (
          child: Parameters<typeof reservation.attach>[0],
          options?: Parameters<typeof reservation.attach>[1],
        ) => {
          const tracked = reservation.attach(child, options);
          exitWorker = async () => {
            if (child.connected) child.send({ type: 'shutdown' });
            await tracked.registryReleased;
          };
          // Registry shutdown must see the same failure as the activator.
          const failure =
            failureAfterRelease ??
            new ProcessTreeExitTimeoutError(
              'ACP child pid=1234 did not exit within 10000ms',
            );
          vi.spyOn(tracked, 'terminate').mockImplementation(async () => {
            if (failureAfterRelease) await exitWorker?.();
            throw failure;
          });
          return tracked;
        },
      };
    });
  const finish = async () => {
    reserveSpy.mockRestore();
    await exitWorker?.();
  };
  onTestFinished(finish);
  return finish;
}

describe('owned Runtime activation', () => {
  it('separates admission closure from verified worker exit', async () => {
    const { activator } = await setup(
      1,
      fixture.replace(
        "process.on('SIGTERM', () => process.exit(0));",
        "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 250));",
      ),
    );
    const workspace = scope();
    const use = activator.activate(workspace);
    await use.endpoint;
    let exited = false;
    const exit = use.exited.then(() => {
      exited = true;
    });
    const shutdown = activator.revokeWorkspace(workspace.runtime);
    expect(use.signal.aborted).toBe(true);
    await Promise.resolve();
    expect(exited).toBe(false);
    expect(activator.workspaceActivity(workspace.runtime)).toBe(1);
    await shutdown;
    await exit;
    expect(exited).toBe(true);
    expect(activator.workspaceActivity(workspace.runtime)).toBe(0);
  });

  it('starts once for concurrent uses, fences each lease and ignores duplicate release', async () => {
    const { activator, log } = await setup();
    const workspace = scope();
    const first = activator.activate(workspace);
    const second = activator.activate(workspace);
    expect(activator.workspaceActivity(workspace.runtime)).toBe(2);
    const [one, two] = await Promise.all([first.endpoint, second.endpoint]);
    expect(one.boot.leaseId).toBe(two.boot.leaseId);
    expect(
      log.mock.calls.filter(([event]) => event === 'started'),
    ).toHaveLength(1);
    first.release('cancelled');
    first.release('cancelled');
    expect(second.signal.aborted).toBe(false);
    expect(activator.workspaceActivity(workspace.runtime)).toBe(1);
    second.release('completed');
    expect(activator.workspaceActivity(workspace.runtime)).toBe(0);
    await activator.revokeWorkspace(workspace.runtime);
    expect(second.signal.aborted).toBe(true);
  });
  it('keeps uncertain execution reserved after cancellation ACK until other uses finish', async () => {
    const { activator } = await setup(1);
    const workspace = scope();
    const first = activator.activate(workspace);
    const other = activator.activate(workspace);
    await first.endpoint;
    const executed = first.beginOperation();
    executed(false);
    first.release('cancelled');
    expect(other.signal.aborted).toBe(false);
    expect(activator.workspaceActivity(workspace.runtime)).toBe(2);
    await expect(activator.activate(workspace).endpoint).rejects.toMatchObject({
      code: 'managed_runtime_unavailable',
    });
    await expect(activator.activate(scope('b')).endpoint).rejects.toMatchObject(
      { code: 'managed_runtime_capacity_exhausted' },
    );
    other.release('completed');
    await vi.waitFor(() =>
      expect(activator.workspaceActivity(workspace.runtime)).toBe(0),
    );
    const replacement = activator.activate(workspace);
    const endpoint = await replacement.endpoint;
    expect(endpoint.boot.epoch).toBe(2);
    replacement.release('completed');
  });
  it('evicts idle generations before a new scope starts and never evicts busy uses', async () => {
    const { activator } = await setup(1);
    const workspace = scope();
    const first = activator.activate(workspace);
    await first.endpoint;
    await expect(activator.activate(scope('b')).endpoint).rejects.toMatchObject(
      { code: 'managed_runtime_capacity_exhausted' },
    );
    first.release('completed');
    const next = activator.activate(scope('b'));
    await next.endpoint;
    expect(first.signal.aborted).toBe(true);
    expect(activator.workspaceActivity(workspace.runtime)).toBe(0);
    next.release('completed');
  });
  it('blocks reload until the new snapshot publishes, and drain rollback cannot revive revoked use', async () => {
    const { activator } = await setup();
    const workspace = scope();
    const first = activator.activate(workspace);
    await first.endpoint;
    await activator.reloadWorkspace(workspace.runtime);
    await expect(activator.activate(workspace).endpoint).rejects.toThrow();
    activator.completeReload(workspace.runtime);
    const next = activator.activate(workspace);
    expect((await next.endpoint).boot.epoch).toBe(2);
    activator.beginDrain(workspace.runtime);
    await expect(activator.activate(workspace).endpoint).rejects.toThrow();
    activator.cancelDrain(workspace.runtime);
    next.release('completed');
    await activator.revokeWorkspace(workspace.runtime);
    activator.cancelDrain(workspace.runtime);
    await expect(activator.activate(workspace).endpoint).rejects.toThrow();
  });
  it('contains startup cancellation and shutdown without late attachment', async () => {
    const { activator } = await setup();
    const workspace = scope();
    const first = activator.activate(workspace);
    first.release('cancelled');
    await expect(first.endpoint).rejects.toThrow();
    await activator.close();
    expect(activator.workspaceActivity(workspace.runtime)).toBe(0);
    await expect(activator.activate(workspace).endpoint).rejects.toThrow();
  });
  it('bounds replacement requests while eviction is still awaiting exit', async () => {
    const { activator } = await setup(
      1,
      fixture.replace(
        "process.on('SIGTERM', () => process.exit(0));",
        "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 300));",
      ),
    );
    const first = activator.activate(scope('a'));
    await first.endpoint;
    first.release('completed');
    const replacement = activator.activate(scope('b'));
    replacement.release('completed');
    for (let i = 0; i < 20; i++)
      await expect(
        activator.activate(scope(`extra-${i}`)).endpoint,
      ).rejects.toMatchObject({ code: 'managed_runtime_capacity_exhausted' });
    await replacement.endpoint;
  });
  it('reclaims a proven dead worker after forced termination', async () => {
    const { activator } = await setup(
      1,
      fixture.replace(
        "process.on('SIGTERM', () => process.exit(0));",
        "process.on('SIGTERM', () => {});",
      ),
      15_000,
    );
    const first = activator.activate(scope('a'));
    await first.endpoint;
    first.release('completed');
    const next = activator.activate(scope('b'));
    await next.endpoint;
    expect(first.signal.aborted).toBe(true);
    next.release('completed');
  }, 20_000);

  it('never forwards ambient model, Gateway, IDE or loader secrets', () => {
    expect(
      managedWorkerEnvironment({
        HOME: '/home/test',
        PATH: '/bin',
        WSL_INTEROP: '/run/WSL/123_interop',
        QWEN_HOME: '/config',
        QWEN_CODE_TRUSTED_FOLDERS_PATH: '/trust',
        OPENAI_API_KEY: 'secret',
        QWEN_SERVER_TOKEN: 'secret',
        QWEN_MANAGED_RUNTIME_TOKEN: 'secret',
        NODE_OPTIONS: '--import evil',
        QWEN_CODE_IDE_WORKSPACE_PATH: '/other',
      }),
    ).toEqual({
      HOME: '/home/test',
      PATH: '/bin',
      WSL_INTEROP: '/run/WSL/123_interop',
      QWEN_HOME: path.resolve('/config'),
      QWEN_CODE_TRUSTED_FOLDERS_PATH: path.resolve('/trust'),
    });
  });

  it('accepts allowlisted keys under any casing (Windows names are case-insensitive)', () => {
    expect(
      managedWorkerEnvironment({
        Path: '/bin',
        systemroot: 'C:\\Windows',
        lc_all: 'en_US.UTF-8',
        http_proxy: 'http://proxy:8080',
        Https_Proxy: 'http://proxy:8443',
        qwen_home: 'config',
        qwen_code_trusted_folders_path: 'trust',
        openai_api_key: 'secret',
        qwen_server_token: 'secret',
        node_options: '--import evil',
      }),
    ).toEqual({
      Path: '/bin',
      systemroot: 'C:\\Windows',
      lc_all: 'en_US.UTF-8',
      http_proxy: 'http://proxy:8080',
      Https_Proxy: 'http://proxy:8443',
      qwen_home: path.resolve('config'),
      qwen_code_trusted_folders_path: path.resolve('trust'),
    });
  });

  it('spawns the worker without ambient secrets end-to-end', async () => {
    const SECRETS = [
      'OPENAI_API_KEY',
      'QWEN_SERVER_TOKEN',
      'QWEN_MANAGED_RUNTIME_TOKEN',
      'NODE_OPTIONS',
      'QWEN_CODE_IDE_WORKSPACE_PATH',
    ];
    const { activator, stateDir } = await setup(
      4,
      (dir) => `
const fs = require('node:fs');
process.on('message', b => {
  if (b.type === 'shutdown') process.exit(0);
  if (b.type === 'boot') {
    fs.writeFileSync(${JSON.stringify(path.join(dir, 'observed.json'))}, JSON.stringify({
      leaked: ${JSON.stringify(SECRETS)}.filter(k => process.env[k]),
      path: process.env.PATH,
      qwenHome: process.env.QWEN_HOME,
    }));
    setTimeout(() => process.send({ ...b, token: undefined, type: 'ready', url: 'http://127.0.0.1:12345' }), 50);
  }
});
process.on('disconnect', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
`,
      3000,
      {
        PATH: process.env['PATH'],
        HOME: process.env['HOME'],
        QWEN_HOME: 'config',
        OPENAI_API_KEY: 'leak-check',
        QWEN_SERVER_TOKEN: 'leak-check',
        QWEN_MANAGED_RUNTIME_TOKEN: 'leak-check',
        NODE_OPTIONS: '--import leak-check',
        QWEN_CODE_IDE_WORKSPACE_PATH: '/leak-check',
      },
    );
    const use = activator.activate(scope());
    await use.endpoint;
    // Both halves: no secrets leak *and* the allowlist is delivered — an
    // empty spawned environment would pass a leak-only check.
    const observed = JSON.parse(
      await readFile(path.join(stateDir, 'observed.json'), 'utf8'),
    ) as { leaked: string[]; path?: string; qwenHome?: string };
    expect(observed.leaked).toEqual([]);
    expect(observed.path).toBe(process.env['PATH']);
    expect(observed.qwenHome).toBe(path.resolve('config'));
    use.release('completed');
  });

  it('bounds the wait for an unreleased worker and reports its registry failure', async () => {
    const shutdownSpy = vi.spyOn(ProcessRegistry.prototype, 'shutdown');
    onTestFinished(() => shutdownSpy.mockRestore());
    const exitWorker = stubFailingTerminate();
    const { activator } = await setup(1);
    const workspace = scope();
    const use = activator.activate(workspace);
    await use.endpoint;
    try {
      const timeout = await activator
        .revokeWorkspace(workspace.runtime)
        .catch((error: unknown) => error);
      expect(timeout).toBeInstanceOf(ProcessTreeExitTimeoutError);
      use.release('completed');
      // The retained generation still occupies the admission slot.
      await expect(
        activator.activate(scope('b')).endpoint,
      ).rejects.toMatchObject({ code: 'managed_runtime_capacity_exhausted' });
      await expect(
        activator.activate(workspace).endpoint,
      ).rejects.toMatchObject({ code: 'managed_runtime_unavailable' });
      vi.useFakeTimers();
      const closing = activator.close().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await closing;
      expect(result).toBeInstanceOf(AggregateError);
      expect(result).toMatchObject({ errors: [timeout] });
      expect(shutdownSpy).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      active.splice(active.indexOf(activator), 1);
      await exitWorker();
      await activator.revokeWorkspace(workspace.runtime);
      await activator.close().catch(() => {});
    }
  });

  it('keeps the slot when registry release precedes a tree cleanup failure', async () => {
    const failure = new Error('process-tree cleanup failed');
    stubFailingTerminate(failure);
    const { activator } = await setup(1);
    const workspace = scope();
    const use = activator.activate(workspace);
    const { boot } = await use.endpoint;
    const output = path.join(boot.outputRoot, 'result');
    await writeFile(output, 'unfinished');
    try {
      use.beginOperation()(false);
      use.release('cancelled');
      await expect(use.exited).rejects.toBe(failure);
      await expect(
        activator.activate(workspace).endpoint,
      ).rejects.toMatchObject({
        code: 'managed_runtime_unavailable',
      });
      await expect(
        activator.activate(scope('b')).endpoint,
      ).rejects.toMatchObject({
        code: 'managed_runtime_capacity_exhausted',
      });
      await expect(activator.close()).rejects.toBe(failure);
      await expect(readFile(output, 'utf8')).resolves.toBe('unfinished');
    } finally {
      active.splice(active.indexOf(activator), 1);
      await activator.close().catch(() => {});
    }
  });

  it('releases the generation and output when a Windows worker exits before stop', async () => {
    const { activator } = await setup(1);
    const workspace = scope();
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const original = ProcessRegistry.prototype.reserve;
    let exitWorker!: () => void;
    const reserve = vi
      .spyOn(ProcessRegistry.prototype, 'reserve')
      .mockImplementationOnce(function (this: ProcessRegistry) {
        const reservation = original.call(this);
        return {
          ...reservation,
          attach(child, options) {
            exitWorker = () => child.send({ type: 'shutdown' });
            return reservation.attach(child, options);
          },
        };
      });
    try {
      const use = activator.activate(workspace);
      const { boot } = await use.endpoint;
      const output = path.join(boot.outputRoot, 'result');
      await writeFile(output, 'done');
      Object.defineProperty(process, 'platform', { value: 'win32' });
      exitWorker();

      await expect(use.exited).resolves.toBeUndefined();
      expect(activator.workspaceActivity(workspace.runtime)).toBe(0);
      await expect(readFile(output)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(activator.close()).resolves.toBeUndefined();
    } finally {
      Object.defineProperty(process, 'platform', platform);
      reserve.mockRestore();
      active.splice(active.indexOf(activator), 1);
      await activator.close().catch(() => {});
    }
  });

  it('recovers capacity and removes output after a late Windows exit', async () => {
    const exitWorker = stubFailingTerminate();
    const { activator } = await setup(1);
    const workspace = scope();
    const use = activator.activate(workspace);
    const { boot } = await use.endpoint;
    const output = path.join(boot.outputRoot, 'result');
    await writeFile(output, 'unfinished');
    try {
      await expect(
        activator.reloadWorkspace(workspace.runtime),
      ).rejects.toBeInstanceOf(ProcessTreeExitTimeoutError);
      activator.completeReload(workspace.runtime);
      expect(activator.workspaceActivity(workspace.runtime)).toBe(1);
      await expect(
        activator.activate(scope('b')).endpoint,
      ).rejects.toMatchObject({
        code: 'managed_runtime_capacity_exhausted',
      });
      await expect(readFile(output, 'utf8')).resolves.toBe('unfinished');
      await expect(
        activator.reloadWorkspace(workspace.runtime),
      ).rejects.toBeInstanceOf(ProcessTreeExitTimeoutError);
      await exitWorker();
      expect(activator.workspaceActivity(workspace.runtime)).toBe(0);
      await activator.reloadWorkspace(workspace.runtime);
      await expect(readFile(output)).rejects.toMatchObject({ code: 'ENOENT' });
      activator.completeReload(workspace.runtime);
      const replacement = activator.activate(workspace);
      expect((await replacement.endpoint).boot.epoch).toBe(2);
      replacement.release('completed');
      await activator.revokeWorkspace(workspace.runtime);
      await replacement.exited;
      await activator.close();
    } finally {
      active.splice(active.indexOf(activator), 1);
      await activator.close().catch(() => {});
    }
  });

  it('joins deferred removal and reports its failure instead of the timeout', async () => {
    const exitWorker = stubFailingTerminate();
    const { activator } = await setup(1);
    const workspace = scope();
    await activator.activate(workspace).endpoint;
    const removal = pauseNextRemoval();
    try {
      await expect(
        activator.reloadWorkspace(workspace.runtime),
      ).rejects.toBeInstanceOf(ProcessTreeExitTimeoutError);
      activator.completeReload(workspace.runtime);
      await exitWorker();
      const retry = activator.revokeWorkspace(workspace.runtime);
      const closing = activator.close();
      const settled = vi.fn();
      void retry.then(settled, settled);
      void closing.then(settled, settled);
      await new Promise((resolve) => setImmediate(resolve));
      expect(settled).not.toHaveBeenCalled();
      const failure = new Error('deferred removal failed');
      removal.reject(failure);
      await expect(retry).rejects.toBe(failure);
      await expect(closing).rejects.toBe(failure);
      await expect(activator.revokeWorkspace(workspace.runtime)).rejects.toBe(
        failure,
      );
    } finally {
      removal.resolve();
      active.splice(active.indexOf(activator), 1);
      await activator.close().catch(() => {});
    }
  });

  it.each(['revoke', 'close'])(
    'waits for late release and removal when %s times out',
    async (caller) => {
      const exitWorker = stubFailingTerminate();
      const { activator } = await setup(1);
      const workspace = scope();
      await activator.activate(workspace).endpoint;
      if (caller === 'revoke')
        await expect(
          activator.revokeWorkspace(workspace.runtime),
        ).rejects.toBeInstanceOf(ProcessTreeExitTimeoutError);
      const removal = pauseNextRemoval();
      try {
        const closing = activator.close();
        const settled = vi.fn();
        void closing.then(settled, settled);
        await new Promise((resolve) => setImmediate(resolve));
        expect(settled).not.toHaveBeenCalled();
        await exitWorker();
        await Promise.race([removal.started, closing]);
        await new Promise((resolve) => setImmediate(resolve));
        expect(settled).not.toHaveBeenCalled();
        const failure = new Error('late removal failed');
        removal.reject(failure);
        await expect(closing).rejects.toBe(failure);
      } finally {
        removal.resolve();
        active.splice(active.indexOf(activator), 1);
        await exitWorker();
        await activator.close().catch(() => {});
      }
    },
  );

  it('fails closed for a workspace whose failed teardown left a retiring generation', async () => {
    const exitWorker = stubFailingTerminate();
    const { activator } = await setup(1);
    const workspace = scope();
    const use = activator.activate(workspace);
    await use.endpoint;
    try {
      // reloadWorkspace stops without revoking, so only the retained
      // retiring generation can refuse the next activation.
      await expect(
        activator.reloadWorkspace(workspace.runtime),
      ).rejects.toThrow();
      activator.completeReload(workspace.runtime);
      await expect(
        activator.activate(workspace).endpoint,
      ).rejects.toMatchObject({ code: 'managed_runtime_unavailable' });
    } finally {
      active.splice(active.indexOf(activator), 1);
      await exitWorker();
      await activator.close().catch(() => {});
    }
  });

  it('keeps the original cleanup error if failure logging throws', async () => {
    const { activator, log } = await setup(1);
    const workspace = scope();
    await activator.activate(workspace).endpoint;
    const failure = new Error('removal failed');
    vi.mocked(rm).mockRejectedValueOnce(failure);
    log.mockImplementation((event) => {
      if (event === 'cleanup_failed') throw new Error('logging failed');
    });
    active.splice(active.indexOf(activator), 1);
    await expect(activator.revokeWorkspace(workspace.runtime)).rejects.toBe(
      failure,
    );
    await expect(activator.close()).rejects.toBe(failure);
    expect(log).toHaveBeenCalledWith('cleanup_failed', expect.anything());
  });

  it('preserves the registry shutdown aggregate over earlier and current failures', async () => {
    const { activator } = await setup(1);
    const workspace = scope();
    const use = activator.activate(workspace);
    await use.endpoint;
    const earlier = new Error('earlier removal failed');
    vi.mocked(rm).mockRejectedValueOnce(earlier);
    await expect(activator.revokeWorkspace(workspace.runtime)).rejects.toBe(
      earlier,
    );
    use.release('completed');
    const next = activator.activate(scope('b'));
    await next.endpoint;
    const removalFailure = new Error('current removal failed');
    vi.mocked(rm).mockRejectedValueOnce(removalFailure);
    let nested: Promise<void> | undefined;
    next.signal.addEventListener('abort', () => {
      nested = activator.close();
    });
    const realShutdown = ProcessRegistry.prototype.shutdown;
    const aggregate = new AggregateError(
      [new Error('surviving pgids=[stub]')],
      'ACP child process shutdown failed',
    );
    const shutdownSpy = vi
      .spyOn(ProcessRegistry.prototype, 'shutdown')
      .mockImplementation(async function (this: ProcessRegistry) {
        await realShutdown.call(this);
        throw aggregate;
      });
    onTestFinished(() => shutdownSpy.mockRestore());
    // close() is the assertion, so keep the activator out of afterEach.
    active.splice(active.indexOf(activator), 1);
    const closing = activator.close();
    await Promise.all([
      expect(next.exited).rejects.toBe(removalFailure),
      expect(closing).rejects.toBe(aggregate),
      expect(nested).rejects.toBe(aggregate),
    ]);
    expect(shutdownSpy).toHaveBeenCalledOnce();
  });

  it.each(['resolve', 'reject'])(
    'waits for the workspace cleanup already in progress (%s)',
    async (outcome) => {
      const { activator } = await setup(1);
      const workspace = scope();
      const use = activator.activate(workspace);
      await use.endpoint;
      const removal = pauseNextRemoval();
      try {
        use.beginOperation()(false);
        use.release('cancelled');
        await Promise.race([removal.started, use.exited]);
        const settled = vi.fn();
        const revoke = activator.revokeWorkspace(workspace.runtime);
        const reload = activator.reloadWorkspace(workspace.runtime);
        await activator.revokeWorkspace(scope('other').runtime);
        const closing = activator.close();
        const callers = [revoke, reload, closing];
        for (const caller of callers) void caller.then(settled, settled);
        await new Promise((resolve) => setImmediate(resolve));
        expect(settled).not.toHaveBeenCalled();

        if (outcome === 'reject') {
          const failure = new Error('workspace cleanup failed');
          removal.reject(failure);
          for (const caller of callers)
            await expect(caller).rejects.toBe(failure);
          await expect(
            activator.revokeWorkspace(workspace.runtime),
          ).rejects.toBe(failure);
        } else {
          removal.resolve();
          await Promise.all(callers);
        }
      } finally {
        removal.resolve();
        active.splice(active.indexOf(activator), 1);
        await activator.close().catch(() => {});
      }
    },
  );

  it('waits for both generations when the replacement fails during revoke', async () => {
    const { activator } = await setup(1);
    const workspace = scope();
    const first = activator.activate(workspace);
    await first.endpoint;
    const removal = pauseNextRemoval();
    try {
      first.beginOperation()(false);
      first.release('cancelled');
      await Promise.race([removal.started, first.exited]);
      const replacement = activator.activate(workspace);
      await replacement.endpoint;
      const failure = new Error('replacement cleanup failed');
      vi.mocked(rm).mockRejectedValueOnce(failure);
      const revoke = activator.revokeWorkspace(workspace.runtime);
      const settled = vi.fn();
      void revoke.then(settled, settled);
      await expect(replacement.exited).rejects.toBe(failure);
      await new Promise((resolve) => setImmediate(resolve));
      expect(settled).not.toHaveBeenCalled();
      removal.resolve();
      await expect(revoke).rejects.toBe(failure);
    } finally {
      removal.resolve();
      active.splice(active.indexOf(activator), 1);
      await activator.close().catch(() => {});
    }
  });

  it('shares one stop when an abort listener releases the last use', async () => {
    const { activator } = await setup(1);
    const workspace = scope();
    const use = activator.activate(workspace);
    await use.endpoint;
    vi.mocked(rm).mockClear();
    use.signal.addEventListener('abort', () => use.release('cancelled'));
    await activator.revokeWorkspace(workspace.runtime);
    await activator.close();
    expect(rm).toHaveBeenCalledTimes(1);
  });

  it('uses the first recorded failure when both stops began before close', async () => {
    const { activator } = await setup(1);
    const first = scope();
    const second = scope('b');
    await activator.activate(first).endpoint;
    const earlier = new Error('earlier failure');
    vi.mocked(rm).mockRejectedValueOnce(earlier);
    const later = new Error('later failure');
    try {
      await expect(activator.revokeWorkspace(first.runtime)).rejects.toBe(
        earlier,
      );
      await activator.activate(second).endpoint;
      vi.mocked(rm).mockRejectedValueOnce(later);
      const revoke = activator.revokeWorkspace(second.runtime);
      const closing = activator.close();
      await Promise.all([
        expect(revoke).rejects.toBe(later),
        expect(closing).rejects.toBe(earlier),
      ]);
    } finally {
      active.splice(active.indexOf(activator), 1);
      await activator.close().catch(() => {});
    }
  });

  it.each(['pending', 'settled'])(
    'reports the failure from close when earlier cleanup is %s',
    async (state) => {
      const { activator } = await setup(1);
      const workspace = scope();
      const use = activator.activate(workspace);
      await use.endpoint;
      const removal = pauseNextRemoval();
      const previous = new Error('previous failure');
      const current = new Error('current failure');
      try {
        const revoke = activator.revokeWorkspace(workspace.runtime);
        await Promise.race([removal.started, use.exited]);
        if (state === 'settled') {
          removal.reject(previous);
          await expect(revoke).rejects.toBe(previous);
        }
        const next = activator.activate(scope('b'));
        await next.endpoint;
        let nested: Promise<void> | undefined;
        next.signal.addEventListener('abort', () => {
          nested = activator.close();
        });
        vi.mocked(rm).mockRejectedValueOnce(current);
        const closing = activator.close();
        if (state === 'pending') {
          removal.reject(previous);
          await expect(revoke).rejects.toBe(previous);
        }
        await Promise.all([
          expect(closing).rejects.toBe(current),
          expect(nested).rejects.toBe(current),
        ]);
        expect(nested).toBe(closing);
      } finally {
        removal.resolve();
        active.splice(active.indexOf(activator), 1);
        await activator.close().catch(() => {});
      }
    },
  );

  it.skipIf(!arePermissionBitsEnforced())(
    'aggregates a settled rm-class cleanup failure into close()',
    async () => {
      const { activator, stateDir } = await setup(1);
      const workspace = scope();
      const use = activator.activate(workspace);
      await use.endpoint;
      const workersRoot = path.join(stateDir, 'workers');
      await chmod(workersRoot, 0o500);
      try {
        await expect(
          activator.revokeWorkspace(workspace.runtime),
        ).rejects.toThrow();
        // The failed rm still freed the capacity slot: with the map delete
        // ordered after the rm instead, the retained generation would hold
        // the single slot and the next admission would be refused with
        // managed_runtime_capacity_exhausted. (The same workspace object
        // cannot be re-activated — revocation is sticky — so a second
        // workspace contends for the freed slot.) Restore the permission
        // bits first so the spawn does not fail for the same EACCES.
        await chmod(workersRoot, 0o700);
        const next = scope('b');
        const readmitted = activator.activate(next);
        await readmitted.endpoint;
        await activator.revokeWorkspace(next.runtime);
        // The failure settled before close() — the stop deletion already
        // dropped it from the map, so only instance state can surface it.
        await expect(activator.close()).rejects.toMatchObject({
          code: 'EACCES',
        });
      } finally {
        await chmod(workersRoot, 0o700);
        // close() intentionally aggregates the recorded failure; asserted
        // above, so the shared teardown must not re-await it.
        active.splice(active.indexOf(activator), 1);
      }
    },
  );
});

describe('worker handshake validation', () => {
  const handshakeFixture = (mutations: string) => `
process.on('message', b => {
  if (b.type === 'shutdown') process.exit(0);
  if (b.type === 'boot') setTimeout(() => {
    const ready = { ...b, token: undefined, type: 'ready', url: 'http://127.0.0.1:12345' };
    ${mutations}
    process.send(ready);
  }, 50);
});
process.on('disconnect', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
`;
  it.each([
    ['wrong leaseId', "ready.leaseId = 'forged';"],
    ['wrong epoch', 'ready.epoch += 1;'],
    ['wrong gatewayIncarnation', "ready.gatewayIncarnation = 'forged';"],
    ['wrong message type', "ready.type = 'banner';"],
    ['wrong boot version', 'ready.version = 2;'],
    ['wrong tenantId', "ready.tenantId = 'forged';"],
    ['wrong workspaceId', "ready.workspaceId = 'forged';"],
    ['wrong workspaceCwd', "ready.workspaceCwd = '/forged';"],
    ['unparseable URL', "ready.url = 'not a url';"],
    ['non-http protocol', "ready.url = 'https://127.0.0.1:12345';"],
    ['non-loopback host', "ready.url = 'http://192.168.1.10:12345';"],
    ['portless URL', "ready.url = 'http://127.0.0.1';"],
    ['path prefix', "ready.url = 'http://127.0.0.1:12345/prefix';"],
    ['fragment', "ready.url = 'http://127.0.0.1:12345/#f';"],
    ['embedded credentials', "ready.url = 'http://user:pw@127.0.0.1:12345';"],
    ['password only', "ready.url = 'http://:pw@127.0.0.1:12345';"],
    ['username only', "ready.url = 'http://user@127.0.0.1:12345';"],
    ['query string', "ready.url = 'http://127.0.0.1:12345/?q=1';"],
  ])('rejects the endpoint on %s', async (_label, mutations) => {
    const { activator } = await setup(4, handshakeFixture(mutations));
    await expect(activator.activate(scope()).endpoint).rejects.toThrow(
      /invalid (handshake|URL|endpoint)/,
    );
  });

  // Non-string URL pins the `typeof ready.url` clause specifically: without
  // it the failure would surface one error later as an unparseable URL.
  it('rejects a non-string endpoint URL as an invalid handshake', async () => {
    const { activator } = await setup(
      4,
      handshakeFixture('ready.url = 12345;'),
    );
    await expect(activator.activate(scope()).endpoint).rejects.toThrow(
      /invalid handshake/,
    );
  });

  it('rejects when no ready message arrives before the startup deadline', async () => {
    const { activator } = await setup(
      4,
      `process.on('message', b => { if (b.type === 'shutdown') process.exit(0); });
process.on('disconnect', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
`,
      500,
    );
    await expect(activator.activate(scope()).endpoint).rejects.toThrow(
      /startup timed out/,
    );
  });
});
