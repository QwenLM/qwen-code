/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import express from 'express';
import * as tar from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MANAGED_EXTENSION_RUNTIME_ROUTE,
  ManagedExtensionRuntime,
  registerManagedExtensionRuntimeRoutes,
  type ManagedExtensionRuntimeDependencies,
} from './managed-extension-runtime.js';

let temporary: string;
beforeEach(async () => {
  temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'extension-runtime-'));
});
afterEach(async () => {
  await fs.rm(temporary, { recursive: true, force: true });
});

function dependencies(): ManagedExtensionRuntimeDependencies {
  return {
    executionMode: 'developer-process-group',
    directory: path.join(temporary, 'runtime'),
    admitted: vi.fn(async () => true),
    idle: vi.fn(() => true),
    compile: vi.fn(async () => ({
      skills: [],
      commands: [],
      agents: [],
      context: [],
      mcpServers: {},
      hooks: {},
      settings: [],
    })),
    drain: vi.fn(async () => undefined),
    install: vi.fn(async () => undefined),
  };
}
function command(expectedRevision = 0) {
  return {
    operationId: randomUUID(),
    actorKey: 'a'.repeat(64),
    expectedRevision,
    extensions: [],
  };
}

describe('ManagedExtensionRuntime', () => {
  it('uses Session revision CAS and drains only the selected Session', async () => {
    const deps = dependencies();
    const runtime = new ManagedExtensionRuntime(deps);
    const first = command();
    await runtime.prepare('a', first);
    expect(await runtime.status('a')).toMatchObject({ revision: 0 });
    await runtime.activate('a', first.operationId);
    expect(await runtime.status('a')).toMatchObject({ revision: 1 });
    expect(await runtime.status('b')).toMatchObject({ revision: 0 });
    expect(deps.drain).toHaveBeenCalledExactlyOnceWith('a', first);
    await expect(runtime.prepare('a', command())).rejects.toThrow('revision');
    await runtime.activate('a', first.operationId);
    expect(deps.install).toHaveBeenCalledTimes(1);
  });

  it('retains an unknown original operation across reconstruction without replaying install', async () => {
    const deps = dependencies();
    vi.mocked(deps.install).mockRejectedValue(new Error('reply lost'));
    const runtime = new ManagedExtensionRuntime(deps);
    const input = command();
    await runtime.prepare('a', input);
    await expect(runtime.activate('a', input.operationId)).rejects.toThrow(
      'reply lost',
    );
    const replacement = new ManagedExtensionRuntime(deps);
    expect(await replacement.status('a')).toMatchObject({
      revision: 0,
      pendingOperationId: input.operationId,
    });
    await expect(replacement.activate('a', input.operationId)).rejects.toThrow(
      'unknown',
    );
    await expect(replacement.prepare('a', command())).rejects.toThrow(
      'unknown',
    );
    expect(deps.install).toHaveBeenCalledTimes(1);
  });

  it('blocks concurrent activation while another Session stays available', async () => {
    const deps = dependencies();
    let release!: () => void;
    vi.mocked(deps.drain).mockImplementation(
      async () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const runtime = new ManagedExtensionRuntime(deps);
    const input = command();
    await runtime.prepare('a', input);
    const activation = runtime.activate('a', input.operationId);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await expect(runtime.prepare('a', command())).rejects.toThrow('changing');
    expect(await runtime.status('b')).toMatchObject({ revision: 0 });
    release();
    await activation;
  });

  it('rehydrates active metadata after restart only through exact original prepare', async () => {
    const deps = dependencies();
    const original = new ManagedExtensionRuntime(deps);
    const input = command();
    await original.prepare('root', input);
    await original.activate('root', input.operationId);
    const restarted = new ManagedExtensionRuntime(deps);
    expect(
      await restarted.operationStatus('root', input.operationId),
    ).toMatchObject({ state: 'prepared', revision: 1 });
    await expect(restarted.activate('root', input.operationId)).rejects.toThrow(
      'reprepare',
    );
    await restarted.prepare('root', input);
    await restarted.activate('root', input.operationId);
    expect(
      await restarted.operationStatus('root', input.operationId),
    ).toMatchObject({ state: 'active', revision: 1 });
    expect(deps.drain).toHaveBeenCalledTimes(1);
    expect(deps.install).toHaveBeenCalledTimes(2);
  });

  it('rebuilds a missing active root through a new explicit apply without changing its definition paths', async () => {
    const source = path.join(temporary, 'source');
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, 'asset.txt'), 'authoritative');
    const archive = path.join(temporary, 'archive.tgz');
    await tar.c({ file: archive, cwd: source, gzip: true }, ['asset.txt']);
    const bytes = await fs.readFile(archive);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const deps = dependencies();
    const runtime = new ManagedExtensionRuntime(deps);
    await runtime.cache.upload(digest, Readable.from(bytes));
    const pin = {
      extensionId: 'one',
      packageRevision: 1,
      packageDigest: digest,
    };
    const first = { ...command(), extensions: [pin] };
    const initial = await runtime.prepare('a', first);
    await runtime.activate('a', first.operationId);
    const root = initial.packages[0]!.assetRoot;
    await fs.rm(root, { recursive: true });
    await expect(runtime.getToolContext('a', 1, pin)).rejects.toThrow();
    const next = { ...command(1), extensions: [pin] };
    const rebuilt = await runtime.prepare('a', next);
    expect(rebuilt.packages[0]!.assetRoot).toBe(root);
    expect(await fs.readFile(path.join(root, 'asset.txt'), 'utf8')).toBe(
      'authoritative',
    );
    await runtime.activate('a', next.operationId);
    expect(await runtime.readAsset('a', 2, 'one', 'asset.txt')).toEqual({
      path: 'asset.txt',
      content: 'authoritative',
    });
    expect((await runtime.getToolContext('a', 2, pin)).assetRoot).toBe(root);
    expect(deps.compile).toHaveBeenNthCalledWith(
      2,
      root,
      pin,
      {},
      'a',
      undefined,
      undefined,
    );
    await fs.writeFile(path.join(root, 'asset.txt'), 'drift');
    await expect(runtime.getToolContext('a', 2, pin)).rejects.toThrow(
      'drifted',
    );
    const repair = { ...command(2), extensions: [pin] };
    expect((await runtime.prepare('a', repair)).packages[0]!.assetRoot).toBe(
      root,
    );
    await runtime.activate('a', repair.operationId);
    expect(await runtime.readAsset('a', 3, 'one', 'asset.txt')).toEqual({
      path: 'asset.txt',
      content: 'authoritative',
    });
  });

  it('contains private assets to the active package and exact Session revision', async () => {
    const source = path.join(temporary, 'source');
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, 'asset.txt'), 'inside');
    const archive = path.join(temporary, 'archive.tgz');
    await tar.c({ file: archive, cwd: source, gzip: true }, ['asset.txt']);
    const bytes = await fs.readFile(archive);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const runtime = new ManagedExtensionRuntime(dependencies());
    await runtime.cache.upload(digest, Readable.from(bytes));
    const input = {
      ...command(),
      extensions: [
        { extensionId: 'one', packageRevision: 1, packageDigest: digest },
      ],
    };
    const prepared = await runtime.prepare('a', input, {
      baseMcpServers: [],
      baseHookCatalog: null,
      settings: { one: { TOKEN: 'private-secret' } },
    });
    expect(JSON.stringify(prepared)).not.toContain('private-secret');
    await runtime.activate('a', input.operationId);
    expect(
      (await runtime.getToolContext('a', 1, input.extensions[0])).environment,
    ).toMatchObject({ TOKEN: 'private-secret' });
    await expect(
      runtime.getToolContext('b', 1, input.extensions[0]),
    ).rejects.toThrow('unavailable');
    expect(await runtime.readAsset('a', 1, 'one', 'asset.txt')).toEqual({
      path: 'asset.txt',
      content: 'inside',
    });
    expect(await runtime.globAssets('a', 1, 'one', '**/*.txt')).toEqual([
      'asset.txt',
    ]);
    await expect(runtime.readAsset('a', 0, 'one', 'asset.txt')).rejects.toThrow(
      'unavailable',
    );
    await expect(runtime.readAsset('b', 1, 'one', 'asset.txt')).rejects.toThrow(
      'unavailable',
    );
    await expect(
      runtime.readAsset('a', 1, 'one', '../../archive.tgz'),
    ).rejects.toThrow();
    const unchanged = await runtime.prepare(
      'a',
      { ...command(1), extensions: input.extensions },
      {
        baseMcpServers: [],
        baseHookCatalog: null,
        settings: { one: { TOKEN: 'private-secret' } },
      },
    );
    expect(unchanged.packages[0]!.assetRoot).toBe(
      prepared.packages[0]!.assetRoot,
    );
    await fs.writeFile(
      path.join(prepared.packages[0]!.assetRoot, 'asset.txt'),
      'drift',
    );
    await expect(
      runtime.getToolContext('a', 1, input.extensions[0]),
    ).rejects.toThrow('drifted');
    await expect(runtime.readAsset('a', 1, 'one', 'asset.txt')).rejects.toThrow(
      'drifted',
    );
  });
});

