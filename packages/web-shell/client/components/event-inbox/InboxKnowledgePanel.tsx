/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DaemonInboxKnowledgeListResponse,
  DaemonInboxKnowledgePreference,
  DaemonInboxKnowledgePreviewRequest,
  DaemonInboxKnowledgePreviewResponse,
  DaemonInboxLearningClient,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Input } from '../ui/input';

const signals = [
  'conflict',
  'failingCi',
  'changesRequested',
  'unresolvedThreads',
] as const;
const row = 'flex min-w-0 flex-wrap items-center gap-2';
const itemKey = (item: DaemonInboxKnowledgePreference) =>
  `${item.prSignal ?? ''}:${item.routine}:${item.preference}`;

export function InboxKnowledgePanel({
  learning,
  workspaceId,
  refreshToken = 0,
}: {
  learning: DaemonInboxLearningClient;
  workspaceId: string;
  refreshToken?: number;
}) {
  const { t } = useI18n();
  const label = (key: string) => t(`eventInbox.learning.${key}`);
  const signalLabel = (key?: string) =>
    key ? t(`eventInbox.preference.signal.${key}`) : label('knowledgeAll');
  const describe = (routine: string, preference: string) =>
    `${label(routine)} · ${preference === 'flash' ? 'Flash' : label(preference)}`;
  const [list, setList] = useState<DaemonInboxKnowledgeListResponse>();
  const [text, setText] = useState('');
  const [prSignal, setSignal] =
    useState<DaemonInboxKnowledgePreference['prSignal']>();
  const [preview, setPreview] = useState<DaemonInboxKnowledgePreviewResponse>();
  const [revoke, setRevoke] = useState<DaemonInboxKnowledgePreference>();
  const [status, setStatus] = useState<
    'busy' | 'ready' | 'previewing' | 'error' | 'unsupported'
  >('busy');
  const controller = useRef<AbortController | null>(null);
  const confirmRef = useRef<HTMLButtonElement | null>(null);
  const reloadRef = useRef<HTMLButtonElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const revokeRefs = useRef(new Map<string, HTMLButtonElement>());
  const revokeKey = useRef('');
  const pendingFocus = useRef<'confirm' | 'revoke' | 'input' | null>(null);

  useEffect(() => {
    const target = pendingFocus.current;
    if (!target) return;
    if (target === 'confirm') {
      if (!revoke || !confirmRef.current) return;
      confirmRef.current.focus();
    } else if (target === 'revoke') {
      const button = revokeRefs.current.get(revokeKey.current);
      if (!button) return;
      button.focus();
    } else {
      if (status !== 'ready' || !inputRef.current || inputRef.current.disabled)
        return;
      inputRef.current.focus();
    }
    pendingFocus.current = null;
  }, [revoke, status, list]);

  useEffect(() => {
    if (status === 'error') reloadRef.current?.focus();
  }, [status]);

  function reset() {
    controller.current?.abort();
    setPreview(undefined);
    setRevoke(undefined);
    setStatus('ready');
  }

  const run = useCallback(
    async (
      action?:
        | DaemonInboxKnowledgePreviewRequest
        | ((signal: AbortSignal) => Promise<unknown>),
      clearDraft = false,
    ) => {
      reset();
      const request = new AbortController();
      controller.current = request;
      const { signal } = request;
      try {
        if (action && typeof action !== 'function') {
          setStatus('previewing');
          const result = await learning.previewInboxKnowledge(action, signal);
          if (!signal.aborted) setPreview(result);
        } else {
          setStatus('busy');
          if (action) {
            await action(signal);
            if (signal.aborted) return;
            if (clearDraft) setText('');
          }
          const result = await learning.listInboxKnowledge(
            { workspaceId },
            signal,
          );
          if (!signal.aborted) setList(result);
        }
        if (!signal.aborted) setStatus('ready');
      } catch (error) {
        if (signal.aborted) return;
        setList(undefined);
        const missingRoute =
          typeof error === 'object' &&
          error !== null &&
          'status' in error &&
          (error as { status?: unknown }).status === 404;
        setStatus(missingRoute ? 'unsupported' : 'error');
      }
    },
    [learning, workspaceId],
  );

  useEffect(() => {
    void run();
    return () => controller.current?.abort();
  }, [run, refreshToken]);

  const input: DaemonInboxKnowledgePreviewRequest = {
    workspaceId,
    eventKind: 'pr_attention',
    source: 'user_preference',
    text,
    ...(prSignal ? { prSignal } : {}),
  };
  const token = preview?.token;

  if (status === 'unsupported')
    return <p role="status">{label('knowledgeUnsupported')}</p>;
  if (status === 'error')
    return (
      <div className={row}>
        <span role="alert">{label('knowledgeUnavailable')}</span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          ref={reloadRef}
          onClick={() => {
            pendingFocus.current = 'input';
            void run();
          }}
        >
          {label('knowledgeReload')}
        </Button>
      </div>
    );
  if (!list) return <p role="status">{label('knowledgeBusy')}</p>;
  const items = list.items.filter((item) => item.eventKind === 'pr_attention');
  const blocked =
    preview &&
    (!preview.drafts.length ||
      preview.drafts.some(
        (draft) =>
          draft.reviewReason !== null ||
          draft.confidence !== 'explicit' ||
          !draft.routine ||
          !draft.preference ||
          items.some(
            (item) =>
              item.prSignal === prSignal &&
              item.routine === draft.routine &&
              item.preference !== draft.preference,
          ),
      ));
  const busy = status !== 'ready';
  return (
    <>
      <p className="text-muted-foreground">{label('knowledgeHint')}</p>
      <div className={row}>
        <select
          className="h-8 min-w-0 max-w-full rounded-md border bg-background px-2"
          aria-label={t('eventInbox.schedulerSettings.prSignals')}
          value={prSignal ?? ''}
          disabled={status === 'busy'}
          onChange={(e) => {
            reset();
            setSignal(signals.find((s) => s === e.target.value));
          }}
        >
          <option value="">{signalLabel()}</option>
          {signals.map((s) => (
            <option key={s} value={s}>
              {signalLabel(s)}
            </option>
          ))}
        </select>
        <Input
          ref={inputRef}
          className="min-w-0 flex-[1_1_14rem]"
          aria-label={label('knowledgeTitle')}
          autoComplete="off"
          maxLength={4096}
          placeholder={label('knowledgeExample')}
          disabled={status === 'busy'}
          value={text}
          onChange={(e) => {
            reset();
            setText(e.target.value);
          }}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy || !text.trim()}
          onClick={() => void run(input)}
        >
          {label('knowledgePreview')}
        </Button>
      </div>
      {busy && <p role="status">{label('knowledgeBusy')}</p>}
      {preview && (
        <div className="space-y-2 rounded-md bg-muted p-2">
          {blocked ? (
            <p role="status">{label('knowledgeReview')}</p>
          ) : (
            <>
              <div role="status">
                <p>
                  {workspaceId} · {signalLabel(prSignal)}
                </p>
                {preview.drafts.map(
                  (draft) =>
                    draft.routine &&
                    draft.preference && (
                      <p key={draft.routine}>
                        {describe(draft.routine, draft.preference)}
                      </p>
                    ),
                )}
              </div>
              {token ? (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    pendingFocus.current = 'input';
                    void run(
                      (signal) =>
                        learning.saveInboxKnowledge(
                          { preview: input, token, confirmed: true },
                          signal,
                        ),
                      true,
                    );
                  }}
                >
                  {label('knowledgeSave')}
                </Button>
              ) : (
                <p role="status">{label('knowledgeUnsupported')}</p>
              )}
            </>
          )}
        </div>
      )}
      <h4 className="font-medium">{label('knowledgeSaved')}</h4>
      {!items.length && (
        <p className="text-muted-foreground">{label('knowledgeEmpty')}</p>
      )}
      {items.map((item) => (
        <div key={itemKey(item)} className={row}>
          <span>
            {signalLabel(item.prSignal)} ·{' '}
            {describe(item.routine, item.preference)}
          </span>
          {revoke === item ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                ref={confirmRef}
                aria-label={`${label('knowledgeConfirm')}: ${signalLabel(item.prSignal)} · ${describe(item.routine, item.preference)}`}
                onClick={() => {
                  pendingFocus.current = 'input';
                  void run((signal) =>
                    learning.revokeInboxKnowledge(
                      { item, revision: list.revision, confirmed: true },
                      signal,
                    ),
                  );
                }}
              >
                {label('knowledgeConfirm')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={`${label('cancelEdit')}: ${signalLabel(item.prSignal)} · ${describe(item.routine, item.preference)}`}
                onClick={() => {
                  pendingFocus.current = 'revoke';
                  reset();
                }}
              >
                {label('cancelEdit')}
              </Button>
            </>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="outline"
              ref={(element) => {
                if (element) revokeRefs.current.set(itemKey(item), element);
                else revokeRefs.current.delete(itemKey(item));
              }}
              aria-label={`${label('knowledgeRevoke')}: ${signalLabel(item.prSignal)} · ${describe(item.routine, item.preference)}`}
              disabled={busy}
              onClick={() => {
                pendingFocus.current = 'confirm';
                revokeKey.current = itemKey(item);
                reset();
                setRevoke(item);
              }}
            >
              {label('knowledgeRevoke')}
            </Button>
          )}
        </div>
      ))}
    </>
  );
}
