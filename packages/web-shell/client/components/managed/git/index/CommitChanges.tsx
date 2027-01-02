/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useId, useRef, useState } from 'react';
import { randomUUID } from '@/utils/random-uuid';
import { escapeLiteralPath } from '../../managed-workspace-git';
import { sanitizeControlChars } from '../../../messages/toolFormatting';
import { Button } from '../../../ui/button';
import { Input } from '../../../ui/input';
import { Textarea } from '../../../ui/textarea';
import { useI18n } from '@/i18n';

export type Locator =
  | { sessionId: string }
  | { workspaceId: string; cwdRelative: string };
type Identity = { name: string; email: string };
type FileVersion = { path: string; version: string };
type Preview = {
  v: 1;
  target: string;
  head: string;
  previewId: string;
  files: Array<FileVersion & { staged: boolean; unstaged: boolean }>;
  stagedPatch: string;
  identity?: Identity;
};
type Change =
  | { operation: 'stage' | 'unstage'; files: FileVersion[] }
  | { operation: 'commit'; identity: Identity; message: string };
export type Request = Locator &
  (
    | { operation: 'preview' }
    | (Change & {
        target: string;
        requestId: string;
        expectedHead: string;
        previewId: string;
      })
  );
export type Result =
  | { operation: 'preview'; data: Preview }
  | {
      [K in Change['operation']]: {
        operation: K;
        data: { v: 1; head: string };
      };
    }[Change['operation']];
type Props = {
  locator: Locator;
  gitOperations: readonly string[];
  unavailable?: boolean;
  active?: boolean;
  call: (
    request: Request,
    signal: AbortSignal,
  ) => Promise<Result | import('../refs/BranchesRemotes').Result>;
};

