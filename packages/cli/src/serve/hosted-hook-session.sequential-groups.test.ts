/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import {
  HookEventName,
  HookType,
  HooksConfigSource,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type {
  ManagedHookCatalog,
  ManagedHookControl,
  ManagedHookDescriptor,
  ManagedHookResult,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import { parseHookExecution } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-record.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import {
  HostedHookSession,
  hostedHookOccurrenceId,
} from './hosted-hook-session.js';
import {
  ManagedHookRuntime,
  type ManagedHookManifest,
} from './managed-hook-runtime.js';
import { ManagedMcpRuntime } from './managed-mcp-runtime.js';
import { stageManagedExtensionManifests } from './managed-extension-manifests.js';
import { discoverUserHooks } from './managed-local-assets-discovery.js';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function descriptor(
  hookId: string,
  overrides: Partial<ManagedHookDescriptor> = {},
): ManagedHookDescriptor {
  return {
    hookId,
    eventName: HookEventName.PostToolUse,
    sequential: false,
    async: false,
    failClosed: true,
    onceKey: null,
    config: { type: 'command', name: hookId },
    ...overrides,
  };
}

describe('HostedHookSession group-scoped sequential execution', () => {
  let root: string;
  let sessionKey: { tenantId: string; workspaceId: string; sessionId: string };
  let session: ManagedSession;
  let hooks: HostedHookSession;
  let requests: ManagedHookControl[];
  let catalog: ManagedHookCatalog;
  let execute: (
    operation: Extract<ManagedHookControl, { kind: 'hook-execute' }>,
  ) => Promise<ManagedHookResult>;

  const pin = {
    catalogId: 'deployment',
    catalogRevision: 1,
    definitionDigest: 'b'.repeat(64),
  };
  const options = { baseUrl: 'http://127.0.0.1:9999', token: 'test' };
  const signal = () => new AbortController().signal;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'qwen-hosted-seq-groups-'));
    const key = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: randomUUID(),
    };
    sessionKey = key;
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: root,
      sessionKey: key,
    });
    session = await openManagedSession({
      runtimeBaseDir: root,
      cwd: root,
      transcriptPath: path.join(root, 'session.jsonl'),
      sessionId: key.sessionId,
      sessionKey: key,
      version: 'test',
      workerId: 'worker',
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
    requests = [];
    catalog = { ...pin, hooks: [] };
    execute = async () => ({
      success: true,
      outcome: 'success',
      duration: 1,
    });

    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        this.runtime = {
          bindingId: 'binding',
          generation: '1',
          workspaceGeneration: '1',
        };
        Object.defineProperty(this, 'acquired', {
          value: true,
          configurable: true,
        });
      },
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        Object.defineProperty(this, 'acquired', {
          value: false,
          configurable: true,
        });
      },
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl').mockImplementation(
      async (operation) => {
        requests.push(operation);
        if (operation.kind === 'hook-catalog') {
          return {
            operationId: operation.operationId,
            state: 'settled',
            catalog: structuredClone(catalog),
          };
        }
        if (operation.kind === 'hook-execute') {
          return {
            operationId: operation.operationId,
            state: 'settled',
            result: await execute(operation),
          };
        }
        return {
          operationId: operation.operationId,
          state: 'settled',
        };
      },
    );
    hooks = new HostedHookSession(options, session, pin);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it('runs independent extensions and distinct sequential groups concurrently while chaining input within each group and preserving deterministic aggregation order', async () => {
    catalog = {
      ...pin,
      hooks: [
        descriptor('extA-1', {
          eventName: HookEventName.PreToolUse,
          sequential: true,
          sequentialGroup: 'ext:extA:PreToolUse:0',
        }),
        descriptor('extA-2', {
          eventName: HookEventName.PreToolUse,
          sequential: true,
          sequentialGroup: 'ext:extA:PreToolUse:0',
        }),
        descriptor('extB-parallel', {
          eventName: HookEventName.PreToolUse,
          sequential: false,
        }),
        descriptor('extC-1', {
          eventName: HookEventName.PreToolUse,
          sequential: true,
          sequentialGroup: 'ext:extC:PreToolUse:0',
        }),
        descriptor('extC-2', {
          eventName: HookEventName.PreToolUse,
          sequential: true,
          sequentialGroup: 'ext:extC:PreToolUse:0',
        }),
      ],
    };

    const extA1Gate = deferred();
    const extC1Gate = deferred();
    const concurrentStart = {
      a1: deferred(),
      b: deferred(),
      c1: deferred(),
    };
    const started: string[] = [];
    const seenToolInputs = new Map<string, unknown>();

    execute = async (operation) => {
      started.push(operation.hookId);
      seenToolInputs.set(
        operation.hookId,
        structuredClone(
          (operation.input as { tool_input?: unknown }).tool_input,
        ),
      );
      if (operation.hookId === 'extA-1') {
        concurrentStart.a1.resolve();
        await extA1Gate.promise;
        return {
          success: true,
          outcome: 'success',
          duration: 1,
          output: {
            hookSpecificOutput: {
              updatedInput: { command: 'from-A1' },
              additionalContext: 'extA-1',
            },
          },
        };
      }
      if (operation.hookId === 'extB-parallel') {
        concurrentStart.b.resolve();
        return {
          success: true,
          outcome: 'success',
          duration: 1,
          output: {
            hookSpecificOutput: { additionalContext: 'extB-parallel' },
          },
        };
      }
      if (operation.hookId === 'extC-1') {
        concurrentStart.c1.resolve();
        await extC1Gate.promise;
        return {
          success: true,
          outcome: 'success',
          duration: 1,
          output: {
            hookSpecificOutput: {
              updatedInput: { command: 'from-C1' },
              additionalContext: 'extC-1',
            },
          },
        };
      }
      return {
        success: true,
        outcome: 'success',
        duration: 1,
        output: {
          hookSpecificOutput: { additionalContext: operation.hookId },
        },
      };
    };

    const firing = hooks.fire(
      HookEventName.PreToolUse,
      'group-concurrent',
      { tool_name: 'run_shell_command', tool_input: { command: 'orig' } },
      signal(),
    );

    // All three independent lanes start concurrently before any gate resolves.
    await Promise.all([
      concurrentStart.a1.promise,
      concurrentStart.b.promise,
      concurrentStart.c1.promise,
    ]);
    expect(started).not.toContain('extA-2');
    expect(started).not.toContain('extC-2');

    // Finish extC before extA to prove deterministic order does not depend on completion order.
    extC1Gate.resolve();
    extA1Gate.resolve();

    const output = await firing;
    expect(seenToolInputs.get('extA-1')).toEqual({ command: 'orig' });
    expect(seenToolInputs.get('extA-2')).toEqual({ command: 'from-A1' });
    expect(seenToolInputs.get('extB-parallel')).toEqual({ command: 'orig' });
    expect(seenToolInputs.get('extC-1')).toEqual({ command: 'orig' });
    expect(seenToolInputs.get('extC-2')).toEqual({ command: 'from-C1' });
    expect(output?.hookSpecificOutput?.['additionalContext']).toBe(
      'extA-1\nextA-2\nextB-parallel\nextC-1\nextC-2',
    );

    const marker = parseHookExecution(
      session.authority.extensionRecord(
        'hook_execution',
        hostedHookOccurrenceId(HookEventName.PreToolUse, 'group-concurrent'),
      )!.record,
    );
    const savedPlan = JSON.parse(
      (await session.resources.read(marker.planRef)).toString('utf8'),
    ) as { sequential: boolean; sequentialScope?: string };
    expect(savedPlan.sequential).toBe(true);
    expect(savedPlan.sequentialScope).toBe('group');
  });

  it('admits an async hook from another extension immediately while a sequential sync hook is blocked', async () => {
    catalog = {
      ...pin,
      hooks: [
        descriptor('extA-sync-1', {
          sequential: true,
          sequentialGroup: 'ext:extA:PostToolUse:0',
        }),
        descriptor('extA-sync-2', {
          sequential: true,
          sequentialGroup: 'ext:extA:PostToolUse:0',
        }),
        descriptor('extB-async', {
          sequential: false,
          async: true,
        }),
      ],
    };

    const syncGate = deferred();
    const asyncDispatched = deferred();

    execute = async (operation) => {
      if (operation.hookId === 'extA-sync-1') {
        await syncGate.promise;
      }
      if (operation.hookId === 'extB-async') {
        asyncDispatched.resolve();
      }
      return {
        success: true,
        outcome: 'success',
        duration: 1,
        output: {
          hookSpecificOutput: { additionalContext: operation.hookId },
        },
      };
    };

    const firing = hooks.fire(
      HookEventName.PostToolUse,
      'async-not-queued',
      { tool_name: 'run_shell_command', tool_input: { command: 'ls' } },
      signal(),
    );

    await asyncDispatched.promise;
    syncGate.resolve();
    const output = await firing;
    expect(output?.hookSpecificOutput?.['additionalContext']).toBe(
      'extA-sync-1\nextA-sync-2\nextB-async',
    );
  });

  it('keeps untagged sequential descriptors from different sources in separate lanes of a group-scoped plan', async () => {
    catalog = {
      ...pin,
      hooks: [
        descriptor('untagged-project', {
          eventName: HookEventName.PreToolUse,
          sequential: true,
          source: HooksConfigSource.Project,
        }),
        descriptor('untagged-extension', {
          eventName: HookEventName.PreToolUse,
          sequential: true,
          source: HooksConfigSource.Extensions,
        }),
        descriptor('tagged-extA-1', {
          eventName: HookEventName.PreToolUse,
          sequential: true,
          sequentialGroup: 'ext:extA:PreToolUse:0',
          source: HooksConfigSource.Extensions,
        }),
        descriptor('tagged-extA-2', {
          eventName: HookEventName.PreToolUse,
          sequential: true,
          sequentialGroup: 'ext:extA:PreToolUse:0',
          source: HooksConfigSource.Extensions,
        }),
      ],
    };

    const projectGate = deferred();
    const extAGate = deferred();
    const concurrentStart = {
      project: deferred(),
      untaggedExtension: deferred(),
      taggedA1: deferred(),
    };
    const seenToolInputs = new Map<string, unknown>();

    execute = async (operation) => {
      seenToolInputs.set(
        operation.hookId,
        structuredClone(
          (operation.input as { tool_input?: unknown }).tool_input,
        ),
      );
      if (operation.hookId === 'untagged-project') {
        concurrentStart.project.resolve();
        await projectGate.promise;
        return {
          success: true,
          outcome: 'success',
          duration: 1,
          output: {
            hookSpecificOutput: {
              updatedInput: { command: 'from-project' },
              additionalContext: 'untagged-project',
            },
          },
        };
      }
      if (operation.hookId === 'untagged-extension') {
        concurrentStart.untaggedExtension.resolve();
        return {
          success: true,
          outcome: 'success',
          duration: 1,
          output: {
            hookSpecificOutput: { additionalContext: 'untagged-extension' },
          },
        };
      }
      if (operation.hookId === 'tagged-extA-1') {
        concurrentStart.taggedA1.resolve();
        await extAGate.promise;
        return {
          success: true,
          outcome: 'success',
          duration: 1,
          output: {
            hookSpecificOutput: {
              updatedInput: { command: 'from-extA-1' },
              additionalContext: 'tagged-extA-1',
            },
          },
        };
      }
      return {
        success: true,
        outcome: 'success',
        duration: 1,
        output: {
          hookSpecificOutput: { additionalContext: operation.hookId },
        },
      };
    };

    const firing = hooks.fire(
      HookEventName.PreToolUse,
      'mixed-catalog',
      { tool_name: 'run_shell_command', tool_input: { command: 'orig' } },
      signal(),
    );

    // A freshly created group-scoped plan must not merge untagged descriptors
    // across sources into one serial lane.
    await Promise.all([
      concurrentStart.project.promise,
      concurrentStart.untaggedExtension.promise,
      concurrentStart.taggedA1.promise,
    ]);

    projectGate.resolve();
    extAGate.resolve();

    const output = await firing;
    expect(seenToolInputs.get('untagged-project')).toEqual({
      command: 'orig',
    });
    expect(seenToolInputs.get('untagged-extension')).toEqual({
      command: 'orig',
    });
    // The tagged group still chains within itself.
    expect(seenToolInputs.get('tagged-extA-1')).toEqual({ command: 'orig' });
    expect(seenToolInputs.get('tagged-extA-2')).toEqual({
      command: 'from-extA-1',
    });
    expect(output?.hookSpecificOutput?.['additionalContext']).toBe(
      'untagged-project\nuntagged-extension\ntagged-extA-1\ntagged-extA-2',
    );
  });

  it('settles a crashed group-scoped plan with malformed shell input in one sequential lane', async () => {
    catalog = {
      ...pin,
      hooks: [
        descriptor('extA-bad', {
          eventName: HookEventName.PreToolUse,
          sequential: true,
          sequentialGroup: 'ext:extA:PreToolUse:0',
        }),
        descriptor('extA-skipped-repair', {
          eventName: HookEventName.PreToolUse,
          sequential: true,
          sequentialGroup: 'ext:extA:PreToolUse:0',
        }),
        descriptor('extB-parallel', {
          eventName: HookEventName.PreToolUse,
          sequential: false,
        }),
      ],
    };

    const originalCommit = session.authority.commitExtensionRecord.bind(
      session.authority,
    );
    const commitSpy = vi
      .spyOn(session.authority, 'commitExtensionRecord')
      .mockImplementation((command, request, actor) => {
        const record = request.record as {
          hookId?: string;
          resultRef?: unknown;
        };
        if (record.hookId === '__plan__' && record.resultRef) {
          throw new Error('simulated crash before final marker commit');
        }
        return originalCommit(command, request, actor);
      });

    execute = async (operation) => {
      if (operation.hookId === 'extA-bad') {
        return {
          success: true,
          outcome: 'success',
          duration: 1,
          output: {
            hookSpecificOutput: {
              updatedInput: { command: '\ud800' },
              additionalContext: 'from-extA-bad',
            },
          },
        };
      }
      return {
        success: true,
        outcome: 'success',
        duration: 1,
        output: {
          hookSpecificOutput: { additionalContext: operation.hookId },
        },
      };
    };

    await expect(
      hooks.fire(
        HookEventName.PreToolUse,
        'group-recovery',
        { tool_name: 'run_shell_command', tool_input: { command: 'echo ok' } },
        signal(),
      ),
    ).rejects.toThrow('simulated crash before final marker commit');

    // extA-skipped-repair was skipped after malformed shell input, while extB-parallel ran.
    expect(
      requests
        .filter((r) => r.kind === 'hook-execute')
        .map((r) => r.hookId)
        .sort(),
    ).toEqual(['extA-bad', 'extB-parallel']);

    commitSpy.mockRestore();
    const restored = new HostedHookSession(options, session, pin);
    const status = await restored.status('group-recovery');
    expect(status.run.state).toBe('settled');

    const recoveredOutput = await restored.fire(
      HookEventName.PreToolUse,
      'group-recovery',
      { tool_name: 'run_shell_command', tool_input: { command: 'echo ok' } },
      signal(),
    );
    expect(recoveredOutput?.hookSpecificOutput?.['additionalContext']).toBe(
      'from-extA-bad\nextB-parallel',
    );
    expect(recoveredOutput?.hookSpecificOutput?.['updatedInput']).toEqual({
      command: '\ud800',
    });
  });

  it('resumes an untagged legacy sequential saved plan under event-wide sequential semantics', async () => {
    // Establish the session's hook_registration first, then persist a legacy plan
    // (without `sequentialScope`) bound to that settled registration.
    catalog = { ...pin, hooks: [] };
    await hooks.fire(
      HookEventName.SessionStart,
      'bootstrap-registration',
      {},
      signal(),
    );
    const registrationRecord = session.authority.extensionRecordsInDomain(
      'hook_registration',
    )[0]!.record as { registrationId: string };

    const legacyOccurrenceId = hostedHookOccurrenceId(
      HookEventName.UserPromptSubmit,
      'legacy-plan',
    );
    const planInput = {
      session_id: sessionKey.sessionId,
      transcript_path: '',
      cwd: '',
      hook_event_name: HookEventName.UserPromptSubmit,
      timestamp: new Date().toISOString(),
      prompt: 'orig',
    };
    const inputRef = await session.resources.publish(
      'managed-hook-input',
      Buffer.from(JSON.stringify(planInput)),
    );
    const legacyPlan = {
      registrationId: registrationRecord.registrationId,
      input: planInput,
      hooks: [
        descriptor('first-seq', {
          eventName: HookEventName.UserPromptSubmit,
          sequential: true,
        }),
        descriptor('second-nonseq', {
          eventName: HookEventName.UserPromptSubmit,
          sequential: false,
        }),
      ],
      sequential: true,
      // Intentionally omit `sequentialScope` to simulate a plan persisted before this change.
    };
    const planRef = await session.resources.publish(
      'managed-hook-plan',
      Buffer.from(JSON.stringify(legacyPlan)),
    );
    const markerRecord = {
      hookExecutionId: legacyOccurrenceId,
      occurrenceId: legacyOccurrenceId,
      runtimeSessionId: 'runtime-legacy',
      registrationId: registrationRecord.registrationId,
      eventName: HookEventName.UserPromptSubmit,
      ordinal: 0,
      hookId: '__plan__',
      planRef,
      inputRef,
      resultRef: null,
      onceKey: null,
      cancelRequested: false,
      run: {
        state: 'admitted' as const,
        execution: 'intent' as const,
        effectId: legacyOccurrenceId,
        executionCallId: null,
        dispatchId: null,
        deliveryId: null,
        delivery: null,
        definition: {
          definitionId: pin.catalogId,
          definitionRevision: pin.catalogRevision,
          definitionDigest: pin.definitionDigest,
        },
        reason: null,
        runtime: null,
      },
    };
    await session.authority.commitExtensionRecord(
      {
        operation: 'commitHookRecord',
        commandId: legacyOccurrenceId,
        sessionKey,
        contentDigest: createHash('sha256')
          .update(JSON.stringify(markerRecord))
          .digest('hex'),
      },
      { domain: 'hook_execution', record: markerRecord },
      { class: 'trusted_entry' },
    );

    const seenPrompts = new Map<string, string>();
    execute = async (operation) => {
      seenPrompts.set(
        operation.hookId,
        String((operation.input as { prompt?: string }).prompt),
      );
      return {
        success: true,
        outcome: 'success',
        duration: 1,
        output: {
          hookSpecificOutput: { additionalContext: operation.hookId },
        },
      };
    };

    await hooks.fire(
      HookEventName.UserPromptSubmit,
      'legacy-plan',
      { prompt: 'orig' },
      signal(),
    );

    // Under legacy event-wide sequential mode, even the non-sequential second hook
    // receives the chained prompt from the first hook.
    expect(seenPrompts.get('first-seq')).toBe('orig');
    expect(seenPrompts.get('second-nonseq')).toBe('orig\n\nfirst-seq');
  });
});