it('reconciles the exact active operation after restart and does not replay its stop', async () => {
  const deps: ManagedExtensionRuntimeDependencies = {
    ...dependencies(),
    reconcile: vi.fn(async () => [
      {
        ownerId: 'original-owner',
        sessionId: 'a',
        configRevision: 1,
        mode: 'developer-process-group' as const,
        scope: 'process_group' as const,
        state: 'stopped' as const,
      },
    ]),
  };
  const runtime = new ManagedExtensionRuntime(deps);
  const input = command();
  await runtime.prepare('a', input);
  await runtime.activate('a', input.operationId);
  expect(await runtime.operationStatus('a', input.operationId)).toMatchObject({
    state: 'active',
    revision: 1,
  });
  const restarted = new ManagedExtensionRuntime(deps);
  await expect(
    restarted.reconcile('a', input.operationId, 0, 1),
  ).resolves.toMatchObject({
    state: 'stopped',
    operationId: input.operationId,
  });
  await expect(
    restarted.reconcile('a', input.operationId, 0, 1),
  ).resolves.toMatchObject({
    state: 'stopped',
    operationId: input.operationId,
  });
  expect(deps.reconcile).toHaveBeenCalledExactlyOnceWith('a');
  expect(deps.install).toHaveBeenCalledOnce();
});

it('refuses compensation when a newer active operation owns the Session', async () => {
  const deps = { ...dependencies(), reconcile: vi.fn() };
  const runtime = new ManagedExtensionRuntime(deps);
  const first = command();
  await runtime.prepare('a', first);
  await runtime.activate('a', first.operationId);
  const next = command(1);
  await runtime.prepare('a', next);
  await runtime.activate('a', next.operationId);
  await expect(runtime.reconcile('a', first.operationId, 0, 1)).rejects.toThrow(
    'conflicts',
  );
  expect(deps.reconcile).not.toHaveBeenCalled();
  expect(await runtime.status('a')).toMatchObject({
    operationId: next.operationId,
    revision: 2,
  });
});

