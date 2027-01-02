/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect } from 'vitest';
import {
  ACP_PREFLIGHT_KINDS,
  DEFAULT_CONTEXT_MESSAGES_LIMIT,
  MAX_CONTEXT_MESSAGES_LIMIT,
} from '../../src/child/families/context-status.js';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '../../src/child/methods.js';
import { conformance } from '../conformance.js';
import { reply } from '../fake-model.js';

const INVALID_PARAMS = { code: -32602 };
const TEXT = expect.stringMatching(/./);
const NUMBER = expect.any(Number);

conformance.daemonToChildRequest(
  SERVE_STATUS_EXT_METHODS.sessionContext,
  async ({ daemon, project }) => {
    const sessionId = await daemon.newSession();
    const context = (id?: string) =>
      daemon.request(SERVE_STATUS_EXT_METHODS.sessionContext, {
        sessionId: id,
      });

    expect(await context(sessionId)).toMatchObject({
      v: 1,
      sessionId,
      workspaceCwd: project,
      recovery: { kind: 'clean', canContinue: false },
      state: {
        models: { currentModelId: TEXT },
        modes: { currentModeId: TEXT },
      },
    });
    await daemon.setMode(sessionId, 'auto');
    expect(await context(sessionId)).toMatchObject({
      state: { modes: { currentModeId: 'auto' } },
    });
    await expect(context()).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  SERVE_STATUS_EXT_METHODS.sessionContextUsage,
  async ({ daemon, project }) => {
    const sessionId = await daemon.newSession();
    const usage = (detail: boolean, id?: string) =>
      daemon.request(SERVE_STATUS_EXT_METHODS.sessionContextUsage, {
        sessionId: id,
        detail,
      });

    expect(await usage(false, sessionId)).toMatchObject({
      v: 1,
      sessionId,
      workspaceCwd: project,
      usage: {
        modelName: TEXT,
        totalTokens: NUMBER,
        contextWindowSize: NUMBER,
        breakdown: {
          systemPrompt: NUMBER,
          builtinTools: NUMBER,
          mcpTools: NUMBER,
          memoryFiles: NUMBER,
          skills: NUMBER,
          messages: NUMBER,
          freeSpace: NUMBER,
          autocompactBuffer: NUMBER,
        },
        showDetails: false,
      },
      formattedText: TEXT,
    });
    expect(await usage(true, sessionId)).toMatchObject({
      usage: {
        builtinTools: expect.arrayContaining([{ name: TEXT, tokens: NUMBER }]),
        showDetails: true,
      },
    });
    await expect(usage(false)).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  SERVE_STATUS_EXT_METHODS.sessionContextUsageItem,
  async ({ daemon, project }) => {
    const sessionId = await daemon.newSession();
    const read = (params: Record<string, unknown>) =>
      daemon.request(SERVE_STATUS_EXT_METHODS.sessionContextUsageItem, {
        sessionId,
        ...params,
      });

    expect(await read({ category: 'systemPrompt' })).toMatchObject({
      v: 1,
      sessionId,
      workspaceCwd: project,
      item: {
        category: 'systemPrompt',
        itemKey: 'base',
        title: TEXT,
        format: 'markdown',
        content: TEXT,
        estimatedTokens: NUMBER,
        byteLength: NUMBER,
        totalBytes: NUMBER,
        truncated: false,
      },
    });
    await expect(read({ category: 'messages' })).rejects.toMatchObject(
      INVALID_PARAMS,
    );
    await expect(
      read({ category: 'builtinTools', itemKey: 'missing-tool' }),
    ).rejects.toMatchObject({
      data: { errorKind: 'context_usage_item_not_found' },
    });
    await expect(
      daemon.request(SERVE_STATUS_EXT_METHODS.sessionContextUsageItem, {
        category: 'systemPrompt',
      }),
    ).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  SERVE_STATUS_EXT_METHODS.sessionContextUsageMessages,
  async ({ daemon, project }) => {
    const sessionId = await daemon.newSession();
    const read = (params: Record<string, unknown>) =>
      daemon.request(SERVE_STATUS_EXT_METHODS.sessionContextUsageMessages, {
        sessionId,
        ...params,
      });

    expect(await read({})).toMatchObject({
      v: 1,
      sessionId,
      workspaceCwd: project,
      snapshotRevision: TEXT,
      totalEntries: NUMBER,
      filteredEntries: NUMBER,
      offset: 0,
      limit: DEFAULT_CONTEXT_MESSAGES_LIMIT,
      hasMore: false,
      totalEstimatedTokens: NUMBER,
      compressedPrefixCount: NUMBER,
      entries: expect.any(Array),
    });
    expect(
      await read({
        limit: MAX_CONTEXT_MESSAGES_LIMIT + 1,
        sort: 'tokens_desc',
        filter: 'tool',
      }),
    ).toMatchObject({ limit: MAX_CONTEXT_MESSAGES_LIMIT, offset: 0 });
    await expect(read({ limit: '10' })).rejects.toMatchObject(INVALID_PARAMS);
    await expect(read({ sort: 'bad' })).rejects.toMatchObject(INVALID_PARAMS);
    await expect(read({ filter: 'bad' })).rejects.toMatchObject(INVALID_PARAMS);
    await expect(
      daemon.request(SERVE_STATUS_EXT_METHODS.sessionContextUsageMessages, {}),
    ).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  SERVE_STATUS_EXT_METHODS.sessionSupportedCommands,
  async ({ daemon }) => {
    const sessionId = await daemon.newSession();

    expect(
      await daemon.request(SERVE_STATUS_EXT_METHODS.sessionSupportedCommands, {
        sessionId,
      }),
    ).toMatchObject({
      v: 1,
      sessionId,
      availableCommands: expect.arrayContaining([
        expect.objectContaining({ name: TEXT, description: TEXT }),
      ]),
      availableSkills: expect.any(Array),
    });
    await expect(
      daemon.request(SERVE_STATUS_EXT_METHODS.sessionSupportedCommands, {}),
    ).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  SERVE_STATUS_EXT_METHODS.sessionLspStatus,
  async ({ daemon, project }) => {
    const sessionId = await daemon.newSession();

    // Neither the project nor the settings have a language server.
    expect(
      await daemon.request(SERVE_STATUS_EXT_METHODS.sessionLspStatus, {
        sessionId,
      }),
    ).toMatchObject({
      v: 1,
      sessionId,
      workspaceCwd: project,
      enabled: expect.any(Boolean),
      configuredServers: 0,
      readyServers: 0,
      failedServers: 0,
      inProgressServers: 0,
      notStartedServers: 0,
      servers: [],
    });
    await expect(
      daemon.request(SERVE_STATUS_EXT_METHODS.sessionLspStatus, {}),
    ).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  SERVE_STATUS_EXT_METHODS.sessionStats,
  async ({ daemon, model, project, act }) => {
    const file = path.join(project, 'stats.txt');
    await writeFile(file, 'content');
    const sessionId = await daemon.newSession();
    const marker = model.script(act('readFile', { path: file }), reply('PONG'));
    await daemon.prompt(sessionId, `PING ${marker}`);

    const stats = await daemon.request(SERVE_STATUS_EXT_METHODS.sessionStats, {
      sessionId,
    });
    expect(stats).toMatchObject({
      v: 1,
      sessionId,
      workspaceCwd: project,
      sessionStartTimeMs: NUMBER,
      durationMs: NUMBER,
      promptCount: 1,
      sources: expect.any(Array),
      tools: { totalCalls: 1, totalSuccess: 1, totalFail: 0 },
      files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
      skills: { totalCalls: 0 },
    });
    const { models, tools } = stats as {
      models: Record<string, object>;
      tools: { byName: Record<string, object> };
    };
    expect(Object.values(models)).toContainEqual(
      expect.objectContaining({
        api: {
          totalRequests: NUMBER,
          totalErrors: NUMBER,
          totalLatencyMs: NUMBER,
        },
        tokens: {
          prompt: NUMBER,
          candidates: NUMBER,
          total: NUMBER,
          cached: NUMBER,
          thoughts: NUMBER,
        },
      }),
    );
    expect(Object.values(tools.byName)).toEqual([
      expect.objectContaining({ count: 1, success: 1, fail: 0 }),
    ]);
    await expect(
      daemon.request(SERVE_STATUS_EXT_METHODS.sessionStats, {}),
    ).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionShellHistory,
  async ({ daemon, model }) => {
    const { sessionShellHistory } = SERVE_CONTROL_EXT_METHODS;
    const sessionId = await daemon.newSession();
    const command = `echo ${randomUUID()}`;
    const output = randomUUID();

    expect(
      await daemon.request(sessionShellHistory, {
        sessionId,
        command,
        output,
        exitCode: 0,
      }),
    ).toEqual({ sessionId, injected: true });

    const marker = model.script(reply('PONG'));
    await daemon.prompt(sessionId, `PING ${marker}`);
    const [request] = model.requests(marker);
    expect(JSON.stringify(request?.messages)).toContain(command);
    expect(JSON.stringify(request?.messages)).toContain(output);
    await expect(
      daemon.request(sessionShellHistory, { sessionId, output, exitCode: 0 }),
    ).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  SERVE_STATUS_EXT_METHODS.workspaceTools,
  async ({ daemon, project, child }) => {
    // A child may need a session to know its tools.
    await daemon.newSession();

    const status = await daemon.request(
      SERVE_STATUS_EXT_METHODS.workspaceTools,
      { cwd: project },
    );
    expect(status).toMatchObject({
      v: 1,
      workspaceCwd: project,
      initialized: true,
      acpChannelLive: true,
    });
    expect(status['tools']).toContainEqual(
      expect.objectContaining({
        name: child.toolCalls.readFile?.({ path: '' }).name ?? TEXT,
        enabled: true,
      }),
    );
  },
);

conformance.daemonToChildRequest(
  SERVE_STATUS_EXT_METHODS.workspacePreflight,
  async ({ daemon, project }) => {
    const { cells } = (await daemon.request(
      SERVE_STATUS_EXT_METHODS.workspacePreflight,
      { cwd: project },
    )) as { cells: Array<{ kind: string }> };

    expect(cells.map(({ kind }) => kind).sort()).toEqual(
      [...ACP_PREFLIGHT_KINDS].sort(),
    );
    for (const cell of cells) {
      expect(cell).toMatchObject({
        locality: 'acp',
        status: expect.stringMatching(
          /^(ok|warning|error|disabled|not_started|unknown)$/,
        ),
      });
    }
  },
);
