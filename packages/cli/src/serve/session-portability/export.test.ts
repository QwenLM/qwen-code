/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { promisify } from 'node:util';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fromBuffer, type Entry, type ZipFile } from 'yauzl';
import {
  dependencies,
  history,
  workspace,
} from '../__tests__/portable-session-fixture.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { registerPortableSessionRoutes } from './routes.js';

const sessionId = randomUUID();
const title = '分析原始数据';
const report = '原始报告.md';
let root: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'session-export-')));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

async function setup() {
  const primary = await workspace(root, 'primary');
  const selected = await workspace(
    root,
    'analysis',
    false,
    path.join(root, 'other-runtime'),
  );
  const original = history(sessionId, selected.workspaceCwd, title, report);
  const transcript =
    createWorkspaceRuntimeSessionService(selected).getSessionTranscriptPath(
      sessionId,
    );
  const other =
    createWorkspaceRuntimeSessionService(primary).getSessionTranscriptPath(
      sessionId,
    );
  await mkdir(path.dirname(transcript), { recursive: true });
  await mkdir(path.dirname(other), { recursive: true });
  await writeFile(transcript, original);
  await writeFile(
    other,
    history(sessionId, primary.workspaceCwd, 'primary only'),
  );

  const deps = dependencies(primary, selected);
  const app = express();
  registerPortableSessionRoutes(app, deps, (_req, _res, next) => next());
  const download = (id = selected.workspaceId) =>
    request(app).get(`/workspaces/${id}/session/${sessionId}/bundle`);
  const query = { workspaceGeneration: selected.generationGuard.id };
  return { deps, selected, query, download, original, transcript };
}

function idleSummary(workspaceCwd: string) {
  return {
    sessionId,
    workspaceCwd,
    createdAt: new Date().toISOString(),
    clientCount: 1,
    activeWorkState: 'idle' as const,
    hasActivePrompt: false,
    pendingPromptCount: 0,
    hasRunningBackgroundTasks: false,
  };
}

async function unpack(body: Buffer) {
  const zip = await new Promise<ZipFile>((resolve, reject) => {
    fromBuffer(body, { lazyEntries: true }, (error, file) =>
      error ? reject(error) : resolve(file),
    );
  });
  async function read(name: string) {
    const next = once(zip, 'entry');
    zip.readEntry();
    const [entry] = (await next) as [Entry];
    expect(entry.fileName).toBe(name);
    expect(entry.compressionMethod).toBe(0);
    expect(entry.generalPurposeBitFlag & 8).toBe(0);
    return buffer(await promisify(zip.openReadStream.bind(zip))(entry));
  }
  try {
    expect(zip.entryCount).toBe(2);
    const manifest: unknown = JSON.parse(
      (await read('manifest.json')).toString(),
    );
    const bytes = await read('session.jsonl');
    expect(manifest).toMatchObject({
      transcript: {
        sizeBytes: bytes.length,
        digest: createHash('sha256').update(bytes).digest('hex'),
      },
    });
    const records = bytes
      .toString()
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as unknown);
    return { manifest, records };
  } finally {
    zip.close();
  }
}

