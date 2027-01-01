/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  HookEventName,
  HookSystem,
  HookType,
  NoopHookCoordinator,
  SessionStateStore,
  type AssistantMessage,
  type Message,
  type SDKMessage,
} from '@qwen-code/core';
import { ToolRegistry } from '../../../../../core/src/tools/tool-registry.js';
import { ReadFileTool } from '../../../../../core/src/tools/read-file.js';
import { PermissionManager } from '../../../../../core/src/permissions/manager/permission-manager.js';
import { createProviderHttpFixture } from '../../../../../core/src/test-utils/provider-http-fixture.js';
import { setTestSessionPermission } from '../../../../../core/src/test-utils/config.js';
import { createTestTranscriptWriter } from '../../../../../core/src/services/transcript/testing/fixtures.js';
import { SessionQueryRunner } from './sessionQueryRunner.js';

it.each([false, true])(
  'uses the same assistant UUIDs in SDK output and transcript (partials=%s)',
  async (includePartialMessages) => {
    const fixture = await createProviderHttpFixture(() => ({
      role: 'assistant',
      reasoning_content: 'Checking the message identity.',
      content: 'The identity is stable.',
    }));
    const { config, dir } = fixture;
    const registry = new ToolRegistry(config);
    vi.spyOn(config, 'toolRegistry', 'get').mockReturnValue(registry);
    const filePath = join(dir, 'transcript.jsonl');
    const { writer } = await createTestTranscriptWriter({
      filePath,
      sessionId: config.getSessionId(),
      cwd: dir,
      entrypoint: 'cli',
    });
    const runner = new SessionQueryRunner({
      sessionId: config.getSessionId(),
      promptSurface: 'sdk',
      config,
      defaultModel: 'fixture/model-a',
      customSystemPrompt: 'Think and answer.',
      includePartialMessages,
      transcriptWriter: writer,
      hookCoordinator: new NoopHookCoordinator(),
      toolRegistryFactory: { create: () => config.getToolRegistry() },
      sessionStateStoreFactory: (sessionId) =>
        new SessionStateStore({
          projectRoot: dir,
          sessionId,
          configHomeDir: join(dir, 'config'),
          persist: false,
          keyProvider: { getMasterKey: async () => Buffer.alloc(32, 7) },
        }),
    });
    try {
      const frames: SDKMessage[] = [];
      for await (const frame of runner.submitMessage('Hi', {
        promptSuggestions: false,
      })) {
        frames.push(frame);
      }
      expect(frames.at(-1)).toMatchObject({
        type: 'result',
        subtype: 'success',
      });
      await writer.flush();
      const entries = (await readFile(filePath, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const history = entries.filter(
        (entry): entry is AssistantMessage => entry.type === 'assistant',
      );
      const assistants = frames.filter((frame) => frame.type === 'assistant');
      expect(assistants.map((frame) => frame.message.content[0].type)).toEqual([
        'thinking',
        'text',
      ]);
      expect(history).toHaveLength(2);
      expect(assistants.map((frame) => frame.uuid)).toEqual(
        history.map((entry) => entry.uuid),
      );
      expect(new Set(assistants.map((frame) => frame.uuid)).size).toBe(2);
      expect(assistants.map((frame) => frame.message.id)).toEqual(
        history.map((entry) => entry.message.id),
      );
    } finally {
      runner.dispose();
      await writer.close();
      await fixture.dispose();
    }
  },
);

it('E03: keeps one-off B/high through a real Read continuation and restores A on the next submission', async () => {
  const fixture = await createProviderHttpFixture((index) =>
    index === 0
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'read-probe',
              type: 'function',
              function: {
                name: 'Read',
                arguments: JSON.stringify({
                  file_path: join(fixture.dir, 'probe.txt'),
                }),
              },
            },
          ],
        }
      : { role: 'assistant', content: 'PROVIDER_HTTP_OK' },
  );
  const { config, manager, dir, requests } = fixture;
  const permissionManager = new PermissionManager();
  permissionManager.initialize();
  setTestSessionPermission(
    config,
    permissionManager.createSessionPermissionManager({
      getSessionId: () => config.getSessionId(),
      getWorkingDir: () => dir,
      flagSettings: {
        initialMode: 'default',
        rules: { allow: {}, deny: {}, ask: {} },
        additionalDirectories: [],
      },
    }),
  );
  const registry = new ToolRegistry(config);
  registry.registerTool(new ReadFileTool(config));
  // Read's permission probe reads config.toolRegistry; getToolRegistry uses the same getter.
  vi.spyOn(config, 'toolRegistry', 'get').mockReturnValue(registry);
  const runner = new SessionQueryRunner({
    sessionId: config.getSessionId(),
    promptSurface: 'sdk',
    config,
    defaultModel: 'fixture/model-a',
    customSystemPrompt: 'Read the file, then return the marker.',
    maxTurns: 3,
    hookCoordinator: new NoopHookCoordinator(),
    toolRegistryFactory: {
      create: () => config.getToolRegistry(),
    },
    sessionStateStoreFactory: (sessionId) =>
      new SessionStateStore({
        projectRoot: dir,
        sessionId,
        configHomeDir: join(dir, 'config'),
        persist: false,
        keyProvider: { getMasterKey: async () => Buffer.alloc(32, 7) },
      }),
  });
  try {
    await writeFile(join(dir, 'probe.txt'), 'E03_REAL_FILE_CONTENT');
    for (const options of [
      { model: 'fixture/model-b', reasoningEffort: 'high' as const },
      {},
    ]) {
      const frames: SDKMessage[] = [];
      for await (const frame of runner.submitMessage(
        'Read the file then reply.',
        { ...options, promptSuggestions: false },
      ))
        frames.push(frame);
      expect(frames.filter((frame) => frame.type === 'result')).toHaveLength(1);
      expect(frames.at(-1)).toMatchObject({
        type: 'result',
        subtype: 'success',
      });
      expect(JSON.stringify(frames)).toContain('PROVIDER_HTTP_OK');
      expect(manager.getMainModelKey()).toBe('fixture/model-a');
    }
    expect(requests.map((r) => [r.model, r.reasoning_effort])).toEqual([
      ['model-b', 'high'],
      ['model-b', 'high'],
      ['model-a', undefined],
    ]);
    expect(
      JSON.stringify(requests[1].messages.filter((m) => m.role === 'tool')),
    ).toContain('E03_REAL_FILE_CONTENT');
  } finally {
    runner.dispose();
    await fixture.dispose();
  }
}, 30000);

