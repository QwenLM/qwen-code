import type {
  ManagedAgentActionResponse,
  ManagedAgentCommandOptions,
  ManagedAgentOperationObserver,
  ManagedAgentOperationSettlement,
  ManagedAgentPendingAction,
  ManagedAgentProvider,
} from './managed-agent-provider';
import { questionResponseKey } from './managed-question-response';
import { isNonRetryableClientError } from './managed-request-error';

interface Attempt {
  clientId: string;
  sessionId: string;
  identity?: string | symbol;
  version: string;
  fingerprint: string;
  expiresAt: number;
  deadline: number;
  sequence: number;
  busy: boolean;
  completed: boolean;
  operationId?: string;
  observers: Map<
    AbortSignal,
    (result?: ManagedAgentOperationSettlement) => void
  >;
}

interface Reservations {
  attempts: Map<string, Attempt>;
  expired: Set<string>;
  listeners: Set<() => void>;
}
const attempts = new WeakMap<ManagedAgentProvider, Reservations>();
const scopedAttempts: Reservations = {
  attempts: new Map(),
  expired: new Set(),
  listeners: new Set(),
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

function monotonicNow() {
  return globalThis.performance?.now() ?? Date.now();
}

function actionVersion(action: ManagedAgentPendingAction) {
  return JSON.stringify([
    action.kind ?? 'permission',
    action.inputRevision,
    action.policyRevision,
    action.functionCallId,
    action.expiresAt,
  ]);
}

function discardAttempt(
  attempts: Map<string, Attempt>,
  key: string,
  attempt: Attempt,
  status?: ManagedAgentOperationSettlement['status'],
) {
  if (attempts.get(key) !== attempt) return false;
  const settlement =
    status && attempt.operationId
      ? {
          sessionId: attempt.sessionId,
          operationId: attempt.operationId,
          status,
        }
      : undefined;
  for (const release of attempt.observers.values()) release(settlement);
  attempt.observers.clear();
  attempts.delete(key);
  return true;
}

function reservations(provider: ManagedAgentProvider) {
  if (provider.actions?.responseScope) return scopedAttempts;
  let entries = attempts.get(provider);
  if (!entries) {
    entries = { attempts: new Map(), expired: new Set(), listeners: new Set() };
    attempts.set(provider, entries);
  }
  return entries;
}

// Only a controller that saw admission needs to hear a later confirmation.
function watchUnsettledResponse(
  { observers }: Attempt,
  {
    signal,
    onSettlement,
  }: ManagedAgentCommandOptions & ManagedAgentOperationObserver,
) {
  if (!signal || signal.aborted || !onSettlement || observers.has(signal))
    return;
  const forget = () => observers.delete(signal);
  signal.addEventListener('abort', forget, { once: true });
  observers.set(signal, (result) => {
    signal.removeEventListener('abort', forget);
    if (result) onSettlement(result);
  });
}

export function subscribeEndedResponses(
  provider: ManagedAgentProvider,
  listener: () => void,
) {
  const { listeners } = reservations(provider);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function responseEnded(
  provider: ManagedAgentProvider,
  action: ManagedAgentPendingAction,
) {
  const { attempts, expired } = reservations(provider);
  const entry = attempts.get(target(provider, action));
  return (
    expired.has(terminalKey(provider, action)) ||
    (entry?.completed === true && entry.expiresAt === action.expiresAt)
  );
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
  const targets: Array<{ key: string; version: string }> = [];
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
    targets.push({
      key: target(provider, action),
      version: actionVersion(action),
    });
  }
  if (!keys.length) return;
  const { expired, listeners, attempts } = reservations(provider);
  let changed = false;
  for (const key of keys) {
    if (!expired.has(key)) {
      expired.add(key);
      changed = true;
    }
  }
  for (const entry of targets) {
    const attempt = attempts.get(entry.key);
    if (attempt?.version === entry.version) {
      changed =
        discardAttempt(attempts, entry.key, attempt, 'failed') || changed;
    }
  }
  if (changed) {
    for (const listener of listeners) listener();
  }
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
  const { attempts } = reservations(provider);
  const visible: ManagedAgentPendingAction[] = [];
  for (const action of actions) {
    if (responseEnded(provider, action)) continue;
    const entry = attempts.get(target(provider, action));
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
  const { attempts: scope, expired, listeners } = reservations(provider);
  const version = terminalKey(provider, action);
  recordExpiredDecisions(provider, [action]);
  if (expired.has(version)) return false;
  const monotonic = monotonicNow();
  for (const [id, entry] of scope) {
    if (
      !entry.busy &&
      entry.expiresAt <= now &&
      entry.deadline <= monotonic &&
      entry.observers.size === 0
    ) {
      discardAttempt(scope, id, entry);
    }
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
        sessionId: action.sessionId,
        identity: reader.responseScope?.identity,
        version: actionVersion(action),
        fingerprint,
        sequence: responseSequence,
        expiresAt: action.expiresAt,
        deadline: monotonicNow() + (action.expiresAt - now),
        busy: true,
        completed: false,
        observers: new Map(),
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
      watchUnsettledResponse(attempt, command);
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
      if (settled) {
        for (const [signal, notify] of attempt.observers) {
          notify(signal === command.signal ? undefined : result);
        }
        attempt.observers.clear();
      }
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
      discardAttempt(scope, key, attempt, 'failed');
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
      discardAttempt(scope, key, attempt);
    }
    throw error;
  } finally {
    attempt.sequence = ++responseSequence;
    attempt.busy = false;
    if (attempt.completed || expired.has(version)) {
      for (const listener of listeners) listener();
    }
  }
}
