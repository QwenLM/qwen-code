import type {
  ManagedAgentActionResponse,
  ManagedAgentCommandOptions,
  ManagedAgentOperationObserver,
  ManagedAgentPendingAction,
  ManagedAgentProvider,
} from './managed-agent-provider';
import { questionResponseKey } from './managed-question-response';
import { isNonRetryableClientError } from './managed-request-error';

interface Attempt {
  clientId: string;
  identity?: string | symbol;
  fingerprint: string;
  expiresAt: number;
  busy: boolean;
  completed: boolean;
  operationId?: string;
}

const attempts = new WeakMap<ManagedAgentProvider, Map<string, Attempt>>();
const scopedAttempts = new Map<string, Attempt>();

function reservations(provider: ManagedAgentProvider) {
  if (provider.actions?.responseScope) return scopedAttempts;
  let entries = attempts.get(provider);
  if (!entries) {
    entries = new Map();
    attempts.set(provider, entries);
  }
  return entries;
}

function target(
  provider: ManagedAgentProvider,
  action: ManagedAgentPendingAction,
) {
  return JSON.stringify([
    provider.actions?.responseScope?.key,
    action.sessionId,
    action.actionId,
  ]);
}

export function responseEnded(
  provider: ManagedAgentProvider,
  clientId: string,
  action: ManagedAgentPendingAction,
) {
  const entry = reservations(provider).get(target(provider, action));
  return (
    entry?.completed &&
    entry.clientId === clientId &&
    entry.identity === provider.actions?.responseScope?.identity &&
    entry.expiresAt === action.expiresAt
  );
}

export function canResumeResponse(
  provider: ManagedAgentProvider,
  clientId: string,
  action: ManagedAgentPendingAction,
  operationId: string,
) {
  const attempt = reservations(provider).get(target(provider, action));
  return (
    !!attempt &&
    !attempt.busy &&
    !attempt.completed &&
    attempt.clientId === clientId &&
    attempt.identity === provider.actions?.responseScope?.identity &&
    attempt.operationId === operationId
  );
}

export async function sendManagedResponse(
  provider: ManagedAgentProvider,
  action: ManagedAgentPendingAction,
  response: ManagedAgentActionResponse,
  command: ManagedAgentCommandOptions & ManagedAgentOperationObserver,
): Promise<boolean> {
  const reader = provider.actions;
  const now = Date.now();
  if (
    !reader ||
    !command.clientId ||
    !action.sessionId ||
    !action.actionId ||
    !action.policyRevision ||
    !Number.isSafeInteger(action.inputRevision) ||
    command.signal?.aborted ||
    !Number.isFinite(action.expiresAt) ||
    action.expiresAt <= now
  )
    return false;
  const key = target(provider, action);
  const scope = reservations(provider);
  for (const [id, entry] of scope) {
    if (!entry.busy && entry.expiresAt <= now) scope.delete(id);
  }
  const original = scope.get(key);
  const answerKey =
    action.kind === 'question' && typeof response !== 'string'
      ? questionResponseKey(action, response.answers)
      : action.kind !== 'question' &&
          typeof response === 'string' &&
          action.options.some((o) => o.id === response)
        ? `${action.actionId}:${response}`
        : undefined;
  if (!answerKey || answerKey !== command.idempotencyKey) return false;
  const fingerprint = JSON.stringify([
    action.kind ?? 'permission',
    action.inputRevision,
    action.policyRevision,
    action.functionCallId,
    action.expiresAt,
    answerKey,
  ]);
  if (
    original &&
    (original.busy ||
      original.completed ||
      original.identity !== reader.responseScope?.identity ||
      original.clientId !== command.clientId ||
      original.fingerprint !== fingerprint)
  )
    return false;
  const attempt: Attempt = original
    ? { ...original }
    : {
        clientId: command.clientId,
        identity: reader.responseScope?.identity,
        fingerprint,
        expiresAt: action.expiresAt,
        busy: true,
        completed: false,
      };
  const operationId = attempt.operationId;
  if (operationId && !reader.confirmResponse) return false;
  attempt.busy = true;
  scope.set(key, attempt);
  let settled = false;
  const observer: ManagedAgentOperationObserver = {
    onAccepted(admission) {
      if (scope.get(key) !== attempt || settled) return;
      if (
        admission.sessionId !== action.sessionId ||
        !admission.operationId ||
        (attempt.operationId && admission.operationId !== attempt.operationId)
      )
        throw new Error('Managed response identity mismatch');
      attempt.operationId = admission.operationId;
      command.onAccepted?.(admission);
    },
    onSettlement(result) {
      if (scope.get(key) !== attempt || settled) return;
      if (
        result.sessionId !== action.sessionId ||
        !attempt.operationId ||
        result.operationId !== attempt.operationId
      )
        throw new Error('Managed response settlement mismatch');
      settled =
        result.status === 'completed' ||
        result.status === 'failed' ||
        result.status === 'cancelled';
      attempt.completed = result.status === 'completed';
      command.onSettlement?.(result);
    },
  };
  try {
    if (operationId) {
      await reader.confirmResponse!(action.sessionId, operationId, {
        ...command,
        ...observer,
      });
    } else {
      await reader.respond(action, response, { ...command, ...observer });
    }
    if (attempt.operationId && !attempt.completed)
      throw new Error('Managed response not confirmed');
    return true;
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? error.code
        : undefined;
    if (
      code === 'action_already_resolved' ||
      code === 'action_expired' ||
      code === 'action_cancelled'
    ) {
      attempt.completed = true;
    } else if (settled && code === 'action_response_delivery_failed') {
      // The service re-admits this terminal delivery failure only by replaying the original decision.
      attempt.operationId = undefined;
    } else if (
      !original &&
      !attempt.operationId &&
      isNonRetryableClientError(error) &&
      code !== 'action_response_decision_expired'
    ) {
      scope.delete(key);
    }
    throw error;
  } finally {
    attempt.busy = false;
  }
}
