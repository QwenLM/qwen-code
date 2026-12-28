/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useLayoutEffect, useRef, useState } from 'react';
import { GeneratedUiSurface } from '../../generated-ui/GeneratedUiSurface';
import {
  useGeneratedUiAnalysis,
  type GeneratedUiPage,
} from '../../generated-ui/use-generated-ui-analysis';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Textarea } from '../ui/textarea';
import { usageAnalysisMessages } from './usage-analysis-messages';

export function UsageAnalysis({
  id,
  page,
  refreshing = false,
  request = page?.request,
}: {
  id: string;
  request?: GeneratedUiPage['request'];
  page: GeneratedUiPage | null;
  refreshing?: boolean;
}) {
  const { language, t } = useI18n();
  const labels = usageAnalysisMessages[language];
  const [question, setQuestion] = useState('');
  const [draftRequest, setDraftRequest] = useState(() => request);
  if (request && draftRequest !== request) {
    setDraftRequest(() => request);
    setQuestion('');
  }
  const { surface, run, cancel, ready, attempt, snapshotIssue } =
    useGeneratedUiAnalysis(refreshing ? null : page);
  const busy = attempt === 'running';
  const [editing, setEditing] = useState(false);
  const view = surface?.analysis.view;
  const collapsed = Boolean(
    view && surface?.analysis.status === 'ready' && !editing && !busy,
  );
  const section = useRef<HTMLElement>(null);
  const lastFocused = useRef<HTMLElement | null>(null);
  const focusEditor = useRef(false);
  const editButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const statusMessage = useRef<HTMLParagraphElement>(null);
  // Reset before Edit becomes interactive so a late effect cannot undo a click.
  useLayoutEffect(() => {
    if (view) setEditing(false);
  }, [view]);
  useLayoutEffect(() => {
    if (!section.current) return;
    const editor = section.current.querySelector(
      'textarea',
    ) as HTMLElement | null;
    const previous = lastFocused.current;
    const previousDisconnected = Boolean(previous && !previous.isConnected);
    if (focusEditor.current) {
      focusEditor.current = false;
      if (!editor) {
        if (previousDisconnected) lastFocused.current = null;
        return;
      }
      editor.focus();
      lastFocused.current = editor;
      return;
    }
    if (!previous || !previousDisconnected) return;
    lastFocused.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && active !== previous) return;
    const target = collapsed
      ? editButton.current
      : !refreshing && !ready
        ? statusMessage.current
        : busy
          ? cancelButton.current
          : editor;
    if (!target || !section.current.contains(target)) return;
    target.focus();
    lastFocused.current = target;
  });

  useLayoutEffect(() => {
    if (attempt === 'revoked') {
      setQuestion('');
    }
  }, [attempt]);

  if (!page && !refreshing) return null;

  function submit() {
    if (!page || refreshing) return;
    const { id: workspaceId, workspaceGeneration } = page.workspace;
    if (!question.trim() || busy || !ready || !workspaceGeneration) return;
    void run((data, signal) =>
      page.request(
        `/workspaces/${encodeURIComponent(workspaceId)}/generated-ui/usage?workspaceGeneration=${encodeURIComponent(workspaceGeneration)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ question: question.trim(), language, data }),
          signal,
          redirect: 'error',
          cache: 'no-store',
        },
      ),
    );
  }
  const disabledForm = busy || refreshing;
  return (
    <section
      ref={section}
      id={id}
      aria-label={labels.custom}
      className="flex min-w-0 flex-col gap-2"
      onFocusCapture={(event) => {
        if (event.target instanceof HTMLElement)
          lastFocused.current = event.target;
      }}
    >
      {collapsed ? (
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate" title={question}>
            {question}
          </span>
          <Button
            ref={editButton}
            type="button"
            size="sm"
            variant="outline"
            className="pointer-coarse:min-h-11"
            onClick={() => {
              focusEditor.current = true;
              setEditing(true);
            }}
          >
            {labels.edit}
          </Button>
        </div>
      ) : !refreshing && !ready ? (
        <p ref={statusMessage} role="status" tabIndex={-1}>
          {snapshotIssue === 'clock-skew' ? labels.clockSkew : labels.stale}
        </p>
      ) : (
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <div className="flex flex-wrap gap-2">
            {(['team', 'budget'] as const).map((key) => (
              <Button
                key={key}
                type="button"
                size="sm"
                variant="secondary"
                className="pointer-coarse:min-h-11"
                disabled={disabledForm}
                onClick={(event) => {
                  setQuestion(labels[`${key}Prompt`]);
                  event.currentTarget.form?.querySelector('textarea')?.focus();
                }}
              >
                {labels[key]}
              </Button>
            ))}
          </div>
          <Textarea
            value={question}
            rows={2}
            maxLength={1000}
            readOnly={disabledForm}
            aria-label={labels.question}
            placeholder={labels.question}
            aria-describedby={`${id}-notice`}
            onChange={(event) => setQuestion(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === 'Enter' &&
                (event.ctrlKey || event.metaKey) &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                submit();
              }
            }}
          />
          <div className="flex flex-wrap items-center justify-end gap-2">
            <p
              id={`${id}-notice`}
              className="min-w-0 flex-[1_1_14rem] text-xs leading-relaxed text-muted-foreground"
            >
              {labels.disclosure}
            </p>
            {busy ? (
              <>
                <span role="status">{labels.busy}</span>
                <Button
                  ref={cancelButton}
                  type="button"
                  variant="outline"
                  className="pointer-coarse:min-h-11"
                  onClick={cancel}
                >
                  {t('common.cancel')}
                </Button>
              </>
            ) : (
              <Button
                type="submit"
                className="pointer-coarse:min-h-11"
                disabled={refreshing || !question.trim()}
              >
                {labels.submit}
              </Button>
            )}
          </div>
          {(attempt === 'failed' || attempt === 'revoked') && (
            <p role="alert">{labels.failed}</p>
          )}
        </form>
      )}
      {surface && <GeneratedUiSurface {...surface} />}
    </section>
  );
}
