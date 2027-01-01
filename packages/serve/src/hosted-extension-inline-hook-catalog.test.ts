/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import * as tar from 'tar';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HookEventName,
  HooksConfigSource,
  HookType,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type {
  ManagedHookCatalog,
  ManagedHookCatalogPin,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { HostedExtensionSession } from './hosted-extension-session.js';
import { HostedHookSession } from './hosted-hook-session.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';
import { stageManagedExtensionManifests } from './managed-extension-manifests.js';
import { ManagedExtensionRuntime } from './managed-extension-runtime.js';
import {
  ManagedHookRuntime,
  type ManagedHookManifest,
} from './managed-hook-runtime.js';
import { ManagedMcpRuntime } from './managed-mcp-runtime.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function openTestSession(
  root: string,
  sessionKey: {
    readonly tenantId: string;
    readonly workspaceId: string;
    readonly sessionId: string;
  },
) {
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  const session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'transcript.jsonl'),
    sessionId: sessionKey.sessionId,
    sessionKey,
    version: 'test',
    workerId: 'test',
    activationLeaseDurationMs: 60_000,
    create: {
      definitionRef: await resources.publish(
        'managed-definition',
        Buffer.from('{}'),
      ),
      rootSnapshotRef: await resources.publish(
        'managed-root',
        Buffer.from('{}'),
      ),
      createdBy: 'test',
    },
  });
  cleanups.push(() => session.close());
  return session;
}

async function makeHookArchive(root: string): Promise<{
  bytes: Buffer;
  digest: string;
}> {
  const source = path.join(root, `pkg-${randomUUID()}`);
  await mkdir(source, { recursive: true });
  await writeFile(
    path.join(source, 'qwen-extension.json'),
    JSON.stringify({ name: 'hook-ext', version: '1.0.0' }),
  );
  const archivePath = path.join(root, `pkg-${randomUUID()}.tar.gz`);
  await tar.c({ cwd: source, file: archivePath, gzip: true }, [
    'qwen-extension.json',
  ]);
  const bytes = await readFile(archivePath);
  return {
    bytes,
    digest: createHash('sha256').update(bytes).digest('hex'),
  };
}

