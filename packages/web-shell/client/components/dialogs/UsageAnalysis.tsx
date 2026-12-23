/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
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
}: {
  id: string;
  page: GeneratedUiPage;
}) {
  const { language, t } = useI18n();
  const labels = usageAnalysisMessages[language];
  const [question, setQuestion] = useState('');
  const { surface, run, close, ready, attempt } = useGeneratedUiAnalysis(page);
  const busy = attempt === 'running';
  function submit() {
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
  return (
    <section
      id={id}
      aria-label={labels.title}
      className="min-w-0 space-y-3 rounded-xl border bg-background p-3 text-sm"
    >
      {!ready ? (
        <p role="status">{labels.stale}</p>
      ) : (
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <div className="flex flex-wrap gap-2">
            {(['cache', 'forecast', 'cost'] as const).map((key) => (
              <Button
                key={key}
                type="button"
                size="sm"
                variant="secondary"
                className="pointer-coarse:min-h-11"
                disabled={busy}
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
            readOnly={busy}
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
                  type="button"
                  variant="outline"
                  className="pointer-coarse:min-h-11"
                  onClick={close}
                >
                  {t('common.cancel')}
                </Button>
              </>
            ) : (
              <Button
                type="submit"
                className="pointer-coarse:min-h-11"
                disabled={!question.trim()}
              >
                {labels.submit}
              </Button>
            )}
          </div>
          {attempt === 'failed' && <p role="alert">{labels.failed}</p>}
        </form>
      )}
      {surface && <GeneratedUiSurface {...surface} />}
    </section>
  );
}
