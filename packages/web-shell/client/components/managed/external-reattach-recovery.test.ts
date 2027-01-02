import { describe, expect, it, vi } from 'vitest';
import {
  JavaManagedAgentClient,
  JavaManagedAgentHttpError,
} from './java-managed-agent-client';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import {
  classifyExternalReattachError,
  EXTERNAL_REATTACH_REASON_MAX_LENGTH,
  normalizeExternalReattachReason,
  validateExternalReattachReason,
} from './external-reattach-recovery';
import {
  MANAGED_RECOVERY_MESSAGES_AR,
  MANAGED_RECOVERY_MESSAGES_EN,
  MANAGED_RECOVERY_MESSAGES_JA,
  MANAGED_RECOVERY_MESSAGES_RU,
  MANAGED_RECOVERY_MESSAGES_ZH,
} from './managed-recovery-messages';

function jsonResponse(
  value: unknown,
  status = 200,
  headers?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('JavaManagedAgentClient.confirmSessionReattach', () => {
  it('posts the exact typed payload to /session-recovery/confirm-reattach', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse(
        {
          operationId: 'op-1',
          sessionId: 'sess-1',
          workspaceId: 'ws-1',
          clearedBindingIds: ['bind-1'],
          state: 'reattached',
          replayed: false,
        },
        200,
        { 'X-Qwen-Idempotent-Replay': 'false' },
      ),
    );
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://managed.example/gateway',
      getHeaders: () => ({ authorization: 'Bearer tok' }),
      fetch: fetchImpl,
    });
    const controller = new AbortController();

    const result = await client.confirmSessionReattach(
      {
        sessionId: 'sess-1',
        idempotencyKey: 'idem-1',
        reason: 'laptop rebooted',
        requestId: 'req-1',
      },
      controller.signal,
    );

    expect(result).toEqual({
      operationId: 'op-1',
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      clearedBindingIds: ['bind-1'],
      state: 'reattached',
      replayed: false,
    });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(
      'https://managed.example/gateway/api/agent/web-shell/v1/session-recovery/confirm-reattach',
    );
    expect(init?.method).toBe('POST');
    expect(init?.signal).toBe(controller.signal);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer tok');
    expect(JSON.parse(String(init?.body))).toEqual({
      sessionId: 'sess-1',
      idempotencyKey: 'idem-1',
      reason: 'laptop rebooted',
      requestId: 'req-1',
    });
  });

  it('propagates X-Qwen-Idempotent-Replay header into replayed=true', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse(
        {
          operationId: 'op-1',
          sessionId: 'sess-1',
          workspaceId: 'ws-1',
          clearedBindingIds: ['bind-1'],
          state: 'reattached',
          replayed: false,
        },
        200,
        { 'X-Qwen-Idempotent-Replay': 'true' },
      ),
    );
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://managed.example',
      fetch: fetchImpl,
    });

    const result = await client.confirmSessionReattach({
      sessionId: 'sess-1',
      idempotencyKey: 'idem-1',
    });
    expect(result.replayed).toBe(true);
  });

  it('maps 409 active execution and 503 busy refusals to typed HTTP errors', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: {
              code: 'external_owner_recovery_active_execution',
              message: 'Active execution still exists',
              request_id: 'req-409',
            },
          },
          409,
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: {
              code: 'runtime_broker_busy',
              message: 'Scan incomplete',
              request_id: 'req-503',
            },
          },
          503,
        ),
      );
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://managed.example',
      fetch: fetchImpl,
    });

    await expect(
      client.confirmSessionReattach({
        sessionId: 'sess-1',
        idempotencyKey: 'idem-1',
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'external_owner_recovery_active_execution',
      requestId: 'req-409',
    });

    await expect(
      client.confirmSessionReattach({
        sessionId: 'sess-1',
        idempotencyKey: 'idem-1',
      }),
    ).rejects.toMatchObject({
      status: 503,
      code: 'runtime_broker_busy',
      requestId: 'req-503',
    });
  });
});

