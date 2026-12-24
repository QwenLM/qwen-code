/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import supertest from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHttpManagedSessionStores } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { HOSTED_SESSION_IMPORT_PREFIX } from './hosted-harness-contract.js';
import type { HostedSessionImportController } from './hosted-session-import.js';
import {
  createTestHarnessApp,
  FakeImportBackend,
  jsonResponse,
  makeStartBody,
  postStart,
  sampleMultiTurnJsonl,
  TEST_BOOT_ID,
  TEST_IMPORT_ID,
  TEST_IMPORT_TOKEN,
  TEST_PRESIGNED_URL,
  TEST_SESSION_ID,
  TEST_STORE_BASE_URL,
  TEST_TENANT_ID,
  TEST_WORKSPACE_ID,
  TEST_WRITER_TOKEN,
} from './hosted-session-import.test-helper.js';

const controllers = new Set<HostedSessionImportController>();

afterEach(async () => {
  await Promise.all([...controllers].map((controller) => controller.close()));
  controllers.clear();
});

describe('Hosted Harness JSONL session import worker', () => {
  it('enforces contract headers, payload validation, draining, and concurrency caps', async () => {
    const data = sampleMultiTurnJsonl();
    let releaseBatch!: () => void;
    const blockBatch = new Promise<void>((resolve) => {
      releaseBatch = resolve;
    });
    const backend = new FakeImportBackend(data);
    backend.publicBatchHandler = async (body) => {
      await blockBatch;
      return jsonResponse({
        nextPublicBatchIndex: Number(body['batchIndex']) + 1,
        lastPublicSequence: 10,
      });
    };
    const { app, controller, setAccepting, activeOperations } =
      createTestHarnessApp(backend, controllers, { maxConcurrentImports: 1 });

    // Missing contract headers → 426.
    const missingHeader = await supertest(app)
      .post(`${HOSTED_SESSION_IMPORT_PREFIX}/start`)
      .send(makeStartBody(data));
    expect(missingHeader.status).toBe(426);

    // Unknown field → 400.
    const badField = await postStart(
      app,
      makeStartBody(data, { unexpected: true }),
    );
    expect(badField.status).toBe(400);
    expect(badField.body.code).toBe('invalid_hosted_session_import');

    // Non-HTTPS remote source URL → 400.
    const badSourceUrl = await postStart(
      app,
      makeStartBody(data, {
        source: { url: 'http://oss.example.com/a.jsonl', byteLength: 10 },
      }),
    );
    expect(badSourceUrl.status).toBe(400);

    // Path traversal on internalSourcePath → 400.
    const escapingPath = await postStart(
      app,
      makeStartBody(data, {
        source: {
          internalSourcePath:
            '/internal/managed-session-store/v1/session-imports/../../secrets',
          byteLength: 10,
        },
      }),
    );
    expect(escapingPath.status).toBe(400);

    // Mismatched store.writerId → 409 hosted_harness_generation_mismatch.
    const wrongWriter = await postStart(
      app,
      makeStartBody(data, {
        store: {
          baseUrl: TEST_STORE_BASE_URL,
          tenantId: TEST_TENANT_ID,
          workspaceId: TEST_WORKSPACE_ID,
          writerId: '22222222-2222-4222-8222-222222222222',
          writerToken: TEST_WRITER_TOKEN,
          leaseDurationMs: 60_000,
        },
      }),
    );
    expect(wrongWriter.status).toBe(409);
    expect(wrongWriter.body.code).toBe('hosted_harness_generation_mismatch');

    // Draining Harness refuses new start with 409 and advertises 0 freeSlots.
    setAccepting(false);
    expect(controller.freeSlots()).toBe(0);
    const draining = await postStart(app, makeStartBody(data));
    expect(draining.status).toBe(409);
    expect(draining.body.code).toBe('hosted_harness_quiescing');

    // Resume accepting; admit first job and verify immediate 202 + dedup + busy cap.
    setAccepting(true);
    expect(controller.freeSlots()).toBe(1);
    const started = await postStart(app, makeStartBody(data));
    expect(started.status).toBe(202);
    expect(started.body).toEqual({
      accepted: true,
      importId: TEST_IMPORT_ID,
      claimGeneration: 1,
    });
    expect(controller.freeSlots()).toBe(0);
    expect(controller.activeCount()).toBe(1);
    expect(activeOperations()).toBe(1);

    // Same (importId, claimGeneration) deduplicates idempotently.
    const dup = await postStart(app, makeStartBody(data));
    expect(dup.status).toBe(202);
    expect(dup.body.deduplicated).toBe(true);

    // Different import exceeds maxConcurrentImports=1 → 503.
    const busy = await postStart(
      app,
      makeStartBody(data, { importId: 'imp_other' }),
    );
    expect(busy.status).toBe(503);
    expect(busy.body.code).toBe('hosted_session_import_busy');

    releaseBatch();
    await vi.waitFor(() => expect(backend.completions).toHaveLength(1));
    await vi.waitFor(() => expect(controller.activeCount()).toBe(0));
    expect(controller.freeSlots()).toBe(1);
    expect(activeOperations()).toBe(0);
  });

  it('runs end-to-end import, seals a cold-loadable hot journal, and projects post-compaction history', async () => {
    const data = sampleMultiTurnJsonl();
    const backend = new FakeImportBackend(data);
    const { app } = createTestHarnessApp(backend, controllers);

    const res = await postStart(app, makeStartBody(data));
    expect(res.status).toBe(202);

    await vi.waitFor(() => expect(backend.completions).toHaveLength(1));
    expect(backend.failures).toHaveLength(0);
    expect(backend.sealCount).toBe(1);
    expect(backend.state).toBe('SEALED');

    const completion = backend.completions[0]!;
    expect(completion).toMatchObject({
      workspaceId: TEST_WORKSPACE_ID,
      claimGeneration: 1,
      sourceSha256: createHash('sha256').update(data).digest('hex'),
      totalBytes: data.byteLength,
      resolvedTitle: 'Imported Cloud Debug',
      resolvedTitleSource: 'manual',
      totalTurns: 2,
      hotStartTurnIndex: 1,
      hotBoundaryKind: 'source_chat_compression',
      report: {
        sourceSessionId: 'orig-session-1',
        hotTurns: 1,
        coldTurns: 1,
        hotBoundaryKind: 'source_chat_compression',
        closedDanglingToolCalls: 1,
      },
    });
    expect(Number(completion['committedSequence'])).toBeGreaterThan(0);
    expect(String(completion['committedPrefixHash'])).toMatch(
      /^[0-9a-f]{64}$/u,
    );

    // Public batches include both cold and hot turns with O(1) tool details.
    expect(backend.publicBatches).toHaveLength(1);
    const batch = backend.publicBatches[0]!;
    expect((batch['turns'] as unknown[]).length).toBe(2);
    expect(batch['closedDanglingToolCalls']).toBe(1);
    expect(batch['closedDanglingToolCallsByTurn']).toEqual({ '1': 1 });

    // Real cold-load verification: open the sealed session via HttpManagedSessionStore
    // and assert restoreBundle() is 'ok', harnessRunAuthorization() is 'runnable',
    // and post-compaction model history includes the compressed summary + hot turn.
    const sessionKey = {
      tenantId: TEST_TENANT_ID,
      workspaceId: TEST_WORKSPACE_ID,
      sessionId: TEST_SESSION_ID,
    };
    const reopenedStores = createHttpManagedSessionStores({
      baseUrl: TEST_STORE_BASE_URL,
      sessionKey,
      writerId: TEST_BOOT_ID,
      writerToken: TEST_WRITER_TOKEN,
      fetchFn: backend.fetch,
    });
    const reopened = await openManagedSession({
      runtimeBaseDir: '/workspace',
      transcriptPath: '',
      sessionId: TEST_SESSION_ID,
      sessionKey,
      cwd: '/workspace',
      version: 'hosted-harness/1',
      workerId: TEST_BOOT_ID,
      activationLeaseDurationMs: 60_000,
      journalStore: reopenedStores.journalStore,
      resourceStore: reopenedStores.resourceStore,
    });
    try {
      const bundle = await reopened.authority.restoreBundle();
      expect(bundle.restoreBasis).toBe('checkpoint');
      expect(bundle.recoveryStatus).toBe('ok');

      const auth = await reopened.authority.harnessRunAuthorization();
      expect(auth.status).toBe('runnable');
      if (auth.status === 'runnable') {
        expect(auth.checkpoint.continuation.phase).toBe('before_model');
      }

      const modelRecords = await reopened.sink.projectModelRecords(undefined, {
        fromLastCompaction: true,
      });
      expect(modelRecords.some((r) => r.subtype === 'chat_compression')).toBe(
        true,
      );
      expect(
        modelRecords.some(
          (r) =>
            r.type === 'user' &&
            r.message?.parts?.some((p) => p.text === 'Inspect config file'),
        ),
      ).toBe(true);
      // Cold turn before chat_compression must not be in the private hot journal.
      expect(
        modelRecords.some((r) =>
          r.message?.parts?.some((p) => p.text === 'Cold turn question'),
        ),
      ).toBe(false);
      // Synthetic closure for dangling tool call is present in the hot journal.
      expect(
        modelRecords.some(
          (r) =>
            r.type === 'tool_result' &&
            r.message?.parts?.some(
              (p) => p.functionResponse?.id === 'call_dangling',
            ),
        ),
      ).toBe(true);

      const history = await reopened.sink.projectModelHistory();
      expect(history.apiHistory.length).toBeGreaterThanOrEqual(4);
    } finally {
      await reopened.close();
    }
  });

  it('falls back to the authenticated internal source proxy when presigned OSS returns 403', async () => {
    const data = sampleMultiTurnJsonl();
    const backend = new FakeImportBackend(data);
    backend.presignedStatus = 403;
    const { app } = createTestHarnessApp(backend, controllers);

    const res = await postStart(app, makeStartBody(data));
    expect(res.status).toBe(202);

    await vi.waitFor(() => expect(backend.completions).toHaveLength(1));
    expect(backend.failures).toHaveLength(0);
    expect(backend.proxySourceHeaders.length).toBeGreaterThanOrEqual(1);
    expect(backend.proxySourceHeaders[0]).toMatchObject({
      authorization: `Bearer ${TEST_IMPORT_TOKEN}`,
      tenant: TEST_TENANT_ID,
      claim: '1',
    });
  });

  it('resumes cleanly mid-INGESTING_PUBLIC and mid-INGESTING_JOURNAL without duplicating batches or events', async () => {
    const data = sampleMultiTurnJsonl();
    // 1. Mid-INGESTING_PUBLIC resume: 1 turn per batch → 2 public batches.
    const backendPublic = new FakeImportBackend(data);
    let releaseBatch1!: () => void;
    let batch1Started!: () => void;
    const batch1Gate = new Promise<void>((resolve) => {
      releaseBatch1 = resolve;
    });
    const batch1Reached = new Promise<void>((resolve) => {
      batch1Started = resolve;
    });
    backendPublic.publicBatchHandler = async (body) => {
      if (Number(body['batchIndex']) === 1) {
        batch1Started();
        await batch1Gate;
      }
      return jsonResponse({
        nextPublicBatchIndex: Number(body['batchIndex']) + 1,
        lastPublicSequence: (Number(body['batchIndex']) + 1) * 5,
      });
    };
    const harness1 = createTestHarnessApp(backendPublic, controllers);
    const start1 = await postStart(
      harness1.app,
      makeStartBody(data, { limits: { publicBatchTurns: 1 } }),
    );
    expect(start1.status).toBe(202);
    await batch1Reached;
    const closing1 = harness1.controller.close();
    releaseBatch1();
    await closing1;
    expect(backendPublic.completions).toHaveLength(0);
    expect(backendPublic.failures).toHaveLength(0);

    const batch0 = backendPublic.publicBatches[0]!;
    expect(batch0['batchIndex']).toBe(0);

    // Worker 2 resumes from nextPublicBatchIndex = 1 with priorCounts from batch 0.
    backendPublic.publicBatchHandler = undefined;
    backendPublic.publicBatches.length = 0;
    const harness2 = createTestHarnessApp(backendPublic, controllers);
    const start2 = await postStart(
      harness2.app,
      makeStartBody(data, {
        claimGeneration: 2,
        limits: { publicBatchTurns: 1 },
        checkpoint: {
          phase: 'INGESTING_PUBLIC',
          nextPublicBatchIndex: 1,
          lastPublicSequence: 5,
          nextHotRecordIndex: 0,
          journalRevision: 0,
          priorCounts: {
            truncatedDisplayItems: batch0['truncatedDisplayItems'],
            truncatedDisplayTurns: batch0['truncatedDisplayTurns'],
            closedDanglingToolCalls: batch0['closedDanglingToolCalls'],
            closedDanglingToolCallsByTurn:
              batch0['closedDanglingToolCallsByTurn'],
          },
        },
      }),
    );
    expect(start2.status).toBe(202);
    await vi.waitFor(() => expect(backendPublic.completions).toHaveLength(1));
    expect(backendPublic.publicBatches.map((b) => b['batchIndex'])).toEqual([
      1,
    ]);
    expect(backendPublic.completions[0]!['report']).toMatchObject({
      hotTurns: 1,
      coldTurns: 1,
      closedDanglingToolCalls: 1,
    });

    // 2. Mid-INGESTING_JOURNAL resume: kill worker 3 right as revision 5 starts,
    //    then resume with worker 4 starting at nextHotRecordIndex = 0.
    const backendJournal = new FakeImportBackend(data);
    let rev5Reached!: () => void;
    let releaseRev5!: () => void;
    const rev5Arrived = new Promise<void>((resolve) => {
      rev5Reached = resolve;
    });
    const rev5Gate = new Promise<void>((resolve) => {
      releaseRev5 = resolve;
    });
    backendJournal.commitTransactionHook = async (_body, nextRevision) => {
      if (nextRevision === 5) {
        rev5Reached();
        await rev5Gate;
        return jsonResponse(
          { error: { code: 'managed_session_writer_conflict' } },
          409,
        );
      }
      return undefined;
    };
    const harness3 = createTestHarnessApp(backendJournal, controllers);
    const start3 = await postStart(harness3.app, makeStartBody(data));
    expect(start3.status).toBe(202);
    await rev5Arrived;
    const closing3 = harness3.controller.close();
    releaseRev5();
    await closing3;
    expect(backendJournal.completions).toHaveLength(0);
    expect(backendJournal.failures).toHaveLength(0);
    expect(backendJournal.transactions.length).toBe(4);
    const priorBatch0 = backendJournal.publicBatches[0]!;

    backendJournal.commitTransactionHook = undefined;
    backendJournal.publicBatches.length = 0;
    const harness4 = createTestHarnessApp(backendJournal, controllers);
    const start4 = await postStart(
      harness4.app,
      makeStartBody(data, {
        claimGeneration: 2,
        checkpoint: {
          phase: 'INGESTING_JOURNAL',
          nextPublicBatchIndex: 1,
          lastPublicSequence: 10,
          nextHotRecordIndex: 0,
          journalRevision: backendJournal.transactions.length,
          priorCounts: {
            truncatedDisplayItems: priorBatch0['truncatedDisplayItems'],
            truncatedDisplayTurns: priorBatch0['truncatedDisplayTurns'],
            closedDanglingToolCalls: priorBatch0['closedDanglingToolCalls'],
            closedDanglingToolCallsByTurn:
              priorBatch0['closedDanglingToolCallsByTurn'],
          },
        },
      }),
    );
    expect(start4.status).toBe(202);
    await vi.waitFor(() => expect(backendJournal.completions).toHaveLength(1));
    expect(backendJournal.publicBatches).toHaveLength(0);
    const contentCommands = backendJournal.transactions
      .map((tx) => `${String(tx['operation'])}:${String(tx['commandId'])}`)
      .filter(
        (key) =>
          key.startsWith('commitMessage:') ||
          key.startsWith('settleTurn:') ||
          key.startsWith('compactContext:') ||
          key.startsWith('renameSession:'),
      );
    expect(new Set(contentCommands).size).toBe(contentCommands.length);
  });

  it('aborts quietly without calling :fail on cancellation, 409 fencing, or newer claimGeneration', async () => {
    const data = sampleMultiTurnJsonl();

    // Case A: heartbeat returns { cancelled: true }.
    const cancelBackend = new FakeImportBackend(data);
    cancelBackend.publicBatchHandler = async () =>
      new Promise<Response>(() => {});
    cancelBackend.heartbeatHandler = () => jsonResponse({ cancelled: true });
    const cancelHarness = createTestHarnessApp(cancelBackend, controllers, {
      heartbeatIntervalMs: 15,
    });
    expect(
      (await postStart(cancelHarness.app, makeStartBody(data))).status,
    ).toBe(202);
    await vi.waitFor(() =>
      expect(cancelHarness.controller.activeCount()).toBe(0),
    );
    expect(cancelBackend.completions).toHaveLength(0);
    expect(cancelBackend.failures).toHaveLength(0);

    // Case B: heartbeat returns 409 import_claim_superseded.
    const hbFencedBackend = new FakeImportBackend(data);
    hbFencedBackend.publicBatchHandler = async () =>
      new Promise<Response>(() => {});
    hbFencedBackend.heartbeatHandler = () =>
      jsonResponse({ code: 'import_claim_superseded' }, 409);
    const hbFencedHarness = createTestHarnessApp(hbFencedBackend, controllers, {
      heartbeatIntervalMs: 15,
    });
    expect(
      (await postStart(hbFencedHarness.app, makeStartBody(data))).status,
    ).toBe(202);
    await vi.waitFor(() =>
      expect(hbFencedHarness.controller.activeCount()).toBe(0),
    );
    expect(hbFencedBackend.completions).toHaveLength(0);
    expect(hbFencedBackend.failures).toHaveLength(0);

    // Case C: public-batches returns 409 import_claim_superseded.
    const fencedBackend = new FakeImportBackend(data);
    fencedBackend.publicBatchHandler = () =>
      jsonResponse({ code: 'import_claim_superseded' }, 409);
    const fencedHarness = createTestHarnessApp(fencedBackend, controllers);
    expect(
      (await postStart(fencedHarness.app, makeStartBody(data))).status,
    ).toBe(202);
    await vi.waitFor(() =>
      expect(fencedHarness.controller.activeCount()).toBe(0),
    );
    expect(fencedBackend.completions).toHaveLength(0);
    expect(fencedBackend.failures).toHaveLength(0);
    expect(fencedBackend.transactions).toHaveLength(0);

    // Case D: same-pod newer claimGeneration supersedes gen 1 even at capacity=1,
    // and stale gen 1 is refused with 409 while gen 2 is active.
    const samePodBackend = new FakeImportBackend(data);
    let releaseGen1!: () => void;
    let gen1Started!: () => void;
    let releaseGen2!: () => void;
    const gen1Reached = new Promise<void>((resolve) => {
      gen1Started = resolve;
    });
    const gen1Gate = new Promise<void>((resolve) => {
      releaseGen1 = resolve;
    });
    const gen2Gate = new Promise<void>((resolve) => {
      releaseGen2 = resolve;
    });
    samePodBackend.publicBatchHandler = async (body) => {
      if (body['claimGeneration'] === 1) {
        gen1Started();
        await gen1Gate;
      } else {
        await gen2Gate;
      }
      return jsonResponse({
        nextPublicBatchIndex: Number(body['batchIndex']) + 1,
        lastPublicSequence: 10,
      });
    };
    const samePodHarness = createTestHarnessApp(samePodBackend, controllers, {
      maxConcurrentImports: 1,
    });
    expect(
      (await postStart(samePodHarness.app, makeStartBody(data))).status,
    ).toBe(202);
    await gen1Reached;
    // Admit gen 2 on the same pod; it supersedes gen 1 cleanly.
    const gen2Res = await postStart(
      samePodHarness.app,
      makeStartBody(data, { claimGeneration: 2 }),
    );
    expect(gen2Res.status).toBe(202);
    // Stale gen 1 redelivery is rejected with 409 while gen 2 is active.
    const staleGen1 = await postStart(samePodHarness.app, makeStartBody(data));
    expect(staleGen1.status).toBe(409);
    expect(staleGen1.body.code).toBe('import_claim_superseded');

    releaseGen1();
    releaseGen2();
    await vi.waitFor(() => expect(samePodBackend.completions).toHaveLength(1));
    expect(samePodBackend.completions[0]!['claimGeneration']).toBe(2);
    expect(samePodBackend.failures).toHaveLength(0);
  });

  it('reports deterministic non-retryable ManagedSessionJsonlImportError failures', async () => {
    const data = sampleMultiTurnJsonl();

    const badDigestBackend = new FakeImportBackend(data);
    const badDigestHarness = createTestHarnessApp(
      badDigestBackend,
      controllers,
    );
    const res1 = await postStart(
      badDigestHarness.app,
      makeStartBody(data, {
        source: {
          url: TEST_PRESIGNED_URL,
          byteLength: data.byteLength,
          expectedSha256: '0'.repeat(64),
        },
      }),
    );
    expect(res1.status).toBe(202);
    await vi.waitFor(() => expect(badDigestBackend.failures).toHaveLength(1));
    expect(badDigestBackend.failures[0]).toMatchObject({
      workspaceId: TEST_WORKSPACE_ID,
      claimGeneration: 1,
      failureCode: 'source_digest_mismatch',
      retryable: false,
    });
    expect(badDigestBackend.publicBatches).toHaveLength(0);
    expect(badDigestBackend.transactions).toHaveLength(0);

    const emptyData = Buffer.from('\n', 'utf8');
    const emptyBackend = new FakeImportBackend(emptyData);
    const emptyHarness = createTestHarnessApp(emptyBackend, controllers);
    const res2 = await postStart(emptyHarness.app, makeStartBody(emptyData));
    expect(res2.status).toBe(202);
    await vi.waitFor(() => expect(emptyBackend.failures).toHaveLength(1));
    expect(emptyBackend.failures[0]).toMatchObject({
      failureCode: 'empty_import_transcript',
      retryable: false,
    });
  });
});