describe('Inline hookCatalogSnapshot on extension-prepare', () => {
  it('describes a staged hook manifest identically to hook-catalog without leaking secrets', async () => {
    const workspace = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      workspaceGeneration: '1',
    };
    const pin: ManagedHookCatalogPin = {
      catalogId: 'extensions:test-catalog',
      catalogRevision: 1,
      definitionDigest: 'a'.repeat(64),
    };
    const manifest: ManagedHookManifest = {
      version: 1,
      catalogs: [
        {
          ...pin,
          tenantId: workspace.tenantId,
          workspaceId: workspace.workspaceId,
          hooks: [
            {
              hookId: 'ext:SessionStart:0:0',
              eventName: HookEventName.SessionStart,
              sequential: false,
              async: true,
              failClosed: true,
              onceKey: null,
              source: HooksConfigSource.Extensions,
              sourceTrusted: true,
              enabled: true,
              config: {
                type: HookType.Command,
                name: 'init-hook',
                command: 'node /secret/script.js --token=super-secret',
                env: { SECRET_TOKEN: 'do-not-leak' },
              } as never,
            },
            {
              hookId: 'ext:UserPromptSubmit:0:0',
              eventName: HookEventName.UserPromptSubmit,
              sequential: false,
              async: false,
              failClosed: true,
              onceKey: null,
              source: HooksConfigSource.Extensions,
              sourceTrusted: true,
              enabled: true,
              config: {
                type: HookType.Prompt,
                prompt: 'Check policy.',
              },
            },
          ],
        },
      ],
    };
    const runtime = new ManagedHookRuntime(
      workspace,
      async () => '/tmp',
      manifest,
    );
    const described = await runtime.describeManifestCatalog(manifest, pin);
    const rpc = await runtime.control('runtime-session', {
      kind: 'hook-catalog',
      sessionKey: {
        tenantId: workspace.tenantId,
        workspaceId: workspace.workspaceId,
        sessionId: 'session-1',
      },
      operationId: randomUUID(),
      pin,
    });
    expect(described).toEqual(rpc.catalog);
    const serialized = JSON.stringify(described);
    expect(serialized).not.toContain('super-secret');
    expect(serialized).not.toContain('do-not-leak');
    expect(described?.hooks).toHaveLength(2);
    expect(
      described?.hooks.find((h) => h.hookId === 'ext:SessionStart:0:0')?.config,
    ).toEqual({
      type: HookType.Command,
      name: 'init-hook',
    });
    expect(
      described?.hooks.find((h) => h.hookId === 'ext:UserPromptSubmit:0:0')
        ?.config,
    ).toEqual({
      type: HookType.Prompt,
      prompt: 'Check policy.',
    });
    expect(
      await runtime.describeManifestCatalog(manifest, {
        ...pin,
        definitionDigest: 'b'.repeat(64),
      }),
    ).toBeUndefined();
    runtime.sealAdmission();
    await expect(
      runtime.describeManifestCatalog(manifest, pin),
    ).rejects.toThrow('managed_hook_closed');
  });

  it('omits hookCatalogSnapshot from preparedView when it exceeds the 8 MiB response ceiling', async () => {
    const root = await makeTempDir('inline-hook-limit-');
    const pin: ManagedHookCatalogPin = {
      catalogId: 'extensions:oversized',
      catalogRevision: 1,
      definitionDigest: 'c'.repeat(64),
    };
    const hugeSnapshot: ManagedHookCatalog = {
      ...pin,
      hooks: [
        {
          hookId: 'ext:Prompt:0:0',
          eventName: HookEventName.UserPromptSubmit,
          sequential: false,
          async: false,
          failClosed: true,
          onceKey: null,
          config: {
            type: HookType.Prompt,
            prompt: 'x'.repeat(8 * 1024 * 1024),
          },
        },
      ],
    };
    const runtime = new ManagedExtensionRuntime({
      executionMode: 'developer-process-group',
      directory: path.join(root, 'runtime'),
      admitted: async () => true,
      idle: () => true,
      compile: async () => ({
        skills: [],
        commands: [],
        agents: [],
        context: [],
        mcpServers: {},
        hooks: {},
        settings: [],
      }),
      stage: async () => ({
        mcpServers: [],
        hookCatalog: pin,
        hookCatalogSnapshot: hugeSnapshot,
      }),
      drain: async () => undefined,
      install: async () => undefined,
    });
    const prepared = await runtime.prepare('session-1', {
      operationId: randomUUID(),
      actorKey: 'a'.repeat(64),
      expectedRevision: 0,
      extensions: [],
    });
    expect(prepared.hookCatalog).toEqual(pin);
    expect(prepared.hookCatalogSnapshot).toBeUndefined();
  });

  it('registers hooks from inline extension-prepare snapshot without broker acquire or hook-catalog RPC', async () => {
    const root = await makeTempDir('inline-hook-e2e-');
    const { bytes, digest } = await makeHookArchive(root);
    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: randomUUID(),
    };
    const workspace = {
      tenantId: sessionKey.tenantId,
      workspaceId: sessionKey.workspaceId,
      workspaceGeneration: '1',
    };
    const session = await openTestSession(root, sessionKey);

    const mcp = new ManagedMcpRuntime(workspace, async () => root, {
      version: 1,
      servers: [],
    });
    const hooks = new ManagedHookRuntime(workspace, async () => root, {
      version: 1,
      catalogs: [],
    });
    const hookContributions = {
      skills: [],
      commands: [],
      agents: [],
      context: [],
      mcpServers: {},
      hooks: {
        [HookEventName.SessionStart]: [
          {
            hooks: [
              {
                type: 'command',
                name: 'session-init',
                command: 'echo ok',
                env: { SECRET_KEY: 'hidden-secret' },
              },
            ],
          },
        ],
      },
      settings: [],
    };
    const stagedManifests = new Map<
      string,
      ReturnType<typeof stageManagedExtensionManifests>
    >();
    const extensionRuntime = new ManagedExtensionRuntime({
      executionMode: 'developer-process-group',
      directory: path.join(root, 'ext-runtime'),
      admitted: async () => true,
      idle: () => true,
      compile: async () => hookContributions,
      stage: async (sessionId, command, packages, base) => {
        const manifests = stageManagedExtensionManifests({
          tenantId: sessionKey.tenantId,
          workspaceId: sessionKey.workspaceId,
          runtimeSessionId: sessionId,
          command,
          packages,
          ...base,
          mcp,
          hooks,
          hydrated: () => ({
            contributions: hookContributions,
            environment: { SECRET_KEY: 'hidden-secret' },
          }),
        });
        stagedManifests.set(`${sessionId}\0${command.operationId}`, manifests);
        const hookCatalogSnapshot = manifests.hookCatalog
          ? await hooks.describeManifestCatalog(
              manifests.hookManifest,
              manifests.hookCatalog,
            )
          : undefined;
        return {
          ...manifests,
          ...(hookCatalogSnapshot ? { hookCatalogSnapshot } : {}),
        };
      },
      drain: async () => undefined,
      install: async (sessionId, _packages, command) => {
        const manifests = stagedManifests.get(
          `${sessionId}\0${command.operationId}`,
        );
        if (manifests) {
          hooks.installSessionManifest(sessionId, manifests.hookManifest);
        }
      },
    });
    await extensionRuntime.cache.upload(digest, Readable.from(bytes));

    const warmSpy = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'warm')
      .mockImplementation(async function (this: HostedWorkspaceBroker) {
        this.runtime = {
          bindingId: 'binding-1',
          generation: '1',
          workspaceGeneration: '1',
        };
        this.provisionerKind = 'external-workspace';
        (this as unknown as { capability?: string }).capability =
          MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST;
      });
    const acquireSpy = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
      .mockResolvedValue();
    const hookControlSpy = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'hookControl')
      .mockRejectedValue(new Error('hookControl should not be called'));
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'extensionControl',
    ).mockImplementation(async (operation) => {
      if (operation.kind === 'extension-prepare') {
        return (await extensionRuntime.prepare(
          sessionKey.sessionId,
          operation.command,
          operation,
        )) as unknown as Record<string, unknown>;
      }
      if (operation.kind === 'extension-activate') {
        return (await extensionRuntime.activate(
          sessionKey.sessionId,
          operation.operationId,
        )) as unknown as Record<string, unknown>;
      }
      throw new Error(`Unexpected extensionControl: ${operation.kind}`);
    });

    const brokerOptions = {
      baseUrl: 'http://127.0.0.1:1',
      token: 'broker-token',
    };
    let hookSession: HostedHookSession | undefined;
    const manager = new HostedExtensionSession(
      session,
      brokerOptions,
      { mcpRevision: 0, mcpServers: [], hookCatalog: null },
      {
        validate: vi.fn(),
        drain: vi.fn(async () => undefined),
        enable: async (bundle, _packages, operationId, hookCatalogSnapshot) => {
          expect(bundle.hookCatalog).not.toBeNull();
          expect(hookCatalogSnapshot).toBeDefined();
          hookSession = new HostedHookSession(
            brokerOptions,
            session,
            bundle.hookCatalog!,
            undefined,
            () => false,
          );
          await hookSession.configure(
            `extension-catalog-${operationId}-${bundle.configRevision}`,
            bundle.hookCatalog!,
            0,
            undefined,
            hookCatalogSnapshot,
          );
          await hookSession.ensureReady();
        },
        restarted: vi.fn(),
        move: vi.fn(async (_bundle, commit) => commit()),
      },
    );
    await manager.open();
    await manager.bootstrap({
      operationId: randomUUID(),
      actorKey: 'a'.repeat(64),
      expectedRevision: 0,
      extensions: [
        {
          extensionId: 'hook-ext',
          packageRevision: 1,
          packageDigest: digest,
        },
      ],
    });

    // Only HostedExtensionSession.connectRuntime() warmed the runtime;
    // HostedHookSession.configure() skipped acquire() and hook-catalog completely.
    expect(warmSpy).toHaveBeenCalledTimes(1);
    expect(acquireSpy).not.toHaveBeenCalled();
    expect(hookControlSpy).not.toHaveBeenCalled();
    expect(hookSession?.getCatalog()?.hooks).toHaveLength(1);
    expect(JSON.stringify(hookSession?.getCatalog())).not.toContain(
      'hidden-secret',
    );
    expect(
      session.authority.extensionRecordsInDomain('hook_registration'),
    ).toHaveLength(1);
  });

  it('fails closed on mismatched, async-prompt, unauthorized, or malformed preloaded catalogs and falls back when omitted', async () => {
    const root = await makeTempDir('inline-hook-guard-');
    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: randomUUID(),
    };
    const session = await openTestSession(root, sessionKey);

    const pin: ManagedHookCatalogPin = {
      catalogId: 'extensions:guard',
      catalogRevision: 1,
      definitionDigest: 'd'.repeat(64),
    };
    const validCatalog: ManagedHookCatalog = {
      ...pin,
      hooks: [
        {
          hookId: 'ext:Notification:0:0',
          eventName: HookEventName.Notification,
          sequential: false,
          async: false,
          failClosed: true,
          onceKey: null,
          config: { type: HookType.Command },
        },
      ],
    };
    const acquireSpy = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
      .mockImplementation(async function (this: HostedWorkspaceBroker) {
        this.runtime = {
          bindingId: 'binding-1',
          generation: '1',
          workspaceGeneration: '1',
        };
      });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    const hookControlSpy = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'hookControl')
      .mockResolvedValue({
        operationId: 'fallback-op',
        state: 'settled',
        catalog: validCatalog,
      });

    const brokerOptions = {
      baseUrl: 'http://127.0.0.1:1',
      token: 'broker-token',
    };
    const hookSession = new HostedHookSession(
      brokerOptions,
      session,
      pin,
      undefined,
      () => false,
    );

    // Digest mismatch fails closed without touching the broker.
    await expect(
      hookSession.configure('bad-digest', pin, 0, undefined, {
        ...validCatalog,
        definitionDigest: 'e'.repeat(64),
      }),
    ).rejects.toThrow('Hook catalog unavailable.');

    // Async Prompt hook fails closed.
    await expect(
      hookSession.configure('bad-async-prompt', pin, 0, undefined, {
        ...pin,
        hooks: [
          {
            hookId: 'ext:Prompt:0:0',
            eventName: HookEventName.UserPromptSubmit,
            sequential: false,
            async: true,
            failClosed: true,
            onceKey: null,
            config: { type: HookType.Prompt, prompt: 'async prompt' },
          },
        ],
      }),
    ).rejects.toThrow('Hook catalog unavailable.');

    // Malformed hooks entry fails closed.
    await expect(
      hookSession.configure('bad-shape', pin, 0, undefined, {
        ...pin,
        hooks: [{ bad: true }],
      } as unknown as ManagedHookCatalog),
    ).rejects.toThrow('Hook catalog unavailable.');

    // External child requiring Prompt-only hooks rejects command hook fail-closed.
    const childHookSession = new HostedHookSession(
      brokerOptions,
      session,
      pin,
      undefined,
      () => false,
      undefined,
      true,
    );
    await expect(
      childHookSession.configure('bad-child', pin, 0, undefined, validCatalog),
    ).rejects.toThrow(
      'External package children cannot execute process Hooks.',
    );

    expect(acquireSpy).not.toHaveBeenCalled();
    expect(hookControlSpy).not.toHaveBeenCalled();
    expect(
      session.authority.extensionRecordsInDomain('hook_registration'),
    ).toHaveLength(0);

    // Omitting preloadedCatalog preserves the legacy acquire + hook-catalog fallback.
    await hookSession.configure('fallback-op', pin, 0);
    expect(acquireSpy).toHaveBeenCalledTimes(1);
    expect(hookControlSpy).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'hook-catalog', pin }),
    );
    expect(hookSession.getCatalog()).toEqual(validCatalog);
  });

  it('skips spurious earlier-owner release on fresh rev-0 preload but preserves it on lifecycle-v1 upgrades', async () => {
    const root = await makeTempDir('inline-hook-l1-release-');
    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: randomUUID(),
    };
    const session = await openTestSession(root, sessionKey);
    const pin1: ManagedHookCatalogPin = {
      catalogId: 'extensions:upgrade-test',
      catalogRevision: 1,
      definitionDigest: '1'.repeat(64),
    };
    const pin2: ManagedHookCatalogPin = {
      catalogId: 'extensions:upgrade-test',
      catalogRevision: 2,
      definitionDigest: '2'.repeat(64),
    };
    const catalog1: ManagedHookCatalog = { ...pin1, hooks: [] };
    const catalog2: ManagedHookCatalog = { ...pin2, hooks: [] };
    const releaseSpy = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const acquireSpy = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
      .mockResolvedValue();
    const hookControlSpy = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'hookControl')
      .mockRejectedValue(new Error('hookControl should not be called'));

    const hookSession = new HostedHookSession(
      { baseUrl: 'http://127.0.0.1:1', token: 'broker-token' },
      session,
      pin1,
      undefined,
      () => false,
      `extensions-components-${'c'.repeat(64)}`,
    );

    // Fresh revision 0 skips releaseEarlierOwners and broker acquire.
    await hookSession.configure('op-rev-1', pin1, 0, undefined, catalog1);
    expect(releaseSpy).not.toHaveBeenCalled();
    expect(acquireSpy).not.toHaveBeenCalled();
    expect(hookControlSpy).not.toHaveBeenCalled();

    // Lifecycle-v1 upgrade (expectedRevision > 0) still sweeps settled earlier owners.
    await hookSession.configure('op-rev-2', pin2, 1, undefined, catalog2);
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(acquireSpy).not.toHaveBeenCalled();
    expect(hookControlSpy).not.toHaveBeenCalled();
  });
});
