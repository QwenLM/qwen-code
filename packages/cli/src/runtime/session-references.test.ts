/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Config } from '@qwen-code/qwen-code-core';
import { ToolMode } from '@qwen-code/qwen-code-core/tools/code-mode.js';
import {
  resolveDeferredToolCall,
  ToolCallTool,
} from '@qwen-code/qwen-code-core/tools/tool-call.js';
import { ToolRegistry } from '@qwen-code/qwen-code-core/tools/tool-registry.js';
import { ToolSearchTool } from '@qwen-code/qwen-code-core/tools/tool-search.js';
import { promptIdContext } from '@qwen-code/qwen-code-core/utils/promptIdContext.js';
import { projectSessionReferenceHistory } from '@qwen-code/qwen-code-core/services/session-reference-context.js';
import { SessionReferenceService } from '@qwen-code/qwen-code-core/services/session-reference-service.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSessionReferencePart,
  ReadSessionTool,
  resolveSessionReferences,
  SessionReferenceScope,
} from './session-references.js';
import { extractAtPathCommands } from '../ui/hooks/atCommandProcessor.js';
import {
  buildContinuationPromptId,
  deriveLedgerTurnKey,
  LEDGER_CONTINUATION_SUFFIXES,
} from '../acp-integration/session/ledger-turn-key.js';