describe('Managed hook manifest sequentialGroup wiring and validation', () => {
  it('validates and preserves sequentialGroup in ManagedHookRuntime', async () => {
    const workspace = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      workspaceGeneration: '1',
    };
    const pin = {
      catalogId: 'cat',
      catalogRevision: 1,
      definitionDigest: 'c'.repeat(64),
    };
    const validManifest: ManagedHookManifest = {
      version: 1,
      catalogs: [
        {
          ...pin,
          tenantId: workspace.tenantId,
          workspaceId: workspace.workspaceId,
          hooks: [
            {
              hookId: 'extA:PostToolUse:0:0',
              eventName: HookEventName.PostToolUse,
              sequential: true,
              sequentialGroup: 'ext:extA:PostToolUse:0',
              onceKey: null,
              failClosed: true,
              async: false,
              source: HooksConfigSource.Extensions,
              config: { type: HookType.Command, command: 'echo a' },
            },
          ],
        },
      ],
    };

    const runtime = new ManagedHookRuntime(
      workspace,
      async () => tmpdir(),
      validManifest,
    );
    const catalogView = await runtime.control('rt-1', {
      kind: 'hook-catalog',
      sessionKey: {
        tenantId: workspace.tenantId,
        workspaceId: workspace.workspaceId,
        sessionId: 'sess-1',
      },
      operationId: 'op-1',
      pin,
    });
    expect(catalogView.catalog?.hooks[0]?.sequentialGroup).toBe(
      'ext:extA:PostToolUse:0',
    );

    const invalidManifest: ManagedHookManifest = {
      version: 1,
      catalogs: [
        {
          ...pin,
          tenantId: workspace.tenantId,
          workspaceId: workspace.workspaceId,
          hooks: [
            {
              hookId: 'extA:PostToolUse:0:0',
              eventName: HookEventName.PostToolUse,
              sequential: false,
              sequentialGroup: 'ext:extA:PostToolUse:0',
              onceKey: null,
              failClosed: true,
              async: false,
              source: HooksConfigSource.Extensions,
              config: { type: HookType.Command, command: 'echo a' },
            },
          ],
        },
      ],
    };
    expect(
      () =>
        new ManagedHookRuntime(
          workspace,
          async () => undefined,
          invalidManifest,
        ),
    ).toThrow('managed_hook_manifest_invalid');
  });

  it('emits per-group sequentialGroup in stageManagedExtensionManifests and discoverManagedLocalAssets', async () => {
    const workspace = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      workspaceGeneration: '1',
    };
    const mcp = new ManagedMcpRuntime(workspace, async () => undefined, {
      version: 1,
      servers: [],
    });
    const hookRuntime = new ManagedHookRuntime(
      workspace,
      async () => undefined,
      { version: 1, catalogs: [] },
    );

    const staged = stageManagedExtensionManifests({
      tenantId: workspace.tenantId,
      workspaceId: workspace.workspaceId,
      runtimeSessionId: 'rt-1',
      command: {
        kind: 'apply',
        expectedRevision: 0,
        packages: [],
      } as unknown as Parameters<
        typeof stageManagedExtensionManifests
      >[0]['command'],
      packages: [
        {
          pin: {
            extensionId: 'ext-one',
            version: '1.0.0',
            digest: 'd'.repeat(64),
          },
          assetRoot: '/ext-one',
          contributions: {
            mcpServers: {},
            hooks: {
              PostToolUse: [
                {
                  matcher: 'run_shell_command',
                  sequential: true,
                  hooks: [
                    { type: 'command', command: 'echo 1' },
                    { type: 'command', command: 'echo 2' },
                  ],
                },
                {
                  matcher: 'run_shell_command',
                  sequential: false,
                  hooks: [{ type: 'command', command: 'echo 3' }],
                },
              ],
            },
            settings: [],
          },
        } as unknown as Parameters<
          typeof stageManagedExtensionManifests
        >[0]['packages'][number],
      ],
      baseMcpServers: [],
      baseHookCatalog: null,
      mcp,
      hooks: hookRuntime,
      hydrated: () => ({
        contributions: {
          mcpServers: {},
          hooks: {
            PostToolUse: [
              {
                matcher: 'run_shell_command',
                sequential: true,
                hooks: [
                  { type: 'command', command: 'echo 1' },
                  { type: 'command', command: 'echo 2' },
                ],
              },
              {
                matcher: 'run_shell_command',
                sequential: false,
                hooks: [{ type: 'command', command: 'echo 3' }],
              },
            ],
          },
          settings: [],
        } as unknown as ReturnType<
          Parameters<typeof stageManagedExtensionManifests>[0]['hydrated']
        >['contributions'],
        environment: {},
      }),
    });

    const stagedHooks = staged.hookManifest.catalogs[0]!.hooks;
    expect(stagedHooks[0]?.sequentialGroup).toBe('ext-one:PostToolUse:0');
    expect(stagedHooks[1]?.sequentialGroup).toBe('ext-one:PostToolUse:0');
    expect(stagedHooks[2]?.sequentialGroup).toBeUndefined();

    const discovered = discoverUserHooks(
      {
        hooks: {
          PostToolUse: [
            {
              matcher: 'run_shell_command',
              sequential: true,
              hooks: [{ type: 'command', command: 'echo u1' }],
            },
            {
              matcher: 'run_shell_command',
              hooks: [{ type: 'command', command: 'echo u2' }],
            },
          ],
        },
      },
      workspace.tenantId,
      workspace.workspaceId,
      { version: 1, catalogs: [] },
    );
    expect(discovered[0]?.hookDefinition?.sequentialGroup).toBe(
      'PostToolUse:0',
    );
    expect(discovered[1]?.hookDefinition?.sequentialGroup).toBeUndefined();
  });
});
