/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { ArrowDownIcon, ArrowUpIcon, Trash2Icon } from 'lucide-react';
import { usePreserveImeEscape } from '../../hooks/usePreserveImeEscape';
import { useI18n } from '../../i18n';
import { useManagedDialogFocus } from '../managed/use-managed-dialog-focus';
import { randomUUID } from '../../utils/random-uuid';
import { triggerBlobDownload } from '../artifacts/artifact-download-utils';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../ui/dialog';
import { chartMessages } from './messages';
import { publicationMessages } from './publication-messages';
import { reportMessages } from './report-messages';
import {
  ReportPublication,
  ReportPublicationResult,
} from './ReportPublication';
import {
  fitsReportText as fits,
  reportLabels,
  type Block,
  type PublishedReport,
  type ReportDocumentV1,
  type ReportTarget,
} from './session-report';
import { handleShadowDialogTab } from './shadow-dialog-tab';

type Draft = {
  revision: number;
  document: ReportDocumentV1 | null | undefined;
};

function replacementRevision(error: unknown) {
  if (!(error instanceof DaemonHttpError) || error.status !== 422) return;
  const { body } = error;
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    !('code' in body) ||
    body.code !== 'report_replacement_required' ||
    !('revision' in body)
  )
    return;
  const { revision } = body;
  if (
    typeof revision === 'number' &&
    Number.isSafeInteger(revision) &&
    revision > 0
  )
    return revision;
}

function newDocument(
  revision: number,
  title: string,
  blocks: Block[],
): ReportDocumentV1 {
  const now = new Date().toISOString();
  return {
    schemaVersion: 1,
    id: randomUUID(),
    revision,
    title,
    description: '',
    blocks,
    createdAt: now,
    updatedAt: now,
  };
}

function focusRecovery(element: HTMLElement | null) {
  element?.focus();
}

const blank = /^[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]*$/u;

function firstOversizedCell(blocks: Block[]) {
  for (const [i, block] of blocks.entries()) {
    if (block.type !== 'table') continue;
    const header = block.columns.findIndex((column) => !fits(column.label));
    if (header !== -1)
      return { block: i + 1, column: header + 1, row: undefined };
    for (const [r, row] of block.rows.entries()) {
      const c = row.findIndex(
        (cell) => typeof cell === 'string' && !fits(cell),
      );
      if (c !== -1) return { block: i + 1, row: r + 1, column: c + 1 };
    }
  }
}

function valid(doc: ReportDocumentV1) {
  return (
    !blank.test(doc.title) &&
    fits(doc.title) &&
    fits(doc.description) &&
    doc.blocks.length <= 30 &&
    doc.blocks.every(
      (b) =>
        !blank.test(b.title) &&
        fits(b.title) &&
        (b.type === 'text' ? fits(b.text) : fits(b.scope.selection)),
    ) &&
    new Blob([JSON.stringify(doc)]).size <= 5 * 1024 * 1024
  );
}

