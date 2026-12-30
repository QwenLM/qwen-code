/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigParameters } from '../config/config.js';
import {
  admitShellSandbox,
  assertShellSandboxCwd,
  isShellSandboxWritablePath,
  probeShellSandbox,
} from './runtime-shell-policy.js';

const executeBwrap = vi.hoisted(() => vi.fn());
const probeLandlock = vi.hoisted(() => vi.fn());
vi.mock('./bwrap-execution.js', () => ({ executeBwrap }));
vi.mock('./landlock-execution.js', () => ({ probeLandlock }));

const LEGACY_ENV = [
  'SANDBOX',
  'QWEN_SANDBOX',
  'QWEN_SANDBOX_NET',
  'QWEN_SANDBOX_PROXY_COMMAND',
];

type ShellSandbox = NonNullable<ConfigParameters['shellExecutionSandbox']>;

const linkDir = (target: string, alias: string) =>
  symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');

describe('runtime shell policy admission', () => {
  let root: string;
  let params: ConfigParameters;
  beforeEach(() => {
    vi.clearAllMocks();
    for (const name of LEGACY_ENV) vi.stubEnv(name, undefined);
    root = realpathSync(
      mkdtempSync(path.join(os.tmpdir(), 'qwen-policy-test-')),
    );
    for (const name of [
      'workspace',
      'outside',
      'installation',
      'state',
      'runtime',
      'config',
    ])
      mkdirSync(path.join(root, name));
    params = {
      targetDir: path.join(root, 'workspace'),
      cwd: path.join(root, 'workspace'),
      debugMode: false,
      bareMode: true,
      interactive: false,
      shellExecutionSandbox: {
        workspace: path.join(root, 'workspace'),
        installation: path.join(root, 'installation'),
        state: path.join(root, 'state'),
        filesystem: 'workspace-write',
        network: 'closed',
      },
    } as ConfigParameters;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true });
  });
  const admit = (params: ConfigParameters, root: string) =>
    admitShellSandbox(
      params,
      path.join(root, 'runtime'),
      path.join(root, 'config'),
    );
  /** Overrides fields of the configured shell sandbox policy. */
  const setSandbox = (overrides: Partial<ShellSandbox>) => {
    params.shellExecutionSandbox = {
      ...params.shellExecutionSandbox!,
      ...overrides,
    };
  };

  it('rejects the command policy before probing either sandbox backend', () => {
    vi.stubEnv('QWEN_CODE_EXECUTION_POLICY_ENABLED', '1');
    expect(() => admit(params, root)).toThrow(
      'cannot be combined with tools.executionSandbox',
    );
    expect(probeLandlock).not.toHaveBeenCalled();
    expect(executeBwrap).not.toHaveBeenCalled();
  });

  it('snapshots the canonical policy and both host state roots', () => {
    const workspaceAlias = path.join(root, 'workspace-alias');
    const installationAlias = path.join(root, 'installation-alias');
    const stateAlias = path.join(root, 'state-alias');
    for (const [target, alias] of [
      [path.join(root, 'workspace'), workspaceAlias],
      [path.join(root, 'installation'), installationAlias],
      [path.join(root, 'state'), stateAlias],
    ])
      linkDir(target, alias);
    setSandbox({
      workspace: workspaceAlias,
      installation: installationAlias,
      state: stateAlias,
      bwrapPath: path.join(root, 'installation', 'bwrap'),
    });
    const policy = admit(params, root)!;
    setSandbox({ workspace: path.join(root, 'outside'), network: 'open' });
    expect(policy.workspace).toBe(path.join(root, 'workspace'));
    expect(policy.installation).toBe(path.join(root, 'installation'));
    expect(policy.state).toBe(path.join(root, 'state'));
    expect(policy.bwrapPath).toBe(path.join(root, 'installation', 'bwrap'));
    expect(policy.network).toBe('closed');
    expect(Object.isFrozen(policy)).toBe(true);
    expect(policy).not.toHaveProperty('protectedRoots');
  });

  it('canonicalizes workspace-local masks and rejects masks outside it', () => {
    setSandbox({
      maskedPaths: [path.join(root, 'workspace', '.qwen', 'review-leases')],
    });
    const policy = admit(params, root)!;
    expect(policy.maskedPaths).toEqual([
      path.join(root, 'workspace', '.qwen', 'review-leases'),
    ]);
    expect(Object.isFrozen(policy.maskedPaths)).toBe(true);
    setSandbox({ maskedPaths: [path.join(root, 'outside')] });
    expect(() => admit(params, root)).toThrow('inside the workspace');
  });

  it('keeps frontend mode outside core policy admission', () => {
    expect(
      admit({ ...params, bareMode: false, interactive: true }, root),
    ).toBeDefined();
  });

  it('rejects the programmatic legacy bwrap entry without a new policy', () => {
    expect(() =>
      admit(
        {
          ...params,
          shellExecutionSandbox: undefined,
          sandbox: { command: 'bwrap' },
        },
        root,
      ),
    ).toThrow('tools.executionSandbox');
  });

  it.each(LEGACY_ENV)('rejects legacy %s environment', (name) => {
    vi.stubEnv(name, 'bwrap');
    expect(() => admit(params, root)).toThrow('legacy sandbox environment');
  });

  it.each(['SANDBOX', 'QWEN_SANDBOX_NET', 'QWEN_SANDBOX_PROXY_COMMAND'])(
    'ignores empty legacy %s environment',
    (name) => {
      vi.stubEnv(name, '  ');
      expect(() => admit(params, root)).not.toThrow();
    },
  );

  it.each(['false', '0'])('accepts disabled QWEN_SANDBOX=%s', (value) => {
    vi.stubEnv('QWEN_SANDBOX', value);
    expect(() => admit(params, root)).not.toThrow();
  });

  it('rejects a distinct cwd outside the admitted workspace', () => {
    expect(() =>
      admit({ ...params, cwd: path.join(root, 'outside') }, root),
    ).toThrow('admitted workspace');
  });

  it('rejects a missing cwd with the policy error', () => {
    const policy = admit(params, root)!;
    expect(() =>
      assertShellSandboxCwd(policy, path.join(root, 'workspace', 'missing')),
    ).toThrow('admitted workspace');
  });

  it('rejects cwd symlinks into another workspace', () => {
    linkDir(path.join(root, 'outside'), path.join(root, 'workspace', 'link'));
    const policy = admit(params, root)!;
    expect(() =>
      assertShellSandboxCwd(policy, path.join(root, 'workspace', 'link')),
    ).toThrow('admitted workspace');
    expect(() =>
      assertShellSandboxCwd(policy, path.join(root, 'workspace')),
    ).not.toThrow();
  });

  it.each(['runtime', 'config', 'state', 'installation'])(
    'rejects workspace overlap with %s',
    (name) => {
      params.targetDir = path.join(root, name);
      setSandbox({ workspace: params.targetDir });
      expect(() => admit(params, root)).toThrow('overlaps protected');
    },
  );

  it('rejects workspace ancestors and descendants of protected roots', () => {
    const useWorkspace = (dir: string) => {
      params.targetDir = dir;
      params.cwd = dir;
      setSandbox({ workspace: dir });
    };
    useWorkspace(root);
    expect(() => admit(params, root)).toThrow('overlaps protected');

    const nested = path.join(root, 'runtime', 'nested');
    mkdirSync(nested);
    useWorkspace(nested);
    expect(() => admit(params, root)).toThrow('overlaps protected');
  });

  it.each([[['']], [['none']], [[' NONE ']]])(
    'accepts the no-extension override %j',
    (overrideExtensions) => {
      expect(() =>
        admit({ ...params, overrideExtensions }, root),
      ).not.toThrow();
    },
  );

  it('admits direct ACP sessions (experimentalZedIntegration)', () => {
    const admitted = admit(
      { ...params, experimentalZedIntegration: true },
      root,
    );
    expect(admitted?.workspace).toBe(params.shellExecutionSandbox?.workspace);
  });

  it.each<Partial<ConfigParameters>>([
    { provisionalWorkspace: true },
    { sdkMode: true },
    { overrideExtensions: ['extension'] },
    { mcpServers: { x: { command: 'node' } } },
    { topTierMcpServers: { x: { command: 'node' } } },
    { toolDiscoveryCommand: 'node' },
    { toolCallCommand: 'node' },
    { mcpServerCommand: 'node' },
    { lsp: { enabled: true } },
    { sandbox: { command: 'docker' } },
    { agentExecutionBackend: 'container' },
    {
      executionEnvironment: {} as NonNullable<
        ConfigParameters['executionEnvironment']
      >,
    },
    { executionEnvironmentFactory: vi.fn() },
  ])('rejects unsupported startup inputs %j', (overrides) => {
    expect(() => admit({ ...params, ...overrides }, root)).toThrow(
      'does not support',
    );
  });
  it('probes a fixed command and requires a confirmed zero exit receipt', async () => {
    vi.stubGlobal(
      'process',
      Object.create(process, { platform: { value: 'linux' } }),
    );
    const settleProbeWith = (sandboxStatus: object) =>
      executeBwrap.mockResolvedValue({
        result: Promise.resolve({ sandboxStatus }),
      });
    settleProbeWith({ state: 'confirmed', exitCode: 0 });
    const resolved = await probeShellSandbox(admit(params, root)!);
    expect(resolved).toMatchObject({
      effectiveBackend: 'bwrap',
      enforcement: 'full',
    });
    expect(Object.isFrozen(resolved)).toBe(true);
    expect(executeBwrap).toHaveBeenCalledWith(
      expect.anything(),
      {
        executable: '/bin/bash',
        args: ['-c', 'true'],
        cwd: params.targetDir,
        env: { PATH: '/usr/bin:/bin' },
      },
      expect.any(Function),
      expect.any(AbortSignal),
    );
    settleProbeWith({ state: 'unconfirmed' });
    await expect(probeShellSandbox(admit(params, root)!)).rejects.toThrow(
      'capability probe failed',
    );
    expect(executeBwrap).toHaveBeenCalledTimes(2);
  });

  it('falls back from bwrap to Landlock only for an open-network policy', async () => {
    vi.stubGlobal(
      'process',
      Object.create(process, { platform: { value: 'linux' } }),
    );
    params.shellExecutionSandbox = {
      ...params.shellExecutionSandbox!,
      network: 'open',
    };
    executeBwrap.mockRejectedValue(new Error('user namespaces unavailable'));
    probeLandlock.mockResolvedValue({ abi: 6, enforcement: 'partial' });

    const resolved = await probeShellSandbox(admit(params, root)!);

    expect(resolved).toMatchObject({
      effectiveBackend: 'landlock',
      enforcement: 'partial',
      landlockAbi: 6,
    });
    expect(resolved).not.toHaveProperty('requestedBackend');
    expect(probeLandlock).toHaveBeenCalledOnce();
  });

  it('does not weaken an explicit backend or closed-network policy', async () => {
    vi.stubGlobal(
      'process',
      Object.create(process, { platform: { value: 'linux' } }),
    );
    executeBwrap.mockRejectedValue(new Error('bwrap unavailable'));

    params.shellExecutionSandbox = {
      ...params.shellExecutionSandbox!,
      requestedBackend: 'bwrap',
      network: 'open',
    };
    await expect(probeShellSandbox(admit(params, root)!)).rejects.toThrow(
      'bwrap unavailable',
    );
    expect(probeLandlock).not.toHaveBeenCalled();

    params.shellExecutionSandbox = {
      ...params.shellExecutionSandbox!,
      requestedBackend: 'landlock',
      network: 'closed',
    };
    await expect(probeShellSandbox(admit(params, root)!)).rejects.toThrow(
      'cannot enforce network: closed',
    );
    expect(probeLandlock).not.toHaveBeenCalled();
  });

  it('uses an explicit Landlock backend without probing bwrap', async () => {
    vi.stubGlobal(
      'process',
      Object.create(process, { platform: { value: 'linux' } }),
    );
    params.shellExecutionSandbox = {
      ...params.shellExecutionSandbox!,
      requestedBackend: 'landlock',
      network: 'open',
    };
    probeLandlock.mockResolvedValue({ abi: 3, enforcement: 'partial' });

    await expect(
      probeShellSandbox(admit(params, root)!),
    ).resolves.toMatchObject({
      effectiveBackend: 'landlock',
      enforcement: 'partial',
      landlockAbi: 3,
    });
    expect(executeBwrap).not.toHaveBeenCalled();
  });

  it('propagates caller cancellation without trying another backend', async () => {
    vi.stubGlobal(
      'process',
      Object.create(process, { platform: { value: 'linux' } }),
    );
    params.shellExecutionSandbox = {
      ...params.shellExecutionSandbox!,
      network: 'open',
    };
    const controller = new AbortController();
    executeBwrap.mockImplementation(async () => {
      controller.abort(new Error('caller stopped'));
      throw new Error('bwrap stopped');
    });

    await expect(
      probeShellSandbox(admit(params, root)!, controller.signal),
    ).rejects.toThrow('caller stopped');
    expect(probeLandlock).not.toHaveBeenCalled();
  });

  it('aborts a hung capability probe after ten seconds', async () => {
    vi.stubGlobal(
      'process',
      Object.create(process, { platform: { value: 'linux' } }),
    );
    const timeout = new AbortController();
    const timeoutSpy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(timeout.signal);
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    executeBwrap.mockImplementation(
      async (_policy, _command, _output, signal: AbortSignal) => {
        started();
        return {
          result: new Promise((resolve) =>
            signal.addEventListener(
              'abort',
              () =>
                resolve({
                  sandboxStatus: { state: 'unconfirmed' },
                  aborted: true,
                }),
              { once: true },
            ),
          ),
        };
      },
    );
    try {
      const pending = probeShellSandbox(admit(params, root)!);
      await ready;
      timeout.abort();
      await expect(pending).rejects.toThrow('capability probe failed');
      expect(timeoutSpy).toHaveBeenCalledWith(10_000);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('allows IDE diff paths only inside a writable, unmasked workspace', () => {
    const workspace = params.shellExecutionSandbox!.workspace;
    const maskedDir = path.join(workspace, 'secret');
    mkdirSync(maskedDir, { recursive: true });
    params.shellExecutionSandbox = {
      ...params.shellExecutionSandbox!,
      maskedPaths: [maskedDir],
    };
    const writablePolicy = admit(params, root)!;

    expect(
      isShellSandboxWritablePath(
        writablePolicy,
        path.join(workspace, 'src', 'app.ts'),
      ),
    ).toBe(true);
    expect(
      isShellSandboxWritablePath(writablePolicy, path.join(root, 'outside.ts')),
    ).toBe(false);
    expect(
      isShellSandboxWritablePath(
        writablePolicy,
        path.join(maskedDir, 'token.txt'),
      ),
    ).toBe(false);
    expect(isShellSandboxWritablePath(writablePolicy, 'relative.ts')).toBe(
      false,
    );

    const escapingLink = path.join(workspace, 'escape-link');
    symlinkSync(root, escapingLink);
    expect(
      isShellSandboxWritablePath(
        writablePolicy,
        path.join(escapingLink, 'outside.ts'),
      ),
    ).toBe(false);

    params.shellExecutionSandbox = {
      ...params.shellExecutionSandbox!,
      filesystem: 'read-only',
    };
    const readOnlyPolicy = admit(params, root)!;
    expect(
      isShellSandboxWritablePath(
        readOnlyPolicy,
        path.join(workspace, 'src', 'app.ts'),
      ),
    ).toBe(false);
  });
});