it('persists async hook responses as AsyncHookResponseAttachment in transcript and retains them on resume', async () => {
  const fixture = await createProviderHttpFixture(() => ({
    role: 'assistant',
    content: 'PROVIDER_HTTP_OK',
  }));
  const { config, dir, requests } = fixture;
  const registry = new ToolRegistry(config);
  vi.spyOn(config, 'toolRegistry', 'get').mockReturnValue(registry);

  const hookDoneFile = join(dir, 'hook-done');
  const hookSystem = new HookSystem(config);
  await hookSystem.initialize();
  hookSystem.registerHook(
    {
      type: HookType.Command,
      command: process.execPath,
      args: [
        '-e',
        `require('node:fs').writeFileSync(process.argv[1],'done');console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PostModelSwitch',additionalContext:'ASYNC_HOOK_PERSISTED_MARKER'}}))`,
        hookDoneFile,
      ],
      timeout: 5,
    },
    HookEventName.PostModelSwitch,
  );
  hookSystem.getRegistry().getHooksForEvent(HookEventName.PostModelSwitch)[0].async =
    true;
  vi.spyOn(config, 'getHookSystem').mockReturnValue(hookSystem);

  const filePath = join(dir, 'transcript.jsonl');
  const { writer } = await createTestTranscriptWriter({
    filePath,
    sessionId: config.getSessionId(),
    cwd: dir,
    entrypoint: 'cli',
  });
  const makeRunner = () =>
    new SessionQueryRunner({
      sessionId: config.getSessionId(),
      promptSurface: 'sdk',
      config,
      defaultModel: 'fixture/model-a',
      customSystemPrompt: 'Think and answer.',
      transcriptWriter: writer,
      hookCoordinator: new NoopHookCoordinator(),
      toolRegistryFactory: { create: () => config.getToolRegistry() },
      sessionStateStoreFactory: (sessionId) =>
        new SessionStateStore({
          projectRoot: dir,
          sessionId,
          configHomeDir: join(dir, 'config'),
          persist: false,
          keyProvider: { getMasterKey: async () => Buffer.alloc(32, 7) },
        }),
    });

  const runner1 = makeRunner();
  try {
    await hookSystem.firePostModelSwitchEvent({
      from_model: 'fixture/model-a',
      to_model: 'fixture/model-b',
    });
    await vi.waitFor(async () => {
      expect(await readFile(hookDoneFile, 'utf8')).toBe('done');
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    for await (const _frame of runner1.submitMessage('Turn 1', {
      promptSuggestions: false,
    })) {
      // consume stream
    }
    await writer.flush();

    expect(JSON.stringify(requests[0].messages)).toContain(
      'ASYNC_HOOK_PERSISTED_MARKER',
    );

    const entries = (await readFile(filePath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Message);
    const persistedAttachment = entries.find(
      (entry) =>
        entry.type === 'attachment' &&
        entry.attachment.type === 'async_hook_response',
    );
    expect(persistedAttachment).toBeDefined();
    expect(JSON.stringify(persistedAttachment)).toContain(
      'ASYNC_HOOK_PERSISTED_MARKER',
    );

    const runner2 = makeRunner();
    try {
      await runner2.resume(entries, config.getSessionId());
      for await (const _frame of runner2.submitMessage('Turn 2', {
        promptSuggestions: false,
      })) {
        // consume stream
      }
      expect(JSON.stringify(requests[1].messages)).toContain(
        'ASYNC_HOOK_PERSISTED_MARKER',
      );
    } finally {
      runner2.dispose();
    }
  } finally {
    runner1.dispose();
    await fixture.dispose();
  }
}, 30000);