describe('workspace session history export', () => {
  it('streams only the selected workspace history without opening registered files', async () => {
    const { selected, download, query, original, transcript } = await setup();
    await writeFile(
      path.join(selected.workspaceCwd, report),
      'private file content',
    );
    const access = vi.spyOn(selected.routeFileSystemFactory, 'forRequest');
    const { body } = await download()
      .query({ ...query, includeArtifacts: false })
      .responseType('arraybuffer')
      .expect(200)
      .expect('Content-Type', /application\/zip/)
      .expect('Content-Disposition', `attachment; filename="${sessionId}.zip"`)
      .expect('Cache-Control', 'no-store');
    expect(access).not.toHaveBeenCalled();
    const { manifest, records } = await unpack(body);
    expect(manifest).toMatchObject({
      format: 'qwen-session',
      version: 1,
      sourceSessionId: sessionId,
      title,
      artifactMode: 'excluded',
      artifacts: [
        { title: report, status: 'excluded', artifactId: expect.any(String) },
      ],
    });
    expect(records[0]).toMatchObject({
      type: 'user',
      sessionId,
      message: { role: 'user', parts: [{ text: title }] },
      systemPayload: {
        omittedArtifacts: [{ title: report, reason: 'excluded' }],
      },
    });
    expect(records[1]).toMatchObject({
      type: 'assistant',
      message: { role: 'model', parts: [{ text: 'Report created' }] },
    });
    for (const value of [
      selected.workspaceCwd,
      'primary only',
      'private file content',
      'workspacePath',
    ]) {
      expect(body.includes(value)).toBe(false);
    }
    expect(await readFile(transcript, 'utf8')).toBe(original);
  });

  it('derives the transcript, title and artifact list from the host-redacted history', async () => {
    const { deps, selected, download, query, transcript, original } =
      await setup();
    const redactHistory = vi.fn(async ({ jsonl }: { jsonl: string }) =>
      jsonl.replaceAll('原始', '脱敏'),
    );
    deps.policy = { redactHistory };
    const { body } = await download()
      .query(query)
      .responseType('arraybuffer')
      .expect(200);
    expect(redactHistory).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: selected.workspaceId, sessionId }),
    );
    const { manifest, records } = await unpack(body);
    expect(manifest).toMatchObject({
      title: '分析脱敏数据',
      artifacts: [{ title: '脱敏报告.md' }],
    });
    expect(records[0]).toMatchObject({
      message: { parts: [{ text: '分析脱敏数据' }] },
    });
    expect(body.includes('原始')).toBe(false);
    expect(await readFile(transcript, 'utf8')).toBe(original);
  });

  it.each(['throws', 'returns invalid JSONL'])(
    'refuses to send history if host redaction %s',
    async (mode) => {
      const { deps, download, query } = await setup();
      deps.policy = {
        redactHistory: async () => {
          if (mode === 'throws') throw new Error('private host detail');
          return 'invalid JSONL';
        },
      };
      const response = await download()
        .query(query)
        .expect(403)
        .expect('Content-Type', /json/);
      expect(response.body.code).toBe('redaction_failed');
      expect(response.text).not.toContain(title);
      expect(response.text).not.toContain('private host detail');
    },
  );

  it('rejects an unsupported file request, missing generation or stale workspace before redaction', async () => {
    const { deps, download, query } = await setup();
    const redactHistory = vi.fn();
    deps.policy = { redactHistory };
    await download()
      .query({ ...query, includeArtifacts: true })
      .expect(422);
    await download().expect(422);
    await download().query({ workspaceGeneration: 'stale' }).expect(409);
    await download('unknown').query(query).expect(403);
    expect(redactHistory).not.toHaveBeenCalled();
  });

  it('blocks export during a side request and allows it once idle', async () => {
    const { selected, query, download } = await setup();
    const summary = idleSummary(selected.workspaceCwd);
    const active = { ...summary, activeWorkState: 'active' as const };
    const flush = vi.fn(async () => {});
    selected.bridge.flushSessionTranscript = flush;
    const getSummary = vi.spyOn(selected.bridge, 'getSessionSummary');
    getSummary.mockReturnValue(active);
    const busy = await download().query(query).expect(409);
    expect(busy.body.code).toBe('session_busy');
    expect(flush).not.toHaveBeenCalled();

    getSummary.mockReturnValue(summary);
    flush.mockImplementationOnce(async () => {
      getSummary.mockReturnValue(active);
    });
    const busyAfterFlush = await download().query(query).expect(409);
    expect(busyAfterFlush.body.code).toBe('session_busy');

    getSummary.mockReturnValue(summary);
    await download()
      .query(query)
      .expect(200)
      .expect('Content-Type', /application\/zip/);
  });

  it('includes a queued turn result in the ZIP for a live idle session', async () => {
    const { selected, query, download, transcript } = await setup();
    const summary = idleSummary(selected.workspaceCwd);
    vi.spyOn(selected.bridge, 'getSessionSummary').mockReturnValue(summary);
    const turnResult = {
      type: 'system',
      subtype: 'turn_result',
      sessionId,
      uuid: 'turn-result',
      parentUuid: 'assistant',
      cwd: selected.workspaceCwd,
      timestamp: summary.createdAt,
      version: 'test',
      systemPayload: {
        promptId: `${sessionId}########1`,
        state: 'completed',
        stopReason: 'end_turn',
        endedAt: Date.parse(summary.createdAt),
        resultText: 'Report created',
      },
    };
    const flush = vi.fn(async () => {
      await appendFile(transcript, JSON.stringify(turnResult) + '\n');
    });
    selected.bridge.flushSessionTranscript = flush;
    const { body } = await download()
      .query(query)
      .responseType('arraybuffer')
      .expect(200);
    const { records } = await unpack(body);
    expect(records).toContainEqual(
      expect.objectContaining({
        subtype: 'turn_result',
        systemPayload: turnResult.systemPayload,
      }),
    );
    expect(flush).toHaveBeenCalledExactlyOnceWith(sessionId);
  });

  it('stops if the transcript changes during export', async () => {
    const { deps, download, query, selected, transcript } = await setup();
    const replacement = history(
      sessionId,
      selected.workspaceCwd,
      'edited while exporting',
    );
    deps.policy = {
      redactHistory: async ({ jsonl }) => {
        await writeFile(transcript, replacement);
        return jsonl;
      },
    };
    const { body } = await download().query(query).expect(409);
    expect(body.code).toBe('session_changed');
    expect(await readFile(transcript, 'utf8')).toBe(replacement);
  });
});
