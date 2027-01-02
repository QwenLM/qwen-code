/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  Config,
  createQueryEventBus,
  ModelTransportManager,
  NoopHookCoordinator,
  ResourceService,
  SessionStateStore,
} from '@qwen-code/core';
import { SettingsService } from '@qwen-code/resource';
import {
  createEmptyLoadedSettings,
  setTestSessionPermission,
} from '../../../../core/src/test-utils/config.js';
import { createProviderHttpFixture } from '../../../../core/src/test-utils/provider-http-fixture.js';
import { PermissionManager } from '../../../../core/src/permissions/manager/permission-manager.js';
import { ReadFileTool } from '../../../../core/src/tools/read-file.js';
import { ToolRegistry } from '../../../../core/src/tools/tool-registry.js';
import { createTestPermissionManager } from '../../test-utils/permissionManager.js';
import { ThreadSession, type ThreadSessionParams } from './threadSession.js';
import { SessionQueryRunner } from './query/sessionQueryRunner.js';
import type { ThreadEvent } from './contract/hostContext.js';
import type { SessionCommandManager } from './command/sessionCommandManager.js';

vi.mock('../../startup/startupModePolicy.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  waitForNonInteractiveRequestReady: vi.fn().mockResolvedValue(undefined),
}));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// Only startup/authentication and the remote model are fixtures. Retirement,
// command dispatch, query bus, provider conversion, Read and cancellation are real.
it.each(['complete', 'interrupt'] as const)(
  'old retirement preserves a reopened session that must %s and drain its queue',
  async (ending) => {
    const fixture = await createProviderHttpFixture((index) =>
      index === 0
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'owned-read',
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
        : { role: 'assistant', content: 'OWNED_QUERY_DONE' },
    );
    const { config, manager, dir } = fixture;
    const runtime = createQueryEventBus();
    config.queryEventRuntime = runtime;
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
    vi.spyOn(config, 'toolRegistry', 'get').mockReturnValue(registry);
    const runner = new SessionQueryRunner({
      sessionId: config.getSessionId(),
      promptSurface: 'sdk',
      config,
      queryEventRuntime: runtime,
      defaultModel: 'fixture/model-a',
      customSystemPrompt: 'Read the fixture and answer.',
      hookCoordinator: new NoopHookCoordinator(),
      toolRegistryFactory: { create: () => registry },
      sessionStateStoreFactory: (sessionId) =>
        new SessionStateStore({
          projectRoot: dir,
          sessionId,
          configHomeDir: join(dir, 'config'),
          persist: false,
          keyProvider: { getMasterKey: async () => Buffer.alloc(32, 7) },
        }),
    });
    const events: ThreadEvent[] = [];
    const options = (): ThreadSessionParams => ({
      sessionId: config.getSessionId(),
      cwd: dir,
      cliArgs: {} as ThreadSessionParams['cliArgs'],
      host: {
        events: { emit: (event) => events.push(event) },
        requests: {} as ThreadSessionParams['host']['requests'],
      },
      permissionManager: createTestPermissionManager(),
      resourceService: new ResourceService(),
      settingsService: new SettingsService(),
      modelTransportManager: new ModelTransportManager([]),
      queryEventRuntime: runtime,
    });
    const oldOptions = options();
    const newOptions = options();
    const oldConfig = new Config({
      loadedSettings: createEmptyLoadedSettings(),
      settingsService: oldOptions.settingsService,
      sessionId: config.getSessionId(),
      targetDir: dir,
      cwd: dir,
      model: 'fixture/model-a',
      debugMode: false,
      sessionPersistence: false,
    });
    oldConfig.queryEventRuntime = runtime;
    const drainEntered = deferred();
    const finishDrain = deferred();
    oldOptions.host.requests.memory = {
      drain: () => {
        drainEntered.resolve();
        return finishDrain.promise;
      },
    } as ThreadSessionParams['host']['requests']['memory'];
    const oldSession = new ThreadSession(oldOptions);
    const session = new ThreadSession(newOptions);
    const internals = session as unknown as {
      config: Config;
      runner: SessionQueryRunner;
      commands: SessionCommandManager;
      hooks: { ensureStart(): Promise<void> };
      emitInitMessage(): Promise<void>;
    };
    (oldSession as unknown as { config: Config }).config = oldConfig;
    internals.config = config;
    internals.runner = runner;
    vi.spyOn(session, 'getQueryRunner').mockResolvedValue(runner);
    vi.spyOn(internals.hooks, 'ensureStart').mockResolvedValue(undefined);
    vi.spyOn(internals, 'emitInitMessage').mockResolvedValue(undefined);
    internals.commands.attach();

    const requestEntered = deferred();
    const finishRequest = deferred();
    const inference = manager.inference.bind(manager);
    vi.spyOn(manager, 'inference').mockImplementationOnce(async (request) => {
      requestEntered.resolve();
      await finishRequest.promise;
      return inference(request);
    });
    const message = (uuid: string) => ({
      type: 'user' as const,
      uuid,
      client_composed: true,
      priority: 'later' as const,
      message: {
        role: 'user' as const,
        content: [{ type: 'text' as const, text: 'Read the fixture.' }],
      },
      parent_tool_use_id: null,
    });
    const terminalStates = () =>
      events.flatMap((event) =>
        event.kind === 'commandLifecycle' &&
        ['completed', 'cancelled'].includes(event.state)
          ? [[event.commandUuid, event.state]]
          : [],
      );
    const retiring = oldSession.retire();
    try {
      await writeFile(join(dir, 'probe.txt'), 'OWNED_QUERY_TOOL_OK');
      await drainEntered.promise;
      await session.submitMessage({} as never, message('first-input'));
      await requestEntered.promise;
      await session.submitMessage({} as never, message('next-input'));
      expect(session.isTurnRunning()).toBe(true);
      expect(session.queuedCommandUuids()).toEqual(['next-input']);

      finishDrain.resolve();
      await retiring;
      if (ending === 'interrupt') session.interruptTurn();
      finishRequest.resolve();

      await vi.waitFor(
        () =>
          expect(terminalStates()).toEqual([
            ['first-input', ending === 'interrupt' ? 'cancelled' : 'completed'],
            ['next-input', 'completed'],
          ]),
        { timeout: 3000 },
      );
      expect(session.isTurnRunning()).toBe(false);
      expect(session.queuedCommandUuids()).toEqual([]);
      expect(events.filter((event) => event.kind === 'turnFailed')).toEqual([]);
      const results = events.filter(
        (event) =>
          event.kind === 'threadMessage' && event.message.type === 'result',
      );
      expect(results).toHaveLength(2);
      expect(JSON.stringify(fixture.requests)).toContain('OWNED_QUERY_TOOL_OK');
    } finally {
      finishDrain.resolve();
      finishRequest.resolve();
      await retiring;
      // Keep cleanup bounded even when testing the broken baseline, whose query
      // was erased and therefore cannot consume its cancellation event.
      session.interruptTurn();
      internals.commands.clear();
      internals.commands.dispose();
      runner.dispose();
      runtime.dispose();
      await permissionManager.dispose();
      for (const opts of [oldOptions, newOptions]) {
        await opts.settingsService.dispose();
        await opts.resourceService.dispose();
      }
      await fixture.dispose();
    }
  },
  10000,
);
