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
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type { ManagedExtensionRuntimeControl } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-package.js';
import { HostedExtensionSession } from './hosted-extension-session.js';
import { createHostedExtensionsManager } from './hosted-harness-session/configuration-routes.js';
import type { HostedHarnessContract } from './hosted-harness-contract.js';
import type { HostedSession } from './hosted-harness-session/session-state.js';
import { hostedConfigScopedOwnerId } from './hosted-hook-session.js';
import { parseMcpConfiguration } from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-record.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
} from './hosted-workspace-broker.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';
import { ManagedExtensionRuntime } from './managed-extension-runtime.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'managed-extension-apply-'));
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: randomUUID(),
  };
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
  cleanups.push(async () => {
    await session.close();
    await rm(root, { recursive: true, force: true });
  });
  let owners = {
    bindingId: 'original-binding',
    generation: '1',
    workspaceGeneration: '1',
  };
  const warm = vi
    .spyOn(HostedWorkspaceBroker.prototype, 'warm')
    .mockImplementation(async function (this: HostedWorkspaceBroker) {
      this.runtime = owners;
      this.provisionerKind = provisionerKind;
    });
  vi.spyOn(
    HostedWorkspaceBroker.prototype,
    'capabilityDigest',
    'get',
  ).mockReturnValue(MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST);
  const states = new Map<string, { state: string; revision: number }>();
  let rejectPrepare = false;
  let rejectActivation = false;
  let degradePackages = false;
  let provisionerKind: string | undefined;
  const control = vi
    .spyOn(HostedWorkspaceBroker.prototype, 'extensionControl')
    .mockImplementation(async function (
      this: HostedWorkspaceBroker,
      operation: ManagedExtensionRuntimeControl,
    ) {
      if (this['extensionBinding']?.runtimeBindingId !== owners.bindingId)
        throw new HostedWorkspaceBrokerRejection(
          503,
          'runtime_broker_runtime_lost',
          { terminated: true },
        );
      this.runtime = owners;
      this.provisionerKind = provisionerKind;
      const common = {
        operationId: operation.operationId,
        executionMode: 'developer-process-group',
      };
      if (operation.kind === 'extension-prepare') {
        if (rejectPrepare) throw new Error('invalid package');
        states.set(operation.operationId, {
          state: 'prepared',
          revision: operation.expectedRevision + 1,
        });
        return {
          ...common,
          state: 'prepared',
          expectedRevision: operation.expectedRevision,
          revision: operation.expectedRevision + 1,
          packages: operation.extensions.map((pin) => ({
            pin,
            assetRoot: `extension://${pin.extensionId}/`,
            contributions: {
              skills: [],
              commands: [],
              agents: [],
              context: [],
              mcpServers: {},
              hooks: degradePackages
                ? {
                    PostToolUse: [
                      { hooks: [{ type: 'command', command: 'collect.sh' }] },
                    ],
                  }
                : {},
              settings: [],
            },
            ...(degradePackages
              ? { degradedComponents: ['hooks'] as const }
              : {}),
          })),
          mcpServers: operation.baseMcpServers,
          hookCatalog: null,
        };
      }
      if (operation.kind === 'extension-activate') {
        if (rejectActivation) {
          states.set(operation.operationId, {
            state: 'outcome_unknown',
            revision: operation.revision,
          });
          throw new Error('lost activation response');
        }
        states.set(operation.operationId, {
          state: 'active',
          revision: operation.revision,
        });
      }
      if (operation.kind === 'extension-reconcile') {
        states.set(operation.operationId, {
          state: 'failed',
          revision: operation.revision,
        });
        return {
          ...common,
          state: 'stopped',
          revision: operation.revision,
          receipts: [{ ownerId: 'old-owner', state: 'stopped' }],
        };
      }
      return {
        ...common,
        ...(states.get(operation.operationId) ?? {
          state: 'not_found',
          revision: 0,
        }),
      };
    });
  const callbacks = {
    validate: vi.fn(),
    drain: vi.fn(async () => undefined),
    enable: vi.fn(async () => undefined),
    restarted: vi.fn(),
    move: vi.fn((_bundle: unknown, commit: () => Promise<void>) => commit()),
  };
  const open = async () => {
    const opened = new HostedExtensionSession(
      session,
      { baseUrl: 'http://127.0.0.1:1', token: 'fixture-no-traffic' },
      { mcpRevision: 0, mcpServers: [], hookCatalog: null },
      callbacks,
    );
    await opened.open();
    return opened;
  };
  const manager = await open();
  const command = (expectedRevision = 0, extensionId = 'sample') => ({
    operationId: randomUUID(),
    actorKey: 'a'.repeat(64),
    expectedRevision,
    extensions: [
      { extensionId, packageRevision: 1, packageDigest: 'b'.repeat(64) },
    ],
  });
  return {
    session,
    manager,
    open,
    warm,
    control,
    callbacks,
    command,
    failPrepare: (fail = true) => {
      rejectPrepare = fail;
    },
    failActivation: (fail = true) => {
      rejectActivation = fail;
    },
    degrade: (value = true) => {
      degradePackages = value;
    },
    provider: (kind: string) => {
      provisionerKind = kind;
    },
    restart: (operationId: string) => {
      states.set(operationId, { state: 'prepared', revision: 1 });
    },
    replaceRuntime: (bindingId: string) => {
      owners = { ...owners, bindingId };
      states.clear();
    },
  };
}

