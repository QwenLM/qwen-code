/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  HooksConfigSource,
  HookType,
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
  loadManagedHookManifest,
  ManagedHookRuntime,
} from './managed-hook-runtime.js';

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const pin = {
  catalogId: 'deployment',
  catalogRevision: 1,
  definitionDigest: 'a'.repeat(64),
};
const options = { baseUrl: 'http://127.0.0.1:9999', token: 'test' };
const signal = () => new AbortController().signal;

const baseHook = (
  overrides: Partial<ManagedHookDescriptor> = {},
): ManagedHookDescriptor => ({
  hookId: 'hook-1',
  eventName: HookEventName.PostToolUse,
  sequential: false,
  async: false,
  failClosed: true,
  onceKey: null,
  source: HooksConfigSource.Extensions,
  config: { type: 'command' },
  ...overrides,
});

describe('Hosted scoped sequential hooks', () => {
  let root: string;
  let sessionKey: { tenantId: string; workspaceId: string; sessionId: string };
  let session: ManagedSession;
  let hooks: HostedHookSession;
  let requests: ManagedHookControl[];
  let catalog: ManagedHookCatalog;
  let execute: (
    operation: Extract<ManagedHookControl, { kind: 'hook-execute' }>,
  ) => Promise<ManagedHookResult>;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'qwen-hosted-scoped-seq-'));
    sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: randomUUID(),
    };
    const key = sessionKey;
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
    catalog = { ...pin, hooks: [baseHook()] };
    execute = async () => ({
      success: true,
      outcome: 'success',
      duration: 1,
      output: {},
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
            catalog,
          };
        }
        if (operation.kind === 'hook-execute') {
          return {
            operationId: operation.operationId,
            state: 'settled',
            result: await execute(operation),
          };
        }
        return { operationId: operation.operationId, state: 'settled' };
      },
    );
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'authorizeLifecycle',
    ).mockResolvedValue();
    hooks = new HostedHookSession(options, session, pin);
  });

  afterEach(async () => {
    await hooks.close();
    vi.restoreAllMocks();
    await session.close();
    await rm(root, { recursive: true, force: true });
  });

  function loseFinalMarkerWrite(occurrenceId: string) {
    const original = session.authority.commitExtensionRecord.bind(
      session.authority,
    );
    return vi
      .spyOn(session.authority, 'commitExtensionRecord')
      .mockImplementation(async (command, payload, optionsArg) => {
        const record = payload.record as Record<string, unknown>;
        if (
          payload.domain === 'hook_execution' &&
          record['hookId'] === '__plan__' &&
          record['occurrenceId'] === occurrenceId &&
          record['resultRef'] !== null
        ) {
          throw new Error('lost final marker write');
        }
        return original(command, payload, optionsArg);
      });
  }

  describe('ManagedHookRuntime manifest validation and catalog exposure', () => {
    const writeManifest = async (
      name: string,
      hookList: Array<Record<string, unknown>>,
    ) => {
      const filePath = path.join(root, name);
      await writeFile(
        filePath,
        JSON.stringify({
          version: 1,
          catalogs: [
            {
              tenantId: 'tenant',
              workspaceId: 'workspace',
              ...pin,
              hooks: hookList,
            },
          ],
        }),
      );
      return filePath;
    };

    it('accepts sequentialGroup when sequential is true, rejects invalid usage, and exposes it in hook-catalog', async () => {
      const validPath = await writeManifest('valid.json', [
        {
          hookId: 'extA:PostToolUse:0:0',
          eventName: HookEventName.PostToolUse,
          sequential: true,
          sequentialGroup: 'extA:PostToolUse:0',
          onceKey: null,
          failClosed: true,
          async: false,
          source: HooksConfigSource.Extensions,
          config: { type: HookType.Command, command: 'echo 1' },
        },
        {
          hookId: 'extB:PostToolUse:0:0',
          eventName: HookEventName.PostToolUse,
          sequential: false,
          onceKey: null,
          failClosed: true,
          async: false,
          source: HooksConfigSource.Extensions,
          config: { type: HookType.Command, command: 'echo 2' },
        },
      ]);
      const manifest = loadManagedHookManifest(validPath);
      expect(manifest.catalogs[0]!.hooks[0]!.sequentialGroup).toBe(
        'extA:PostToolUse:0',
      );

      const runtime = new ManagedHookRuntime(
        {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          workspaceGeneration: '1',
        },
        async () => root,
        manifest,
      );
      const response = await runtime.control('rt-1', {
        kind: 'hook-catalog',
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: 'sess-1',
        },
        operationId: 'op-1',
        pin,
      });
      expect(response.catalog?.hooks.map((h) => h.sequentialGroup)).toEqual([
        'extA:PostToolUse:0',
        undefined,
      ]);

      const invalidNonSeqPath = await writeManifest('invalid-nonseq.json', [
        {
          hookId: 'bad:PostToolUse:0:0',
          eventName: HookEventName.PostToolUse,
          sequential: false,
          sequentialGroup: 'bad:PostToolUse:0',
          onceKey: null,
          failClosed: true,
          async: false,
          config: { type: HookType.Command, command: 'echo bad' },
        },
      ]);
      expect(() => loadManagedHookManifest(invalidNonSeqPath)).toThrow(
        'managed_hook_manifest_invalid',
      );

      const invalidCharsPath = await writeManifest('invalid-chars.json', [
        {
          hookId: 'bad2:PostToolUse:0:0',
          eventName: HookEventName.PostToolUse,
          sequential: true,
          sequentialGroup: 'bad group with spaces',
          onceKey: null,
          failClosed: true,
          async: false,
          config: { type: HookType.Command, command: 'echo bad' },
        },
      ]);
      expect(() => loadManagedHookManifest(invalidCharsPath)).toThrow(
        'managed_hook_manifest_invalid',
      );
    });
  });

  it('dispatches independent sequential groups, parallel hooks, and async hooks concurrently while chaining input only inside each group', async () => {
    catalog = {
      ...pin,
      hooks: [
        baseHook({
          hookId: 'a1',
          sequential: true,
          sequentialGroup: 'extA:PostToolUse:0',
        }),
        baseHook({
          hookId: 'a2',
          sequential: true,
          sequentialGroup: 'extA:PostToolUse:0',
        }),
        baseHook({
          hookId: 'b1',
          sequential: true,
          sequentialGroup: 'extB:PostToolUse:0',
        }),
        baseHook({
          hookId: 'b2',
          sequential: true,
          sequentialGroup: 'extB:PostToolUse:0',
        }),
        baseHook({ hookId: 'p1', sequential: false }),
        baseHook({ hookId: 'async1', sequential: false, async: true }),
      ],
    };

    const started: string[] = [];
    const firstWave = createDeferred();
    const releases = new Map<string, ReturnType<typeof createDeferred>>();
    for (const id of ['a1', 'b1', 'p1', 'async1']) {
      releases.set(id, createDeferred());
    }
    const seenOutputs = new Map<string, unknown>();

    execute = async (operation) => {
      started.push(operation.hookId);
      seenOutputs.set(
        operation.hookId,
        (operation.input as { tool_response?: { llmContent?: unknown } })
          .tool_response?.llmContent,
      );
      if (['a1', 'b1', 'p1', 'async1'].every((id) => started.includes(id))) {
        firstWave.resolve();
      }
      const gate = releases.get(operation.hookId);
      if (gate) await gate.promise;
      if (operation.hookId === 'a1') {
        return {
          success: true,
          outcome: 'success',
          duration: 1,
          output: {
            hookSpecificOutput: {
              updatedToolOutput: { llmContent: 'from-a1' },
            },
          },
        };
      }
      if (operation.hookId === 'b1') {
        return {
          success: true,
          outcome: 'success',
          duration: 1,
          output: {
            hookSpecificOutput: {
              updatedToolOutput: { llmContent: 'from-b1' },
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
      HookEventName.PostToolUse,
      'concurrent-groups',
      {
        tool_name: 'run_shell_command',
        tool_input: { command: 'echo hi' },
        tool_response: { llmContent: 'original' },
      },
      signal(),
    );

    await firstWave.promise;
    expect(started).not.toContain('a2');
    expect(started).not.toContain('b2');

    for (const gate of releases.values()) gate.resolve();
    const output = await firing;

    expect(seenOutputs.get('a1')).toBe('original');
    expect(seenOutputs.get('a2')).toBe('from-a1');
    expect(seenOutputs.get('b1')).toBe('original');
    expect(seenOutputs.get('b2')).toBe('from-b1');
    expect(seenOutputs.get('p1')).toBe('original');
    expect(seenOutputs.get('async1')).toBe('original');

    // Canonical plan.hooks order is preserved in aggregation.
    expect(output?.hookSpecificOutput?.['additionalContext']).toBe(
      'a2\nb2\np1\nasync1',
    );
    expect(output?.hookSpecificOutput?.['updatedToolOutput']).toEqual({
      llmContent: 'from-b1',
    });

    // Parallel hook p1 reuses marker.inputRef while a2 publishes a modified input.
    const occurrenceId = hostedHookOccurrenceId(
      HookEventName.PostToolUse,
      'concurrent-groups',
    );
    const records = session.authority
      .extensionRecordsInDomain('hook_execution')
      .map((entry) => parseHookExecution(entry.record))
      .filter((entry) => entry.occurrenceId === occurrenceId);
    const marker = records.find((r) => r.hookId === '__plan__')!;
    const a2Record = records.find((r) => r.hookId === 'a2')!;
    const p1Record = records.find((r) => r.hookId === 'p1')!;
    expect(p1Record.inputRef.resourceId).toBe(marker.inputRef.resourceId);
    expect(a2Record.inputRef.resourceId).not.toBe(marker.inputRef.resourceId);
  });

  it('reuses canonical aggregation order even when a later parallel hook finishes before an earlier slow sequential group', async () => {
    catalog = {
      ...pin,
      hooks: [
        baseHook({
          hookId: 'first-slow',
          eventName: HookEventName.PreToolUse,
          sequential: true,
          sequentialGroup: 'extA:PreToolUse:0',
        }),
        baseHook({
          hookId: 'second-fast',
          eventName: HookEventName.PreToolUse,
          sequential: false,
        }),
      ],
    };

    const releaseFirst = createDeferred();
    execute = async (operation) => {
      if (operation.hookId === 'first-slow') {
        await releaseFirst.promise;
      } else {
        releaseFirst.resolve();
      }
      return {
        success: true,
        outcome: 'success',
        duration: 1,
        output: {
          hookSpecificOutput: {
            additionalContext: operation.hookId,
            updatedInput: { winner: operation.hookId },
          },
        },
      };
    };

    const output = await hooks.fire(
      HookEventName.PreToolUse,
      'canonical-order',
      { tool_name: 'read_file', tool_input: { file_path: 'a.txt' } },
      signal(),
    );

    expect(output?.hookSpecificOutput?.['additionalContext']).toBe(
      'first-slow\nsecond-fast',
    );
    expect(output?.hookSpecificOutput?.['updatedInput']).toEqual({
      winner: 'second-fast',
    });
  });

  it('keeps unlabeled sequential hooks from older Workers chained while running non-sequential hooks concurrently', async () => {
    catalog = {
      ...pin,
      hooks: [
        baseHook({ hookId: 'legacy-1', sequential: true }),
        baseHook({ hookId: 'legacy-2', sequential: true }),
        baseHook({ hookId: 'parallel-1', sequential: false }),
      ],
    };

    const started: string[] = [];
    const concurrentGate = createDeferred();
    const releaseLegacy1 = createDeferred();
    let legacy2Seen: unknown;

    execute = async (operation) => {
      started.push(operation.hookId);
      if (started.includes('legacy-1') && started.includes('parallel-1')) {
        concurrentGate.resolve();
      }
      if (operation.hookId === 'legacy-1') {
        await releaseLegacy1.promise;
        return {
          success: true,
          outcome: 'success',
          duration: 1,
          output: {
            hookSpecificOutput: {
              updatedToolOutput: { llmContent: 'from-legacy-1' },
            },
          },
        };
      }
      if (operation.hookId === 'legacy-2') {
        legacy2Seen = (
          operation.input as { tool_response?: { llmContent?: unknown } }
        ).tool_response?.llmContent;
      }
      return { success: true, outcome: 'success', duration: 1 };
    };

    const firing = hooks.fire(
      HookEventName.PostToolUse,
      'old-worker-fallback',
      { tool_name: 'run_shell_command', tool_response: { llmContent: 'orig' } },
      signal(),
    );

    await concurrentGate.promise;
    expect(started).not.toContain('legacy-2');
    releaseLegacy1.resolve();
    await firing;
    expect(legacy2Seen).toBe('from-legacy-1');
  });

  it.each([
    ['ask_user_question', 'original'],
    ['write_file', 'replaced'],
  ])(
    'gives the second PermissionRequest Hook of a group for %s the %s input',
    async (tool, seen) => {
      const event = HookEventName.PermissionRequest;
      catalog = {
        ...pin,
        hooks: ['first', 'second'].map((hookId) =>
          baseHook({
            hookId,
            eventName: event,
            sequential: true,
            sequentialGroup: 'extA:PermissionRequest:0',
          }),
        ),
      };
      execute = async () => ({
        success: true,
        outcome: 'success',
        duration: 1,
        output: {
          hookSpecificOutput: {
            hookEventName: event,
            decision: { behavior: 'allow', updatedInput: { from: 'replaced' } },
          },
        },
      });

      await hooks.fire(
        event,
        'second-input',
        { tool_name: tool, tool_input: { from: 'original' } },
        signal(),
      );
      expect(
        requests.flatMap((request) =>
          request.kind === 'hook-execute'
            ? [[request.hookId, Reflect.get(request.input, 'tool_input')]]
            : [],
        ),
      ).toEqual([
        ['first', { from: 'original' }],
        ['second', { from: seen }],
      ]);
    },
  );

  it.each([false, true])(
    'preserves a sequential repair of malformed Shell input (loseMarker: %s)',
    async (loseMarker) => {
      const event = HookEventName.PreToolUse;
      catalog = {
        ...pin,
        hooks: [
          baseHook({
            hookId: 'repair',
            eventName: event,
            sequential: true,
            sequentialGroup: 'extA:PreToolUse:0',
          }),
        ],
      };
      const expected = {
        hookSpecificOutput: { updatedInput: { command: 'echo fixed' } },
      };
      execute = async () => ({
        success: true,
        outcome: 'success',
        duration: 1,
        output: expected,
      });
      const input = {
        tool_name: 'run_shell_command',
        tool_input: { command: 'echo \ud800' },
      };
      const lost = loseMarker
        ? loseFinalMarkerWrite(hostedHookOccurrenceId(event, 'repair'))
        : undefined;
      const firing = hooks.fire(event, 'repair', input, signal());
      if (lost) {
        await expect(firing).rejects.toThrow('lost final marker write');
        lost.mockRestore();
      } else {
        await expect(firing).resolves.toMatchObject(expected);
      }
      const restored = new HostedHookSession(options, session, pin);
      expect((await restored.status('repair')).run.state).toBe('settled');
      await expect(
        restored.fire(event, 'repair', input, signal()),
      ).resolves.toMatchObject(expected);
      expect(
        requests.filter((request) => request.kind === 'hook-execute'),
      ).toHaveLength(1);
    },
  );

  it.each([false, true])(
    'stops malformed Shell input inside its sequential group without masking refusal across concurrent groups (loseMarker: %s)',
    async (loseMarker) => {
      const malformed = 'echo 😀\ud800';
      catalog = {
        ...pin,
        hooks: [
          baseHook({
            hookId: 'clean-first',
            eventName: HookEventName.PreToolUse,
            sequential: true,
            sequentialGroup: 'extC:PreToolUse:0',
          }),
          baseHook({
            hookId: 'bad-1',
            eventName: HookEventName.PreToolUse,
            sequential: true,
            sequentialGroup: 'extA:PreToolUse:0',
          }),
          baseHook({
            hookId: 'bad-2',
            eventName: HookEventName.PreToolUse,
            sequential: true,
            sequentialGroup: 'extA:PreToolUse:0',
            onceKey: 'bad-2-once',
          }),
          baseHook({
            hookId: 'other-1',
            eventName: HookEventName.PreToolUse,
            sequential: true,
            sequentialGroup: 'extB:PreToolUse:0',
          }),
        ],
      };

      execute = async (operation) => ({
        success: true,
        outcome: 'success',
        duration: 1,
        output: {
          hookSpecificOutput: {
            updatedInput: {
              command:
                operation.hookId === 'bad-1' ? malformed : 'echo clean-other',
            },
          },
        },
      });

      const input = {
        tool_name: 'run_shell_command',
        tool_input: { command: 'echo initial' },
      };
      const expected = {
        hookSpecificOutput: { updatedInput: { command: malformed } },
      };
      const occurrenceId = hostedHookOccurrenceId(
        HookEventName.PreToolUse,
        'group-malformed',
      );
      const lost = loseMarker ? loseFinalMarkerWrite(occurrenceId) : undefined;
      const firing = hooks.fire(
        HookEventName.PreToolUse,
        'group-malformed',
        input,
        signal(),
      );
      if (lost) {
        await expect(firing).rejects.toThrow('lost final marker write');
        lost.mockRestore();
      } else {
        await expect(firing).resolves.toMatchObject(expected);
      }

      const restored = new HostedHookSession(options, session, pin);
      expect((await restored.status('group-malformed')).run.state).toBe(
        'settled',
      );
      expect(
        await restored.fire(
          HookEventName.PreToolUse,
          'group-malformed',
          input,
          signal(),
        ),
      ).toMatchObject(expected);
      expect(restored.hasPendingOperations).toBe(false);
      // bad-2 in group A was never dispatched and its onceKey was not consumed.
      expect(
        requests
          .filter((r) => r.kind === 'hook-execute')
          .map((r) => r.hookId)
          .sort(),
      ).toEqual(['bad-1', 'clean-first', 'other-1']);
      expect(
        session.authority
          .extensionRecordsInDomain('hook_execution')
          .some(
            (entry) =>
              parseHookExecution(entry.record).onceKey === 'bad-2-once',
          ),
      ).toBe(false);
    },
  );

  it.each([false, true])(
    'stops an oversized sequential group without consuming its remaining onceKey and settles identically on recovery (loseMarker: %s)',
    async (loseMarker) => {
      catalog = {
        ...pin,
        hooks: [
          baseHook({
            hookId: 'grow-1',
            eventName: HookEventName.UserPromptSubmit,
            sequential: true,
            sequentialGroup: 'extA:UserPromptSubmit:0',
          }),
          baseHook({
            hookId: 'grow-2',
            eventName: HookEventName.UserPromptSubmit,
            sequential: true,
            sequentialGroup: 'extA:UserPromptSubmit:0',
            onceKey: 'grow-2-once',
          }),
          baseHook({
            hookId: 'sibling-par',
            eventName: HookEventName.UserPromptSubmit,
            sequential: false,
          }),
        ],
      };

      execute = async (operation) => ({
        success: true,
        outcome: 'success',
        duration: 1,
        output: {
          hookSpecificOutput: {
            additionalContext:
              operation.hookId === 'sibling-par' ? 'ok' : 'x'.repeat(36 * 1024),
          },
        },
      });

      // Start ~20 KiB below HOOK_PAYLOAD_MAX_BYTES so grow-1 reuses marker.inputRef
      // and pushes the group over budget right before grow-2.
      const basePrompt = 'x'.repeat(8 * 1024 * 1024 - 276 * 1024);
      const occurrenceId = hostedHookOccurrenceId(
        HookEventName.UserPromptSubmit,
        'group-budget',
      );
      const lost = loseMarker ? loseFinalMarkerWrite(occurrenceId) : undefined;
      const firing = hooks.fire(
        HookEventName.UserPromptSubmit,
        'group-budget',
        { prompt: basePrompt },
        signal(),
      );
      if (lost) {
        await expect(firing).rejects.toThrow('lost final marker write');
        lost.mockRestore();
      } else {
        await expect(firing).resolves.toMatchObject({
          continue: false,
          decision: 'block',
        });
      }

      const restored = new HostedHookSession(options, session, pin);
      expect((await restored.status('group-budget')).run.state).toBe('settled');
      expect(
        await restored.fire(
          HookEventName.UserPromptSubmit,
          'group-budget',
          { prompt: basePrompt },
          signal(),
        ),
      ).toMatchObject({ continue: false, decision: 'block' });
      expect(restored.hasPendingOperations).toBe(false);
      expect(
        requests
          .filter((r) => r.kind === 'hook-execute')
          .map((r) => r.hookId)
          .sort(),
      ).toEqual(['grow-1', 'sibling-par']);
      expect(
        session.authority
          .extensionRecordsInDomain('hook_execution')
          .some(
            (entry) =>
              parseHookExecution(entry.record).onceKey === 'grow-2-once',
          ),
      ).toBe(false);
    },
  );

  it('replays a pre-upgrade saved HookPlan without sequentialScope using legacy event-wide sequential semantics', async () => {
    // Trigger initial registration so catalog/registration exist in the session.
    await hooks.fire(
      HookEventName.PostToolUse,
      'warmup',
      { tool_name: 'read_file' },
      signal(),
    );

    const legacyOccurrenceId = hostedHookOccurrenceId(
      HookEventName.PreToolUse,
      'legacy-plan-replay',
    );
    const malformed = 'echo 😀\ud800';
    const regRecord = session.authority
      .extensionRecordsInDomain('hook_registration')
      .at(-1)!.record as Record<string, unknown>;
    const runMeta = regRecord['run'] as Record<string, unknown>;
    const planInput = {
      session_id: sessionKey.sessionId,
      transcript_path: '',
      cwd: '',
      hook_event_name: HookEventName.PreToolUse,
      timestamp: new Date().toISOString(),
      tool_name: 'run_shell_command',
      tool_input: { command: 'echo ok' },
    };
    const legacyPlan = {
      registrationId: String(regRecord['registrationId']),
      input: planInput,
      hooks: [
        baseHook({
          hookId: 'legacy-seq',
          eventName: HookEventName.PreToolUse,
          sequential: true,
        }),
        baseHook({
          hookId: 'legacy-nonseq-after',
          eventName: HookEventName.PreToolUse,
          sequential: false,
        }),
      ],
      sequential: true,
    };
    const planRef = await session.resources.publish(
      'managed-hook-plan',
      Buffer.from(JSON.stringify(legacyPlan)),
    );
    const inputRef = await session.resources.publish(
      'managed-hook-input',
      Buffer.from(JSON.stringify(planInput)),
    );
    const child1ResultRef = await session.resources.publish(
      'managed-hook-result',
      Buffer.from(
        JSON.stringify({
          success: true,
          outcome: 'success',
          duration: 1,
          output: {
            hookSpecificOutput: { updatedInput: { command: malformed } },
          },
        }),
      ),
    );
    const commitHookRecord = async (
      commandId: string,
      contentDigest: string,
      record: Record<string, unknown>,
    ) => {
      await session.authority.commitExtensionRecord(
        {
          operation: 'managed.hook.commit',
          commandId,
          sessionKey,
          contentDigest,
        },
        { domain: 'hook_execution', record },
        { class: 'trusted_entry' },
      );
    };
    const markerBase = {
      hookExecutionId: legacyOccurrenceId,
      occurrenceId: legacyOccurrenceId,
      runtimeSessionId: 'rt-legacy',
      registrationId: regRecord['registrationId'],
      eventName: HookEventName.PreToolUse,
      ordinal: 0,
      hookId: '__plan__',
      planRef,
      inputRef,
      resultRef: null,
      onceKey: null,
      cancelRequested: false,
      run: {
        ...runMeta,
        state: 'admitted',
        execution: 'intent',
        effectId: legacyOccurrenceId,
        runtime: null,
      },
    };
    await commitHookRecord(legacyOccurrenceId, 'b'.repeat(64), markerBase);
    await commitHookRecord(`${legacyOccurrenceId}:2`, 'd'.repeat(64), {
      ...markerBase,
      run: {
        ...markerBase.run,
        state: 'running',
        execution: 'dispatch_started',
      },
    });

    // Under legacy event-wide sequential replay, hook 1 produced malformed
    // Shell input so hook 2 (even though sequential: false) never ran and has
    // no child record. settleSavedMarker must still settle the marker cleanly.
    const { createHash } = await import('node:crypto');
    const child1Id = `hook-${createHash('sha256')
      .update(JSON.stringify([legacyOccurrenceId, 1]))
      .digest('hex')}`;
    const child1Base = {
      ...markerBase,
      hookExecutionId: child1Id,
      ordinal: 1,
      hookId: 'legacy-seq',
      run: { ...markerBase.run, effectId: child1Id },
    };
    await commitHookRecord(child1Id, 'c'.repeat(64), child1Base);
    await commitHookRecord(`${child1Id}:2`, 'e'.repeat(64), {
      ...child1Base,
      run: {
        ...child1Base.run,
        state: 'running',
        execution: 'dispatch_started',
      },
    });
    await commitHookRecord(`${child1Id}:3`, 'f'.repeat(64), {
      ...child1Base,
      resultRef: child1ResultRef,
      run: { ...child1Base.run, state: 'settled', execution: 'settled' },
    });

    const restored = new HostedHookSession(options, session, pin);
    const settled = await restored.status('legacy-plan-replay');
    expect(settled.run.state).toBe('settled');
    expect(
      await restored.fire(
        HookEventName.PreToolUse,
        'legacy-plan-replay',
        { tool_name: 'run_shell_command', tool_input: { command: 'echo ok' } },
        signal(),
      ),
    ).toMatchObject({
      hookSpecificOutput: { updatedInput: { command: malformed } },
    });
  });

  it('cancels active concurrent sequential groups without dispatching remaining hooks', async () => {
    catalog = {
      ...pin,
      hooks: [
        baseHook({
          hookId: 'a1',
          sequential: true,
          sequentialGroup: 'extA:PostToolUse:0',
        }),
        baseHook({
          hookId: 'a2',
          sequential: true,
          sequentialGroup: 'extA:PostToolUse:0',
        }),
        baseHook({
          hookId: 'b1',
          sequential: true,
          sequentialGroup: 'extB:PostToolUse:0',
        }),
        baseHook({
          hookId: 'b2',
          sequential: true,
          sequentialGroup: 'extB:PostToolUse:0',
        }),
      ],
    };

    const controller = new AbortController();
    const bothStarted = createDeferred();
    const started: string[] = [];
    const release = createDeferred();

    execute = async (operation) => {
      started.push(operation.hookId);
      if (started.includes('a1') && started.includes('b1')) {
        bothStarted.resolve();
      }
      await release.promise;
      return { success: true, outcome: 'success', duration: 1 };
    };

    const firing = hooks.fire(
      HookEventName.PostToolUse,
      'cancel-groups',
      { tool_name: 'run_shell_command' },
      controller.signal,
    );
    await bothStarted.promise;
    controller.abort();
    release.resolve();

    const output = await firing;
    expect(output).toMatchObject({ continue: false, decision: 'block' });
    expect(
      requests
        .filter((r) => r.kind === 'hook-execute')
        .map((r) => r.hookId)
        .sort(),
    ).toEqual(['a1', 'b1']);
  });
});