export default function SessionReport({
  target,
  additions: initialAdditions,
  paused = false,
  hidden = false,
  publications,
  onPublished,
  close,
}: {
  paused?: boolean;
  hidden?: boolean;
  target: ReportTarget;
  additions: Block[];
  publications?: PublishedReport[];
  onPublished?: (publication: PublishedReport) => void;
  close: () => void;
}) {
  usePreserveImeEscape(!hidden);
  const focus = useManagedDialogFocus();
  const { language, t } = useI18n();
  const [name, , text] = reportLabels[language];
  const m = reportMessages[language];
  const c = chartMessages[language];
  const { api, sessionId, isCurrent } = target;
  const [controller, setController] = useState(() => new AbortController());
  const { signal } = controller;
  const [additions, setAdditions] = useState(initialAdditions);
  const [saved, setSaved] = useState<Draft>();
  const [draft, setDraft] = useState<ReportDocumentV1>();
  const [busy, setBusy] = useState<
    'get' | 'put' | 'delete' | 'preview' | 'prepare' | 'publish'
  >();
  const [error, setError] = useState<
    'failed' | 'conflict' | 'limit' | ReturnType<typeof firstOversizedCell>
  >();
  const [reloadFailed, setReloadFailed] = useState(false);
  const [closePending, setClosePending] = useState(false);
  const [html, setHtml] = useState('');
  const [automatic, setAutomatic] = useState(false);
  const [due, setDue] = useState(0);
  const [localPublications, setLocalPublications] = useState<PublishedReport[]>(
    [],
  );
  const records = publications ?? localPublications;
  const hasCurrentPublication = records.some(
    (record) =>
      record.id === saved?.document?.id &&
      record.revision === saved?.revision &&
      record.outcome.status === 'published',
  );
  const legacy = saved && saved.document === undefined;
  const dirty = draft !== saved?.document && !!draft;
  const current = useCallback(
    () => !signal.aborted && isCurrent(),
    [signal, isCurrent],
  );
  const failure = useCallback(
    (err: unknown) => {
      if (!current()) return;
      const status =
        err instanceof Object && 'status' in err ? err.status : undefined;
      setError(
        status === 409
          ? 'conflict'
          : status === 413 || status === 400
            ? 'limit'
            : 'failed',
      );
      setBusy(undefined);
    },
    [current],
  );
  const [initialTitle] = useState(name);
  const load = useCallback(
    async (discardDraft = false) => {
      if (!current()) return;
      const incoming = discardDraft ? [] : additions;
      setBusy('get');
      setHtml('');
      setReloadFailed(false);
      if (!discardDraft) setSaved(undefined);
      try {
        const next = await api.get<ReportDocumentV1>(sessionId, { signal });
        if (!current()) return;
        const doc = next.document;
        setAdditions(incoming);
        setDue(0);
        setSaved({ revision: next.revision, document: doc });
        setDraft(
          !doc
            ? newDocument(next.revision, initialTitle, incoming)
            : incoming.length
              ? { ...doc, blocks: [...doc.blocks, ...incoming] }
              : doc,
        );
        setAutomatic(!!next.document && !incoming.length);
        setBusy(undefined);
        setError(undefined);
      } catch (err) {
        if (!current()) return;
        const revision = replacementRevision(err);
        if (revision !== undefined) {
          setAdditions(incoming);
          setSaved({ revision, document: undefined });
          setDraft(undefined);
          setAutomatic(false);
          setDue(0);
          setError(undefined);
          setBusy(undefined);
        } else if (discardDraft) {
          setError('conflict');
          setReloadFailed(true);
          setBusy(undefined);
        } else failure(err);
      }
    },
    [current, api, sessionId, signal, initialTitle, failure, additions],
  );
  useLayoutEffect(() => {
    if (signal.aborted) setController(new AbortController());
    return () => controller.abort();
  }, [controller, signal]);
  useEffect(() => {
    if (paused || busy || saved || error) return;
    queueMicrotask(() => void load());
  }, [load, paused, busy, saved, error]);
  const save = useCallback(
    async (doc: ReportDocumentV1, revision: number) => {
      if (!current()) return;
      const document = {
        ...doc,
        revision,
        updatedAt: new Date(
          Math.max(Date.now(), Date.parse(doc.createdAt)),
        ).toISOString(),
      };
      const cell = firstOversizedCell(document.blocks);
      if (cell) {
        setError(cell);
        return;
      }
      if (!valid(document)) {
        setError('limit');
        return;
      }
      if (legacy && (!window.confirm(m.replace) || !current())) return;
      setBusy('put');
      setError(undefined);
      try {
        const result = await api.put(
          sessionId,
          { expectedRevision: revision, document },
          { signal },
        );
        if (!current()) return;
        setSaved({ revision: result.revision, document: result.document });
        setDraft((latest) => (latest === doc ? result.document : latest));
        setAutomatic(true);
        setBusy(undefined);
      } catch (err) {
        failure(err);
      }
    },
    [current, api, sessionId, signal, failure, legacy, m.replace],
  );
  useEffect(() => {
    if (paused || !automatic || !dirty || !draft || !saved || busy || error)
      return;
    const timer = setTimeout(
      () => void save(draft, saved.revision),
      Math.max(0, due - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [paused, automatic, dirty, draft, saved, busy, error, due, save]);
  function change(next: ReportDocumentV1, structure = false) {
    setDraft(next);
    setDue(Date.now() + (structure ? 0 : 500));
    setHtml('');
    if (typeof error === 'object') {
      if (structure) setError(firstOversizedCell(next.blocks));
    } else if (error !== 'conflict') setError(undefined);
  }
  async function action(kind: 'preview' | 'delete') {
    if (!saved || dirty || busy || paused || error === 'conflict' || !current())
      return;
    if (kind === 'delete') {
      const prompt = legacy ? m.confirmDelete : m.remove;
      const warning = records.length
        ? ' ' + publicationMessages[language].deleteWarning
        : '';
      if (!window.confirm(prompt + warning) || !current()) return;
    }
    setBusy(kind);
    setError(undefined);
    setHtml('');
    try {
      if (kind === 'delete') {
        const result = await api.delete(sessionId, saved.revision, { signal });
        if (!current()) return;
        if (!legacy || !additions.length) return close();
        setSaved(result);
        setDraft(newDocument(result.revision, initialTitle, additions));
        setBusy(undefined);
      } else {
        const result = await api.preview(sessionId, saved.revision, { signal });
        if (!current()) return;
        if (result.revision === saved.revision) setHtml(result.html);
        else setError('conflict');
        setBusy(undefined);
      }
    } catch (err) {
      failure(err);
    }
  }
  const pendingChanges = draft
    ? dirty && (automatic || additions.length > 0 || due > 0)
    : additions.length > 0;
  const confirmDiscard = () => !pendingChanges || window.confirm(m.discard);
  const writing = busy === 'put' || busy === 'delete';
  useEffect(() => {
    if (!closePending || writing) return;
    setClosePending(false);
    if (!pendingChanges || window.confirm(m.discard)) close();
  }, [closePending, writing, pendingChanges, close, m.discard]);
  const field =
    'min-w-0 w-full rounded-md border bg-background px-2 py-1.5 text-base sm:text-sm';
  return (
    <Dialog
      open={!hidden}
      onOpenChange={(open) => {
        if (open || busy === 'publish') return;
        if (writing) setClosePending(true);
        else if (confirmDiscard()) close();
      }}
    >
      <DialogContent
        data-web-shell-session-report=""
        aria-busy={!!busy}
        onOpenAutoFocus={focus.onOpenAutoFocus}
        onCloseAutoFocus={(event) => {
          if (isCurrent()) focus.onCloseAutoFocus(event);
        }}
        onKeyDown={handleShadowDialogTab}
        className="grid-cols-1 sm:max-w-2xl"
      >
        <div className="grid gap-1 pe-7">
          <DialogTitle>{name}</DialogTitle>
          <DialogDescription>{m.notice}</DialogDescription>
        </div>
        {busy === 'delete' && <span role="status">{t('delete.deleting')}</span>}
        {legacy && error !== 'conflict' && (
          <div className="grid gap-2">
            <p
              key={draft ? 'editing' : 'recovery'}
              role="status"
              ref={focusRecovery}
              tabIndex={-1}
            >
              {draft ? m.replaceNotice : m.legacy} · v{saved.revision}
            </p>
            {!draft && (
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  disabled={paused || !!busy}
                  onClick={() => {
                    void load();
                  }}
                >
                  {m.reload}
                </Button>
                <Button
                  disabled={paused || !!busy}
                  onClick={() => {
                    setError(undefined);
                    setDraft(
                      newDocument(saved.revision, initialTitle, additions),
                    );
                  }}
                >
                  {m.start}
                </Button>
                <Button
                  variant="destructive"
                  disabled={paused || !!busy}
                  onClick={() => void action('delete')}
                >
                  {m.deleteOld}
                </Button>
              </div>
            )}
          </div>
        )}
        {error && (
          <div
            role="alert"
            className="flex flex-wrap items-center gap-2 text-destructive"
          >
            {typeof error === 'string' ? (
              <>
                {m[error]}
                {error === 'conflict' && reloadFailed
                  ? ` ${m.reloadFailed}`
                  : ''}
              </>
            ) : (
              (error.row === undefined ? m.headerLimit : m.cellLimit)
                .replace('{block}', String(error.block))
                .replace('{row}', String(error.row))
                .replace('{column}', String(error.column))
            )}
            {(!saved || error === 'conflict') && (
              <Button
                disabled={paused || !!busy}
                variant="outline"
                onClick={() => {
                  if (!draft || confirmDiscard()) void load(!!draft);
                }}
              >
                {saved ? m.reload : t('history.retry')}
              </Button>
            )}
          </div>
        )}
        {busy === 'get' && <span role="status">{t('managed.loading')}</span>}
        {paused && <span role="status">{m.paused}</span>}
        {draft && saved && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              {dirty ? (
                <Button
                  disabled={paused || !!busy || error === 'conflict'}
                  onClick={() => void save(draft, saved.revision)}
                >
                  {busy === 'put'
                    ? t('scheduledTasks.saving')
                    : t('scheduledTasks.save')}
                </Button>
              ) : (
                <span role="status" className="text-muted-foreground">
                  {t('workflowRuns.saved')} · v{saved.revision}
                </span>
              )}
              <Button
                variant="secondary"
                disabled={paused || !!busy || dirty || error === 'conflict'}
                onClick={() => void action('preview')}
              >
                {m.preview}
              </Button>
              {html && (
                <Button
                  onClick={() => {
                    if (current())
                      triggerBlobDownload(
                        new Blob([html], { type: 'text/html;charset=utf-8' }),
                        'session-report.html',
                      );
                  }}
                >
                  {m.download}
                </Button>
              )}
            </div>
            {html && (
              <iframe
                sandbox=""
                referrerPolicy="no-referrer"
                title={m.preview}
                srcDoc={html}
                className="h-[50dvh] w-full rounded-md border"
              />
            )}
            {saved.document && !dirty && target.publishEnabled !== false && (
              <ReportPublication
                key={saved.revision}
                target={target}
                documentId={saved.document.id}
                revision={saved.revision}
                blocks={draft.blocks}
                signal={signal}
                paused={paused || error === 'conflict'}
                disabled={!!busy && busy !== 'prepare' && busy !== 'publish'}
                busy={
                  busy === 'prepare' || busy === 'publish' ? busy : undefined
                }
                hasCurrentPublication={hasCurrentPublication}
                setBusy={setBusy}
                showPreview={setHtml}
                onFailure={failure}
                onPublished={
                  onPublished ??
                  ((next) =>
                    setLocalPublications((previous) => [...previous, next]))
                }
              />
            )}
            <fieldset
              disabled={!!busy && busy !== 'put'}
              className="grid min-w-0 grid-cols-1 gap-3"
            >
              <label>
                {m.title}
                <input
                  className={field}
                  value={draft.title}
                  readOnly={paused}
                  onChange={(e) => change({ ...draft, title: e.target.value })}
                />
              </label>
              <label>
                {t('artifact.descriptionSection')}
                <textarea
                  className={field}
                  value={draft.description}
                  readOnly={paused}
                  onChange={(e) =>
                    change({ ...draft, description: e.target.value })
                  }
                />
              </label>
              {!draft.blocks.length && (
                <p className="text-muted-foreground">{m.empty}</p>
              )}
              {draft.blocks.map((block, i) => {
                const oversized = block.type === 'text' && !fits(block.text);
                const update = (next: Block) =>
                  change({
                    ...draft,
                    blocks: draft.blocks.map((b) => (b === block ? next : b)),
                  });
                const move = (delta: number) => {
                  if (
                    !delta &&
                    (!window.confirm(
                      m.removeBlock.replace('{block}', String(i + 1)),
                    ) ||
                      !current())
                  )
                    return;
                  const blocks = [...draft.blocks];
                  blocks.splice(i, 1);
                  if (delta) blocks.splice(i + delta, 0, block);
                  change({ ...draft, blocks }, true);
                };
                return (
                  <section
                    key={block.id}
                    className="grid min-w-0 grid-cols-1 gap-2 rounded-lg border p-2"
                  >
                    <div className="flex flex-wrap items-center gap-1">
                      <span>{i + 1}.</span>
                      <input
                        aria-label={`${m.title} ${i + 1}`}
                        className={`${field} flex-1 basis-28`}
                        value={block.title}
                        readOnly={paused}
                        onChange={(e) =>
                          update({ ...block, title: e.target.value })
                        }
                      />
                      <div className="ms-auto flex">
                        {(
                          [
                            [m.up, ArrowUpIcon, -1],
                            [m.down, ArrowDownIcon, 1],
                            [t('delete.action'), Trash2Icon, 0],
                          ] as const
                        ).map(([label, Icon, delta]) => (
                          <Button
                            key={delta}
                            size="icon"
                            variant="ghost"
                            aria-label={`${label} ${i + 1}`}
                            title={label}
                            disabled={paused || !draft.blocks[i + delta]}
                            onClick={() => move(delta)}
                          >
                            <Icon />
                          </Button>
                        ))}
                      </div>
                    </div>
                    {block.type === 'text' ? (
                      <>
                        {oversized && (
                          <span role="alert" className="text-destructive">
                            {m.textLimit.replace('{block}', String(i + 1))}
                          </span>
                        )}
                        <textarea
                          aria-invalid={oversized}
                          rows={3}
                          aria-label={`${text} ${i + 1}`}
                          className={field}
                          value={block.text}
                          readOnly={paused}
                          onChange={(e) =>
                            update({ ...block, text: e.target.value })
                          }
                        />
                      </>
                    ) : (
                      <>
                        <p className="whitespace-pre-line text-xs text-muted-foreground [overflow-wrap:anywhere]">
                          {block.scope.sourceType} · {block.scope.capturedAt}
                          <br />
                          {block.scope.selection}
                          <br />
                          {block.scope.actualRows} × {block.scope.actualColumns}{' '}
                          · {m.available}:{' '}
                          {block.scope.availableRows ?? c.unknown} ×{' '}
                          {block.scope.availableColumns ?? c.unknown}
                          {block.scope.sampled && ` · ${c.sample}`}
                          {block.scope.truncated && ` · ${c.resultTruncated}`}
                        </p>
                        {block.type === 'chart' ? (
                          <img
                            className="max-h-60 max-w-full object-contain"
                            alt={block.alt}
                            src={block.image.dataUri}
                          />
                        ) : (
                          <div className="max-h-48 overflow-auto">
                            <table className="text-xs whitespace-pre">
                              <thead>
                                <tr>
                                  {block.columns.map((col) => (
                                    <th
                                      className="px-2 text-start"
                                      key={col.key}
                                    >
                                      {col.label}
                                    </th>
                                  ))}
                                </tr>
                              </thead>
                              <tbody>
                                {block.rows.map((row, r) => (
                                  <tr key={r}>
                                    {row.map((cell, j) => (
                                      <td className="border-t p-2" key={j}>
                                        {cell ?? '∅ NULL'}
                                      </td>
                                    ))}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </>
                    )}
                  </section>
                );
              })}
              <div className="flex flex-wrap justify-between gap-2">
                <Button
                  variant="outline"
                  disabled={paused || draft.blocks.length >= 30}
                  onClick={() =>
                    change(
                      {
                        ...draft,
                        blocks: [
                          ...draft.blocks,
                          {
                            id: randomUUID(),
                            type: 'text',
                            title: text,
                            text: '',
                          },
                        ],
                      },
                      true,
                    )
                  }
                >
                  + {text}
                </Button>
                {saved.document && (
                  <Button
                    variant="ghost"
                    className="text-destructive"
                    disabled={paused || dirty || !!busy || error === 'conflict'}
                    onClick={() => void action('delete')}
                  >
                    {m.remove}
                  </Button>
                )}
              </div>
            </fieldset>
          </>
        )}
        {records.map((record) => (
          <ReportPublicationResult
            key={record.outcome.publicationId}
            target={target}
            publication={record}
          />
        ))}
      </DialogContent>
    </Dialog>
  );
}
