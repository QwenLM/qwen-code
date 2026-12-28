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
  answerKey: string;
  inboxTarget?: string;
  forbidden?: boolean;
  deliveryFailed?: boolean;
  expiresAt: number;
  sequence: number;
  busy: boolean;
  ended: boolean;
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
    (entry?.ended === true && entry.expiresAt === action.expiresAt)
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
    !attempt.ended &&
    attempt.clientId === clientId &&
    attempt.identity === provider.actions?.responseScope?.identity &&
    attempt.operationId === operationId
  );
}

export function inboxResponseState(
  provider: ManagedAgentProvider,
  clientId: string,
  action: ManagedAgentPendingAction,
  locator: string,
) {
  const scope = reservations(provider);
  if (scope.expired.has(terminalKey(provider, action))) return 'blocked';
  const entry = scope.attempts.get(target(provider, action));
  if (!entry) return 'ready';
  if (
    entry.ended ||
    entry.deliveryFailed ||
    entry.clientId !== clientId ||
    entry.identity !== provider.actions?.responseScope?.identity ||
    entry.version !== actionVersion(action) ||
    (entry.inboxTarget && entry.inboxTarget !== locator)
  )
    return 'blocked';
  if (entry.forbidden) return 'forbidden';
  if (entry.busy) return 'busy';
  if (entry.operationId) return 'check';
  if (action.kind === 'question') return 'retry';
  if (entry.answerKey === `${action.actionId}:allow`) return 'allow';
  if (entry.answerKey === `${action.actionId}:deny`) return 'deny';
  return 'blocked';
}

export async function sendManagedResponse(
  provider: ManagedAgentProvider,
  action: ManagedAgentPendingAction,
  response: ManagedAgentActionResponse | undefined,
  command: ManagedAgentCommandOptions &
    ManagedAgentOperationObserver & { inboxTarget?: string },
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
    (response !== undefined && action.expiresAt <= now)
  )
    return false;
  const key = target(provider, action);
  const { attempts: scope, expired, listeners } = reservations(provider);
  const version = terminalKey(provider, action);
  recordExpiredDecisions(provider, [action]);
  if (expired.has(version)) return false;
  const original = scope.get(key);
  const answerKey =
    response === undefined
      ? original?.operationId && original.answerKey
      : action.kind === 'question' && typeof response !== 'string'
        ? questionResponseKey(action, response.answers)
        : action.kind !== 'question' &&
            typeof response === 'string' &&
            action.options.some((o) => o.id === response)
          ? `${action.actionId}:${response}`
          : undefined;
  if (
    !answerKey ||
    (response !== undefined && answerKey !== command.idempotencyKey)
  )
    return false;
  const currentVersion = actionVersion(action);
  if (
    original?.forbidden ||
    (command.inboxTarget &&
      original?.inboxTarget &&
      original.inboxTarget !== command.inboxTarget)
  )
    return false;
  if (
    original &&
    (original.busy ||
      original.ended ||
      original.identity !== reader.responseScope?.identity ||
      original.clientId !== command.clientId ||
      original.version !== currentVersion ||
      original.answerKey !== answerKey)
  )
    return false;
  const attempt: Attempt = original
    ? { ...original, inboxTarget: original.inboxTarget ?? command.inboxTarget }
    : {
        clientId: command.clientId,
        sessionId: action.sessionId,
        identity: reader.responseScope?.identity,
        version: currentVersion,
        answerKey,
        inboxTarget: command.inboxTarget,
        sequence: responseSequence,
        expiresAt: action.expiresAt,
        busy: true,
        ended: false,
        observers: new Map(),
      };
  const operationId = attempt.operationId;
  if (operationId && !reader.confirmResponse) return false;
  attempt.busy = true;
  scope.set(key, attempt);
  for (const listener of listeners) listener();
  let settled: ManagedAgentOperationSettlement | undefined;
  function finishSettlement(
    result: ManagedAgentOperationSettlement,
    code: unknown = result.failureCode,
  ) {
    if (
      result.status === 'failed' &&
      code === 'action_response_delivery_failed'
    ) {
      attempt.operationId = undefined;
    } else {
      attempt.ended =
        result.status === 'completed' || result.status === 'failed';
    }
    for (const [signal, notify] of attempt.observers) {
      notify(signal === command.signal ? undefined : result);
    }
    attempt.observers.clear();
    if (!command.signal?.aborted) command.onSettlement?.(result);
    if (code === 'action_response_decision_expired') {
      expired.add(version);
      discardAttempt(scope, key, attempt);
    }
    if (!attempt.busy) {
      for (const listener of listeners) listener();
    }
  }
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
      if (
        attempt.inboxTarget &&
        result.status === 'completed' &&
        (result.actionResolution?.actionId !== action.actionId ||
          result.actionResolution.outcome !== 'decided' ||
          !result.actionResolution.decisionReceiptId?.trim())
      )
        throw new Error('Managed response target mismatch');
      if (
        result.status !== 'completed' &&
        result.status !== 'failed' &&
        result.status !== 'cancelled'
      ) {
        if (!command.signal?.aborted) command.onSettlement?.(result);
        return;
      }
      settled = result;
      attempt.deliveryFailed = result.status !== 'completed';
      // Some providers supply the failure code only when the request rejects.
      if (result.status === 'failed' && !result.failureCode && attempt.busy)
        return;
      finishSettlement(result);
    },
  };
  try {
    if (operationId) {
      await reader.confirmResponse!(action.sessionId, operationId, {
        ...command,
        ...observer,
      });
    } else if (response !== undefined) {
      await reader.respond(action, response, { ...command, ...observer });
    }
    if (
      (attempt.inboxTarget || attempt.operationId || settled) &&
      settled?.status !== 'completed'
    )
      throw new Error('Managed response not confirmed');
    return true;
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? error.code
        : undefined;
    if (settled?.status === 'failed') {
      if (!settled.failureCode && scope.get(key) === attempt)
        finishSettlement(settled, code);
    } else if (
      attempt.inboxTarget &&
      !attempt.operationId &&
      (code === 'action_forbidden' ||
        (typeof error === 'object' &&
          error !== null &&
          'status' in error &&
          error.status === 403))
    ) {
      attempt.forbidden = true;
    } else if (code === 'action_response_decision_expired') {
      expired.add(version);
      discardAttempt(scope, key, attempt, 'failed');
    } else if (
      code === 'action_already_resolved' ||
      code === 'action_expired' ||
      code === 'action_cancelled'
    ) {
      attempt.ended = true;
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
    for (const listener of listeners) listener();
  }
}