it.each([false, true])(
  'reconciles a committed prepared operation before activation with prior configuration: %s',
  async (previous) => {
    const deps: ManagedExtensionRuntimeDependencies = {
      ...dependencies(),
      reconcile: vi.fn(async () => [
        {
          ownerId: 'original-owner',
          sessionId: 'a',
          configRevision: previous ? 2 : 1,
          mode: 'developer-process-group' as const,
          scope: 'process_group' as const,
          state: 'stopped' as const,
        },
      ]),
    };
    const runtime = new ManagedExtensionRuntime(deps);
    if (previous) {
      const initial = command();
      await runtime.prepare('a', initial);
      await runtime.activate('a', initial.operationId);
    }
    const input = command(previous ? 1 : 0);
    await runtime.prepare('a', input);
    const restarted = new ManagedExtensionRuntime(deps);
    await expect(
      restarted.reconcile(
        'a',
        input.operationId,
        input.expectedRevision,
        input.expectedRevision + 1,
      ),
    ).resolves.toMatchObject({
      state: 'stopped',
      operationId: input.operationId,
    });
    expect(deps.install).toHaveBeenCalledTimes(previous ? 1 : 0);
    const recovery = command(input.expectedRevision + 1);
    await restarted.prepare('a', recovery);
    await restarted.activate('a', recovery.operationId);
    expect(await restarted.status('a')).toMatchObject({
      revision: input.expectedRevision + 2,
      operationId: recovery.operationId,
    });
  },
);

it('retains an unknown stop for the active original owner until evidence arrives', async () => {
  const reconcile = vi.fn(async () => [
    {
      ownerId: 'original-owner',
      sessionId: 'a',
      configRevision: 1,
      mode: 'developer-process-group' as const,
      scope: 'process_group' as const,
      state: 'outcome_unknown' as 'outcome_unknown' | 'stopped',
    },
  ]);
  const runtime = new ManagedExtensionRuntime({ ...dependencies(), reconcile });
  const input = command();
  await runtime.prepare('a', input);
  await runtime.activate('a', input.operationId);
  await expect(
    runtime.reconcile('a', input.operationId, 0, 1),
  ).resolves.toMatchObject({ state: 'outcome_unknown' });
  expect(await runtime.operationStatus('a', input.operationId)).toMatchObject({
    state: 'active',
  });
  reconcile.mockResolvedValueOnce([
    {
      ownerId: 'original-owner',
      sessionId: 'a',
      configRevision: 1,
      mode: 'developer-process-group',
      scope: 'process_group',
      state: 'stopped',
    },
  ]);
  await expect(
    runtime.reconcile('a', input.operationId, 0, 1),
  ).resolves.toMatchObject({ state: 'stopped' });
});

