/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import express from 'express';
import supertest from 'supertest';
import {
  createHostedHarnessContract,
  HOSTED_HARNESS_BOOT_ID_HEADER,
  HOSTED_HARNESS_PROTOCOL_HEADER,
  HOSTED_SESSION_IMPORT_PREFIX,
} from './hosted-harness-contract.js';
import {
  registerHostedSessionImport,
  type HostedSessionImportController,
  type HostedSessionImportOptions,
} from './hosted-session-import.js';

export const TEST_DIGEST = `sha256:${'a'.repeat(64)}`;
export const TEST_BOOT_ID = '11111111-1111-4111-8111-111111111111';
export const TEST_SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';
export const TEST_TENANT_ID = 'tenant-a';
export const TEST_WORKSPACE_ID = 'ws-a';
export const TEST_IMPORT_ID = 'imp_019abcdef';
export const TEST_WRITER_TOKEN = 'w'.repeat(40);
export const TEST_IMPORT_TOKEN = 'i'.repeat(40);
export const TEST_STORE_BASE_URL = 'http://127.0.0.1:18080';
export const TEST_PRESIGNED_URL =
  'http://127.0.0.1:19000/staging/session.jsonl?sig=secret';

export const testContract = createHostedHarnessContract(
  TEST_DIGEST,
  TEST_BOOT_ID,
  [],
  'pod-a',
  true,
);

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'content-type': 'application/json',
    },
  });
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

