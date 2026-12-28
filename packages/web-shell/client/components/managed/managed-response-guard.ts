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
  sequence: number;
  busy: boolean;
  completed: boolean;
  operationId?: string;
}

interface Reservations {
  attempts: Map<string, Attempt>;
  expired: Set<string>;
}
const attempts = new WeakMap<ManagedAgentProvider, Reservations>();
const scopedAttempts: Reservations = {
  attempts: new Map(),
  expired: new Set(),
};
let responseSequence = 0;
export function currentResponseSequence() {
  return responseSequence;
}

function terminalKey(
  provider: ManagedAgentProvider,
  action: ManagedAgentPendingAction,
) {
  return JSON.stringify([
    target(provider, action),
    action.inputRevision,
    action.policyRevision,
  ]);
}

function reservations(provider: ManagedAgentProvider) {
  if (provider.actions?.responseScope) return scopedAttempts;
  let entries = attempts.get(provider);
  if (!entries) {
    entries = { attempts: new Map(), expired: new Set() };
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

export function recordExpiredDecisions(
  provider: ManagedAgentProvider,
  actions: ManagedAgentPendingAction[],
  expectedSession?: string,
) {
  const keys: string[] = [];
  for (const action of actions) {
    if (action.responseFailureCode !== 'action_response_decision_expired')
      continue;
    if (
      (expectedSession !== undefined && action.sessionId !== expectedSession) ||
      !action.sessionId?.trim() ||
      !action.actionId?.trim() ||
      !Number.isSafeInteger(action.inputRevision) ||
      !action.policyRevision?.trim() ||
      !Number.isFinite(action.expiresAt)
    )
      throw new Error('Invalid terminal Action identity');
    keys.push(terminalKey(provider, action));
  }
  if (!keys.length) return;
  const { expired } = reservations(provider);
  for (const key of keys) expired.add(key);
}

export function filterPendingResponses(
  provider: ManagedAgentProvider,
  actions: ManagedAgentPendingAction[],
  sequence: number,
  previous: (
    action: ManagedAgentPendingAction,
  ) => ManagedAgentPendingAction | undefined = () => undefined,
) {
  recordExpiredDecisions(provider, actions);
  const { attempts, expired } = reservations(provider);
  const visible: ManagedAgentPendingAction[] = [];
  for (const action of actions) {
    if (expired.has(terminalKey(provider, action))) continue;
    const entry = attempts.get(target(provider, action));
    if (entry?.completed && entry.expiresAt === action.expiresAt) continue;
    // Ignore stale evidence without dropping a current draft or reviving a hidden row.
    if (
      action.responseFailureCode === 'action_response_delivery_failed' &&
      entry &&
      (entry.busy || entry.sequence > sequence)
    ) {
      const prior = previous(action);
      if (prior) visible.push({ ...prior, responseFailureCode: undefined });
    } else visible.push(action);
  }
  return visible;
}

export function canResumeResponse(
  provider: ManagedAgentProvider,
  clientId: string,
  action: ManagedAgentPendingAction,
  operationId: string,
) {
  const attempt = reservations(provider).attempts.get(target(provider, action));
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
  const { attempts: scope, expired } = reservations(provider);
  const version = terminalKey(provider, action);
  if (action.responseFailureCode === 'action_response_decision_expired')
    expired.add(version);
  if (expired.has(version)) return false;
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
        sequence: responseSequence,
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
    if (code === 'action_response_decision_expired') {
      expired.add(version);
    } else if (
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
      isNonRetryableClientError(error)
    ) {
      scope.delete(key);
    }
    throw error;
  } finally {
    attempt.sequence = ++responseSequence;
    attempt.busy = false;
  }
}