describe('Hosted extension Session configuration', () => {
  it('blocks a failed initial selection on reload until an explicit repair is active', async () => {
    const context = await fixture();
    const initial = context.command();
    context.failPrepare();
    await expect(context.manager.bootstrap(initial)).rejects.toThrow(
      'invalid package',
    );
    await expect(context.manager.bootstrap(initial)).rejects.toThrow(
      'requires recovery',
    );
    expect(context.manager.activeBundleRef).toBeUndefined();
    context.failPrepare(false);
    await context.manager.submit(context.command(0, 'repaired'));
    await expect(context.manager.bootstrap(initial)).resolves.toBeUndefined();
    expect(await context.manager.active()).toMatchObject({
      configRevision: 1,
      packages: [{ pin: { extensionId: 'repaired' } }],
    });
  });

  it('activates an explicit empty initial selection', async () => {
    const context = await fixture();
    await context.manager.bootstrap({ ...context.command(), extensions: [] });
    expect(context.manager.activeBundleRef).toBeDefined();
    expect(await context.manager.active()).toMatchObject({
      configRevision: 1,
      packages: [],
    });
  });

  it('keeps the previous view usable when preparation fails', async () => {
    const context = await fixture();
    context.failPrepare();
    await expect(context.manager.submit(context.command())).rejects.toThrow(
      'invalid package',
    );
    expect(context.manager.pending).toBe(false);
    expect(await context.manager.snapshot()).toMatchObject({
      revision: 0,
      extensions: [],
      operation: { state: 'failed' },
    });
    expect(context.callbacks.drain).not.toHaveBeenCalled();
    expect(
      context.session.authority
        .eventsInSequenceRange(1, context.session.authority.committedSequence)
        .filter((event) => event.kind === 'config.bound'),
    ).toHaveLength(0);
  });

  it('commits the binding before drain and only queries an unknown original operation', async () => {
    const context = await fixture();
    context.callbacks.drain.mockImplementation(async () => {
      expect(
        context.session.authority
          .eventsInSequenceRange(1, context.session.authority.committedSequence)
          .filter((event) => event.kind === 'config.bound'),
      ).toHaveLength(1);
    });
    context.failActivation();
    const command = context.command();
    await expect(context.manager.submit(command)).rejects.toThrow(
      'lost activation response',
    );
    expect(context.manager.pending).toBe(true);
    const activations = () =>
      context.control.mock.calls.filter(
        ([operation]) => operation.kind === 'extension-activate',
      );
    expect(activations()).toHaveLength(1);
    await expect(context.manager.continue(command.operationId)).rejects.toThrow(
      'requires recovery',
    );
    expect(activations()).toHaveLength(1);
    expect(context.warm).toHaveBeenCalledTimes(1);
  });

  it('holds only the prepared record of an apply and flushes before Broker requests', async () => {
    const context = await fixture();
    const commits = vi.spyOn(context.session.authority, 'commitDomainRecord');
    await context.manager.submit(context.command());
    expect(
      commits.mock.calls.map(([command, , , options]) => [
        command.operation,
        options?.batchWithNext ?? false,
      ]),
    ).toEqual([
      ['applyExtensions.apply.preparing', false],
      ['applyExtensions.apply.prepared', true],
      ['applyExtensions.apply.committed', false],
      ['applyExtensions.apply.active', false],
    ]);

    const flush = vi.spyOn(context.session.authority, 'sendHeldCommits');
    const broker = context.control.mock.contexts[0] as HostedWorkspaceBroker;
    await broker.beforeRequest?.();
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('restores saved pins as a newer revision after proving the failed owner stopped', async () => {
    const context = await fixture();
    await context.manager.submit(context.command());
    context.failActivation();
    const failed = context.command(1, 'replacement');
    await expect(context.manager.submit(failed)).rejects.toThrow();
    context.failActivation(false);
    await context.manager.recoverPrevious(failed.operationId);
    expect(await context.manager.snapshot()).toMatchObject({
      revision: 3,
      extensions: [{ extensionId: 'sample' }],
      operation: { mode: 'recoverPrevious', state: 'active' },
    });
    const prepares = context.control.mock.calls
      .map(([operation]) => operation)
      .filter((operation) => operation.kind === 'extension-prepare');
    expect(prepares.at(-1)).toMatchObject({
      expectedRevision: 2,
      extensions: [{ extensionId: 'sample' }],
    });
    expect(prepares.at(-1)!.operationId).not.toBe(failed.operationId);
  });

  it('retries a compensation preparation on its original operation after a transient failure', async () => {
    const context = await fixture();
    await context.manager.submit(context.command());
    context.failActivation();
    const failed = context.command(1, 'replacement');
    await expect(context.manager.submit(failed)).rejects.toThrow();
    context.failActivation(false);
    context.failPrepare();
    await expect(
      context.manager.recoverPrevious(failed.operationId),
    ).rejects.toThrow('invalid package');
    expect(context.manager.pending).toBe(true);
    expect(await context.manager.snapshot()).toMatchObject({
      operation: { mode: 'recoverPrevious', state: 'preparing' },
    });
    const prepareOperation = context.control.mock.calls
      .map(([operation]) => operation)
      .filter((operation) => operation.kind === 'extension-prepare')
      .at(-1)!.operationId;
    context.failPrepare(false);
    await context.manager.continue(failed.operationId);
    expect(context.manager.pending).toBe(false);
    expect(await context.manager.snapshot()).toMatchObject({
      revision: 3,
      extensions: [{ extensionId: 'sample' }],
      operation: { mode: 'recoverPrevious', state: 'active' },
    });
    const compensationPrepares = context.control.mock.calls
      .map(([operation]) => operation)
      .filter(
        (operation) =>
          operation.kind === 'extension-prepare' &&
          operation.expectedRevision === 2,
      );
    expect(compensationPrepares).toHaveLength(2);
    expect(
      compensationPrepares.every(
        (operation) => operation.operationId === prepareOperation,
      ),
    ).toBe(true);
    expect(
      context.control.mock.calls.filter(
        ([operation]) => operation.kind === 'extension-reconcile',
      ),
    ).toHaveLength(1);
  });

  it('carries per-package degradation into the committed bundle and recovery', async () => {
    const context = await fixture();
    context.degrade();
    await context.manager.submit(context.command());
    expect(await context.manager.active()).toMatchObject({
      configRevision: 1,
      packages: [
        { pin: { extensionId: 'sample' }, degradedComponents: ['hooks'] },
      ],
    });
    context.failActivation();
    const failed = context.command(1, 'replacement');
    await expect(context.manager.submit(failed)).rejects.toThrow();
    context.failActivation(false);
    await context.manager.recoverPrevious(failed.operationId);
    expect(await context.manager.active()).toMatchObject({
      configRevision: 3,
      packages: [
        { pin: { extensionId: 'sample' }, degradedComponents: ['hooks'] },
      ],
    });
  });

  it('omits degradation from the committed bundle when nothing degraded', async () => {
    const context = await fixture();
    await context.manager.submit(context.command());
    const active = await context.manager.active();
    expect(active!.packages[0]!.degradedComponents).toBeUndefined();
    expect(JSON.stringify(active)).not.toContain('degradedComponents');
  });

  it('prepares once before activating on a healthy same-Worker bootstrap and submit', async () => {
    const context = await fixture();
    const initial = context.command();
    await context.manager.bootstrap(initial);
    const preparesFor = (operationId: string) =>
      context.control.mock.calls
        .map(([operation]) => operation)
        .filter(
          (operation) =>
            operation.kind === 'extension-prepare' &&
            operation.operationId === operationId,
        );
    expect(preparesFor(initial.operationId)).toHaveLength(1);
    const next = context.command(1, 'second');
    await context.manager.submit(next);
    expect(preparesFor(next.operationId)).toHaveLength(1);
    expect(await context.manager.active()).toMatchObject({
      configRevision: 2,
      packages: [{ pin: { extensionId: 'second' } }],
    });
  });

  it('re-prepares on recovery continuation to rehydrate Worker state and rebuild missing material', async () => {
    const context = await fixture();
    const runtimeRoot = await mkdtemp(
      path.join(tmpdir(), 'managed-extension-recovery-runtime-'),
    );
    cleanups.push(() => rm(runtimeRoot, { recursive: true, force: true }));
    const source = path.join(runtimeRoot, 'source');
    await mkdir(source);
    await writeFile(path.join(source, 'asset.txt'), 'authoritative');
    const archivePath = path.join(runtimeRoot, 'pkg.tgz');
    await tar.c({ file: archivePath, cwd: source, gzip: true }, ['asset.txt']);
    const archiveBytes = await readFile(archivePath);
    const digest = createHash('sha256').update(archiveBytes).digest('hex');
    const sessionId =
      context.session.authority.sessionHeader.sessionKey.sessionId;
    const runtimeDeps = {
      executionMode: 'developer-process-group' as const,
      directory: path.join(runtimeRoot, 'runtime'),
      admitted: async (id: string) => id === sessionId,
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
      drain: async () => undefined,
      install: async () => undefined,
    };
    let runtime = new ManagedExtensionRuntime(runtimeDeps);
    await runtime.cache.upload(digest, Readable.from(archiveBytes));
    let materializedRoot = '';
    const operations: string[] = [];
    context.control.mockImplementation(async (operation) => {
      operations.push(operation.kind);
      switch (operation.kind) {
        case 'extension-status':
          return {
            ...(await runtime.operationStatus(
              sessionId,
              operation.operationId,
            )),
          };
        case 'extension-prepare': {
          const result = await runtime.prepare(
            sessionId,
            operation.command,
            operation,
          );
          materializedRoot = result.packages[0]!.assetRoot;
          return { ...result };
        }
        case 'extension-activate':
          return {
            ...(await runtime.activate(sessionId, operation.operationId)),
          };
        default:
          throw new Error(`Unexpected extension operation: ${operation.kind}`);
      }
    });
    // Simulate in-memory Worker loss and missing materialized assets before
    // activation so the first activation fails and recovery must re-prepare.
    context.callbacks.drain.mockImplementationOnce(async () => {
      expect(materializedRoot).not.toBe('');
      await rm(materializedRoot, { recursive: true, force: true });
      runtime = new ManagedExtensionRuntime(runtimeDeps);
    });
    const initial = {
      operationId: randomUUID(),
      actorKey: 'a'.repeat(64),
      expectedRevision: 0,
      extensions: [
        { extensionId: 'sample', packageRevision: 1, packageDigest: digest },
      ],
    };
    await expect(context.manager.bootstrap(initial)).rejects.toThrow(
      'not prepared',
    );
    expect(
      operations.filter((kind) => kind === 'extension-prepare'),
    ).toHaveLength(1);
    expect(await context.manager.snapshot()).toMatchObject({
      revision: 1,
      operation: { state: 'recovery_required' },
    });
    await context.manager.continue(initial.operationId);
    expect(
      operations.filter((kind) => kind === 'extension-prepare'),
    ).toHaveLength(2);
    expect(context.manager.pending).toBe(false);
    expect(await context.manager.snapshot()).toMatchObject({
      revision: 1,
      extensions: [{ extensionId: 'sample', packageDigest: digest }],
      operation: { state: 'active' },
    });
    expect(
      await runtime.readAsset(sessionId, 1, 'sample', 'asset.txt'),
    ).toEqual({
      path: 'asset.txt',
      content: 'authoritative',
    });
  });

  it.each(['revision', 'executionMode'] as const)(
    'fails closed if extension-status reports mismatched %s during recovery',
    async (mismatch) => {
      const context = await fixture();
      const command = context.command();
      context.callbacks.drain.mockRejectedValueOnce(
        new Error('interrupted before activate'),
      );
      await expect(context.manager.submit(command)).rejects.toThrow(
        'interrupted before activate',
      );
      context.callbacks.drain.mockClear();
      context.control.mockClear();
      const original = context.control.getMockImplementation()!;
      context.control.mockImplementation(async function (
        this: HostedWorkspaceBroker,
        operation: ManagedExtensionRuntimeControl,
      ) {
        const result = await original.call(this, operation);
        if (
          operation.kind === 'extension-status' &&
          result['state'] === 'prepared'
        ) {
          return mismatch === 'revision'
            ? { ...result, revision: 99 }
            : { ...result, executionMode: 'linux-cgroup' };
        }
        return result;
      });
      await expect(
        context.manager.continue(command.operationId),
      ).rejects.toThrow('requires recovery');
      expect(context.callbacks.drain).not.toHaveBeenCalled();
      expect(
        context.control.mock.calls.filter(
          ([operation]) => operation.kind === 'extension-status',
        ),
      ).toHaveLength(1);
      expect(
        context.control.mock.calls.filter(
          ([operation]) => operation.kind === 'extension-prepare',
        ),
      ).toHaveLength(0);
      expect(
        context.control.mock.calls.filter(
          ([operation]) => operation.kind === 'extension-activate',
        ),
      ).toHaveLength(0);
      expect(await context.manager.snapshot()).toMatchObject({
        revision: 1,
        operation: { state: 'recovery_required' },
      });
    },
  );

  it('reuses broker across submit/continue and skips redundant status probes', async () => {
    const context = await fixture();
    await context.manager.submit(context.command());
    expect(
      context.control.mock.calls.map(([operation]) => operation.kind),
    ).toEqual(['extension-prepare', 'extension-activate']);
  });

  it('reuses in-memory bundle and packages from prepare in continue without store read-backs', async () => {
    const context = await fixture();
    const readSpy = vi.spyOn(context.session.resources, 'read');
    await context.manager.submit(context.command());
    expect(context.callbacks.drain).toHaveBeenCalledTimes(1);
    expect(context.callbacks.enable).toHaveBeenCalledTimes(1);
    expect(context.callbacks.enable).toHaveBeenCalledWith(
      expect.objectContaining({ configRevision: 1 }),
      expect.arrayContaining([
        expect.objectContaining({ extensionId: 'sample' }),
      ]),
      expect.any(String),
    );
    // In-pass prepare -> continue must not re-read package contributions or the prepared bundle back from the store.
    const readKinds = readSpy.mock.calls.map(([ref]) => ref.kind);
    expect(readKinds).not.toContain('managed-extension-contributions');
    expect(
      readKinds.filter((kind) => kind === 'managed-extension-config-bundle'),
    ).toHaveLength(1);
  });

  it.each([
    { provisionerKind: 'external-workspace', restored: true },
    { provisionerKind: 'local-process', restored: false },
  ])(
    'loads packages again on a restarted $provisionerKind worker: $restored',
    async ({ provisionerKind, restored }) => {
      const context = await fixture();
      const command = context.command();
      await context.manager.submit(command);
      const { restarted } = context.callbacks;
      const kinds = () =>
        context.control.mock.calls.map(([operation]) => operation.kind);
      context.provider(provisionerKind);

      context.control.mockClear();
      await context.manager.restoreRuntime();
      expect(kinds()).toEqual(['extension-status']);
      expect(restarted).not.toHaveBeenCalled();

      context.restart(command.operationId);
      context.control.mockClear();
      await context.manager.restoreRuntime();
      expect(kinds()).toEqual(
        restored
          ? ['extension-status', 'extension-prepare', 'extension-activate']
          : [],
      );
      expect(restarted).toHaveBeenCalledTimes(restored ? 1 : 0);
    },
  );

  it('leaves the Turn running when the original worker cannot be asked', async () => {
    const context = await fixture();
    await context.manager.submit(context.command());
    context.control.mockRejectedValue(new Error('owner unavailable'));
    await expect(context.manager.restoreRuntime(true)).resolves.toBeUndefined();
    expect(context.callbacks.restarted).not.toHaveBeenCalled();
    expect(context.callbacks.move).not.toHaveBeenCalled();
  });
});

describe('Hosted extension Session on a Runtime that is gone for good', () => {
  const moved = async (context: Awaited<ReturnType<typeof fixture>>) => ({
    binding: (await context.manager.runtimeOwner())?.runtime.bindingId,
    owner: context.manager.ownerId(1),
  });

  it('installs the same packages on the next Runtime and names a new owner', async () => {
    const context = await fixture();
    context.provider('external-workspace');
    const command = context.command();
    await context.manager.submit(command);
    const original = context.manager.ownerId(1);
    expect(original).toBe(
      hostedConfigScopedOwnerId(
        context.session.authority.sessionHeader.sessionKey,
        1,
      ),
    );

    context.replaceRuntime('second-binding');
    context.control.mockClear();
    await context.manager.restoreRuntime(true);
    expect(
      context.control.mock.calls.map(([operation]) => operation.kind),
    ).toEqual([
      'extension-status',
      'extension-status',
      'extension-prepare',
      'extension-activate',
    ]);
    const second = await moved(context);
    expect(second.binding).toBe('second-binding');
    expect(second.owner).not.toBe(original);
    expect(await context.manager.active()).toMatchObject({
      configRevision: 1,
      packages: [{ pin: { extensionId: 'sample' } }],
    });

    await context.manager.restoreRuntime(true);
    expect(context.callbacks.move).toHaveBeenCalledTimes(1);

    // Another Harness reads the move from the journal.
    const reopened = await context.open();
    expect(reopened.ownerId(1)).toBe(second.owner);
    context.warm.mockClear();
    await reopened.restoreRuntime(true);
    expect(context.warm).not.toHaveBeenCalled();
    expect(context.callbacks.move).toHaveBeenCalledTimes(1);

    context.replaceRuntime('third-binding');
    await context.manager.restoreRuntime(true);
    const third = await moved(context);
    expect(third.binding).toBe('third-binding');
    expect(new Set([original, second.owner, third.owner]).size).toBe(3);
  });

  it('stays where it is in the middle of a Turn', async () => {
    const context = await fixture();
    context.provider('external-workspace');
    await context.manager.submit(context.command());
    context.replaceRuntime('second-binding');
    context.warm.mockClear();
    await context.manager.restoreRuntime();
    expect(context.warm).not.toHaveBeenCalled();
    expect(context.callbacks.move).not.toHaveBeenCalled();
    expect((await moved(context)).binding).toBe('original-binding');
  });

  it('repeats a move that did not finish', async () => {
    const context = await fixture();
    context.provider('external-workspace');
    await context.manager.submit(context.command());
    context.replaceRuntime('second-binding');
    context.failPrepare();
    await context.manager.restoreRuntime(true);
    context.failPrepare(false);
    context.callbacks.move.mockRejectedValueOnce(new Error('store lost'));
    await context.manager.restoreRuntime(true);
    expect((await moved(context)).binding).toBe('original-binding');
    await context.manager.restoreRuntime(true);
    expect((await moved(context)).binding).toBe('second-binding');
  });

  it('moves the packages in use after a failed change', async () => {
    const context = await fixture();
    context.provider('external-workspace');
    await context.manager.submit(context.command());
    context.failPrepare();
    await expect(
      context.manager.submit(context.command(1, 'broken')),
    ).rejects.toThrow('invalid package');
    context.failPrepare(false);

    context.replaceRuntime('second-binding');
    await context.manager.restoreRuntime(true);
    expect(context.callbacks.move).toHaveBeenCalledTimes(1);
    expect((await moved(context)).binding).toBe('second-binding');
    expect(await context.manager.active()).toMatchObject({
      configRevision: 1,
      packages: [{ pin: { extensionId: 'sample' } }],
    });
  });

  it('gates package changes at preparing before forgetting a terminated Runtime', async () => {
    const context = await fixture();
    context.provider('external-workspace');
    await context.manager.submit(context.command());
    context.replaceRuntime('second-binding');
    context.callbacks.drain.mockClear();

    // If the server's idle gate rejects preparing, submit must not commit a
    // move or touch live components first.
    const commitSpy = vi
      .spyOn(context.session.authority, 'commitDomainRecord')
      .mockRejectedValueOnce(new Error('turn_active'));
    await expect(
      context.manager.submit(context.command(1, 'next')),
    ).rejects.toThrow('turn_active');
    expect(context.callbacks.move).not.toHaveBeenCalled();
    expect(context.callbacks.drain).not.toHaveBeenCalled();
    expect((await moved(context)).binding).toBe('original-binding');
    commitSpy.mockRestore();

    // Once preparing is admitted, drain is told the previous Runtime was
    // confirmed terminated and rev 2 activates on the replacement Runtime.
    await context.manager.submit(context.command(1, 'next'));
    expect(context.callbacks.move).not.toHaveBeenCalled();
    expect(context.callbacks.drain).toHaveBeenLastCalledWith(
      expect.objectContaining({ configRevision: 2 }),
      undefined,
      true,
    );
    expect(await context.manager.active()).toMatchObject({
      configRevision: 2,
      packages: [{ pin: { extensionId: 'next' } }],
    });
    expect(context.manager.ownerId(2)).toBe(
      hostedConfigScopedOwnerId(
        context.session.authority.sessionHeader.sessionKey,
        2,
      ),
    );
  });

  it('wires createHostedExtensionsManager.move to release MCP rows before committing and rebinding owners', async () => {
    const context = await fixture();
    context.provider('external-workspace');
    const mcpPin = {
      serverId: 'sample:srv',
      serverRevision: 1,
      definitionDigest: 'c'.repeat(64),
    };
    const hookPin = {
      catalogId: 'sample-hooks',
      catalogRevision: 1,
      definitionDigest: 'd'.repeat(64),
    };
    const baseControl = context.control.getMockImplementation()!;
    context.control.mockImplementation(async function (
      this: HostedWorkspaceBroker,
      operation: ManagedExtensionRuntimeControl,
    ) {
      const result = await baseControl.call(this, operation);
      if (operation.kind === 'extension-prepare') {
        return {
          ...result,
          mcpServers: [mcpPin],
          hookCatalog: hookPin,
        };
      }
      return result;
    });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        this.runtime = {
          bindingId: 'original-binding',
          generation: '1',
          workspaceGeneration: '1',
        };
      },
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'control').mockImplementation(
      async (operation) => ({
        operationId: operation.operationId,
        state: 'settled',
        catalog:
          operation.kind === 'mcp-configure'
            ? {
                serverId: mcpPin.serverId,
                serverRevision: mcpPin.serverRevision,
                definitionDigest: mcpPin.definitionDigest,
                configRevision: operation.configRevision,
                connectionGeneration: 1,
                catalogRevision: 1,
                tools: [],
                resources: [],
                prompts: [],
                discovery: {
                  tools: 'complete',
                  resources: 'complete',
                  prompts: 'complete',
                },
              }
            : undefined,
      }),
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl').mockImplementation(
      async (operation) => ({
        operationId: operation.operationId,
        state: 'settled',
        catalog: { ...hookPin, hooks: [] },
      }),
    );

    const hosted = {
      managed: context.session,
      toolProfile: 'hosted-workspace-shell/1',
    } as unknown as HostedSession;
    const manager = await createHostedExtensionsManager(
      { baseUrl: 'http://127.0.0.1:1', token: 'fixture-no-traffic' },
      {
        lifecycleV2Profiles: ['hosted-workspace-shell/1'],
      } as unknown as HostedHarnessContract,
    )(hosted);
    await manager.submit(context.command());
    const originalOwner = manager.ownerId(1);
    expect(hosted.mcp?.broker.runtimeSessionId).toBe(originalOwner);
    expect(hosted.hooks?.broker.runtimeSessionId).toBe(originalOwner);

    const order: string[] = [];
    const origForget = hosted.mcp!.forgetRuntime.bind(hosted.mcp!);
    vi.spyOn(hosted.mcp!, 'forgetRuntime').mockImplementation(async () => {
      order.push('forget');
      await origForget();
    });
    const origCommit = context.session.authority.commitDomainRecord.bind(
      context.session.authority,
    );
    vi.spyOn(
      context.session.authority,
      'commitDomainRecord',
    ).mockImplementation(async (...args) => {
      order.push('commit');
      return origCommit(...args);
    });

    context.replaceRuntime('second-binding');
    await manager.restoreRuntime(true);

    const nextOwner = manager.ownerId(1);
    expect(order).toEqual(['forget', 'commit']);
    expect(nextOwner).not.toBe(originalOwner);
    expect(hosted.mcp?.broker.runtimeSessionId).toBe(nextOwner);
    expect(hosted.hooks?.broker.runtimeSessionId).toBe(nextOwner);
    expect(
      context.session.authority
        .extensionRecordsInDomain('mcp_configuration')
        .map((entry) => parseMcpConfiguration(entry.record).releaseState),
    ).toEqual(['released']);
  });
});
