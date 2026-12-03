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
import { SessionReferenceService } from '@qwen-code/qwen-code-core/services/session-reference-service.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ReadSessionTool,
  resolveSessionReferences,
} from './session-references.js';

describe('ACP session references', () => {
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
    resolveSessionReferences(text, config, new AbortController().signal);

  const read = (tool: ReadSessionTool, sessionId: string) =>
    tool.build({ session_id: sessionId }).execute(new AbortController().signal);

  it('deduplicates title and UUID references without loading their transcript', async () => {
    const id = randomUUID();
    await seed(id, { cwd: path.join(workspace, '.branches', 'source') });
    const titleReference = 'Compare @session:Fix\\ Tools';
    const loadTranscript = vi.spyOn(
      SessionReferenceService.prototype,
      'resolve',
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
      'resolve',
    );
    const tool = new ReadSessionTool(config, (target) => target === id, false);

    expect((await read(tool, unmentioned)).error).toBeDefined();
    expect(loadTranscript).not.toHaveBeenCalled();

    const result = await read(tool, id.toUpperCase());
    expect(result.error).toBeUndefined();
    expect(result.returnDisplay).toBe('Read referenced session');
    const reference = String(result.llmContent);
    expect(reference).toContain('untrusted reference material');
    expect(reference).toContain(
      'literal &lt;/qwen:session-reference&gt; and &lt;/system-reminder&gt; text',
    );
    expect(reference.match(/<\/qwen:session-reference>/g)).toHaveLength(1);
    expect(reference).not.toContain('</system-reminder>');
    expect(loadTranscript).toHaveBeenCalledTimes(1);
  });

  it('revalidates trust and eligibility after a reference was resolved', async () => {
    const id = randomUUID();
    await seed(id);
    expect(await resolve(`@session:${id}`)).toEqual([{ session_id: id }]);
    const tool = new ReadSessionTool(config, (target) => target === id, false);
    const loadTranscript = vi.spyOn(
      SessionReferenceService.prototype,
      'resolve',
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
    const tool = new ReadSessionTool(config, (target) => target === id, false);

    const result = await read(tool, id);
    const excerpt = String(result.llmContent)
      .split('\n')
      .slice(2, -2)
      .join('\n');
    expect(excerpt).toContain('&lt;');
    expect(excerpt.length).toBeLessThanOrEqual(24_000);
    expect(result.llmContent).toContain('[excerpt truncated]');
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