describe('createJavaManagedAgentProvider recovery.confirmReattach', () => {
  it('delegates to confirmSessionReattach and verifies response session identity', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          operationId: 'op-ok',
          sessionId: 'sess-1',
          workspaceId: 'ws-1',
          clearedBindingIds: ['bind-1'],
          state: 'reattached',
          replayed: false,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          operationId: 'op-wrong',
          sessionId: 'sess-other',
          workspaceId: 'ws-1',
          clearedBindingIds: [],
          state: 'already_clear',
          replayed: false,
        }),
      );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://managed.example',
      fetch: fetchImpl,
    });

    const ok = await provider.recovery!.confirmReattach!('sess-1', {
      clientId: 'client-1',
      idempotencyKey: 'idem-1',
      reason: 'reboot',
      requestId: 'req-1',
    });
    expect(ok.operationId).toBe('op-ok');

    await expect(
      provider.recovery!.confirmReattach!('sess-1', {
        clientId: 'client-1',
        idempotencyKey: 'idem-2',
      }),
    ).rejects.toThrow(/identity mismatch/i);
  });
});

describe('external reattach reason validation and error classification', () => {
  it('normalizes and validates reason length and ISO control characters', () => {
    expect(normalizeExternalReattachReason('')).toBeUndefined();
    expect(normalizeExternalReattachReason('   \t\n  ')).toBeUndefined();
    expect(normalizeExternalReattachReason('  rebooted  ')).toBe('rebooted');

    expect(validateExternalReattachReason('')).toBeUndefined();
    expect(validateExternalReattachReason('   ')).toBeUndefined();
    expect(
      validateExternalReattachReason(
        'a'.repeat(EXTERNAL_REATTACH_REASON_MAX_LENGTH),
      ),
    ).toBeUndefined();
    expect(
      validateExternalReattachReason(
        'a'.repeat(EXTERNAL_REATTACH_REASON_MAX_LENGTH + 1),
      ),
    ).toBe('too_long');
    expect(validateExternalReattachReason('line1\nline2')).toBe(
      'invalid_chars',
    );
    expect(validateExternalReattachReason('tab\there')).toBe('invalid_chars');
    expect(validateExternalReattachReason('bell\u0007')).toBe('invalid_chars');
    expect(validateExternalReattachReason('del\u007fchar')).toBe(
      'invalid_chars',
    );
    expect(validateExternalReattachReason('c1\u0085char')).toBe(
      'invalid_chars',
    );
    expect(validateExternalReattachReason('line\u2028sep')).toBe(
      'invalid_chars',
    );
    expect(validateExternalReattachReason('para\u2029sep')).toBe(
      'invalid_chars',
    );
  });

  it.each([
    [
      409,
      'external_owner_recovery_active_execution',
      'managed.recovery.externalReattach.error.activeExecution',
      false,
      true,
      false,
    ],
    [
      409,
      'external_owner_recovery_worker_running',
      'managed.recovery.externalReattach.error.workerRunning',
      false,
      true,
      false,
    ],
    [
      409,
      'external_owner_recovery_unavailable',
      'managed.recovery.externalReattach.error.unavailable',
      false,
      true,
      false,
    ],
    [
      409,
      'external_owner_recovery_draining',
      'managed.recovery.externalReattach.error.draining',
      false,
      true,
      false,
    ],
    [
      409,
      'external_owner_recovery_in_progress',
      'managed.recovery.externalReattach.error.inProgress',
      false,
      true,
      false,
    ],
    [
      409,
      'external_owner_recovery_incomplete_evidence',
      'managed.recovery.externalReattach.error.incompleteEvidence',
      false,
      true,
      false,
    ],
    [
      409,
      'idempotency_conflict',
      'managed.recovery.externalReattach.error.idempotencyConflict',
      false,
      false,
      true,
    ],
    [
      409,
      'session_not_active',
      'managed.recovery.externalReattach.error.sessionEnded',
      false,
      true,
      false,
    ],
    [
      503,
      'runtime_broker_busy',
      'managed.recovery.externalReattach.error.retryable',
      true,
      false,
      false,
    ],
    [
      503,
      'runtime_external_unavailable',
      'managed.recovery.externalReattach.error.retryable',
      true,
      false,
      false,
    ],
    [
      400,
      'invalid_request',
      'managed.recovery.externalReattach.error.invalidRequest',
      false,
      false,
      false,
    ],
    [
      400,
      'invalid_idempotency_key',
      'managed.recovery.externalReattach.error.invalidRequest',
      false,
      false,
      true,
    ],
    [
      403,
      'session_operation_forbidden',
      'managed.recovery.externalReattach.error.forbidden',
      false,
      true,
      false,
    ],
    [
      404,
      'session_not_found',
      'managed.recovery.externalReattach.error.notFound',
      false,
      true,
      false,
    ],
    [
      502,
      'upstream_error',
      'managed.recovery.externalReattach.error.retryable',
      true,
      false,
      false,
    ],
    [
      409,
      'runtime_binding_changed',
      'managed.recovery.bindingChanged',
      false,
      true,
      false,
    ],
    [
      409,
      'workspace_busy',
      'managed.recovery.workspaceBusy',
      false,
      true,
      false,
    ],
    [
      503,
      'personal_worker_offline',
      'managed.recovery.workerOffline',
      true,
      false,
      false,
    ],
    [
      503,
      'ssh_runtime_outcome_unknown',
      'managed.recovery.explanation.awaiting_evidence',
      false,
      true,
      false,
    ],
    [
      400,
      'runtime_broker_execution_unknown',
      'managed.recovery.explanation.awaiting_evidence',
      false,
      true,
      false,
    ],
    [
      409,
      'runtime_broker_execution_unknown',
      'managed.recovery.explanation.awaiting_evidence',
      false,
      true,
      false,
    ],
    [409, 'unknown_conflict', 'managed.recovery.unknown', false, true, false],
  ] as const)(
    'classifies HTTP %i (%s) accurately',
    (
      status,
      code,
      expectedKey,
      expectedRetryable,
      expectedRefresh,
      expectedClearKey,
    ) => {
      const info = classifyExternalReattachError(
        new JavaManagedAgentHttpError(status, code, 'server msg', 'req-x'),
      );
      expect(info.messageKey).toBe(expectedKey);
      expect(info.retryable).toBe(expectedRetryable);
      expect(info.shouldRefreshRecovery).toBe(expectedRefresh);
      expect(info.clearIdempotencyKey).toBe(expectedClearKey);
      expect(info.status).toBe(status);
      expect(info.code).toBe(code);
      expect(info.requestId).toBe('req-x');
    },
  );

  it('classifies non-HTTP network errors as retryable', () => {
    const info = classifyExternalReattachError(
      new TypeError('Failed to fetch'),
    );
    expect(info.messageKey).toBe(
      'managed.recovery.externalReattach.error.retryable',
    );
    expect(info.retryable).toBe(true);
    expect(info.shouldRefreshRecovery).toBe(false);
    expect(info.clearIdempotencyKey).toBe(false);
  });

  it('provides non-empty translations for every externalReattach key across exported locales', () => {
    const keys = (
      Object.keys(MANAGED_RECOVERY_MESSAGES_EN) as Array<
        keyof typeof MANAGED_RECOVERY_MESSAGES_EN
      >
    ).filter((key) => key.startsWith('managed.recovery.externalReattach.'));
    expect(keys.length).toBeGreaterThan(20);
    for (const [locale, table] of [
      ['en', MANAGED_RECOVERY_MESSAGES_EN],
      ['ja', MANAGED_RECOVERY_MESSAGES_JA],
      ['zh-CN', MANAGED_RECOVERY_MESSAGES_ZH],
      ['ru', MANAGED_RECOVERY_MESSAGES_RU],
      ['ar', MANAGED_RECOVERY_MESSAGES_AR],
    ] as const) {
      for (const key of keys) {
        expect(table[key], `${locale}:${key}`).toBeTruthy();
        expect(table[key], `${locale}:${key}`).not.toBe(
          table['managed.recovery.state.operator_required'],
        );
      }
    }
  });
});