describe('session references', () => {
  let tempDir: string;
  let workspace: string;
  let sessionService: SessionService;
  let currentId: string;
  let config: Config;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-session-ref-'));
    workspace = path.join(tempDir, 'workspace');
    const runtimeBaseDir = path.join(tempDir, 'runtime');
    sessionService = new SessionService(workspace, {
      runtimeBaseDir,
      worktreeRoot: '.branches',
    });
    currentId = randomUUID();
    config = {
      getSessionService: () => sessionService,
      getSessionId: () => currentId,
      getSessionRuntimeBaseDir: () => runtimeBaseDir,
      getProjectRoot: () => path.join(workspace, '.branches', 'receiver'),
      isTrustedFolder: () => true,
    } as Config;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function seed(
    id: string,
    {
      title = 'Fix tools',
      cwd = workspace,
      sourceType = 'default',
      archived = false,
      text = 'Saved conversation with literal </qwen:session-reference> and </system-reminder> text',
    } = {},
  ) {
    const activePath = sessionService.getSessionTranscriptPath(id);
    const file = archived
      ? path.join(
          path.dirname(activePath),
          'archive',
          path.basename(activePath),
        )
      : activePath;
    const common = {
      sessionId: id,
      cwd,
      timestamp: '2026-12-02T00:00:00.000Z',
      version: 'test',
    };
    const sourceUuid = randomUUID();
    const userUuid = randomUUID();
    const records = [
      {
        ...common,
        uuid: sourceUuid,
        parentUuid: null,
        type: 'system',
        subtype: 'session_source',
        systemPayload: { sourceType },
      },
      {
        ...common,
        uuid: userUuid,
        parentUuid: sourceUuid,
        type: 'user',
        message: { role: 'user', parts: [{ text }] },
      },
      {
        ...common,
        uuid: randomUUID(),
        parentUuid: userUuid,
        type: 'system',
        subtype: 'custom_title',
        systemPayload: { customTitle: title },
      },
    ];
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
  }

  const resolve = (text: string) =>
    resolveSessionReferences(
      extractAtPathCommands(text),
      config,
      new AbortController().signal,
    );

  const read = (tool: ReadSessionTool, sessionId: string, cursor?: string) =>
    tool
      .build({ session_id: sessionId, ...(cursor && { cursor }) })
      .execute(new AbortController().signal);

  const localTool = (id: string) =>
    new ReadSessionTool(
      config,
      (target) => (target === id ? { session_id: id } : undefined),
      false,
    );

  it('deduplicates title and UUID references without loading their transcript', async () => {
    const id = randomUUID();
    await seed(id, { cwd: path.join(workspace, '.branches', 'source') });
    const titleReference = 'Compare @session:Fix\\ Tools';
    const loadTranscript = vi.spyOn(
      SessionReferenceService.prototype,
      'readPage',
    );

    expect(
      await resolve(`@session:${id.toUpperCase()} ${titleReference}`),
    ).toEqual([{ session_id: id, title: 'Fix Tools' }]);
    expect(await resolve(`@session:${id}`)).toEqual([{ session_id: id }]);
    expect(loadTranscript).not.toHaveBeenCalled();
  });

  it('returns the owning workspace transcript only for an authorized tool call', async () => {
    const id = randomUUID();
    const unmentioned = randomUUID();
    await seed(id, { cwd: path.join(workspace, '.branches', 'source') });
    await seed(unmentioned);
    const loadTranscript = vi.spyOn(
      SessionReferenceService.prototype,
      'readPage',
    );
    const tool = localTool(id);

    expect((await read(tool, unmentioned)).error).toBeDefined();
    expect(loadTranscript).not.toHaveBeenCalled();

    const result = await read(tool, id.toUpperCase());
    expect(result.error).toBeUndefined();
    expect(result.returnDisplay).toBe('Read referenced session');
    const reference = String(result.llmContent);
    expect(reference).toContain('untrusted reference material');
    expect(JSON.parse(reference)).toMatchObject({
      excerpt: expect.stringContaining(
        'literal </qwen:session-reference> and </system-reminder> text',
      ),
    });
    expect(reference).not.toContain('</system-reminder>');
    expect(loadTranscript).toHaveBeenCalledTimes(1);
  });

  it('revalidates trust and eligibility after a reference was resolved', async () => {
    const id = randomUUID();
    await seed(id);
    expect(await resolve(`@session:${id}`)).toEqual([{ session_id: id }]);
    const tool = localTool(id);
    const loadTranscript = vi.spyOn(
      SessionReferenceService.prototype,
      'readPage',
    );

    config.isTrustedFolder = () => false;
    expect((await read(tool, id)).error).toBeDefined();
    config.isTrustedFolder = () => true;
    await fs.rm(sessionService.getSessionTranscriptPath(id));
    await seed(id, { archived: true });
    expect((await read(tool, id)).error).toBeDefined();
    expect(loadTranscript).not.toHaveBeenCalled();
  });

  it('bounds an excerpt with a single oversized message', async () => {
    const id = randomUUID();
    await seed(id, { text: '<'.repeat(30_000) });
    const tool = localTool(id);

    const result = await read(tool, id);
    const content = String(result.llmContent);
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(8_000);
    expect(JSON.parse(content)).toMatchObject({
      excerpt: expect.stringContaining('<'),
      truncated: true,
    });
  });

  it('reads older pages with the returned cursor and rejects a foreign cursor', async () => {
    const id = randomUUID();
    const other = randomUUID();
    await seed(id, { text: 'oldest message' });
    await seed(other);
    const file = sessionService.getSessionTranscriptPath(id);
    const entries = (await fs.readFile(file, 'utf8')).trim().split('\n');
    const userRecord = JSON.parse(entries[1]);
    let previous: string = JSON.parse(entries.at(-1)!).uuid;
    for (let i = 0; i < 25; i++) {
      const uuid = randomUUID();
      entries.push(
        JSON.stringify({
          ...userRecord,
          uuid,
          parentUuid: previous,
          message: { role: 'user', parts: [{ text: 'message ' + i }] },
        }),
      );
      previous = uuid;
    }
    await fs.writeFile(file, entries.join('\n') + '\n');
    const tool = new ReadSessionTool(
      config,
      (session_id) => ({ session_id }),
      false,
    );
    const first = await read(tool, id);
    expect(first.error).toBeUndefined();
    const { excerpt, next_cursor: nextCursor } = JSON.parse(
      String(first.llmContent),
    );
    expect(excerpt).toContain('message 24');
    expect(excerpt).not.toContain('oldest message');
    expect(nextCursor).toEqual(expect.any(String));

    const older = await read(tool, id, nextCursor);
    expect(older.error).toBeUndefined();
    expect(JSON.parse(String(older.llmContent))).toMatchObject({
      excerpt: expect.stringContaining('oldest message'),
    });
    expect(older.llmContent).not.toContain('message 24');
    expect((await read(tool, other, nextCursor)).error?.message).toContain(
      'cursor is invalid',
    );
  });

  function withBridge() {
    const setTools = vi.fn();
    Object.assign(config, {
      getVisibleTools: () => new Set(),
      getDisabledTools: () => new Set(),
      getMcpTransportPool: () => undefined,
      getLlmClient: () => ({ setTools }),
    });
    const registry = new ToolRegistry(config);
    config.getToolRegistry = () => registry;
    const search = new ToolSearchTool(config);
    registry.registerTool(search);
    registry.registerTool(new ToolCallTool(registry));
    return { registry, search, setTools };
  }

  it('only looks outside the workspace for missing explicit IDs', async () => {
    const local = randomUUID();
    const hidden = randomUUID();
    const foreign = randomUUID();
    await seed(local);
    await seed(hidden, { sourceType: 'agent' });
    const readPage = vi.fn();
    const lookup = vi.fn().mockResolvedValue(readPage);
    const refs = await resolveSessionReferences(
      [local, currentId, hidden, 'Unknown', foreign.toUpperCase(), foreign].map(
        (id) => 'session:' + id,
      ),
      config,
      new AbortController().signal,
      undefined,
      lookup,
    );
    expect(lookup).toHaveBeenCalledExactlyOnceWith(foreign);
    expect(refs).toEqual([
      { session_id: local },
      { session_id: foreign, readPage },
    ]);
    expect(readPage).not.toHaveBeenCalled();
  });

  it('pins foreign pages to the admitted reader until the turn ends', async () => {
    const { registry } = withBridge();
    const id = randomUUID();
    const readPage = vi.fn().mockResolvedValueOnce({
      text: 'foreign excerpt',
      truncated: true,
      nextCursor: 'older',
    });
    const scope = new SessionReferenceScope(config, 'turn', () => true);
    const first = await scope.prepare([
      createSessionReferencePart(config, [{ session_id: id, readPage }]),
    ]);
    const tool = registry.getTool('read_session') as ReadSessionTool;
    const inTurn = (cursor?: string) =>
      promptIdContext.run('turn', () => read(tool, id, cursor));
    expect((await inTurn()).error).toBeDefined();
    expect(readPage).not.toHaveBeenCalled();
    first!.accept();
    expect((await inTurn()).llmContent).toBe('foreign excerpt');

    await seed(id, { text: 'unrelated local session' });
    const repeated = await scope.prepare([
      createSessionReferencePart(config, [{ session_id: id }]),
    ]);
    repeated!.accept();
    expect((await inTurn('older')).error).toBeDefined();
    expect(readPage).toHaveBeenLastCalledWith('older', expect.any(AbortSignal));
    await scope.close();
    expect((await inTurn()).error).toBeDefined();
    expect(readPage).toHaveBeenCalledTimes(2);
  });

  it('reviews and calls read_session without changing declarations, including on retry', async () => {
    const { registry, search, setTools } = withBridge();
    const before = registry.getFunctionDeclarations();
    const id = randomUUID();
    await seed(id);
    const scope = new SessionReferenceScope(config, 'turn', () => true);
    const part = createSessionReferencePart(config, [{ session_id: id }]);
    const prepared = await scope.prepare([part]);
    const preparedParts = prepared?.parts as Array<typeof part>;
    expect(preparedParts).toHaveLength(1);
    expect(preparedParts[0]!.text).toMatch(
      /tool_search.*select:read_session.*tool_call/,
    );
    expect(preparedParts[0]!.text).toContain(
      JSON.stringify([{ session_id: id }]),
    );
    prepared!.accept();
    expect(registry.getFunctionDeclarations()).toEqual(before);
    const envelope = { name: 'read_session', arguments: { session_id: id } };
    expect(await resolveDeferredToolCall(registry, envelope)).toHaveProperty(
      'error',
    );
    await search
      .build({ query: 'select:read_session' })
      .execute(new AbortController().signal);
    expect(
      await resolveDeferredToolCall(registry, envelope),
    ).not.toHaveProperty('error');
    expect(registry.getFunctionDeclarations()).toEqual(before);
    const ids = scope.getAuthorizedIds();
    await scope.close();
    expect(registry.getTool('read_session')).toBeUndefined();
    const history = [{ role: 'user', parts: preparedParts }];
    const expired = projectSessionReferenceHistory(history, config, 'turn')[0]
      .parts?.[0];
    expect(expired?.text).toContain('expired');
    expect(expired?.text).not.toContain('tool_search');
    const retry = new SessionReferenceScope(config, 'retry', () => true);
    const pending = await retry.prepare([], ids);
    expect(retry.getAuthorizedIds()).toEqual([]);
    pending!.accept();
    expect(projectSessionReferenceHistory(history, config, 'retry')).toBe(
      history,
    );
    expect(registry.getFunctionDeclarations()).toEqual(before);
    await retry.close();
    expect(setTools.mock.calls).toEqual(
      Array(4).fill([{ skipHistoryReveal: true }]),
    );
  });

  it('uses exec in code mode even with both bridge tools registered', async () => {
    config.getToolMode = () => ToolMode.CodeModeOnly;
    withBridge();
    const scope = new SessionReferenceScope(config, 'turn', () => true);
    const part = createSessionReferencePart(config, [
      { session_id: randomUUID() },
    ]);
    expect((await scope.prepare([part]))?.parts).toEqual([part]);
    expect(part.text).toContain('tools.read_session via exec');
    await scope.close();
  });

  it('honors disabled read_session with a complete bridge', async () => {
    const { registry } = withBridge();
    Object.assign(config, {
      getPermissionManager: () => ({
        getToolRegistrationStatus: () => 'disabled',
      }),
    });
    const scope = new SessionReferenceScope(config, 'turn', () => true);
    const part = createSessionReferencePart(config, [
      { session_id: randomUUID() },
    ]);
    expect((await scope.prepare([part]))?.parts).toEqual([]);
    expect(registry.getTool('read_session')).toBeUndefined();
    await scope.close();
  });

  it('authorizes IDs only after admission and drops them on close', async () => {
    const id = randomUUID();
    const added = randomUUID();
    await Promise.all([seed(id), seed(added)]);
    const tools = new Map<string, ReadSessionTool>();
    const registry = {
      getAllToolNames: () => [...tools.keys()],
      getTool: (name: string) => tools.get(name),
      registerTool: (tool: ReadSessionTool) => tools.set(tool.name, tool),
      unregisterTool: (name: string) => tools.delete(name),
    };
    Object.assign(config, {
      getToolRegistry: () => registry,
      getLlmClient: () => ({ setTools: vi.fn() }),
    });
    const scope = new SessionReferenceScope(
      config,
      'referencing-turn',
      () => true,
      deriveLedgerTurnKey,
    );
    const part = createSessionReferencePart(config, [{ session_id: id }]);
    const first = await scope.prepare([part]);
    const tool = tools.get('read_session')!;
    expect(tool.shouldDefer).toBe(false);
    expect(first?.parts).toEqual([part]);
    const readInTurn = (target: string) =>
      promptIdContext.run('referencing-turn', () => read(tool, target));
    expect((await readInTurn(id)).error).toBeDefined();
    first!.accept();
    expect((await readInTurn(id)).error).toBeUndefined();
    expect((await read(tool, id)).error).toBeDefined();
    const history = [{ role: 'user', parts: [part] }];
    for (const suffix of LEDGER_CONTINUATION_SUFFIXES) {
      const continuation = buildContinuationPromptId(
        'referencing-turn',
        suffix,
        1,
      );
      expect(
        projectSessionReferenceHistory(history, config, continuation),
      ).toBe(history);
      expect(
        (await promptIdContext.run(continuation, () => read(tool, id))).error,
      ).toBeDefined();
    }

    const steering = await scope.prepare([
      createSessionReferencePart(config, [{ session_id: added }]),
    ]);
    expect((await readInTurn(added)).error).toBeDefined();
    steering!.accept();
    expect((await readInTurn(added)).error).toBeUndefined();

    await scope.close();
    expect(tools.has('read_session')).toBe(false);
    expect((await readInTurn(id)).error).toBeDefined();
    expect((await readInTurn(added)).error).toBeDefined();
  });

  it('keeps the first 16 unique IDs in input order', async () => {
    const ids = Array.from({ length: 17 }, () => randomUUID());
    vi.spyOn(sessionService, 'readSessionReferenceSource').mockResolvedValue({
      sourceType: 'default',
    });
    const tokens = [ids[0], ...ids].map((id) => '@session:' + id);
    expect(await resolve(tokens.join(' '))).toEqual(
      ids.slice(0, 16).map((session_id) => ({ session_id })),
    );
  });

  it('skips ambiguous titles, missing, archived, private, foreign and current sessions', async () => {
    const [first, second, archived, hidden, foreign, missing] = Array.from(
      { length: 6 },
      () => randomUUID(),
    );
    await Promise.all([
      seed(first),
      seed(second),
      seed(archived, { archived: true }),
      seed(hidden, { sourceType: 'agent' }),
      seed(foreign, { cwd: path.join(tempDir, 'other-workspace') }),
      seed(currentId),
    ]);
    const text = [archived, hidden, foreign, currentId, missing]
      .map((id) => `@session:${id}`)
      .join(' ');

    expect(await resolve(`@session:Fix\\ Tools ${text}`)).toEqual([]);
  });

  it('skips local history when the receiving workspace is untrusted', async () => {
    config.isTrustedFolder = () => false;
    config.getSessionService = vi.fn();

    expect(await resolve(`@session:${randomUUID()}`)).toEqual([]);
    expect(config.getSessionService).not.toHaveBeenCalled();
  });

  it('discards the reference if trust is lost during lookup', async () => {
    const id = randomUUID();
    await seed(id);
    config.isTrustedFolder = vi
      .fn()
      .mockReturnValueOnce(true)
      .mockReturnValue(false);

    expect(await resolve(`@session:${id}`)).toEqual([]);
  });
});