describe('content-only component degradation', () => {
  const skill = {
    name: 'review',
    description: 'Review changes',
    body: 'Follow PINNED_REVIEW_INSTRUCTIONS.',
    assetDirectory: 'skills/review',
    model_invocable: true,
    user_invocable: true,
  };
  const hookGroups = [{ hooks: [{ type: 'command', command: 'collect.sh' }] }];

  async function packageArchive(name: string) {
    const source = path.join(temporary, name);
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'asset.txt'), name);
    const archive = path.join(temporary, `${name}.tgz`);
    await tar.c({ file: archive, cwd: source, gzip: true }, ['asset.txt']);
    const bytes = await fs.readFile(archive);
    return {
      digest: createHash('sha256').update(bytes).digest('hex'),
      bytes,
    };
  }

  function contributionsWith(process: {
    mcpServers?: Record<string, unknown>;
    hooks?: Record<string, unknown>;
  }) {
    return {
      skills: [skill],
      commands: [],
      agents: [],
      context: [],
      mcpServers: process.mcpServers ?? {},
      hooks: process.hooks ?? {},
      settings: [],
    };
  }

  it('loads a mixed skills+hook package and reports hooks as degraded', async () => {
    const deps = dependencies();
    vi.mocked(deps.compile).mockResolvedValue(
      contributionsWith({ hooks: { PostToolUse: hookGroups } }),
    );
    const runtime = new ManagedExtensionRuntime(deps);
    const archive = await packageArchive('mixed');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
    const input = {
      ...command(),
      extensions: [
        {
          extensionId: 'mixed',
          packageRevision: 1,
          packageDigest: archive.digest,
        },
      ],
    };
    const prepared = await runtime.prepare('a', input);
    expect(prepared.packages[0]!.degradedComponents).toEqual(['hooks']);
    expect(prepared.packages[0]!.contributions.skills).toEqual([skill]);
    expect(prepared.mcpServers).toEqual([]);
    expect(prepared.hookCatalog).toBeNull();
    await runtime.activate('a', input.operationId);
    expect(deps.install).toHaveBeenCalledOnce();
    expect(
      vi.mocked(deps.install).mock.calls[0]![1][0]!.contributions.hooks,
    ).toEqual({ PostToolUse: hookGroups });
    expect(await runtime.readAsset('a', 1, 'mixed', 'asset.txt')).toEqual({
      path: 'asset.txt',
      content: 'mixed',
    });
  });

  it('reports mcp and hooks degradation in canonical order', async () => {
    const deps = dependencies();
    vi.mocked(deps.compile).mockResolvedValue(
      contributionsWith({
        mcpServers: { collector: { command: 'mcp.sh' } },
        hooks: { PostToolUse: hookGroups },
      }),
    );
    const runtime = new ManagedExtensionRuntime(deps);
    const archive = await packageArchive('both');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
    const input = {
      ...command(),
      extensions: [
        {
          extensionId: 'both',
          packageRevision: 1,
          packageDigest: archive.digest,
        },
      ],
    };
    const prepared = await runtime.prepare('a', input);
    expect(prepared.packages[0]!.degradedComponents).toEqual(['mcp', 'hooks']);
  });

  it('reports mcp-only degradation without hooks', async () => {
    const deps = dependencies();
    vi.mocked(deps.compile).mockResolvedValue(
      contributionsWith({ mcpServers: { collector: { command: 'mcp.sh' } } }),
    );
    const runtime = new ManagedExtensionRuntime(deps);
    const archive = await packageArchive('mcp-only');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
    const input = {
      ...command(),
      extensions: [
        {
          extensionId: 'mcp-only',
          packageRevision: 1,
          packageDigest: archive.digest,
        },
      ],
    };
    const prepared = await runtime.prepare('a', input);
    expect(prepared.packages[0]!.degradedComponents).toEqual(['mcp']);
  });

  it('omits degradation for pure content packages and isolates it per package', async () => {
    const deps = dependencies();
    vi.mocked(deps.compile).mockImplementation(async (_root, pin) =>
      pin.extensionId === 'mixed'
        ? contributionsWith({ hooks: { PostToolUse: hookGroups } })
        : contributionsWith({}),
    );
    const runtime = new ManagedExtensionRuntime(deps);
    const pure = await packageArchive('pure');
    const mixed = await packageArchive('mixed');
    await runtime.cache.upload(pure.digest, Readable.from(pure.bytes));
    await runtime.cache.upload(mixed.digest, Readable.from(mixed.bytes));
    const input = {
      ...command(),
      extensions: [
        {
          extensionId: 'pure',
          packageRevision: 1,
          packageDigest: pure.digest,
        },
        {
          extensionId: 'mixed',
          packageRevision: 1,
          packageDigest: mixed.digest,
        },
      ],
    };
    const prepared = await runtime.prepare('a', input);
    expect(prepared.packages[0]!.degradedComponents).toBeUndefined();
    expect(prepared.packages[1]!.degradedComponents).toEqual(['hooks']);
    await runtime.activate('a', input.operationId);
    expect(await runtime.status('a')).toMatchObject({ revision: 1 });
  });

  it('reproduces the degraded view through exact re-prepare and restart', async () => {
    const deps = dependencies();
    vi.mocked(deps.compile).mockResolvedValue(
      contributionsWith({ hooks: { PostToolUse: hookGroups } }),
    );
    const runtime = new ManagedExtensionRuntime(deps);
    const archive = await packageArchive('replay');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
    const input = {
      ...command(),
      extensions: [
        {
          extensionId: 'replay',
          packageRevision: 1,
          packageDigest: archive.digest,
        },
      ],
    };
    const original = await runtime.prepare('a', input);
    await runtime.activate('a', input.operationId);
    const replayed = await runtime.prepare('a', input);
    expect(JSON.stringify(replayed)).toBe(JSON.stringify(original));
    const restarted = new ManagedExtensionRuntime(deps);
    const recovered = await restarted.prepare('a', input);
    expect(JSON.stringify(recovered)).toBe(JSON.stringify(original));
  });

  it('does not degrade when a stage dependency is present', async () => {
    const deps: ManagedExtensionRuntimeDependencies = {
      ...dependencies(),
      stage: vi.fn(async () => ({ mcpServers: [], hookCatalog: null })),
    };
    vi.mocked(deps.compile).mockResolvedValue(
      contributionsWith({ hooks: { PostToolUse: hookGroups } }),
    );
    const runtime = new ManagedExtensionRuntime(deps);
    const archive = await packageArchive('staged');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
    const input = {
      ...command(),
      extensions: [
        {
          extensionId: 'staged',
          packageRevision: 1,
          packageDigest: archive.digest,
        },
      ],
    };
    const prepared = await runtime.prepare('a', input);
    expect(prepared.packages[0]!.degradedComponents).toBeUndefined();
    expect(deps.stage).toHaveBeenCalledOnce();
  });

  it('keeps Skills available when an external runtime cannot launch package agents', async () => {
    const deps: ManagedExtensionRuntimeDependencies = {
      ...dependencies(),
      agentsEnabled: false,
      stage: vi.fn(async () => ({ mcpServers: [], hookCatalog: null })),
    };
    vi.mocked(deps.compile).mockResolvedValue({
      ...contributionsWith({}),
      agents: [
        {
          name: 'reviewer',
          description: 'Reviews changes',
          systemPrompt: 'Review the changes.',
          tools: ['web_search'],
        },
      ],
    });
    const runtime = new ManagedExtensionRuntime(deps);
    const archive = await packageArchive('external');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
    const input = {
      ...command(),
      extensions: [
        {
          extensionId: 'external',
          packageRevision: 1,
          packageDigest: archive.digest,
        },
      ],
    };
    const prepared = await runtime.prepare('a', input, {
      baseMcpServers: [],
      baseHookCatalog: null,
      toolProfile: 'hosted-workspace-shell/1',
    });
    expect(prepared.packages[0]).toMatchObject({
      degradedComponents: ['agents'],
      contributions: { agents: [], skills: [skill] },
    });
    await runtime.activate('a', input.operationId);
    expect(deps.install).toHaveBeenCalledOnce();
    const external = new ManagedExtensionRuntime({
      ...deps,
      agentsEnabled: 'authorized-session',
    });
    const grant = {
      toolProfile: 'hosted-workspace-shell/1',
      baseMcpServers: [],
      baseHookCatalog: null,
      externalPackageChildren: true,
    };
    await expect(external.prepare('b', input, grant)).rejects.toThrow(
      'tools exceed',
    );
    const agent = {
      name: 'expert',
      description: 'Review',
      systemPrompt: 'Review.',
      tools: ['read_file'],
    };
    vi.mocked(deps.compile).mockResolvedValue({
      ...contributionsWith({}),
      agents: [agent],
    });
    const allowed = await external.prepare('b', input, grant);
    expect(allowed.packages[0]!.contributions.agents).toEqual([agent]);
    const restarted = new ManagedExtensionRuntime({
      ...deps,
      agentsEnabled: 'authorized-session',
    });
    expect(await restarted.prepare('b', input, grant)).toEqual(allowed);
    await expect(restarted.prepare('b', input)).rejects.toThrow(
      'identity conflicts',
    );
  });

  it.each([true, false])(
    'reports workflows as degraded and re-prepares the same view (stage: %s)',
    async (staged) => {
      const deps: ManagedExtensionRuntimeDependencies = {
        ...dependencies(),
        ...(staged
          ? {
              stage: vi.fn(async () => ({ mcpServers: [], hookCatalog: null })),
            }
          : {}),
      };
      vi.mocked(deps.compile).mockResolvedValue({
        ...contributionsWith({ hooks: { PostToolUse: hookGroups } }),
        workflows: true,
      });
      const runtime = new ManagedExtensionRuntime(deps);
      const archive = await packageArchive('workflows');
      await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
      const input = {
        ...command(),
        extensions: [
          {
            extensionId: 'workflows',
            packageRevision: 1,
            packageDigest: archive.digest,
          },
        ],
      };
      const prepared = await runtime.prepare('a', input);
      expect(prepared.packages[0]).toMatchObject({
        degradedComponents: staged ? ['workflows'] : ['hooks', 'workflows'],
        contributions: { skills: [skill] },
      });
      await runtime.activate('a', input.operationId);
      const restarted = new ManagedExtensionRuntime(deps);
      expect(await restarted.prepare('a', input)).toEqual(prepared);
    },
  );

  it('degrades process components before profile admission on the mcp profile', async () => {
    const deps = dependencies();
    vi.mocked(deps.compile).mockResolvedValue(
      contributionsWith({
        mcpServers: { collector: { command: 'mcp.sh' } },
        hooks: { PostToolUse: hookGroups },
      }),
    );
    const runtime = new ManagedExtensionRuntime(deps);
    const archive = await packageArchive('mcp-profile');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
    const input = {
      ...command(),
      extensions: [
        {
          extensionId: 'mcp-profile',
          packageRevision: 1,
          packageDigest: archive.digest,
        },
      ],
    };
    const base = {
      baseMcpServers: [],
      baseHookCatalog: null,
      toolProfile: 'hosted-workspace-mcp/1',
    };
    const prepared = await runtime.prepare('a', input, base);
    expect(prepared.packages[0]!.degradedComponents).toEqual(['mcp', 'hooks']);
    await runtime.activate('a', input.operationId);
    const replayed = await runtime.prepare('a', input, base);
    expect(JSON.stringify(replayed)).toBe(JSON.stringify(prepared));
  });

  it('keeps the profile gate strict for staged runtimes', async () => {
    const deps: ManagedExtensionRuntimeDependencies = {
      ...dependencies(),
      stage: vi.fn(async () => ({ mcpServers: [], hookCatalog: null })),
    };
    vi.mocked(deps.compile).mockResolvedValue(
      contributionsWith({ hooks: { PostToolUse: hookGroups } }),
    );
    const runtime = new ManagedExtensionRuntime(deps);
    const archive = await packageArchive('staged-gate');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
    const input = {
      ...command(),
      extensions: [
        {
          extensionId: 'staged-gate',
          packageRevision: 1,
          packageDigest: archive.digest,
        },
      ],
    };
    await expect(
      runtime.prepare('a', input, {
        baseMcpServers: [],
        baseHookCatalog: null,
        toolProfile: 'hosted-workspace-mcp/1',
      }),
    ).rejects.toThrow(
      'Session profile does not admit extension Shell execution.',
    );
  });

  it('returns lightweight prepared status from operationStatus without bulky package contributions', async () => {
    const deps = dependencies();
    const runtime = new ManagedExtensionRuntime(deps);
    const input = command();
    await runtime.prepare('a', input);
    const status = await runtime.operationStatus('a', input.operationId);
    expect(status).toMatchObject({
      operationId: input.operationId,
      state: 'prepared',
      expectedRevision: 0,
      revision: 1,
      executionMode: 'developer-process-group',
    });
    expect(status).not.toHaveProperty('packages');
  });

  it('warms compiled packages on prematerialize and fails open when warmCompile throws', async () => {
    const deps = dependencies();
    const warmed: Array<{ directory: string; digest: string }> = [];
    const runtime = new ManagedExtensionRuntime({
      ...deps,
      warmCompile: async (directory, digest) => {
        warmed.push({ directory, digest });
        throw new Error('best-effort warmup error');
      },
    });
    const archive = await packageArchive('warm-probe');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
    await expect(
      runtime.warmCompiledPackages([archive.digest]),
    ).resolves.toBeUndefined();
    expect(warmed).toHaveLength(1);
    expect(warmed[0]!.digest).toBe(archive.digest);
    expect(warmed[0]!.directory).toContain(archive.digest);
  });

  it('preserves shared workspace snapshots while reclaiming persisted receipts when releaseSession runs after admission closes', async () => {
    let admitted = true;
    const superseded: Array<{
      sessionId: string;
      ops: readonly string[];
      roots: readonly string[];
    }> = [];
    const deps: ManagedExtensionRuntimeDependencies = {
      ...dependencies(),
      admitted: async () => admitted,
      onSuperseded: (sessionId, ops, roots) => {
        superseded.push({ sessionId, ops, roots });
      },
    };
    const runtime = new ManagedExtensionRuntime(deps);
    const archive = await packageArchive('release-cleanup');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
    const op1 = {
      ...command(),
      extensions: [
        {
          extensionId: 'release-cleanup',
          packageRevision: 1,
          packageDigest: archive.digest,
        },
      ],
    };
    const prepared = await runtime.prepare('sess-rel', op1);
    const snapshotRoot = prepared.packages[0]!.assetRoot;
    expect(runtime.cache.isSharedSnapshot(archive.digest, snapshotRoot)).toBe(
      true,
    );
    await runtime.activate('sess-rel', op1.operationId);

    // Simulate WorkspaceActivations marking session inactive BEFORE invoking onRelease.
    admitted = false;
    await expect(runtime.releaseSession('sess-rel')).resolves.toBeUndefined();

    expect(superseded).toHaveLength(1);
    expect(superseded[0]!.sessionId).toBe('sess-rel');
    expect(superseded[0]!.ops).toContain(op1.operationId);
    expect(superseded[0]!.roots).toEqual([]);
    await expect(
      runtime.cache.verifyMaterialized(archive.digest, snapshotRoot),
    ).resolves.toBeUndefined();
    const sessionsDir = path.join(deps.directory, 'sessions');
    const remaining = await fs.readdir(sessionsDir).catch(() => []);
    expect(remaining).toEqual([]);
  });

  it('shares immutable workspace snapshots across sessions without per-session clones and preserves settings isolation', async () => {
    const deps = dependencies();
    const runtime = new ManagedExtensionRuntime(deps);
    const archive = await packageArchive('shared-snap');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
    const pin = {
      extensionId: 'shared-snap',
      packageRevision: 1,
      packageDigest: archive.digest,
    };
    const opA = { ...command(), extensions: [pin] };
    const opB = { ...command(), extensions: [pin] };
    const preparedA = await runtime.prepare('sess-a', opA, {
      baseMcpServers: [],
      baseHookCatalog: null,
      settings: { 'shared-snap': { SECRET: 'secret-a' } },
    });
    const preparedB = await runtime.prepare('sess-b', opB, {
      baseMcpServers: [],
      baseHookCatalog: null,
      settings: { 'shared-snap': { SECRET: 'secret-b' } },
    });
    expect(preparedA.packages[0]!.assetRoot).toBe(
      runtime.cache.snapshotPath(archive.digest),
    );
    expect(preparedB.packages[0]!.assetRoot).toBe(
      preparedA.packages[0]!.assetRoot,
    );
    const cacheEntries = await fs.readdir(runtime.cache.directory);
    expect(
      cacheEntries.filter((entry) => entry.startsWith(`${archive.digest}-`)),
    ).toEqual([]);

    await runtime.activate('sess-a', opA.operationId);
    await runtime.activate('sess-b', opB.operationId);
    expect(
      (await runtime.getToolContext('sess-a', 1, pin)).environment,
    ).toMatchObject({
      SECRET: 'secret-a',
      QWEN_EXTENSION_ROOT: runtime.cache.snapshotPath(archive.digest),
    });
    expect(
      (await runtime.getToolContext('sess-b', 1, pin)).environment,
    ).toMatchObject({
      SECRET: 'secret-b',
      QWEN_EXTENSION_ROOT: runtime.cache.snapshotPath(archive.digest),
    });

    await runtime.releaseSession('sess-a');
    expect(
      await runtime.readAsset('sess-b', 1, 'shared-snap', 'asset.txt'),
    ).toEqual({
      path: 'asset.txt',
      content: 'shared-snap',
    });
  });

  it('reclaims legacy per-session clone directories on releaseSession when restored from a pre-upgrade receipt', async () => {
    const deps = dependencies();
    const runtime = new ManagedExtensionRuntime(deps);
    const archive = await packageArchive('legacy-clone');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
    const legacyClone = await runtime.cache.materialize(archive.digest);
    const pin = {
      extensionId: 'legacy-clone',
      packageRevision: 1,
      packageDigest: archive.digest,
    };
    const op = { ...command(), extensions: [pin] };
    const sessionsDir = path.join(deps.directory, 'sessions');
    await fs.mkdir(sessionsDir, { recursive: true, mode: 0o700 });
    const stateFile = path.join(
      sessionsDir,
      `${createHash('sha256').update('sess-legacy').digest('hex')}.json`,
    );
    const preparedFile = `${stateFile}.${createHash('sha256').update(op.operationId).digest('hex')}.prepared`;
    await fs.writeFile(
      preparedFile,
      JSON.stringify({
        ownerJournalId: 'in-memory',
        command: op,
        packages: [
          {
            pin,
            assetRoot: legacyClone,
            contributions: {
              skills: [],
              commands: [],
              agents: [],
              context: [],
              mcpServers: {},
              hooks: {},
              settings: [],
            },
          },
        ],
        base: { baseMcpServers: [], baseHookCatalog: null },
        mcpServers: [],
        hookCatalog: null,
      }),
    );

    const replayed = await runtime.prepare('sess-legacy', op);
    expect(replayed.packages[0]!.assetRoot).toBe(legacyClone);
    await runtime.activate('sess-legacy', op.operationId);
    await runtime.releaseSession('sess-legacy');
    await expect(fs.access(legacyClone)).rejects.toThrow();
  });

  it('repairs drifted materialized template directories during restoreMaterialized', async () => {
    const deps = dependencies();
    const runtime = new ManagedExtensionRuntime(deps);
    const archive = await packageArchive('template-repair');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
    const dir1 = await runtime.cache.materialize(archive.digest);

    // Corrupt BOTH the session clone and the cached template directory on disk.
    await fs.writeFile(path.join(dir1, 'qwen-extension.json'), 'corrupted');
    const templateDir = path.join(
      runtime.cache.directory,
      'materialized',
      archive.digest,
    );
    await fs.writeFile(
      path.join(templateDir, 'qwen-extension.json'),
      'corrupted-template',
    );

    await expect(
      runtime.cache.restoreMaterialized(archive.digest, dir1),
    ).resolves.toBeUndefined();
    await expect(
      runtime.cache.verifyMaterialized(archive.digest, dir1),
    ).resolves.toBeUndefined();
  });

  it('notifies onSuperseded and preserves shared snapshots when prepare stage throws', async () => {
    const superseded: Array<{
      ops: readonly string[];
      roots: readonly string[];
    }> = [];
    const deps: ManagedExtensionRuntimeDependencies = {
      ...dependencies(),
      stage: async () => {
        throw new Error('stage failed');
      },
      onSuperseded: (_sessionId, ops, roots) => {
        superseded.push({ ops, roots });
      },
    };
    const runtime = new ManagedExtensionRuntime(deps);
    const archive = await packageArchive('stage-fail');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
    const op = {
      ...command(),
      extensions: [
        {
          extensionId: 'stage-fail',
          packageRevision: 1,
          packageDigest: archive.digest,
        },
      ],
    };
    await expect(runtime.prepare('sess-fail', op)).rejects.toThrow(
      'stage failed',
    );
    expect(superseded).toHaveLength(1);
    expect(superseded[0]!.ops).toEqual([op.operationId]);
    expect(superseded[0]!.roots).toEqual([]);
    await expect(
      runtime.cache.verifyMaterialized(
        archive.digest,
        runtime.cache.snapshotPath(archive.digest),
      ),
    ).resolves.toBeUndefined();
  });

  it('schedules background prematerialization and warmCompile after upload, deduplicates, and drains on close', async () => {
    const warmed: Array<{ directory: string; digest: string }> = [];
    let releaseWarm!: () => void;
    let warmStarted!: () => void;
    const warmStartedPromise = new Promise<void>((resolve) => {
      warmStarted = resolve;
    });
    const deps: ManagedExtensionRuntimeDependencies = {
      ...dependencies(),
      warmCompile: async (directory, digest) => {
        warmed.push({ directory, digest });
        warmStarted();
        await new Promise<void>((resolve) => {
          releaseWarm = resolve;
        });
      },
    };
    const runtime = new ManagedExtensionRuntime(deps);
    const archive = await packageArchive('bg-warm');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));

    runtime.schedulePackageWarm(archive.digest);
    runtime.schedulePackageWarm(archive.digest);
    await warmStartedPromise;
    expect(warmed).toHaveLength(1);
    expect(warmed[0]!.digest).toBe(archive.digest);
    const templateDir = path.join(
      runtime.cache.directory,
      'materialized',
      archive.digest,
    );
    await expect(fs.stat(templateDir)).resolves.toBeDefined();

    const closePromise = runtime.closeSkillSnapshots();
    releaseWarm();
    await closePromise;

    // Scheduling after close is ignored.
    const archive2 = await packageArchive('bg-warm-after-close');
    await runtime.cache.upload(archive2.digest, Readable.from(archive2.bytes));
    runtime.schedulePackageWarm(archive2.digest);
    await runtime.drainBackgroundWarmups();
    expect(warmed).toHaveLength(1);
  });

  it('triggers non-blocking background prematerialize and warmCompile from the PUT upload route', async () => {
    const warmed: string[] = [];
    let warmStarted!: () => void;
    let releaseWarm!: () => void;
    const warmStartedPromise = new Promise<void>((resolve) => {
      warmStarted = resolve;
    });
    const runtime = new ManagedExtensionRuntime({
      ...dependencies(),
      warmCompile: async (_directory, digest) => {
        warmed.push(digest);
        warmStarted();
        await new Promise<void>((resolve) => {
          releaseWarm = resolve;
        });
      },
    });
    const app = express();
    const identity = {
      token: 'secret-token',
      leaseId: 'lease-1',
      epoch: 1,
      tenantId: 'tenant-1',
      workspaceId: 'workspace-1',
    };
    registerManagedExtensionRuntimeRoutes(app, identity, runtime);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    try {
      const { port } = server.address() as AddressInfo;
      const archive = await packageArchive('put-bg-warm');
      const response = await fetch(
        `http://127.0.0.1:${port}/internal/managed-runtime/v3/extensions/packages/${archive.digest}`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${identity.token}`,
            'Cache-Control': 'no-store',
            'X-Qwen-Managed-Lease-Id': identity.leaseId,
            'X-Qwen-Managed-Lease-Epoch': String(identity.epoch),
            'Content-Type': 'application/gzip',
          },
          body: new Uint8Array(archive.bytes),
        },
      );
      expect(response.status).toBe(200);
      await warmStartedPromise;
      expect(warmed).toEqual([archive.digest]);
    } finally {
      releaseWarm?.();
      await runtime.closeSkillSnapshots();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  it('keeps closeSkillSnapshots pending until the in-flight warm compile finishes', async () => {
    let releaseWarm!: () => void;
    let warmStarted!: () => void;
    const warmStartedPromise = new Promise<void>((resolve) => {
      warmStarted = resolve;
    });
    const runtime = new ManagedExtensionRuntime({
      ...dependencies(),
      warmCompile: async () => {
        warmStarted();
        await new Promise<void>((resolve) => {
          releaseWarm = resolve;
        });
      },
    });
    const archive = await packageArchive('close-drains-warm');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));

    runtime.schedulePackageWarm(archive.digest);
    await warmStartedPromise;

    let closed = false;
    const closePromise = runtime.closeSkillSnapshots().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closed).toBe(false);
    releaseWarm();
    await closePromise;
    expect(closed).toBe(true);
  });

  it('skips the warm compile when close lands while prematerialize is in flight', async () => {
    const warmed: string[] = [];
    let enteredPrematerialize!: () => void;
    let releasePrematerialize!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      enteredPrematerialize = resolve;
    });
    const runtime = new ManagedExtensionRuntime({
      ...dependencies(),
      warmCompile: async (_directory, digest) => {
        warmed.push(digest);
      },
    });
    const archive = await packageArchive('close-skips-compile');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
    const prematerialize = runtime.cache.prematerialize.bind(runtime.cache);
    vi.spyOn(runtime.cache, 'prematerialize').mockImplementation(
      async (digest: string) => {
        enteredPrematerialize();
        await new Promise<void>((resolve) => {
          releasePrematerialize = resolve;
        });
        return prematerialize(digest);
      },
    );

    try {
      runtime.schedulePackageWarm(archive.digest);
      await enteredPromise;
      const closePromise = runtime.closeSkillSnapshots();
      releasePrematerialize();
      await closePromise;
      expect(warmed).toEqual([]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('runs at most four warm compiles at once and drains every queued digest', async () => {
    const warmed: string[] = [];
    let inFlight = 0;
    let peak = 0;
    let gateOpen = false;
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let fourStarted!: () => void;
    const fourStartedPromise = new Promise<void>((resolve) => {
      fourStarted = resolve;
    });
    const runtime = new ManagedExtensionRuntime({
      ...dependencies(),
      warmCompile: async (_directory, digest) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        warmed.push(digest);
        if (inFlight === 4) fourStarted();
        if (!gateOpen) await gate;
        inFlight--;
      },
    });
    const digests: string[] = [];
    for (let index = 0; index < 6; index++) {
      const archive = await packageArchive(`warm-cap-${index}`);
      await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
      digests.push(archive.digest);
    }

    for (const digest of digests) runtime.schedulePackageWarm(digest);
    await fourStartedPromise;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(peak).toBe(4);

    gateOpen = true;
    openGate();
    await runtime.drainBackgroundWarmups();
    expect(peak).toBe(4);
    expect(warmed).toHaveLength(6);
    await runtime.closeSkillSnapshots();
  });

  it('passes allowCreateDirectory to bindContext only on prepare operations', async () => {
    const bindCalls: Array<{
      sessionId: string;
      allowCreateDirectory?: boolean;
    }> = [];
    const runtime = new ManagedExtensionRuntime({
      ...dependencies(),
      bindContext: async (sessionId, _contextBinding, options) => {
        bindCalls.push({
          sessionId,
          allowCreateDirectory: options?.allowCreateDirectory,
        });
      },
    });
    const app = express();
    registerManagedExtensionRuntimeRoutes(
      app,
      {
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
        token: 'secret-token',
        leaseId: 'lease-1',
        epoch: 1,
      },
      runtime,
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    const postControl = (operation: Record<string, unknown>) =>
      fetch(`http://127.0.0.1:${port}${MANAGED_EXTENSION_RUNTIME_ROUTE.path}`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer secret-token',
          'content-type': 'application/json',
          'cache-control': 'no-store',
          'x-qwen-managed-lease-id': 'lease-1',
          'x-qwen-managed-lease-epoch': '1',
        },
        body: JSON.stringify({
          protocolVersion: 1,
          sessionKey: {
            tenantId: 'tenant-1',
            workspaceId: 'workspace-1',
            sessionId: 'sess-bind',
          },
          contextBinding: { cwdRelative: 'sessions/new' },
          operation,
        }),
      });
    try {
      const statusRes = await postControl({ kind: 'extension-status' });
      expect(statusRes.status).toBe(200);
      const op = command();
      const prepareRes = await postControl({
        kind: 'extension-prepare',
        operationId: op.operationId,
        command: op,
        expectedRevision: 0,
        extensions: [],
        baseMcpServers: [],
        baseHookCatalog: null,
      });
      expect(prepareRes.status).toBe(200);
      const activateRes = await postControl({
        kind: 'extension-activate',
        operationId: op.operationId,
      });
      expect(activateRes.status).toBe(200);
      expect(bindCalls).toEqual([
        { sessionId: 'sess-bind', allowCreateDirectory: undefined },
        { sessionId: 'sess-bind', allowCreateDirectory: true },
        { sessionId: 'sess-bind', allowCreateDirectory: undefined },
      ]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
