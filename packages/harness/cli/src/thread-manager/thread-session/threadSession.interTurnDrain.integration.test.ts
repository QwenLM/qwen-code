/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  createQueryEventBus,
  ModelTransportManager,
  ResourceService,
  type InterTurnDrainScope,
} from '@qwen-code/core';
import { SettingsService } from '@qwen-code/resource';
import { setTestSessionPermission } from '../../../../core/src/test-utils/config.js';
import { createProviderHttpFixture } from '../../../../core/src/test-utils/provider-http-fixture.js';
import { PermissionManager } from '../../../../core/src/permissions/manager/permission-manager.js';
import { ReadFileTool } from '../../../../core/src/tools/read-file.js';
import { ToolRegistry } from '../../../../core/src/tools/tool-registry.js';
import { createTestPermissionManager } from '../../test-utils/permissionManager.js';
import { ThreadSession, type ThreadSessionParams } from './threadSession.js';
import type { ThreadEvent } from './contract/hostContext.js';

vi.mock('../../startup/startupModePolicy.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  waitForNonInteractiveRequestReady: vi.fn().mockResolvedValue(undefined),
}));

const PULLED = 'PULLED_FROM_THE_HOST_QUEUE';

function message(uuid: string, text: string) {
  return {
    type: 'user' as const,
    uuid,
    message: {
      role: 'user' as const,
      content: [{ type: 'text' as const, text }],
    },
    parent_tool_use_id: null,
  };
}

// Only startup and the remote model are fixtures. The runner is assembled by
// the session itself, so this also covers the host -> Config wiring.
it('puts a message submitted by the host hook into the running turn', async () => {
  const fixture = await createProviderHttpFixture((index) =>
    index === 0
      ? {
          role: 'assistant',
          tool_calls: ['a.txt', 'b.txt'].map((name, toolIndex) => ({
            index: toolIndex,
            id: `read-${name}`,
            type: 'function',
            function: {
              name: 'Read',
              arguments: JSON.stringify({ file_path: join(fixture.dir, name) }),
            },
          })),
        }
      : { role: 'assistant', content: 'DONE' },
  );
  const { config, dir } = fixture;
  const runtime = createQueryEventBus();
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
  const events: ThreadEvent[] = [];
  const scopes: InterTurnDrainScope[] = [];
  const options: ThreadSessionParams = {
    sessionId: config.getSessionId(),
    cwd: dir,
    cliArgs: {} as ThreadSessionParams['cliArgs'],
    host: {
      events: { emit: (event) => events.push(event) },
      requests: {
        beforeInterTurnDrain: async (scope: InterTurnDrainScope) => {
          scopes.push(scope);
          await session.submitMessage({} as never, message('pulled', PULLED));
        },
      } as ThreadSessionParams['host']['requests'],
    },
    permissionManager: createTestPermissionManager(),
    resourceService: new ResourceService(),
    settingsService: new SettingsService(),
    modelTransportManager: new ModelTransportManager([]),
    queryEventRuntime: runtime,
  };
  const session = new ThreadSession(options);
  const internals = session as unknown as {
    config: typeof config;
    settings: unknown;
    commands: { attach(): void; clear(): void; dispose(): void };
    hooks: { ensureStart(): Promise<void> };
    emitInitMessage(): Promise<void>;
  };
  internals.config = config;
  internals.settings = {};
  vi.spyOn(internals.hooks, 'ensureStart').mockResolvedValue(undefined);
  vi.spyOn(internals, 'emitInitMessage').mockResolvedValue(undefined);
  internals.commands.attach();
  try {
    await writeFile(join(dir, 'a.txt'), 'A_CONTENT');
    await writeFile(join(dir, 'b.txt'), 'B_CONTENT');
    await session.submitMessage({} as never, message('first', 'Read both.'));
    const states = (uuid: string) =>
      events.flatMap((event) =>
        event.kind === 'commandLifecycle' && event.commandUuid === uuid
          ? [event.state]
          : [],
      );
    await vi.waitFor(() => expect(states('first')).toContain('completed'), {
      timeout: 5000,
    });

    expect(scopes).toMatchObject([
      { sessionId: config.getSessionId(), isSubagent: false },
    ]);
    const requests = fixture.requests.map((request) =>
      JSON.stringify(request.messages),
    );
    expect(requests).toHaveLength(2);
    expect(requests[0]).not.toContain(PULLED);
    expect(requests[1]).toContain('A_CONTENT');
    expect(requests[1]).toContain('B_CONTENT');
    expect(requests[1].split(PULLED)).toHaveLength(2);
    // Consumed by this turn instead of starting one of its own.
    expect(session.queuedCommandUuids()).toEqual([]);
    expect(session.isTurnRunning()).toBe(false);
    expect(
      events.filter(
        (event) =>
          event.kind === 'threadMessage' && event.message.type === 'result',
      ),
    ).toHaveLength(1);

    // A closed session still drains continuations, but must not pull again.
    const hook = config.beforeInterTurnDrain!;
    await session.closeChannel();
    await hook({ ...scopes[0], signal: new AbortController().signal });
    expect(scopes).toHaveLength(1);
  } finally {
    session.interruptTurn();
    internals.commands.clear();
    internals.commands.dispose();
    await session.close().catch(() => {});
    runtime.dispose();
    await permissionManager.dispose();
    await options.settingsService.dispose();
    await options.resourceService.dispose();
    await fixture.dispose();
  }
}, 15000);
