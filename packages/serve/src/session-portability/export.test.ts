/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { exportHistory, prepareSessionBundle } from './bundle.js';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { promisify } from 'node:util';
import express from 'express';
import {
  BridgeClient,
  type BridgeClientSessionEntry,
} from '@qwen-code/acp-bridge/bridgeClient';
import { SessionArtifactStore } from '@qwen-code/acp-bridge/sessionArtifacts';
import { preparePortableSession } from '@qwen-code/qwen-code-core/services/portable-session.js';
import { saveArtifactSnapshot } from '@qwen-code/qwen-code-core/tools/artifact/artifact-snapshots.js';
import {
  stableSessionArtifactId,
  WORKSPACE_CONTENT_SHA256_METADATA_KEY,
  type SessionArtifactEventRecordPayload,
  type SessionArtifactSnapshotRecordPayload,
} from '@qwen-code/qwen-code-core/services/session-artifact-persistence.js';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fromBuffer, type Entry, type ZipFile } from 'yauzl';
import {
  dependencies,
  history,
  workspace,
} from '../__tests__/portable-session-fixture.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { portableContext, registerPortableSessionRoutes } from './routes.js';
import {
  matchesSnapshotForRelease,
  matchesTransferFile,
} from './export-files.js';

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

async function setup(
  registeredContent?: Buffer | string,
  runtimeBase = path.join(root, 'other-runtime'),
) {
  const primary = await workspace(root, 'primary');
  const selected = await workspace(root, 'analysis', false, runtimeBase);
  let original = history(sessionId, selected.workspaceCwd, title, report);
  if (registeredContent !== undefined) {
    const records = original.trimEnd().split('\n');
    const snapshot = JSON.parse(records.pop()!) as {
      uuid: string;
      systemPayload: SessionArtifactSnapshotRecordPayload;
    };
    const artifact = {
      ...snapshot.systemPayload.artifacts[0]!,
      metadata: {
        [WORKSPACE_CONTENT_SHA256_METADATA_KEY]: createHash('sha256')
          .update(registeredContent)
          .digest('hex'),
      },
    };
    records.push(
      JSON.stringify({
        ...snapshot,
        uuid: 'registration',
        subtype: 'session_artifact_event',
        systemPayload: {
          v: snapshot.systemPayload.v,
          sessionId,
          sequence: 1,
          recordedAt: snapshot.systemPayload.recordedAt,
          changes: [
            {
              action: 'created',
              artifactId: artifact.id,
              workspaceContentRegisteredBy: 'tool',
              artifact,
            },
          ],
        },
      }),
      JSON.stringify({
        ...snapshot,
        systemPayload: {
          ...snapshot.systemPayload,
          sequence: 2,
          artifacts: [artifact],
        },
      }),
    );
    original = records.join('\n') + '\n';
  }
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

async function unpack(body: Buffer, entries: string[] = []) {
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
    if (name === 'manifest.json')
      expect(entry.generalPurposeBitFlag & 8).toBe(0);
    return buffer(await promisify(zip.openReadStream.bind(zip))(entry));
  }
  try {
    expect(zip.entryCount).toBe(2 + entries.length);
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
    const files = [];
    for (const entry of entries) files.push(await read(entry));
    return { manifest, records, files };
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

  it('rejects an invalid file flag, missing generation or stale workspace before redaction', async () => {
    const { deps, download, query } = await setup();
    const redactHistory = vi.fn();
    deps.policy = { redactHistory };
    await download()
      .query({ ...query, includeArtifacts: 'yes' })
      .expect(422);
    await download().expect(422);
    await download().query({ workspaceGeneration: 'stale' }).expect(409);
    await download('unknown').query(query).expect(403);
    expect(redactHistory).not.toHaveBeenCalled();
  });

  it('exports verified bytes only from the selected runtime through its alias', async () => {
    const bytes = Buffer.alloc(300_000, 1);
    bytes[bytes.length - 1] = 255;
    const runtimeBase = path.join(root, 'other-runtime');
    const alias = path.join(root, 'runtime-alias');
    await mkdir(runtimeBase);
    await symlink(runtimeBase, alias, 'junction');
    const { deps, selected, original, transcript, query, download } =
      await setup(bytes, alias);
    await writeFile(path.join(selected.workspaceCwd, report), bytes);
    const html = '<p>本月销售</p>';
    const snapshot = await saveArtifactSnapshot(
      html,
      'Web report',
      'https://example.org/',
      sessionId,
      selected.sessionRuntimeBaseDir,
    );
    const id = stableSessionArtifactId(
      sessionId,
      'managed:' + snapshot.managedId,
    );
    const records = original.trim().split('\n');
    const last = JSON.parse(records.pop()!) as {
      systemPayload: { artifacts: Array<Record<string, unknown>> };
    };
    last.systemPayload.artifacts.push({
      ...last.systemPayload.artifacts[0],
      ...snapshot,
      id,
      toolName: 'artifact',
      workspacePath: undefined,
    });
    await writeFile(
      transcript,
      records.join('\n') + '\n' + JSON.stringify(last) + '\n',
    );
    const { body } = await download()
      .query({ ...query, includeArtifacts: true })
      .responseType('arraybuffer')
      .expect(200);
    const paths = [
      'artifacts/workspace/' + report,
      'artifacts/local/' + id + '/index.html',
    ];
    const { manifest, files, records: portable } = await unpack(body, paths);
    expect(manifest).toMatchObject({
      artifactMode: 'complete',
      artifacts: [
        {
          status: 'included',
          file: {
            relativePath: report,
            entry: paths[0],
            sizeBytes: bytes.length,
            digest: createHash('sha256').update(bytes).digest('hex'),
          },
        },
        {
          status: 'included',
          file: {
            relativePath: 'index.html',
            entry: paths[1],
            sizeBytes: Buffer.byteLength(html),
          },
        },
      ],
    });
    expect(bytes.equals(files[0]!)).toBe(true);
    expect(files[1]!.toString()).toBe(html);
    expect(JSON.stringify(portable)).not.toContain('workspacePath');
    expect(JSON.stringify(manifest)).not.toContain(
      selected.sessionRuntimeBaseDir,
    );
    const stage = path.join(root, 'transfer-staging');
    await mkdir(stage);
    const { stream, origins } = await prepareSessionBundle(
      portableContext(deps, selected.workspaceId, query.workspaceGeneration),
      sessionId,
      stage,
      new Date(),
    );
    await buffer(stream);
    const managed = origins.find((file) => file.artifactId === id)!;
    expect(matchesTransferFile(managed)).toBe(true);
    expect(matchesSnapshotForRelease(managed)).toBe(true);
    await rm(alias);
    const other = path.join(root, 'different-runtime');
    await mkdir(path.join(other, 'artifacts', 'snapshots'), {
      recursive: true,
    });
    await symlink(other, alias, 'junction');
    expect(matchesTransferFile(managed)).toBe(false);
    expect(
      matchesSnapshotForRelease({ ...managed, releaseStarted: true }),
    ).toBe(false);
    await rm(alias);
    await symlink(runtimeBase, alias, 'junction');
    expect(matchesTransferFile(managed)).toBe(true);

    const before = await fs.promises.stat(managed.file);
    await writeFile(managed.file, html.replace('销售', '开支'));
    expect(await fs.promises.stat(managed.file)).toMatchObject({
      ino: before.ino,
      size: before.size,
    });
    expect(
      matchesSnapshotForRelease({ ...managed, releaseStarted: true }),
    ).toBe(false);
  });

  it('does not read a file without host permission, including after a live removal', async () => {
    const { deps, selected, query, download } = await setup();
    const file = path.join(selected.workspaceCwd, report);
    await writeFile(file, 'local only');
    const access = vi.spyOn(selected.routeFileSystemFactory, 'forRequest');
    const redactHistory = async ({ jsonl }: { jsonl: string }) => jsonl;
    deps.policy = { redactHistory };
    const requestFiles = () =>
      download()
        .query({ ...query, includeArtifacts: true })
        .responseType('arraybuffer')
        .expect(200);
    const denied = await requestFiles();
    expect((await unpack(denied.body)).manifest).toMatchObject({
      artifactMode: 'partial',
      artifacts: [{ status: 'denied' }],
    });
    const canExportArtifact = vi.fn(async () => true);
    deps.policy = { redactHistory, canExportArtifact };
    vi.spyOn(selected.bridge, 'getSessionSummary').mockReturnValue(
      idleSummary(selected.workspaceCwd),
    );
    selected.bridge.getCommittedSessionArtifacts = async () => [];
    const removed = await requestFiles();
    expect((await unpack(removed.body)).manifest).toMatchObject({
      artifactMode: 'partial',
      artifacts: [{ status: 'changed' }],
    });
    expect(canExportArtifact).not.toHaveBeenCalled();
    expect(access).not.toHaveBeenCalled();
  });

  it('omits a changed file or a missing file and retains the history', async () => {
    const { selected, transcript, original, query, download } =
      await setup('old version');
    const requestFiles = () =>
      download()
        .query({ ...query, includeArtifacts: true })
        .responseType('arraybuffer')
        .expect(200);
    expect((await unpack((await requestFiles()).body)).manifest).toMatchObject({
      artifactMode: 'partial',
      artifacts: [{ status: 'missing' }],
    });
    await writeFile(path.join(selected.workspaceCwd, report), 'new version');
    await writeFile(
      transcript,
      original.replace('"revision":1', '"revision":1,"sizeBytes":3'),
    );
    expect((await unpack((await requestFiles()).body)).manifest).toMatchObject({
      artifactMode: 'partial',
      artifacts: [{ status: 'changed' }],
    });
    await writeFile(transcript, original);
    const { manifest, records } = await unpack((await requestFiles()).body);
    expect(manifest).toMatchObject({
      artifactMode: 'partial',
      artifacts: [{ status: 'changed' }],
    });
    expect(records[0]).toMatchObject({ message: { parts: [{ text: title }] } });
  });

  async function withArtifactStore() {
    const { selected, transcript, query, download } = await setup();
    const { workspaceCwd } = selected;
    await writeFile(transcript, history(sessionId, workspaceCwd, title));
    const events: SessionArtifactEventRecordPayload[] = [];
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd,
      persistence: {
        recordEvent: async (systemPayload) => {
          events.push(systemPayload);
          const record = {
            type: 'system',
            subtype: 'session_artifact_event',
            uuid: randomUUID(),
            parentUuid: 'assistant',
            sessionId,
            cwd: workspaceCwd,
            timestamp: systemPayload.recordedAt,
            version: 'test',
            systemPayload,
          };
          await appendFile(transcript, JSON.stringify(record) + '\n');
        },
        recordSnapshot: async () => {},
      },
    });
    const requestFiles = () =>
      download()
        .query({ ...query, includeArtifacts: true })
        .responseType('arraybuffer')
        .expect(200);
    return {
      store,
      events,
      file: path.join(workspaceCwd, report),
      requestFiles,
      transcript,
    };
  }

  it.each(['immediate', 'deferred', 'queued'] as const)(
    'keeps %s replay display-only until a real registration',
    async (mode) => {
      const { store, file, requestFiles, events } = await withArtifactStore();
      await writeFile(file, 'new-files');
      const entry = {
        sessionId,
        events: { publish: vi.fn(), seedReplayEvents: vi.fn() },
        artifacts: store,
        artifactWorkspaceReady: mode !== 'queued',
        deferredArtifactBatches: [],
        deferredArtifactInputCount: 0,
      } as unknown as BridgeClientSessionEntry;
      const client = new BridgeClient(
        () => entry,
        () => undefined,
        { request: vi.fn() } as never,
        0,
        Infinity,
      );
      const update = {
        sessionUpdate: 'tool_call_update',
        status: 'completed',
        toolCallId: 'write-report',
        _meta: {
          toolName: 'write_file',
          artifacts: [
            { title: report, workspacePath: report, retention: 'restorable' },
          ],
        },
      } as const;
      if (mode === 'deferred') {
        await client.ingestSessionUpdateArtifactsReady(entry, [update]);
      } else {
        await client.seedSessionUpdates(entry, [update]);
        if (mode === 'queued') {
          entry.artifactWorkspaceReady = true;
          await client.drainDeferredSessionArtifacts(entry);
        }
      }

      expect(events[0]?.changes[0]).not.toHaveProperty(
        'workspaceContentRegisteredBy',
      );
      expect((await store.list()).artifacts).toMatchObject([
        { workspacePath: report, status: 'available' },
      ]);
      await writeFile(file, 'next-edit');
      await utimes(file, 1, 1);
      expect((await store.list()).artifacts[0]?.status).toBe('changed');
      await writeFile(file, 'new-files');
      await utimes(file, 2, 2);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6_000);
      expect((await store.list()).artifacts[0]?.status).toBe('available');
      clock.mockRestore();

      const { manifest, records } = await unpack((await requestFiles()).body);
      expect(manifest).toMatchObject({
        artifactMode: 'partial',
        artifacts: [{ status: 'unsupported' }],
      });
      expect(records[0]).toMatchObject({
        message: { parts: [{ text: title }] },
      });

      await store.upsertMany([
        {
          source: 'client',
          clientId: 'owner',
          title: report,
          workspacePath: report,
          retention: 'restorable',
        },
      ]);
      expect(events.at(-1)?.changes[0]).toMatchObject({
        workspaceContentRegisteredBy: 'client',
      });
      const { files } = await unpack((await requestFiles()).body, [
        'artifacts/workspace/' + report,
      ]);
      expect(files[0]!.toString()).toBe('new-files');
      await writeFile(file, 'next-edit');
      expect(
        (await unpack((await requestFiles()).body)).manifest,
      ).toMatchObject({
        artifacts: [{ status: 'changed' }],
      });
    },
  );

  it.each(['new', 'client-owned'])(
    'includes a live tool write to a %s file',
    async (state) => {
      const { store, file, requestFiles, events } = await withArtifactStore();
      const input = {
        title: report,
        workspacePath: report,
        retention: 'restorable' as const,
      };
      if (state === 'client-owned') {
        await writeFile(file, 'old-files');
        await store.upsertMany([
          { ...input, source: 'client', clientId: 'owner' },
        ]);
      }
      await writeFile(file, 'new-files');
      await store.upsertMany([
        { ...input, source: 'tool', toolName: 'write_file' },
      ]);
      expect(events.at(-1)?.changes[0]).toMatchObject({
        workspaceContentRegisteredBy: 'tool',
        artifact: { source: state === 'client-owned' ? 'client' : 'tool' },
      });
      const { files } = await unpack((await requestFiles()).body, [
        'artifacts/workspace/' + report,
      ]);
      expect(files[0]!.toString()).toBe('new-files');
    },
  );

  it.each([
    ['tool', 'created', false],
    ['tool', 'updated', false],
    ['tool', 'updated', true],
    ['client', 'created', false],
  ] as const)(
    'handles an old %s %s event with verification flag %s',
    async (source, action, oldFlag) => {
      const { store, file, requestFiles, transcript } =
        await withArtifactStore();
      const input = {
        ...(source === 'tool'
          ? { source, toolName: 'write_file' }
          : { source, clientId: 'owner' }),
        title: report,
        workspacePath: report,
        retention: 'restorable' as const,
      };
      if (action === 'updated') {
        await writeFile(file, 'old-files');
        await store.upsertMany([input]);
      }
      await writeFile(file, 'new-files');
      await store.upsertMany([input]);
      const lines = (await readFile(transcript, 'utf8')).trimEnd().split('\n');
      const last = JSON.parse(lines.pop()!) as {
        systemPayload: SessionArtifactEventRecordPayload;
      };
      const change = last.systemPayload.changes[0]!;
      expect(change).toMatchObject({
        action,
        workspaceContentRegisteredBy: source,
      });
      delete change.workspaceContentRegisteredBy;
      if (oldFlag) Object.assign(change, { workspaceContentVerified: true });
      await writeFile(
        transcript,
        [...lines, JSON.stringify(last), ''].join('\n'),
      );

      const { body } = await requestFiles();
      if (source === 'client') {
        const { files } = await unpack(body, ['artifacts/workspace/' + report]);
        expect(files[0]!.toString()).toBe('new-files');
      } else {
        expect((await unpack(body)).manifest).toMatchObject({
          artifactMode: 'partial',
          artifacts: [{ status: 'unsupported' }],
        });
      }
    },
  );

  it.each(['missing', 'missing then refreshed', 'ephemeral'] as const)(
    'exports a file registered again after it was %s, but not later edits',
    async (initial) => {
      const { store, file, requestFiles } = await withArtifactStore();
      const input = {
        title: report,
        workspacePath: report,
        source: 'client' as const,
        clientId: 'writer',
      };
      if (initial === 'ephemeral') {
        await writeFile(file, 'report');
        await store.upsertMany([{ ...input, retention: 'ephemeral' }]);
      } else {
        await store.upsertMany([input]);
        await writeFile(file, 'report');
        if (initial === 'missing then refreshed') {
          const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6_000);
          const { artifacts } = await store.list();
          now.mockRestore();
          expect(artifacts[0]?.status).toBe('available');
        }
      }
      await store.upsertMany([{ ...input, retention: 'restorable' }]);
      const { files } = await unpack((await requestFiles()).body, [
        'artifacts/workspace/' + report,
      ]);
      expect(files[0]!.toString()).toBe('report');
      await writeFile(file, 'edited');
      expect(
        (await unpack((await requestFiles()).body)).manifest,
      ).toMatchObject({
        artifactMode: 'partial',
        artifacts: [{ status: 'changed' }],
      });
    },
  );

  it('skips a size-only registration even if the live list has observed a digest', async () => {
    const { selected, transcript, original, query, download } = await setup();
    const bytes = 'report';
    const legacy = original.replace(
      '"revision":1',
      '"revision":1,"sizeBytes":6',
    );
    await writeFile(transcript, legacy);
    await writeFile(path.join(selected.workspaceCwd, report), bytes);
    const { registeredArtifacts } = preparePortableSession(legacy, sessionId);
    vi.spyOn(selected.bridge, 'getSessionSummary').mockReturnValue(
      idleSummary(selected.workspaceCwd),
    );
    selected.bridge.getCommittedSessionArtifacts = async () =>
      registeredArtifacts.map((artifact) => ({
        ...artifact,
        retention: 'restorable' as const,
        metadata: {
          [WORKSPACE_CONTENT_SHA256_METADATA_KEY]: createHash('sha256')
            .update(bytes)
            .digest('hex'),
        },
      }));
    const { body } = await download()
      .query({ ...query, includeArtifacts: true })
      .responseType('arraybuffer')
      .expect(200);
    expect((await unpack(body)).manifest).toMatchObject({
      artifactMode: 'partial',
      artifacts: [{ status: 'unsupported' }],
    });
  });

  it.each(['legacy registration', 'snapshot only'])(
    'skips a digest recorded only in a later snapshot (%s)',
    async (journal) => {
      const { selected, transcript, original, query, download } = await setup();
      const bytes = 'report';
      const records = original.trimEnd().split('\n');
      const template = JSON.parse(records.pop()!) as {
        uuid: string;
        systemPayload: SessionArtifactSnapshotRecordPayload;
      };
      const artifact = {
        ...template.systemPayload.artifacts[0]!,
        sizeBytes: 6,
      };
      if (journal === 'legacy registration') {
        records.push(
          JSON.stringify({
            ...template,
            subtype: 'session_artifact_event',
            systemPayload: {
              v: template.systemPayload.v,
              sessionId,
              sequence: 1,
              recordedAt: template.systemPayload.recordedAt,
              changes: [
                { action: 'created', artifactId: artifact.id, artifact },
              ],
            },
          }),
        );
      }
      records.push(
        JSON.stringify({
          ...template,
          uuid: 'later-snapshot',
          systemPayload: {
            ...template.systemPayload,
            sequence: 52,
            artifacts: [
              {
                ...artifact,
                metadata: {
                  [WORKSPACE_CONTENT_SHA256_METADATA_KEY]: createHash('sha256')
                    .update(bytes)
                    .digest('hex'),
                },
              },
            ],
          },
        }),
      );
      await writeFile(transcript, records.join('\n') + '\n');
      await writeFile(path.join(selected.workspaceCwd, report), bytes);
      const { body } = await download()
        .query({ ...query, includeArtifacts: true })
        .responseType('arraybuffer')
        .expect(200);
      expect((await unpack(body)).manifest).toMatchObject({
        artifactMode: 'partial',
        artifacts: [{ status: 'unsupported' }],
      });
    },
  );

  it.each(['restored', 'refreshed'] as const)(
    'includes matching workspace bytes after the live artifact is %s',
    async (state) => {
      const bytes = 'registered file';
      const { deps, selected, original, query, download } = await setup(bytes);
      const canExportArtifact = vi.fn(async () => true);
      deps.policy = {
        redactHistory: async ({ jsonl }) => jsonl,
        canExportArtifact,
      };
      const { registeredArtifacts } = preparePortableSession(
        original,
        sessionId,
      );
      vi.spyOn(selected.bridge, 'getSessionSummary').mockReturnValue(
        idleSummary(selected.workspaceCwd),
      );
      selected.bridge.getCommittedSessionArtifacts = async () =>
        registeredArtifacts.map((artifact) => ({
          ...artifact,
          retention: 'restorable' as const,
          status: state === 'restored' ? 'changed' : 'available',
          updatedAt:
            state === 'restored'
              ? artifact.updatedAt
              : new Date(Date.parse(artifact.updatedAt) + 1_000).toISOString(),
        }));
      await writeFile(path.join(selected.workspaceCwd, report), bytes);
      const { body } = await download()
        .query({ ...query, includeArtifacts: true })
        .responseType('arraybuffer')
        .expect(200);
      const { files } = await unpack(body, ['artifacts/workspace/' + report]);
      expect(files[0]!.toString()).toBe(bytes);
      expect(canExportArtifact).toHaveBeenCalledWith({
        workspaceId: selected.workspaceId,
        sessionId,
        artifactId: registeredArtifacts[0]!.id,
        relativePath: report,
      });
    },
  );

  it('keeps an incomplete inventory marked partial after redaction', async () => {
    const { deps, transcript, selected, query, download } = await setup();
    await appendFile(
      transcript,
      JSON.stringify({
        type: 'system',
        subtype: 'session_artifact_event',
        sessionId,
        uuid: 'broken',
        parentUuid: 'assistant',
        cwd: selected.workspaceCwd,
        timestamp: new Date().toISOString(),
        version: 'test',
        systemPayload: { v: 0, sessionId },
      }) + '\n',
    );
    deps.policy = { redactHistory: async ({ jsonl }) => jsonl };
    const { body } = await download()
      .query({ ...query, includeArtifacts: true })
      .responseType('arraybuffer')
      .expect(200);
    expect((await unpack(body)).manifest).toMatchObject({
      artifactMode: 'partial',
      artifactsIncomplete: true,
      artifacts: [],
    });
  });

  it('closes the staged file when a consumer cancels the ZIP mid-entry', async () => {
    const bytes = Buffer.alloc(1024 * 1024);
    const { selected } = await setup(bytes);
    const stage = await mkdtemp(path.join(root, 'stage-'));
    await writeFile(path.join(selected.workspaceCwd, report), bytes);
    const opened = vi.spyOn(fs, 'createReadStream');
    const stream = await exportHistory(
      { runtime: selected, assertCurrent: () => {} },
      sessionId,
      stage,
    );
    const current = opened.mock.results.findLast(
      (result) =>
        result.type === 'return' && result.value.path === path.join(stage, '0'),
    );
    expect(current?.type).toBe('return');
    if (current?.type !== 'return') throw new Error('Expected a staged reader');
    const reader = current.value;
    await once(reader, 'readable');
    stream.destroy();
    await vi.waitFor(() => expect(reader.closed).toBe(true));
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
