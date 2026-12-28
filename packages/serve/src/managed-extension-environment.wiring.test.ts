/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HookEventName,
  HookType,
  HooksConfigSource,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import {
  MANAGED_RUNTIME_PASSTHROUGH_ENV,
  type ManagedExtensionEnvironmentOptions,
} from './managed-extension-environment.js';
import { ManagedHookRuntime } from './managed-hook-runtime.js';
import { ManagedMcpRuntime } from './managed-mcp-runtime.js';
import {
  runManagedRuntimeAttestationWorker,
  startManagedRuntimeAttestationWorker,
  type ManagedRuntimeWorkerBoot,
} from './managed-runtime-attestation-worker.js';
import {
  registerManagedContextRoutes,
  type ManagedContextPreloadedDependencies,
} from './managed-context-worker.js';
import { managedShellEnvironmentContext } from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-environment.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';
import {
  MANAGED_CONTEXT_PROTOCOL,
  type ManagedContextBoot,
} from './managed-context-envelope.js';
import { ManagedExtensionRuntime } from './managed-extension-runtime.js';
import { setupManagedExtensionContext } from './managed-extension-context-setup.js';
import type { ManagedExtensionProcessOwners } from './managed-extension-process.js';
import type { ManagedRuntimeLedger } from './managed-runtime-ledger.js';
import type {
  ManagedToolExecutor,
  ManagedToolSet,
} from './managed-runtime-tool-executor.js';

const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

function makeGrant(
  domain: 'hook_execution' | 'mcp_configuration',
  operationId: string,
  phase: 'execute' | 'configure',
) {
  return {
    sessionKey: {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: 'logical-session',
    },
    operationId,
    domain,
    operationRevision: 1,
    ownerId: 'harness',
    workspaceGeneration: '1',
    resourceScope: {
      recordRef: {
        resourceId: `record-${operationId}`,
        kind: `managed-${domain}`,
        schemaVersion: 1,
        byteLength: 1,
        digest: 'b'.repeat(64),
      },
      phases: [phase],
    },
    leaseDurationMs: 300_000,
    expiresAt: Date.now() + 300_000,
  };
}