export function makeJsonl(
  records: ReadonlyArray<Record<string, unknown>>,
): Buffer {
  return Buffer.from(
    `${records.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
    'utf8',
  );
}

export function sampleMultiTurnJsonl(): Buffer {
  return makeJsonl([
    {
      uuid: 'u1',
      parentUuid: null,
      sessionId: 'orig-session-1',
      timestamp: '2026-06-01T10:00:00.000Z',
      type: 'user',
      cwd: '/workspace',
      version: '0.30.0',
      message: { role: 'user', parts: [{ text: 'Cold turn question' }] },
    },
    {
      uuid: 'a1',
      parentUuid: 'u1',
      sessionId: 'orig-session-1',
      timestamp: '2026-06-01T10:00:05.000Z',
      type: 'assistant',
      cwd: '/workspace',
      version: '0.30.0',
      message: { role: 'model', parts: [{ text: 'Cold turn answer' }] },
    },
    {
      uuid: 'c1',
      parentUuid: 'a1',
      sessionId: 'orig-session-1',
      timestamp: '2026-06-01T10:01:00.000Z',
      type: 'system',
      subtype: 'chat_compression',
      cwd: '/workspace',
      version: '0.30.0',
      systemPayload: {
        originalTokenCount: 5000,
        newTokenCount: 400,
        compressedHistory: [
          {
            role: 'user',
            parts: [{ text: 'Summary of earlier cold turn.' }],
          },
          {
            role: 'model',
            parts: [{ text: 'Understood, continuing from summary.' }],
          },
        ],
      },
    },
    {
      uuid: 't1',
      parentUuid: 'c1',
      sessionId: 'orig-session-1',
      timestamp: '2026-06-01T10:01:10.000Z',
      type: 'system',
      subtype: 'custom_title',
      cwd: '/workspace',
      version: '0.30.0',
      systemPayload: {
        customTitle: 'Imported Cloud Debug',
        titleSource: 'manual',
      },
    },
    {
      uuid: 'u2',
      parentUuid: 't1',
      sessionId: 'orig-session-1',
      timestamp: '2026-06-01T10:02:00.000Z',
      type: 'user',
      cwd: '/workspace',
      version: '0.30.0',
      message: { role: 'user', parts: [{ text: 'Inspect config file' }] },
    },
    {
      uuid: 'a2',
      parentUuid: 'u2',
      sessionId: 'orig-session-1',
      timestamp: '2026-06-01T10:02:02.000Z',
      type: 'assistant',
      cwd: '/workspace',
      version: '0.30.0',
      message: {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'call_1',
              name: 'read_file',
              args: { path: 'app.ts' },
            },
          },
        ],
      },
    },
    {
      uuid: 'tr2',
      parentUuid: 'a2',
      sessionId: 'orig-session-1',
      timestamp: '2026-06-01T10:02:03.000Z',
      type: 'tool_result',
      cwd: '/workspace',
      version: '0.30.0',
      message: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call_1',
              name: 'read_file',
              response: { output: 'export const ok = true;' },
            },
          },
        ],
      },
    },
    {
      uuid: 'a2b',
      parentUuid: 'tr2',
      sessionId: 'orig-session-1',
      timestamp: '2026-06-01T10:02:05.000Z',
      type: 'assistant',
      cwd: '/workspace',
      version: '0.30.0',
      message: {
        role: 'model',
        parts: [
          { text: 'Starting follow-up check.' },
          {
            functionCall: {
              id: 'call_dangling',
              name: 'run_shell',
              args: { command: 'npm test' },
            },
          },
        ],
      },
    },
  ]);
}

function serveBytesWithRange(
  data: Buffer,
  rangeHeader: string | null,
): Response {
  if (!rangeHeader) {
    return new Response(new Uint8Array(data), {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(data.byteLength),
      },
    });
  }
  const match = /^bytes=(\d+)-(\d+)$/u.exec(rangeHeader.trim());
  if (!match) {
    return new Response(null, { status: 416 });
  }
  const start = Number(match[1]);
  const end = Math.min(Number(match[2]), data.byteLength - 1);
  if (start > end || start >= data.byteLength) {
    return new Response(null, { status: 416 });
  }
  const slice = data.subarray(start, end + 1);
  return new Response(new Uint8Array(slice), {
    status: 206,
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(slice.byteLength),
      'content-range': `bytes ${start}-${end}/${data.byteLength}`,
    },
  });
}

export class FakeImportBackend {
  state = 'SEALED';
  writerGeneration = 0;
  committedSequence = 0;
  lastCommitDigest: string | null = null;
  activationEpoch = 0;
  sealCount = 0;
  private leaseUntil = 0;
  private activeWriterId: string | undefined;
  private activeWriterToken: string | null = null;

  readonly transactions: Array<Record<string, unknown>> = [];
  private readonly committedCommands = new Map<
    string,
    { contentDigest: unknown; receipt: Record<string, unknown> }
  >();
  readonly resources = new Map<
    string,
    { bytes: Buffer; kind: string; schemaVersion: number; digest: string }
  >();
  private readonly resourceAllocations = new Map<
    string,
    { kind: string; schemaVersion: number; byteLength: number; digest: string }
  >();
  private readonly resourceUploads = new Map<string, Buffer>();

  readonly heartbeats: Array<Record<string, unknown>> = [];
  readonly publicBatches: Array<Record<string, unknown>> = [];
  readonly completions: Array<Record<string, unknown>> = [];
  readonly failures: Array<Record<string, unknown>> = [];
  readonly proxySourceHeaders: Array<Record<string, string | null>> = [];
  presignedCalls = 0;
  proxySourceCalls = 0;

  presignedStatus: number | undefined;
  presignedHandler?: (info: {
    range: string | null;
    count: number;
  }) => Response | Promise<Response>;
  proxySourceHandler?: (info: {
    range: string | null;
    count: number;
  }) => Response | Promise<Response>;
  heartbeatHandler?: (
    body: Record<string, unknown>,
    count: number,
  ) => Response | Promise<Response>;
  publicBatchHandler?: (
    body: Record<string, unknown>,
    count: number,
  ) => Response | Promise<Response>;
  commitTransactionHook?: (
    body: Record<string, unknown>,
    count: number,
  ) => Response | undefined | Promise<Response | undefined>;

  constructor(readonly sourceData: Buffer) {}

  expireActiveLease(): void {
    this.leaseUntil = 0;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const signal = init?.signal ?? undefined;
    signal?.throwIfAborted();
    const run = this.handleFetch(input, init);
    if (!signal) return run;
    return new Promise<Response>((resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      run.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  };

  private readonly handleFetch: typeof fetch = async (input, init) => {
    const url = new URL(requestUrl(input));
    const headers = new Headers(init?.headers);

    if (url.origin === 'http://127.0.0.1:19000') {
      this.presignedCalls += 1;
      if (this.presignedHandler) {
        return this.presignedHandler({
          range: headers.get('range'),
          count: this.presignedCalls,
        });
      }
      if (this.presignedStatus !== undefined) {
        return new Response('forbidden', { status: this.presignedStatus });
      }
      return serveBytesWithRange(this.sourceData, headers.get('range'));
    }

    const importPrefix = `/internal/managed-session-store/v1/session-imports/${TEST_IMPORT_ID}`;
    if (url.pathname.startsWith(importPrefix)) {
      const suffix = url.pathname.slice(importPrefix.length);
      if (suffix === '/source') {
        this.proxySourceCalls += 1;
        this.proxySourceHeaders.push({
          authorization: headers.get('authorization'),
          tenant: headers.get('x-qwen-tenant-id'),
          claim: headers.get('x-qwen-import-claim-generation'),
          range: headers.get('range'),
        });
        if (this.proxySourceHandler) {
          return this.proxySourceHandler({
            range: headers.get('range'),
            count: this.proxySourceCalls,
          });
        }
        return serveBytesWithRange(this.sourceData, headers.get('range'));
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<
        string,
        unknown
      >;
      if (suffix === '/heartbeat') {
        this.heartbeats.push(body);
        if (this.heartbeatHandler) {
          return this.heartbeatHandler(body, this.heartbeats.length);
        }
        return jsonResponse({
          cancelled: false,
          leaseUntil: Date.now() + 60_000,
        });
      }
      if (suffix === '/public-batches') {
        this.publicBatches.push(body);
        if (this.publicBatchHandler) {
          return this.publicBatchHandler(body, this.publicBatches.length);
        }
        return jsonResponse({
          nextPublicBatchIndex: Number(body['batchIndex']) + 1,
          lastPublicSequence: this.publicBatches.length * 10,
          replayed: false,
        });
      }
      if (suffix === ':complete') {
        this.completions.push(body);
        return jsonResponse({ ok: true });
      }
      if (suffix === ':fail') {
        this.failures.push(body);
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ code: 'not_found' }, 404);
    }

    const sessionPrefix = `/internal/managed-session-store/v1/sessions/${TEST_SESSION_ID}`;
    if (url.pathname.startsWith(sessionPrefix)) {
      const suffix = url.pathname.slice(sessionPrefix.length);
      if (suffix === '/writers:acquire') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<
          string,
          unknown
        >;
        const writerId = String(body['writerId']);
        const token = headers.get('x-qwen-managed-writer-token');
        const leaseActive =
          this.state === 'ACTIVE' && Date.now() < this.leaseUntil;
        if (leaseActive) {
          if (
            writerId === this.activeWriterId &&
            token === this.activeWriterToken
          ) {
            this.leaseUntil = Date.now() + 300_000;
            return jsonResponse({
              writerGeneration: this.writerGeneration,
              leaseUntil: this.leaseUntil,
              journalRevision: this.transactions.length,
              committedSequence: this.committedSequence,
              ...(this.lastCommitDigest === null
                ? {}
                : { lastCommitDigest: this.lastCommitDigest }),
              activationEpoch: this.activationEpoch,
              state: this.state,
              replayed: true,
            });
          }
          return jsonResponse(
            {
              error: {
                code: 'managed_session_writer_conflict',
                message: 'Writer lease is currently held.',
              },
            },
            409,
          );
        }
        this.writerGeneration += 1;
        this.state = 'ACTIVE';
        this.leaseUntil = Date.now() + 300_000;
        this.activeWriterId = writerId;
        this.activeWriterToken = token;
        return jsonResponse({
          writerGeneration: this.writerGeneration,
          leaseUntil: this.leaseUntil,
          journalRevision: this.transactions.length,
          committedSequence: this.committedSequence,
          ...(this.lastCommitDigest === null
            ? {}
            : { lastCommitDigest: this.lastCommitDigest }),
          activationEpoch: this.activationEpoch,
          state: this.state,
          replayed: false,
        });
      }
      if (suffix === '/writers:renew') {
        return jsonResponse({
          writerGeneration: this.writerGeneration,
          leaseUntil: Date.now() + 300_000,
          journalRevision: this.transactions.length,
          committedSequence: this.committedSequence,
          ...(this.lastCommitDigest === null
            ? {}
            : { lastCommitDigest: this.lastCommitDigest }),
          activationEpoch: this.activationEpoch,
          state: this.state,
        });
      }
      if (suffix === '/writers:seal') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<
          string,
          unknown
        >;
        if (Number(body['writerGeneration']) !== this.writerGeneration) {
          return jsonResponse(
            { error: { code: 'managed_session_writer_conflict' } },
            409,
          );
        }
        this.sealCount += 1;
        this.state = 'SEALED';
        this.leaseUntil = 0;
        return jsonResponse({
          writerGeneration: this.writerGeneration,
          state: 'SEALED',
          replayed: false,
        });
      }
      if (suffix === '/restore') {
        return jsonResponse({
          state: this.state,
          activityDiagnostics: false,
          writerGeneration: this.writerGeneration,
          journalRevision: this.transactions.length,
          committedSequence: this.committedSequence,
          ...(this.lastCommitDigest === null
            ? {}
            : { lastCommitDigest: this.lastCommitDigest }),
          activationEpoch: this.activationEpoch,
          compactedThroughRevision: 0,
          recoveryStatus: 'READY',
        });
      }
      if (suffix === '/transactions') {
        const after = Number(url.searchParams.get('afterRevision') ?? 0);
        const limit = Number(url.searchParams.get('limit') ?? 1000);
        const page = this.transactions.slice(after, after + limit);
        return jsonResponse({
          transactions: page,
          nextRevision: after + page.length,
          hasMore: after + page.length < this.transactions.length,
        });
      }
      if (
        suffix === '/transactions:commit' ||
        suffix === '/transactions:commit-v2'
      ) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<
          string,
          unknown
        >;
        if (this.commitTransactionHook) {
          const override = await this.commitTransactionHook(
            body,
            this.transactions.length + 1,
          );
          if (override) return override;
        }
        if (
          this.state !== 'ACTIVE' ||
          Number(body['writerGeneration']) !== this.writerGeneration
        ) {
          return jsonResponse(
            { error: { code: 'managed_session_writer_conflict' } },
            409,
          );
        }
        const cmdKey = `${String(body['operation'])}:${String(body['commandId'])}`;
        const existingCmd = this.committedCommands.get(cmdKey);
        if (existingCmd !== undefined) {
          if (existingCmd.contentDigest !== body['contentDigest']) {
            return jsonResponse(
              { error: { code: 'managed_session_idempotency_conflict' } },
              409,
            );
          }
          return jsonResponse({ ...existingCmd.receipt, replayed: true });
        }
        if (
          Number(body['expectedJournalRevision']) !==
            this.transactions.length ||
          Number(body['expectedCommittedSequence']) !==
            this.committedSequence ||
          (body['previousCommitDigest'] ?? null) !== this.lastCommitDigest
        ) {
          return jsonResponse(
            { error: { code: 'managed_session_writer_conflict' } },
            409,
          );
        }
        const resources = (body['resources'] ?? []) as Array<
          Record<string, unknown>
        >;
        for (const resource of resources) {
          const resourceId = String(resource['resourceId']);
          const encoded = resource['bytesBase64'];
          if (typeof encoded === 'string') {
            this.resources.set(resourceId, {
              bytes: Buffer.from(encoded, 'base64'),
              kind: String(resource['kind']),
              schemaVersion: Number(resource['schemaVersion']),
              digest: String(resource['digest']),
            });
          } else if (!this.resources.has(resourceId)) {
            return jsonResponse(
              { error: { code: 'managed_session_resource_missing' } },
              409,
            );
          }
        }
        const journalRevision = this.transactions.length + 1;
        const recordBytes = Buffer.from(
          String(body['recordBytesBase64']),
          'base64',
        );
        this.transactions.push({
          journalRevision,
          transactionId: body['transactionId'],
          operation: body['operation'],
          commandId: body['commandId'],
          contentDigest: body['contentDigest'],
          firstSequence: body['firstSequence'],
          lastSequence: body['lastSequence'],
          eventCount: body['eventCount'],
          eventsDigest: body['eventsDigest'],
          previousCommitDigest: body['previousCommitDigest'],
          commitDigest: body['commitDigest'],
          writerGeneration: body['writerGeneration'],
          activationEpoch: body['activationEpoch'],
          latestCheckpointResourceId: body['latestCheckpointResourceId'],
          recordEncoding: 'identity',
          recordBytesBase64: body['recordBytesBase64'],
          byteLength: recordBytes.byteLength,
          recordDigest: body['recordDigest'],
        });
        this.committedSequence = Number(body['lastSequence']);
        this.lastCommitDigest = (body['commitDigest'] as string | null) ?? null;
        this.activationEpoch = Number(body['activationEpoch']);
        const receipt = {
          journalRevision,
          transactionId: body['transactionId'],
          commandId: body['commandId'],
          operation: body['operation'],
          firstSequence: body['firstSequence'],
          lastSequence: body['lastSequence'],
          committedSequence: body['lastSequence'],
          commitDigest: body['commitDigest'],
          replayed: false,
        };
        if (typeof body['commandId'] === 'string') {
          this.committedCommands.set(cmdKey, {
            contentDigest: body['contentDigest'],
            receipt,
          });
        }
        return jsonResponse(receipt);
      }
      if (suffix === '/resources:allocate') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<
          string,
          unknown
        >;
        this.resourceAllocations.set(String(body['resourceId']), {
          kind: String(body['kind']),
          schemaVersion: Number(body['schemaVersion']),
          byteLength: Number(body['byteLength']),
          digest: String(body['digest']),
        });
        return jsonResponse({ resourceId: body['resourceId'] });
      }
      if (suffix.startsWith('/resources/') && suffix.endsWith(':upload')) {
        const resourceId = decodeURIComponent(
          suffix.slice('/resources/'.length, -':upload'.length),
        );
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<
          string,
          unknown
        >;
        this.resourceUploads.set(
          resourceId,
          Buffer.from(String(body['bytesBase64']), 'base64'),
        );
        return jsonResponse({ resourceId });
      }
      if (suffix.startsWith('/resources/') && suffix.endsWith(':finalize')) {
        const resourceId = decodeURIComponent(
          suffix.slice('/resources/'.length, -':finalize'.length),
        );
        const alloc = this.resourceAllocations.get(resourceId)!;
        const bytes = this.resourceUploads.get(resourceId)!;
        this.resources.set(resourceId, {
          bytes,
          kind: alloc.kind,
          schemaVersion: alloc.schemaVersion,
          digest: alloc.digest,
        });
        return jsonResponse({ resourceId });
      }
      if (suffix.startsWith('/resources/')) {
        const resourceId = decodeURIComponent(
          suffix.slice('/resources/'.length),
        );
        const res = this.resources.get(resourceId);
        if (!res) return jsonResponse({ code: 'not_found' }, 404);
        return new Response(new Uint8Array(res.bytes), {
          status: 200,
          headers: {
            'Cache-Control': 'no-store',
            'content-type': 'application/octet-stream',
            'X-Qwen-Resource-Kind': res.kind,
            'X-Qwen-Resource-Schema-Version': String(res.schemaVersion),
            'X-Qwen-Resource-Digest': res.digest,
          },
        });
      }
    }

    return jsonResponse({ code: 'not_found', path: url.pathname }, 404);
  };
}

export function makeStartBody(
  sourceData: Buffer,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    importId: TEST_IMPORT_ID,
    tenantId: TEST_TENANT_ID,
    workspaceId: TEST_WORKSPACE_ID,
    sessionId: TEST_SESSION_ID,
    claimGeneration: 1,
    importToken: TEST_IMPORT_TOKEN,
    source: {
      url: TEST_PRESIGNED_URL,
      internalSourcePath: `/internal/managed-session-store/v1/session-imports/${TEST_IMPORT_ID}/source`,
      byteLength: sourceData.byteLength,
      expectedSha256: createHash('sha256').update(sourceData).digest('hex'),
    },
    sessionConfig: {
      cwd: '/workspace',
      version: 'hosted-harness/1',
      createdAtMs: Date.UTC(2026, 5, 1, 10, 0, 0),
      definition: { toolProfile: 'hosted-workspace-files/1' },
    },
    store: {
      baseUrl: TEST_STORE_BASE_URL,
      tenantId: TEST_TENANT_ID,
      workspaceId: TEST_WORKSPACE_ID,
      writerId: TEST_BOOT_ID,
      writerToken: TEST_WRITER_TOKEN,
      leaseDurationMs: 60_000,
    },
    ...overrides,
  };
}

export function createTestHarnessApp(
  backend: FakeImportBackend,
  controllers: Set<HostedSessionImportController>,
  options: HostedSessionImportOptions = {},
) {
  const app = express();
  let accepting = true;
  let operations = 0;
  const controller = registerHostedSessionImport(
    app,
    testContract,
    {
      accepting: () => accepting,
      beginOperation: () => {
        operations += 1;
        let done = false;
        return () => {
          if (done) return;
          done = true;
          operations -= 1;
        };
      },
    },
    {
      fetchFn: backend.fetch,
      heartbeatIntervalMs: 25,
      retryDelayMs: 5,
      ...options,
    },
  );
  controllers.add(controller);
  return {
    app,
    controller,
    setAccepting: (value: boolean) => {
      accepting = value;
    },
    activeOperations: () => operations,
  };
}

export function postStart(app: express.Express, body: Record<string, unknown>) {
  return supertest(app)
    .post(`${HOSTED_SESSION_IMPORT_PREFIX}/start`)
    .set(HOSTED_HARNESS_PROTOCOL_HEADER, '1')
    .set(HOSTED_HARNESS_BOOT_ID_HEADER, TEST_BOOT_ID)
    .send(body);
}