function validCommitName(name: string) {
  return (
    name.length > 0 &&
    name.length <= 128 &&
    name === name.trim() &&
    !name.startsWith('.') &&
    !name.endsWith('.') &&
    !/["'.,:;<>\\]/.test(name[0] + name.at(-1)) &&
    /^[^<>\p{Cc}\p{Cs}\p{Bidi_Control}]+$/u.test(name)
  );
}

function validCommitEmail(email: string) {
  return (
    email.length <= 254 &&
    /^[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i.test(
      email,
    )
  );
}

function validCommitMessage(message: string) {
  return (
    message.trim().length > 0 &&
    message.length <= 8192 &&
    !/[\0\p{Cs}]/u.test(message)
  );
}

export function isValidPreviewSnapshot(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const p = data as Partial<Preview>;
  return (
    p.v === 1 &&
    typeof p.target === 'string' &&
    p.target.length > 0 &&
    typeof p.previewId === 'string' &&
    p.previewId.length > 0 &&
    typeof p.head === 'string' &&
    p.head.length > 0 &&
    typeof p.stagedPatch === 'string' &&
    Array.isArray(p.files) &&
    new Set(p.files.map((file) => file?.path)).size === p.files.length &&
    p.files.every(
      (file) =>
        !!file &&
        typeof file.path === 'string' &&
        file.path.length > 0 &&
        typeof file.version === 'string' &&
        file.version.length > 0 &&
        typeof file.staged === 'boolean' &&
        typeof file.unstaged === 'boolean',
    ) &&
    (p.identity === undefined ||
      (p.identity !== null &&
        typeof p.identity === 'object' &&
        typeof p.identity.name === 'string' &&
        typeof p.identity.email === 'string'))
  );
}

export function CommitChanges(props: Props) {
  return <Checkout key={JSON.stringify(props.locator)} {...props} />;
}

function Checkout({
  locator,
  call,
  gitOperations,
  unavailable,
  active = true,
}: Props) {
  const { t } = useI18n();
  const helpId = useId();
  const [retry, setRetry] =
    useState<Exclude<Request, { operation: 'preview' }>>();
  const [preview, setPreview] = useState<Preview>();
  const [failed, setFailed] = useState(false);
  const [message, setMessage] = useState('');
  const [draft, setDraft] = useState<Identity>();
  const lastTarget = useRef<string | undefined>(undefined);
  const { name, email } = draft ?? preview?.identity ?? { name: '', email: '' };
  const [confirmed, setConfirmed] = useState(false);
  const refresh = useRef<HTMLButtonElement>(null);
  const pending = useRef<AbortController | null>(null);
  const latest = useRef({ call, gitOperations });
  latest.current = { call, gitOperations };
  async function load(change?: Change) {
    if (pending.current || (!change && !gitOperations.includes('preview')))
      return;
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    setFailed(false);
    setPreview(undefined);
    setConfirmed(false);
    try {
      if (change) {
        const request = preview
          ? {
              ...locator,
              ...change,
              target: preview.target,
              requestId: randomUUID(),
              expectedHead: preview.head,
              previewId: preview.previewId,
            }
          : retry;
        if (!request || !gitOperations.includes(request.operation))
          throw new Error();
        setRetry(request);
        const result = await call(request, signal);
        if (signal.aborted) return;
        if (
          result.operation !== change.operation ||
          result.data.v !== 1 ||
          !result.data.head
        )
          throw new Error();
        setRetry(undefined);
        if (change.operation === 'commit') {
          setMessage('');
          setDraft(undefined);
        }
      }
      if (!latest.current.gitOperations.includes('preview')) return;
      const reply = await latest.current.call(
        { ...locator, operation: 'preview' },
        signal,
      );
      if (signal.aborted) return;
      if (reply.operation !== 'preview' || !isValidPreviewSnapshot(reply.data))
        throw new Error();
      setRetry(undefined);
      setPreview(reply.data);
      if (lastTarget.current !== reply.data.target) {
        setDraft(undefined);
        setMessage('');
        lastTarget.current = reply.data.target;
      }
    } catch (error) {
      if (!signal.aborted) {
        setFailed(true);
        if (
          change &&
          error &&
          typeof error === 'object' &&
          'status' in error &&
          (error.status === 400 || error.status === 409)
        )
          setRetry(undefined);
      }
    } finally {
      if (!signal.aborted) pending.current = null;
    }
  }
  const initialLoad = useRef(load);
  initialLoad.current = load;
  useEffect(() => {
    void initialLoad.current();
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, []);
  const retryRef = useRef(retry);
  retryRef.current = retry;
  const wasActive = useRef(active);
  useEffect(() => {
    if (!active) {
      wasActive.current = false;
      return;
    }
    if (!wasActive.current) {
      wasActive.current = true;
      if (!retryRef.current) void initialLoad.current();
    }
  }, [active]);
  const previewGranted = gitOperations.includes('preview');
  const commitGranted = gitOperations.includes('commit');
  useEffect(() => {
    if (!commitGranted) setConfirmed(false);
  }, [commitGranted]);
  const wasGranted = useRef(previewGranted);
  useEffect(() => {
    if (!previewGranted) {
      setConfirmed(false);
    } else if (!wasGranted.current && !retryRef.current) {
      void initialLoad.current();
    }
    wasGranted.current = previewGranted;
  }, [previewGranted]);
  const busy = !preview && !failed;
  const canCommit =
    preview?.files.some((file) => file.staged) && !!preview.stagedPatch.trim();
  if (!previewGranted) return null;
  return (
    <section
      aria-label={t('managed.gitIndex.commitAria')}
      aria-busy={busy}
      className="flex min-w-0 flex-col gap-3 text-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>
          {t('managed.gitIndex.changes')}{' '}
          {preview && `· ${preview.files.length}`}
        </strong>
        <Button
          type="button"
          variant="outline"
          ref={refresh}
          aria-disabled={busy}
          onClick={() => void load()}
        >
          {t('common.refresh')}
        </Button>
      </div>
      {busy && <span role="status">{t('managed.gitIndex.updating')}</span>}
      {failed && <span role="alert">{t('managed.gitIndex.verifyFailed')}</span>}
      {failed && retry && gitOperations.includes(retry.operation) && (
        <Button
          onClick={() => {
            refresh.current?.focus();
            void load(retry);
          }}
        >
          {t('managed.gitRetry')}
        </Button>
      )}
      {preview && !unavailable && (
        <>
          {!preview.files.length && <p>{t('managed.gitIndex.empty')}</p>}
          {preview.files.map(({ path, version, staged, unstaged }) => (
            <div key={path} className="flex flex-wrap items-center gap-2">
              <bdi className="min-w-0 flex-1 basis-40 whitespace-pre-wrap break-all">
                {escapeLiteralPath(path)}
              </bdi>
              {(['unstage', 'stage'] as const).map(
                (operation) =>
                  gitOperations.includes(operation) &&
                  (operation === 'stage' ? unstaged : staged) && (
                    <Button
                      type="button"
                      key={operation}
                      variant="outline"
                      aria-label={`${operation === 'stage' ? t('managed.gitIndex.stage') : t('managed.gitIndex.unstage')} ${escapeLiteralPath(path)}`}
                      onClick={() => {
                        refresh.current?.focus();
                        void load({ operation, files: [{ path, version }] });
                      }}
                    >
                      {operation === 'stage'
                        ? t('managed.gitIndex.stage')
                        : t('managed.gitIndex.unstage')}
                    </Button>
                  ),
              )}
            </div>
          ))}
          {gitOperations.includes('commit') &&
            preview.files.some((file) => file.staged) && (
              <>
                <strong>
                  {t('managed.gitIndex.allStaged')} ·{' '}
                  {sanitizeControlChars(preview.head.slice(0, 12))}
                </strong>
                {!canCommit ? (
                  <p>{t('managed.gitIndex.previewRequired')}</p>
                ) : (
                  <>
                    <pre
                      tabIndex={0}
                      className="max-h-64 overflow-auto rounded-lg bg-muted p-3 text-xs"
                    >
                      {sanitizeControlChars(preview.stagedPatch)}
                    </pre>
                    <div>
                      <label>
                        {t('managed.gitIndex.authorName')}
                        <Input
                          value={name}
                          maxLength={128}
                          aria-invalid={!validCommitName(name)}
                          aria-describedby={`${helpId}-name`}
                          onChange={(event) => {
                            setDraft({
                              name: event.target.value,
                              email,
                            });
                            setConfirmed(false);
                          }}
                        />
                      </label>
                      <p
                        id={`${helpId}-name`}
                        className="text-xs text-muted-foreground"
                      >
                        {t('managed.gitIndex.nameHelp')}
                      </p>
                    </div>
                    <div>
                      <label>
                        {t('managed.gitIndex.email')}
                        <Input
                          type="email"
                          value={email}
                          maxLength={254}
                          aria-invalid={!validCommitEmail(email)}
                          aria-describedby={`${helpId}-email`}
                          onChange={(event) => {
                            setDraft({
                              name,
                              email: event.target.value,
                            });
                            setConfirmed(false);
                          }}
                        />
                      </label>
                      <p
                        id={`${helpId}-email`}
                        className="text-xs text-muted-foreground"
                      >
                        {t('managed.gitIndex.emailHelp')}
                      </p>
                    </div>
                    <div>
                      <label>
                        {t('managed.gitIndex.message')}
                        <Textarea
                          value={message}
                          maxLength={8192}
                          aria-invalid={!validCommitMessage(message)}
                          aria-describedby={`${helpId}-message`}
                          onChange={(event) => {
                            setMessage(event.target.value);
                            setConfirmed(false);
                          }}
                        />
                      </label>
                      <p
                        id={`${helpId}-message`}
                        className="text-xs text-muted-foreground"
                      >
                        {t('managed.gitIndex.messageConfirmHelp')}
                      </p>
                    </div>
                    <label>
                      <input
                        type="checkbox"
                        checked={confirmed}
                        onChange={(event) => setConfirmed(event.target.checked)}
                      />{' '}
                      {t('managed.gitIndex.confirm')}
                    </label>
                    <Button
                      type="button"
                      disabled={
                        !confirmed ||
                        !validCommitMessage(message) ||
                        !validCommitName(name) ||
                        !validCommitEmail(email)
                      }
                      onClick={() => {
                        refresh.current?.focus();
                        void load({
                          operation: 'commit',
                          identity: { name, email },
                          message,
                        });
                      }}
                    >
                      {t('managed.gitIndex.commitButton')}
                    </Button>
                  </>
                )}
              </>
            )}
        </>
      )}
    </section>
  );
}
