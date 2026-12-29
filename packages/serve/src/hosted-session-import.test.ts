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

    // Limits and source byteLength ceilings → 400.
    const hugeBytes = await postStart(
      app,
      makeStartBody(data, {
        source: { url: TEST_PRESIGNED_URL, byteLength: 2 * 1024 ** 3 },
      }),
    );
    expect(hugeBytes.status).toBe(400);
    const hugeLineLimit = await postStart(
      app,
      makeStartBody(data, {
        limits: { maxLineBytes: 64 * 1024 * 1024 },
      }),
    );
    expect(hugeLineLimit.status).toBe(400);
    const invalidDateMs = await postStart(
      app,
      makeStartBody(data, {
        sessionConfig: {
          cwd: '/workspace',
          createdAtMs: 9_000_000_000_000_000,
        },
      }),
    );
    expect(invalidDateMs.status).toBe(400);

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

    // Different tenant/session scope reusing the same importId must NOT dedup
    // or supersede the active scope (with capacity=1 it hits busy 503 instead).
    const otherScope = await postStart(
      app,
      makeStartBody(data, {
        tenantId: 'tenant-other',
        claimGeneration: 5,
        store: {
          baseUrl: TEST_STORE_BASE_URL,
          tenantId: 'tenant-other',
          workspaceId: TEST_WORKSPACE_ID,
          writerId: TEST_BOOT_ID,
          writerToken: TEST_WRITER_TOKEN,
          leaseDurationMs: 60_000,
        },
      }),
    );
    expect(otherScope.status).toBe(503);
    expect(otherScope.body.code).toBe('hosted_session_import_busy');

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

    // Post-completion tombstone three-way check: equal deduplicates (202),
    // strictly newer re-runs and seals, and older is fenced with 409.
    const postCompleteDup = await postStart(app, makeStartBody(data));
    expect(postCompleteDup.status).toBe(202);
    expect(postCompleteDup.body.deduplicated).toBe(true);
    expect(backend.completions).toHaveLength(1);
    expect(backend.sealCount).toBe(1);

    const postCompleteNewer = await postStart(
      app,
      makeStartBody(data, { claimGeneration: 2 }),
    );
    expect(postCompleteNewer.status).toBe(202);
    expect(postCompleteNewer.body.deduplicated).toBeUndefined();
    await vi.waitFor(() => expect(backend.completions).toHaveLength(2));
    expect(backend.sealCount).toBe(2);

    const postCompleteStale = await postStart(app, makeStartBody(data));
    expect(postCompleteStale.status).toBe(409);
    expect(postCompleteStale.body.code).toBe('import_claim_superseded');

    // insecureOrigin matching origin is admitted; mismatched HTTP store/source are 400.
    const originBackend = new FakeImportBackend(data);
    const originHarness = createTestHarnessApp(originBackend, controllers, {
      insecureOrigin: 'http://control-plane.internal:8080',
    });
    const mismatchedStore = await postStart(
      originHarness.app,
      makeStartBody(data, {
        store: {
          baseUrl: 'http://other.internal:8080',
          tenantId: TEST_TENANT_ID,
          workspaceId: TEST_WORKSPACE_ID,
          writerId: TEST_BOOT_ID,
          writerToken: TEST_WRITER_TOKEN,
          allowInsecureHttp: true,
          leaseDurationMs: 60_000,
        },
      }),
    );
    expect(mismatchedStore.status).toBe(400);
    const mismatchedSource = await postStart(
      originHarness.app,
      makeStartBody(data, {
        source: {
          url: 'http://other.internal:8080/staging/a.jsonl',
          byteLength: data.byteLength,
        },
      }),
    );
    expect(mismatchedSource.status).toBe(400);
    const matchedOrigin = await postStart(
      originHarness.app,
      makeStartBody(data, {
        source: {
          url: 'http://control-plane.internal:8080/internal/managed-session-store/v1/session-imports/imp_019abcdef/source',
          internalSourcePath: `/internal/managed-session-store/v1/session-imports/${TEST_IMPORT_ID}/source`,
          byteLength: data.byteLength,
          expectedSha256: createHash('sha256').update(data).digest('hex'),
        },
        store: {
          baseUrl: 'http://control-plane.internal:8080',
          tenantId: TEST_TENANT_ID,
          workspaceId: TEST_WORKSPACE_ID,
          writerId: TEST_BOOT_ID,
          writerToken: TEST_WRITER_TOKEN,
          allowInsecureHttp: true,
          leaseDurationMs: 60_000,
        },
      }),
    );
    expect(matchedOrigin.status).toBe(202);
    await vi.waitFor(() => expect(originBackend.completions).toHaveLength(1));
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
    // Simulate lease expiry after crashed worker before replacement acquires.
    backendJournal.expireActiveLease();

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
          key.startsWith('renameSession:') ||
          key.startsWith('commitCheckpoint:'),
      );
    expect(new Set(contentCommands).size).toBe(contentCommands.length);
    // Cold-load the resumed session against the strict store to prove chain integrity.
    const resumedKey = {
      tenantId: TEST_TENANT_ID,
      workspaceId: TEST_WORKSPACE_ID,
      sessionId: TEST_SESSION_ID,
    };
    const resumedStores = createHttpManagedSessionStores({
      baseUrl: TEST_STORE_BASE_URL,
      sessionKey: resumedKey,
      writerId: TEST_BOOT_ID,
      writerToken: TEST_WRITER_TOKEN,
      fetchFn: backendJournal.fetch,
    });
    const resumedSession = await openManagedSession({
      runtimeBaseDir: '/workspace',
      transcriptPath: '',
      sessionId: TEST_SESSION_ID,
      sessionKey: resumedKey,
      cwd: '/workspace',
      version: 'hosted-harness/1',
      workerId: TEST_BOOT_ID,
      activationLeaseDurationMs: 60_000,
      journalStore: resumedStores.journalStore,
      resourceStore: resumedStores.resourceStore,
    });
    try {
      expect(
        (await resumedSession.authority.restoreBundle()).recoveryStatus,
      ).toBe('ok');
      expect(
        (await resumedSession.authority.harnessRunAuthorization()).status,
      ).toBe('runnable');
    } finally {
      await resumedSession.close();
    }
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

    // During a supersede handoff at capacity=2, freeSlots() counts distinct scopes.
    const slotBackend = new FakeImportBackend(data);
    let slotGen1Hit!: () => void;
    let releaseSlotGen1!: () => void;
    const slotGen1Reached = new Promise<void>((resolve) => {
      slotGen1Hit = resolve;
    });
    const slotGen1Gate = new Promise<void>((resolve) => {
      releaseSlotGen1 = resolve;
    });
    slotBackend.commitTransactionHook = async () => {
      slotGen1Hit();
      await slotGen1Gate;
      return undefined;
    };
    const slotHarness = createTestHarnessApp(slotBackend, controllers, {
      maxConcurrentImports: 2,
    });
    expect((await postStart(slotHarness.app, makeStartBody(data))).status).toBe(
      202,
    );
    await slotGen1Reached;
    expect(
      (
        await postStart(
          slotHarness.app,
          makeStartBody(data, { claimGeneration: 2 }),
        )
      ).status,
    ).toBe(202);
    expect(slotHarness.controller.activeCount()).toBe(2);
    expect(slotHarness.controller.freeSlots()).toBe(1);
    slotBackend.commitTransactionHook = undefined;
    releaseSlotGen1();
    await vi.waitFor(() => expect(slotBackend.completions).toHaveLength(1));
    expect(slotBackend.completions[0]!['claimGeneration']).toBe(2);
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

    // Transient/remote HTTP failure reports retryable: true and sanitizes hostile code.
    const transientBackend = new FakeImportBackend(data);
    transientBackend.publicBatchHandler = () =>
      jsonResponse({ code: 'bad\ncode\u001b[31m' }, 500);
    const transientHarness = createTestHarnessApp(
      transientBackend,
      controllers,
    );
    const res3 = await postStart(transientHarness.app, makeStartBody(data));
    expect(res3.status).toBe(202);
    await vi.waitFor(() => expect(transientBackend.failures).toHaveLength(1));
    expect(transientBackend.failures[0]).toMatchObject({
      failureCode: 'hosted_session_import_http_error',
      retryable: true,
    });
    expect(transientBackend.completions).toHaveLength(0);

    // Deterministic 4xx HTTP refusal reports retryable: false.
    const clientErrBackend = new FakeImportBackend(data);
    clientErrBackend.publicBatchHandler = () =>
      jsonResponse({ code: 'invalid_projected_batch' }, 400);
    const clientErrHarness = createTestHarnessApp(
      clientErrBackend,
      controllers,
    );
    expect(
      (await postStart(clientErrHarness.app, makeStartBody(data))).status,
    ).toBe(202);
    await vi.waitFor(() => expect(clientErrBackend.failures).toHaveLength(1));
    expect(clientErrBackend.failures[0]).toMatchObject({
      failureCode: 'invalid_projected_batch',
      retryable: false,
    });
  });

  it('enforces byte-source integrity guards, transient retries, and presigned-host isolation', async () => {
    const data = sampleMultiTurnJsonl();
    const withoutSha = (extra: Record<string, unknown> = {}) =>
      makeStartBody(data, {
        source: {
          url: TEST_PRESIGNED_URL,
          byteLength: data.byteLength,
          ...extra,
        },
      });

    // 1. Hostile presigned 409 import_claim_superseded must NOT spoof fencing;
    //    it falls back to the authenticated internal proxy and completes.
    const spoofBackend = new FakeImportBackend(data);
    spoofBackend.presignedHandler = () =>
      jsonResponse({ code: 'import_claim_superseded' }, 409);
    const spoofHarness = createTestHarnessApp(spoofBackend, controllers);
    expect(
      (
        await postStart(
          spoofHarness.app,
          withoutSha({
            internalSourcePath: `/internal/managed-session-store/v1/session-imports/${TEST_IMPORT_ID}/source`,
          }),
        )
      ).status,
    ).toBe(202);
    await vi.waitFor(() => expect(spoofBackend.completions).toHaveLength(1));
    expect(spoofBackend.proxySourceCalls).toBeGreaterThanOrEqual(1);

    // 2. Later-read 403 on presigned URL switches to proxy and stays sticky on proxy.
    const stickyBackend = new FakeImportBackend(data);
    stickyBackend.presignedHandler = ({ count, range }) => {
      if (count >= 2) return new Response('expired', { status: 403 });
      return range
        ? new Response(null, { status: 403 })
        : new Response(new Uint8Array(data), { status: 200 });
    };
    const stickyHarness = createTestHarnessApp(stickyBackend, controllers);
    expect(
      (
        await postStart(
          stickyHarness.app,
          withoutSha({
            internalSourcePath: `/internal/managed-session-store/v1/session-imports/${TEST_IMPORT_ID}/source`,
          }),
        )
      ).status,
    ).toBe(202);
    await vi.waitFor(() => expect(stickyBackend.completions).toHaveLength(1));
    expect(stickyBackend.presignedCalls).toBe(2);
    expect(stickyBackend.proxySourceCalls).toBeGreaterThanOrEqual(2);

    // 3. Wrong Content-Range on Range read → invalid_content_range, zero batches.
    const badRangeBackend = new FakeImportBackend(data);
    badRangeBackend.presignedHandler = ({ range }) =>
      range
        ? new Response(new Uint8Array(data.subarray(0, 10)), {
            status: 206,
            headers: { 'content-range': `bytes 999-1008/${data.byteLength}` },
          })
        : new Response(new Uint8Array(data), { status: 200 });
    const badRangeHarness = createTestHarnessApp(badRangeBackend, controllers);
    expect((await postStart(badRangeHarness.app, withoutSha())).status).toBe(
      202,
    );
    await vi.waitFor(() => expect(badRangeBackend.failures).toHaveLength(1));
    expect(badRangeBackend.failures[0]).toMatchObject({
      failureCode: 'invalid_content_range',
      retryable: true,
    });
    expect(badRangeBackend.publicBatches).toHaveLength(0);

    // 4. 200 ignoring Range at offset > 0 → range_not_supported.
    const noRangeBackend = new FakeImportBackend(data);
    noRangeBackend.presignedHandler = () =>
      new Response(new Uint8Array(data), { status: 200 });
    const noRangeHarness = createTestHarnessApp(noRangeBackend, controllers);
    expect((await postStart(noRangeHarness.app, withoutSha())).status).toBe(
      202,
    );
    await vi.waitFor(() => expect(noRangeBackend.failures).toHaveLength(1));
    expect(noRangeBackend.failures[0]).toMatchObject({
      failureCode: 'range_not_supported',
      retryable: true,
    });

    // 5. Oversized body past declared byteLength → source_length_mismatch.
    const overflowBackend = new FakeImportBackend(data);
    overflowBackend.presignedHandler = () =>
      new Response(
        new Uint8Array(Buffer.concat([data, Buffer.from('extra')])),
        { status: 200 },
      );
    const overflowHarness = createTestHarnessApp(overflowBackend, controllers);
    expect((await postStart(overflowHarness.app, withoutSha())).status).toBe(
      202,
    );
    await vi.waitFor(() => expect(overflowBackend.failures).toHaveLength(1));
    expect(overflowBackend.failures[0]).toMatchObject({
      failureCode: 'source_length_mismatch',
      retryable: true,
    });

    // 6. Transient 503 on a Range read retries and succeeds.
    const retryBackend = new FakeImportBackend(data);
    let injected503 = false;
    retryBackend.presignedHandler = ({ range }) => {
      if (range && !injected503) {
        injected503 = true;
        return new Response('busy', { status: 503 });
      }
      if (!range) return new Response(new Uint8Array(data), { status: 200 });
      const match = /^bytes=(\d+)-(\d+)$/u.exec(range)!;
      const start = Number(match[1]);
      const end = Math.min(Number(match[2]), data.byteLength - 1);
      return new Response(new Uint8Array(data.subarray(start, end + 1)), {
        status: 206,
        headers: {
          'content-range': `bytes ${start}-${end}/${data.byteLength}`,
        },
      });
    };
    const retryHarness = createTestHarnessApp(retryBackend, controllers);
    expect((await postStart(retryHarness.app, withoutSha())).status).toBe(202);
    await vi.waitFor(() => expect(retryBackend.completions).toHaveLength(1));
    expect(injected503).toBe(true);
  });
});
