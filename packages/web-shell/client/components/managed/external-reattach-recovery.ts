import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import {
  executionUnknown,
  sessionFailureKey,
  type ManagedRecoveryMessageKey,
} from './managed-recovery-messages';

export const EXTERNAL_REATTACH_REASON_MAX_LENGTH = 256;

export type ExternalReattachReasonValidationError =
  | 'too_long'
  | 'invalid_chars';

export interface ExternalReattachErrorInfo {
  readonly messageKey: ManagedRecoveryMessageKey;
  readonly retryable: boolean;
  readonly shouldRefreshRecovery: boolean;
  readonly clearIdempotencyKey: boolean;
  readonly status?: number;
  readonly code?: string;
  readonly requestId?: string;
  readonly serverMessage?: string;
}

export function hasIsoControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      return true;
    }
  }
  return false;
}

export function normalizeExternalReattachReason(
  raw: string,
): string | undefined {
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function validateExternalReattachReason(
  raw: string,
): ExternalReattachReasonValidationError | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > EXTERNAL_REATTACH_REASON_MAX_LENGTH) return 'too_long';
  if (hasIsoControlChar(trimmed)) return 'invalid_chars';
  return undefined;
}

export function classifyExternalReattachError(
  error: unknown,
): ExternalReattachErrorInfo {
  if (error instanceof JavaManagedAgentHttpError) {
    const base = {
      status: error.status,
      code: error.code,
      requestId: error.requestId,
      serverMessage: error.serverMessage,
    };
    if (executionUnknown(error.code)) {
      return {
        ...base,
        messageKey: 'managed.recovery.explanation.awaiting_evidence',
        retryable: false,
        shouldRefreshRecovery: true,
        clearIdempotencyKey: false,
      };
    }
    switch (error.code) {
      case 'external_owner_recovery_active_execution':
        return {
          ...base,
          messageKey: 'managed.recovery.externalReattach.error.activeExecution',
          retryable: false,
          shouldRefreshRecovery: true,
          clearIdempotencyKey: false,
        };
      case 'external_owner_recovery_worker_running':
        return {
          ...base,
          messageKey: 'managed.recovery.externalReattach.error.workerRunning',
          retryable: false,
          shouldRefreshRecovery: true,
          clearIdempotencyKey: false,
        };
      case 'external_owner_recovery_unavailable':
        return {
          ...base,
          messageKey: 'managed.recovery.externalReattach.error.unavailable',
          retryable: false,
          shouldRefreshRecovery: true,
          clearIdempotencyKey: false,
        };
      case 'external_owner_recovery_draining':
        return {
          ...base,
          messageKey: 'managed.recovery.externalReattach.error.draining',
          retryable: false,
          shouldRefreshRecovery: true,
          clearIdempotencyKey: false,
        };
      case 'external_owner_recovery_in_progress':
        return {
          ...base,
          messageKey: 'managed.recovery.externalReattach.error.inProgress',
          retryable: false,
          shouldRefreshRecovery: true,
          clearIdempotencyKey: false,
        };
      case 'external_owner_recovery_incomplete_evidence':
        return {
          ...base,
          messageKey:
            'managed.recovery.externalReattach.error.incompleteEvidence',
          retryable: false,
          shouldRefreshRecovery: true,
          clearIdempotencyKey: false,
        };
      case 'idempotency_conflict':
        return {
          ...base,
          messageKey:
            'managed.recovery.externalReattach.error.idempotencyConflict',
          retryable: false,
          shouldRefreshRecovery: false,
          clearIdempotencyKey: true,
        };
      case 'session_not_active':
        return {
          ...base,
          messageKey: 'managed.recovery.externalReattach.error.sessionEnded',
          retryable: false,
          shouldRefreshRecovery: true,
          clearIdempotencyKey: false,
        };
      case 'runtime_broker_busy':
      case 'runtime_external_unavailable':
        return {
          ...base,
          messageKey: 'managed.recovery.externalReattach.error.retryable',
          retryable: true,
          shouldRefreshRecovery: false,
          clearIdempotencyKey: false,
        };
      case 'invalid_request':
      case 'invalid_idempotency_key':
        return {
          ...base,
          messageKey: 'managed.recovery.externalReattach.error.invalidRequest',
          retryable: false,
          shouldRefreshRecovery: false,
          clearIdempotencyKey: error.code === 'invalid_idempotency_key',
        };
      default:
        break;
    }

    if (error.status === 403) {
      return {
        ...base,
        messageKey: 'managed.recovery.externalReattach.error.forbidden',
        retryable: false,
        shouldRefreshRecovery: true,
        clearIdempotencyKey: false,
      };
    }
    if (error.status === 404) {
      return {
        ...base,
        messageKey: 'managed.recovery.externalReattach.error.notFound',
        retryable: false,
        shouldRefreshRecovery: true,
        clearIdempotencyKey: false,
      };
    }
    if (error.status === 400) {
      return {
        ...base,
        messageKey: 'managed.recovery.externalReattach.error.invalidRequest',
        retryable: false,
        shouldRefreshRecovery: false,
        clearIdempotencyKey: false,
      };
    }
    if (error.status === 429 || error.status >= 500) {
      return {
        ...base,
        messageKey:
          sessionFailureKey(error.code) ??
          'managed.recovery.externalReattach.error.retryable',
        retryable: true,
        shouldRefreshRecovery: false,
        clearIdempotencyKey: false,
      };
    }
    return {
      ...base,
      messageKey: sessionFailureKey(error.code) ?? 'managed.recovery.unknown',
      retryable: false,
      shouldRefreshRecovery: error.status === 409,
      clearIdempotencyKey: false,
    };
  }

  return {
    messageKey: 'managed.recovery.externalReattach.error.retryable',
    retryable: true,
    shouldRefreshRecovery: false,
    clearIdempotencyKey: false,
    serverMessage: error instanceof Error ? error.message : undefined,
  };
}
