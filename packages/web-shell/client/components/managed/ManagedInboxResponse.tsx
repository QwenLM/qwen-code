/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useI18n } from '../../i18n';
import {
  AskUserQuestion,
  type AskUserQuestionDraft,
} from '../messages/AskUserQuestion';
import { ToolApproval } from '../messages/ToolApproval';
import { Button } from '../ui/button';
import {
  MANAGED_QUESTION_SUBMIT_OPTION_ID,
  normalizeManagedQuestionAnswers,
  toManagedQuestionPermissionRequest,
} from './chat-controller';
import type {
  ManagedAgentActionResponse,
  ManagedAgentPendingAction,
  ManagedAgentProvider,
} from './managed-agent-provider';
import { toManagedPermissionRequest } from './managed-approval';
import type { ManagedFleetPendingItem } from './managed-fleet-adapter';
import { readInboxTarget } from './managed-inbox-target';
import {
  canonicalQuestionAnswers,
  exceedsManagedQuestionAnswerLimits,
  questionResponseKey,
} from './managed-question-response';
import {
  inboxResponseState,
  sendManagedResponse,
  subscribeEndedResponses,
} from './managed-response-guard';

export function ManagedInboxResponse({
  item,
  provider,
  clientId,
  onBack,
  onOpen,
  onComplete,
  retryAnswer,
  onRetryAnswer,
  draft,
  onDraftChange,
}: {
  item: ManagedFleetPendingItem;
  provider: ManagedAgentProvider;
  clientId: string;
  onBack: () => void;
  onOpen: () => void;
  onComplete: () => void;
  retryAnswer?: ManagedAgentActionResponse;
  onRetryAnswer?: (
    response: ManagedAgentActionResponse | undefined,
    action?: ManagedAgentPendingAction,
  ) => void;
  draft?: AskUserQuestionDraft;
  onDraftChange?: (
    draft: AskUserQuestionDraft | undefined,
    action?: ManagedAgentPendingAction,
  ) => void;
}) {
  const { t } = useI18n();
  const [action, setAction] = useState<ManagedAgentPendingAction>();
  const request = useMemo(
    () =>
      action?.kind === 'question'
        ? toManagedQuestionPermissionRequest(action)
        : action
          ? toManagedPermissionRequest(action, [])
          : undefined,
    [action],
  );
  const [answerError, setAnswerError] = useState(false);
  const [checkError, setCheckError] = useState(false);
  const [expired, setExpired] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [readAttempt, setReadAttempt] = useState(0);
  const [pending, setPending] = useState(false);
  const [tooLarge, setTooLarge] = useState(false);
  const originalAnswer = retryAnswer;
  const onRetryAnswerRef = useRef(onRetryAnswer);
  onRetryAnswerRef.current = onRetryAnswer;
  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;
  const setOriginalAnswer = (
    response: ManagedAgentActionResponse | undefined,
    source?: ManagedAgentPendingAction,
  ) => onRetryAnswer?.(response, source);
  const controller = useRef<AbortController | undefined>(undefined);
  const sending = useRef(false);
  const back = useRef<HTMLButtonElement>(null);
  const locator = item.inboxTarget!;
  const state = useSyncExternalStore(
    (listener) => subscribeEndedResponses(provider, listener),
    () =>
      action
        ? inboxResponseState(provider, clientId, action, locator)
        : 'ready',
  );
  useLayoutEffect(() => {
    back.current?.focus();
    setReadFailed(false);
    setAnswerError(false);
    setCheckError(false);
    setAction(undefined);
    const current = new AbortController();
    controller.current = current;
    const { signal } = current;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expire = () => {
      setExpired(true);
      onRetryAnswerRef.current?.(undefined);
      onDraftChangeRef.current?.(undefined);
    };
    const scheduleExpiry = () => {
      const remaining = item.expiresAt - Date.now();
      if (remaining <= 0) {
        expire();
        return;
      }
      timer = setTimeout(
        () => {
          if (cancelled) return;
          if (Date.now() >= item.expiresAt) expire();
          else scheduleExpiry();
        },
        Math.min(2147483647, remaining + 1),
      );
    };
    scheduleExpiry();
    void readInboxTarget(provider, clientId, item, signal).then(
      (target) => {
        if (!signal.aborted) {
          if (target) setAction(target);
          else setUnavailable(true);
        }
      },
      () => {
        if (!signal.aborted) setReadFailed(true);
      },
    );
    return () => {
      cancelled = true;
      current.abort();
      clearTimeout(timer);
    };
  }, [provider, clientId, item, readAttempt]);
  async function submit(response?: ManagedAgentActionResponse) {
    const signal = controller.current?.signal;
    if (
      !signal ||
      signal.aborted ||
      !action ||
      sending.current ||
      unavailable ||
      readFailed
    )
      return false;
    sending.current = true;
    setPending(true);
    setAnswerError(false);
    setCheckError(false);
    try {
      let fresh: ManagedAgentPendingAction | undefined = action;
      if (response !== undefined) {
        try {
          fresh = await readInboxTarget(provider, clientId, item, signal);
        } catch {
          if (!signal.aborted) setReadFailed(true);
          return false;
        }
      }
      if (signal.aborted) return false;
      if (!fresh || (response !== undefined && fresh.expiresAt <= Date.now())) {
        setUnavailable(true);
        return false;
      }
      if (inboxResponseState(provider, clientId, fresh, locator) !== state)
        return false;
      const idempotencyKey =
        typeof response === 'string'
          ? `${fresh.actionId}:${response}`
          : response && fresh.kind === 'question'
            ? questionResponseKey(fresh, response.answers)
            : '';
      if (response && typeof response !== 'string' && fresh.kind === 'question')
        setOriginalAnswer(response, fresh);
      const done = await sendManagedResponse(provider, fresh, response, {
        clientId,
        signal,
        idempotencyKey,
        inboxTarget: locator,
      });
      if (!signal.aborted && done) {
        setOriginalAnswer(undefined);
        onDraftChangeRef.current?.(undefined);
        onComplete();
      }
      return done;
    } catch {
      if (!signal.aborted) {
        const next = inboxResponseState(provider, clientId, action, locator);
        if (next === 'retry') {
          if (
            response &&
            typeof response !== 'string' &&
            action?.kind === 'question'
          )
            setOriginalAnswer(response, action);
          onDraftChangeRef.current?.(undefined);
        } else {
          setOriginalAnswer(undefined);
          if (next === 'ready') {
            setAnswerError(true);
          } else {
            onDraftChangeRef.current?.(undefined);
            if (next === 'check') setCheckError(true);
          }
        }
      }
      return false;
    } finally {
      sending.current = false;
      if (!signal.aborted) setPending(false);
    }
  }
  const question = action?.kind === 'question';
  const retry =
    state === 'allow' || state === 'deny'
      ? state
      : state === 'retry'
        ? originalAnswer
        : undefined;
  const disabled =
    pending ||
    state === 'busy' ||
    state === 'check' ||
    state === 'forbidden' ||
    (state === 'retry' && !retry) ||
    !!retry;
  return (
    <div className="min-w-0 space-y-3 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap justify-between gap-2">
        <Button
          ref={back}
          variant="outline"
          className="capitalize"
          onClick={onBack}
        >
          {t('common.back')}
        </Button>
        <Button variant="secondary" onClick={onOpen}>
          {t('sources.openSession')}
        </Button>
      </div>
      <p className="text-sm font-medium">
        {item.workspaceLabel} · {item.sessionTitle}
      </p>
      {unavailable ||
      state === 'blocked' ||
      (expired && state !== 'check' && state !== 'forbidden') ? (
        <p role="alert">{t('sessionsOverview.fleet.inboxUnavailable')}</p>
      ) : readFailed ? (
        <>
          <p role="alert">{t('managed.approval.loadFailed')}</p>
          <Button onClick={() => setReadAttempt((value) => value + 1)}>
            {t('common.retry')}
          </Button>
        </>
      ) : !action || !request ? (
        <p role="status">{t('common.loading')}</p>
      ) : (
        <>
          {state === 'forbidden' && (
            <p role="alert">
              {t(
                question
                  ? 'managed.question.forbidden'
                  : 'managed.approval.forbidden',
              )}
            </p>
          )}
          {(pending || state === 'busy') && (
            <p role="status">{t('common.loading')}</p>
          )}
          {state === 'check' && (
            <>
              <Button disabled={pending} onClick={() => void submit()}>
                {t('session.checkStatus')}
              </Button>
              {checkError && (
                <p role="alert">{t('managed.response.statusFailed')}</p>
              )}
            </>
          )}
          {(state === 'retry' || retry) && (
            <>
              <p role="alert">
                {t(
                  question && state === 'retry' && !retry
                    ? 'managed.question.retryUnavailable'
                    : question
                      ? 'managed.question.failed'
                      : 'managed.approval.failed',
                )}
              </p>
              {retry && (
                <Button disabled={pending} onClick={() => void submit(retry)}>
                  {t('common.retry')}
                  {typeof retry === 'string' &&
                    ` · ${t(retry === 'allow' ? 'approval.option.allowOnce' : 'approval.option.rejectOnce')}`}
                </Button>
              )}
            </>
          )}
          {answerError && !disabled && !tooLarge && (
            <p role="alert">
              {t(question ? 'askUser.submitFailed' : 'managed.approval.failed')}
            </p>
          )}
          {tooLarge && <p role="alert">{t('managed.question.tooLarge')}</p>}
          {action.kind === 'question' ? (
            <AskUserQuestion
              request={request}
              keyboardActive={false}
              customInputLabel={t('managed.question.other')}
              initialDraft={draft}
              onDraftChange={(next) => onDraftChange?.(next, action)}
              disabled={disabled}
              onError={() => setAnswerError(true)}
              onConfirm={async (id, option, _, answers) => {
                if (
                  id !== action.actionId ||
                  option !== MANAGED_QUESTION_SUBMIT_OPTION_ID ||
                  !answers
                )
                  return false;
                const normalized = normalizeManagedQuestionAnswers(
                  action,
                  answers,
                );
                if (
                  !normalized ||
                  exceedsManagedQuestionAnswerLimits(normalized)
                ) {
                  setTooLarge(true);
                  return false;
                }
                setTooLarge(false);
                return submit({
                  kind: 'question',
                  answers: canonicalQuestionAnswers(action, normalized),
                });
              }}
            />
          ) : (
            <ToolApproval
              request={request}
              disabled={disabled}
              showBrowserNotifications={false}
              keyboardActive={false}
              onConfirm={async (id, option) => {
                if (id !== action.actionId || !(await submit(option)))
                  throw new Error('Managed response not accepted');
              }}
            />
          )}
        </>
      )}
    </div>
  );
}