describe('managed extension passthroughEnv wiring', () => {
  it('fails closed in runManagedRuntimeAttestationWorker when QWEN_MANAGED_RUNTIME_PASSTHROUGH_ENV is invalid or sensitive', async () => {
    vi.stubEnv(
      MANAGED_RUNTIME_PASSTHROUGH_ENV,
      'XDG_CONFIG_HOME,OPENAI_API_KEY',
    );
    await expect(
      runManagedRuntimeAttestationWorker('/nonexistent/boot.json'),
    ).rejects.toThrow(
      'Managed Runtime worker passthrough environment allowlist is invalid.',
    );

    vi.stubEnv(MANAGED_RUNTIME_PASSTHROUGH_ENV, 'PYTHONDONTWRITEBYTECODE');
    await expect(
      runManagedRuntimeAttestationWorker(undefined, undefined, {
        standby: true,
      }),
    ).rejects.toThrow(
      'Managed Runtime worker passthrough environment allowlist is invalid.',
    );
  });

  it('fails closed in startManagedRuntimeAttestationWorker on blocked passthroughEnv', async () => {
    const boot: ManagedRuntimeWorkerBoot = {
      type: 'boot',
      version: 1,
      token: 'worker-token',
      runtimeInstanceId: 'runtime',
      runtimeIncarnation: 'incarnation',
      leaseId: 'lease',
      epoch: 1,
      provisionRequestId: 'request',
      tenantId: 'tenant',
      workspaceId: 'workspace',
      workspaceGeneration: '1',
      workspaceCwd: '/workspace',
      capabilityDigest: `sha256:${'a'.repeat(64)}`,
      isolationClass: 'session',
    };
    await expect(
      startManagedRuntimeAttestationWorker(
        boot,
        undefined,
        undefined,
        undefined,
        undefined,
        { passthroughEnv: ['QWEN_MANAGED_RUNTIME_BROKER_TOKEN'] },
      ),
    ).rejects.toThrow(
      'Managed Runtime worker passthrough environment allowlist is invalid.',
    );
  });

  it('threads passthroughEnv from registerManagedContextRoutes into MCP, Hook, and Extension context setup', async () => {
    const mountRoot = await tempDir('managed-ctx-mount-');
    const cacheDirectory = await tempDir('managed-ctx-cache-');
    const boot: ManagedContextBoot = {
      type: 'boot',
      version: 2,
      managedContext: MANAGED_CONTEXT_PROTOCOL,
      token: 'ctx-token',
      runtimeInstanceId: 'runtime',
      runtimeIncarnation: 'incarnation',
      leaseId: 'lease',
      epoch: 1,
      provisionRequestId: 'request',
      tenantId: 'tenant',
      workspaceId: 'workspace',
      workspaceGeneration: '1',
      storageId: 'storage-1',
      mountRoot,
      capabilityDigest: MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
      isolationClass: 'session',
      managedExtensions: {
        enabled: true,
        mode: 'developer-process-group',
        cacheDirectory,
      },
    };

    const mcpEnvOptions: Array<ManagedExtensionEnvironmentOptions | undefined> =
      [];
    const hookEnvOptions: Array<
      ManagedExtensionEnvironmentOptions | undefined
    > = [];
    let setupPassthrough: readonly string[] | undefined;

    class SpyMcpRuntime {
      constructor(
        _workspace: unknown,
        _sessionDirectory: unknown,
        _manifest: unknown,
        _extensionProcesses?: unknown,
        extensionEnvironmentOptions?: ManagedExtensionEnvironmentOptions,
      ) {
        mcpEnvOptions.push(extensionEnvironmentOptions);
      }
      sealAdmission() {}
      close() {
        return Promise.resolve();
      }
      hasActiveFileHistory() {
        return false;
      }
      control() {
        return Promise.resolve({ operationId: 'op', state: 'settled' });
      }
    }

    class SpyHookRuntime {
      constructor(
        _workspace: unknown,
        _sessionDirectory: unknown,
        _manifest: unknown,
        _extensionProcesses?: unknown,
        extensionEnvironmentOptions?: ManagedExtensionEnvironmentOptions,
      ) {
        hookEnvOptions.push(extensionEnvironmentOptions);
      }
      sealAdmission() {}
      close() {
        return Promise.resolve();
      }
      control() {
        return Promise.resolve({ operationId: 'op', state: 'settled' });
      }
    }

    const fakeLedger = {
      watch() {},
      close() {},
    } as unknown as ManagedRuntimeLedger;

    const preloaded = {
      mcpModule: {
        ManagedMcpRuntime: SpyMcpRuntime,
        loadManagedMcpManifest: () => ({ version: 1, servers: [] }),
      },
      hookModule: {
        ManagedHookRuntime: SpyHookRuntime,
        loadManagedHookManifest: () => ({ version: 1, catalogs: [] }),
      },
      extensionModule: {
        createManagedExtensionProcessOwners: () => ({
          journalId: 'journal-1',
          stopAll: async () => [],
        }),
        setupManagedExtensionContext: (params: {
          passthroughEnv?: readonly string[];
        }) => {
          setupPassthrough = params.passthroughEnv;
          return {
            extensionRuntime: {
              isChanging: () => false,
              closeSkillSnapshots: async () => {},
            },
            extensionToolSet: async () => {
              throw new Error('unused');
            },
          };
        },
      },
    } as unknown as ManagedContextPreloadedDependencies;

    const executor = registerManagedContextRoutes(
      express(),
      boot,
      undefined,
      undefined,
      undefined,
      fakeLedger,
      'external',
      undefined,
      false,
      preloaded,
      { passthroughEnv: ['XDG_CONFIG_HOME', 'MYCLI_CONFIG_DIR'] },
    );
    try {
      expect(mcpEnvOptions).toEqual([
        { passthroughEnv: ['XDG_CONFIG_HOME', 'MYCLI_CONFIG_DIR'] },
      ]);
      expect(hookEnvOptions).toEqual([
        { passthroughEnv: ['XDG_CONFIG_HOME', 'MYCLI_CONFIG_DIR'] },
      ]);
      expect(setupPassthrough).toEqual(['XDG_CONFIG_HOME', 'MYCLI_CONFIG_DIR']);
    } finally {
      await executor.close();
    }
  });

  it('forwards allowlisted container env vars to extension command hooks while stripping unallowlisted and sensitive vars', async () => {
    const directory = await tempDir('managed-hook-pass-');
    vi.stubEnv('XDG_CONFIG_HOME', '/etc/sandbox/xdg');
    vi.stubEnv('MYCLI_CONFIG_DIR', '/opt/mycli');
    vi.stubEnv('UNLISTED_CONTAINER_VAR', 'should-strip');
    vi.stubEnv('OPENAI_API_KEY', 'sk-should-strip');

    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const extensionProcesses = {
      start: vi.fn(
        async (input: {
          executable: string;
          args: readonly string[];
          cwd: string;
          env: NodeJS.ProcessEnv;
        }) => {
          capturedEnv = input.env;
          const child = spawn(input.executable, [...input.args], {
            cwd: input.cwd,
            env: input.env,
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          return { ownerId: 'hook-owner', child };
        },
      ),
      stop: vi.fn(async () => ({
        ownerId: 'hook-owner',
        sessionId: 'logical-session',
        configRevision: 1,
        mode: 'linux-cgroup' as const,
        scope: 'process_tree' as const,
        state: 'stopped' as const,
      })),
    } as unknown as ManagedExtensionProcessOwners;

    const hookEntry = {
      hookId: 'ext-hook-1',
      eventName: HookEventName.PreToolUse,
      source: HooksConfigSource.Extensions,
      sequential: false,
      onceKey: null,
      failClosed: false,
      async: false,
      config: {
        type: HookType.Command as const,
        command:
          'printf "%s|%s|%s" "$XDG_CONFIG_HOME" "$MYCLI_CONFIG_DIR" "$UNLISTED_CONTAINER_VAR"',
      },
    };
    const definitionDigest = createHash('sha256')
      .update(JSON.stringify([hookEntry]))
      .digest('hex');

    const runtime = new ManagedHookRuntime(
      {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        workspaceGeneration: '1',
      },
      async () => directory,
      {
        version: 1,
        catalogs: [
          {
            tenantId: 'tenant',
            workspaceId: 'workspace',
            catalogId: 'hooks',
            catalogRevision: 1,
            definitionDigest,
            hooks: [hookEntry],
          },
        ],
      },
      extensionProcesses,
      { passthroughEnv: ['XDG_CONFIG_HOME', 'MYCLI_CONFIG_DIR'] },
    );

    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: 'logical-session',
    };
    const view = await runtime.control('runtime-session', {
      kind: 'hook-execute',
      operationId: 'op-hook-1',
      sessionKey,
      pin: { catalogId: 'hooks', catalogRevision: 1, definitionDigest },
      hookId: 'ext-hook-1',
      grant: makeGrant('hook_execution', 'op-hook-1', 'execute'),
      input: {
        session_id: 'logical-session',
        cwd: directory,
        transcript_path: '',
        hook_event_name: HookEventName.PreToolUse,
        timestamp: new Date().toISOString(),
        tool_name: 'run_shell_command',
        tool_input: {},
      },
    });
    expect(view.state).toBe('settled');
    expect(view.result?.stdout).toBe('/etc/sandbox/xdg|/opt/mycli|');
    expect(capturedEnv?.['XDG_CONFIG_HOME']).toBe('/etc/sandbox/xdg');
    expect(capturedEnv?.['MYCLI_CONFIG_DIR']).toBe('/opt/mycli');
    expect(capturedEnv?.['PYTHONDONTWRITEBYTECODE']).toBe('1');
    expect(capturedEnv?.['UNLISTED_CONTAINER_VAR']).toBeUndefined();
    expect(capturedEnv?.['OPENAI_API_KEY']).toBeUndefined();
    await runtime.close();
  });

  it('forwards allowlisted container env vars to extension stdio MCP servers while stripping unallowlisted and sensitive vars', async () => {
    const directory = await tempDir('managed-mcp-pass-');
    vi.stubEnv('XDG_CONFIG_HOME', '/etc/sandbox/xdg');
    vi.stubEnv('MYCLI_CONFIG_DIR', '/opt/mycli');
    vi.stubEnv('UNLISTED_CONTAINER_VAR', 'should-strip');
    vi.stubEnv('OPENAI_API_KEY', 'sk-should-strip');

    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const extensionProcesses = {
      start: vi.fn(async (input: { env: NodeJS.ProcessEnv }) => {
        capturedEnv = input.env;
        throw new Error('stop-after-env-capture');
      }),
      stop: vi.fn(async () => ({
        ownerId: 'mcp-owner',
        sessionId: 'logical-session',
        configRevision: 1,
        mode: 'developer-process-group' as const,
        scope: 'process_group' as const,
        state: 'stopped' as const,
      })),
    } as unknown as ManagedExtensionProcessOwners;

    const definitionDigest = createHash('sha256')
      .update('mcp-def-1')
      .digest('hex');
    const runtime = new ManagedMcpRuntime(
      {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        workspaceGeneration: '1',
      },
      async () => directory,
      {
        version: 1,
        servers: [
          {
            tenantId: 'tenant',
            workspaceId: 'workspace',
            serverId: 'ext:tool',
            serverRevision: 1,
            definitionDigest,
            transport: 'stdio',
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
            env: { EXT_DECLARED: 'yes' },
          },
        ],
      },
      extensionProcesses,
      { passthroughEnv: ['XDG_CONFIG_HOME', 'MYCLI_CONFIG_DIR'] },
    );

    await runtime.control('runtime-session', {
      kind: 'mcp-configure',
      operationId: 'op-mcp-1',
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: 'logical-session',
      },
      configRevision: 1,
      serverId: 'ext:tool',
      serverRevision: 1,
      definitionDigest,
      grant: makeGrant('mcp_configuration', 'op-mcp-1', 'configure'),
    });
    await vi.waitFor(() => {
      expect(capturedEnv).toBeDefined();
    });
    expect(capturedEnv?.['XDG_CONFIG_HOME']).toBe('/etc/sandbox/xdg');
    expect(capturedEnv?.['MYCLI_CONFIG_DIR']).toBe('/opt/mycli');
    expect(capturedEnv?.['EXT_DECLARED']).toBe('yes');
    expect(capturedEnv?.['PYTHONDONTWRITEBYTECODE']).toBe('1');
    expect(capturedEnv?.['UNLISTED_CONTAINER_VAR']).toBeUndefined();
    expect(capturedEnv?.['OPENAI_API_KEY']).toBeUndefined();
    await runtime.close();
  });

  it('forwards allowlisted container env vars through setupManagedExtensionContext into runManagedExtensionShell', async () => {
    const mountRoot = await tempDir('managed-ext-shell-mount-');
    const cacheDirectory = await tempDir('managed-ext-shell-cache-');
    const boot: ManagedContextBoot = {
      type: 'boot',
      version: 2,
      managedContext: MANAGED_CONTEXT_PROTOCOL,
      token: 'ctx-token',
      runtimeInstanceId: 'runtime',
      runtimeIncarnation: 'incarnation',
      leaseId: 'lease',
      epoch: 1,
      provisionRequestId: 'request',
      tenantId: 'tenant',
      workspaceId: 'workspace',
      workspaceGeneration: '1',
      storageId: 'storage-1',
      mountRoot,
      capabilityDigest: MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
      isolationClass: 'session',
      managedExtensions: {
        enabled: true,
        mode: 'developer-process-group',
        cacheDirectory,
      },
    };

    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const extensionProcesses = {
      journalId: 'journal-shell',
      start: vi.fn(
        async (input: {
          executable: string;
          args: readonly string[];
          cwd: string;
          env: NodeJS.ProcessEnv;
        }) => {
          capturedEnv = input.env;
          const child = spawn(input.executable, [...input.args], {
            cwd: input.cwd,
            env: input.env,
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          return { ownerId: 'shell-owner', child };
        },
      ),
      stop: vi.fn(async () => ({
        ownerId: 'shell-owner',
        sessionId: 'logical-session',
        configRevision: 1,
        mode: 'developer-process-group' as const,
        scope: 'process_group' as const,
        state: 'stopped' as const,
      })),
      stopAll: vi.fn(async () => []),
    } as unknown as ManagedExtensionProcessOwners;

    const binding = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      workspaceGeneration: '1',
      storageId: 'storage-1',
      cwdRelative: '.',
      contextRevision: '1',
      contextConfigRef: 'workspace',
    };

    const { extensionRuntime, extensionToolSet } = setupManagedExtensionContext(
      {
        app: express(),
        boot,
        extensionConfiguration: boot.managedExtensions!,
        extensionProcesses,
        mcp: {
          hasExtensionPendingOperations: () => false,
          hasUnsettledExtensionOperations: () => false,
        } as unknown as ManagedMcpRuntime,
        hooks: {
          hasExtensionHolds: () => false,
          hasUnsettledExtensionOperations: () => false,
        } as unknown as ManagedHookRuntime,
        executor: {
          attachExtensionLifecycle: () => {},
          isSessionConfigurationIdle: () => true,
          admitsProjectSkillPath: () => true,
          execute: vi.fn(),
          acknowledge: vi.fn(),
          cancel: vi.fn(),
          retireSsh: vi.fn(),
        } as unknown as ManagedToolExecutor,
        mount: { resolve: async () => mountRoot },
        installations: { installed: () => binding },
        activations: { isActive: () => true },
        requiresActivation: false,
        transport: 'external',
        passthroughEnv: ['XDG_CONFIG_HOME', 'MYCLI_CONFIG_DIR'],
        admissionOpen: () => true,
        runtimeSessionKey: (_instance, sessionId) => sessionId,
        getHostEnv: () => ({
          PATH: process.env['PATH'] ?? '/usr/bin:/bin',
          HOME: '/container/home',
          XDG_CONFIG_HOME: '/etc/sandbox/xdg',
          MYCLI_CONFIG_DIR: '/opt/mycli',
          UNLISTED_CONTAINER_VAR: 'should-strip',
          OPENAI_API_KEY: 'sk-should-strip',
        }),
        acquireToolSetCache: async () => undefined,
        trackExtensionAssetKey: () => {},
      },
    );

    // Bind the logical session context via the runtime's bindContext hook.
    const runtimeAny = extensionRuntime as unknown as {
      dependencies: {
        bindContext: (sessionId: string, value: unknown) => Promise<void>;
      };
    };
    await runtimeAny.dependencies.bindContext('logical-session', binding);
    vi.spyOn(
      ManagedExtensionRuntime.prototype,
      'getToolContext',
    ).mockResolvedValue({
      assetRoot: mountRoot,
      environment: { EXT_VAR: 'from-ext' },
    });
    vi.spyOn(ManagedExtensionRuntime.prototype, 'isChanging').mockReturnValue(
      false,
    );

    const pin = {
      extensionId: 'ext-one',
      packageRevision: 1,
      packageDigest: 'a'.repeat(64),
    };
    const baseToolSet: ManagedToolSet = {
      sessionId: 'runtime-session',
      directory: mountRoot,
      admitsDirectory: () => true,
      tools: new Map(),
    };
    const toolSet = await extensionToolSet(
      {
        sessionId: 'runtime-session',
        promptId: 'prompt-1',
        callId: 'call-1',
        argsDigest: 'b'.repeat(64),
      },
      {
        toolName: 'run_shell_command',
        input: {
          command:
            'printf "%s|%s|%s|%s|%s" "$HOME" "$XDG_CONFIG_HOME" "$MYCLI_CONFIG_DIR" "$EXT_VAR" "$UNLISTED_CONTAINER_VAR"',
          managedExtension: {
            harnessSessionId: 'logical-session',
            configRevision: 1,
            pin,
          },
        },
      },
      () => true,
      async () => baseToolSet,
    );

    const managed = await managedShellEnvironmentContext.run(
      { EXT_VAR: 'from-session', XDG_CONFIG_HOME: null },
      () =>
        toolSet.runShell!(
          {
            command:
              'printf "%s|%s|%s" "$HOME" "${XDG_CONFIG_HOME-unset}" "$EXT_VAR"',
          },
          new AbortController().signal,
        ),
    );
    expect(managed.llmContent).toBe('/container/home|unset|from-session');

    const result = await toolSet.runShell!(
      {
        command:
          'printf "%s|%s|%s|%s|%s" "$HOME" "$XDG_CONFIG_HOME" "$MYCLI_CONFIG_DIR" "$EXT_VAR" "$UNLISTED_CONTAINER_VAR"',
      },
      new AbortController().signal,
    );
    expect(result.llmContent).toBe(
      '/container/home|/etc/sandbox/xdg|/opt/mycli|from-ext|',
    );
    expect(capturedEnv?.['XDG_CONFIG_HOME']).toBe('/etc/sandbox/xdg');
    expect(capturedEnv?.['MYCLI_CONFIG_DIR']).toBe('/opt/mycli');
    expect(capturedEnv?.['HOME']).toBe('/container/home');
    expect(capturedEnv?.['PYTHONDONTWRITEBYTECODE']).toBe('1');
    expect(capturedEnv?.['UNLISTED_CONTAINER_VAR']).toBeUndefined();
    expect(capturedEnv?.['OPENAI_API_KEY']).toBeUndefined();
  });
});
