/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { useEffect, useState } from 'react';
import type { DaemonSessionSavedWorkflowDetail as Detail } from '@qwen-code/sdk/daemon';
import {
  useConnection,
  useActions,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { PlayIcon, RefreshCwIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import { Input } from '../ui/input';
import { Textarea } from '../ui/textarea';
import { WorkflowPreflight } from './WorkflowPreflight';
import { readFields, workflowArgs } from './workflow-inputs';
import { workflowPreviewMessages } from './workflow-preview-messages';
import {
  emptyRunBudget,
  parseRunBudget,
  WorkflowRunBudget,
  type RunBudget,
} from './WorkflowRunBudget';

interface Props {
  workflow: Pick<Detail, 'name' | 'source'>;
  startingName: string | null;
  onRun: (sessionId: string, args?: unknown, budget?: RunBudget) => void;
}

export function WorkflowRunPreview({ workflow, startingName, onRun }: Props) {
  const { t } = useI18n();
  const { sessionId, supportedCommands } = useConnection();
  const [open, setOpen] = useState(false);
  const enabled =
    supportedCommands?.workflowToolFeatures?.runSavedArgs === true;
  const starting = startingName === workflow.name;
  const button = (
    <Button
      type="button"
      size="sm"
      disabled={startingName !== null}
      aria-label={t('workflowRuns.runNamed', { name: workflow.name })}
      onClick={
        enabled || open || !sessionId ? undefined : () => onRun(sessionId)
      }
    >
      {starting ? (
        <RefreshCwIcon className="animate-spin" data-icon="inline-start" />
      ) : (
        <PlayIcon data-icon="inline-start" />
      )}
      {starting ? t('workflowRuns.starting') : t('workflowRuns.run')}
    </Button>
  );
  if (!enabled && !open) return button;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>{button}</DialogTrigger>
      {open && (
        <DialogContent
          className="grid-cols-1 wrap-anywhere sm:max-w-lg"
          onCloseAutoFocus={(event) => {
            // Radix restores focus asynchronously, after a fast reply can re-enable Run.
            if (document.activeElement !== document.body)
              event.preventDefault();
          }}
        >
          <DialogTitle className="pe-8">
            {t('workflowRuns.runNamed', { name: workflow.name })}
          </DialogTitle>
          {!enabled && <p role="alert">{t('workflowRuns.startUnsupported')}</p>}
          <Definition
            workflow={workflow}
            sessionId={sessionId}
            startingName={startingName}
            unsupported={!enabled}
            onRun={(...input) => {
              setOpen(false);
              onRun(...input);
            }}
          />
        </DialogContent>
      )}
    </Dialog>
  );
}

function Definition({
  workflow: { name, source },
  sessionId,
  startingName,
  unsupported,
  onRun,
}: Props & { sessionId?: string; unsupported?: boolean }) {
  const { t, language } = useI18n();
  const copy = workflowPreviewMessages(language);
  const actions = useActions();
  const [detail, setDetail] = useState<Detail | null>();
  useEffect(() => {
    let current = true;
    void actions.readSavedWorkflow(name).then(
      (result) => {
        if (current)
          setDetail(
            result &&
              result.name === name &&
              result.source === source &&
              result.sessionId === sessionId
              ? result
              : null,
          );
      },
      () => {
        if (current) setDetail(null);
      },
    );
    return () => {
      current = false;
    };
  }, [actions, name, source, sessionId]);
  const phases = detail?.meta?.phases;
  const preview = detail?.preview;
  return (
    <>
      <DialogDescription>
        {detail === undefined
          ? t('workflowRuns.detail.loading')
          : !detail
            ? t('workflowRuns.detail.loadFailed')
            : (detail.meta?.description ??
              t('workflowRuns.detail.noDescription'))}
      </DialogDescription>
      {detail && (
        <>
          <div className="space-y-1 text-muted-foreground">
            {phases?.length ? (
              <>
                <strong>
                  {t('workflowRuns.detail.phases', { count: phases.length })}
                </strong>
                <ol className="list-decimal ps-5">
                  {phases.map((phase, index) => (
                    <li key={index}>
                      {phase.title}
                      {phase.model && ` (${phase.model})`}
                      {phase.detail && ` — ${phase.detail}`}
                    </li>
                  ))}
                </ol>
              </>
            ) : (
              <p>{copy.noPhases}</p>
            )}
            {preview && (
              <>
                <p>
                  {copy.sites}: {preview.agentCallSites} · {copy.depth}:{' '}
                  {preview.argsMaxDepth}
                </p>
                <p>
                  {copy.warnings}: {preview.warningAgents} agents /{' '}
                  {preview.warningTokens.toLocaleString(language)} tokens
                </p>
              </>
            )}
            <p>{copy.notice}</p>
          </div>
          <WorkflowPreflight detail={detail}>
            <Inputs
              key={JSON.stringify(detail.inputs, [
                'name',
                'type',
                'required',
                'default',
              ])}
              detail={detail}
              disabled={startingName !== null || unsupported === true}
              onRun={onRun}
            />
          </WorkflowPreflight>
        </>
      )}
    </>
  );
}

function Inputs({
  detail,
  disabled,
  onRun,
}: {
  detail: Detail;
  disabled: boolean;
  onRun: Props['onRun'];
}) {
  const { t, language } = useI18n();
  const copy = workflowPreviewMessages(language);
  const { supportedCommands } = useConnection();
  const supported =
    supportedCommands?.workflowToolFeatures?.runSavedBudget === true;
  const [draft, setDraft] = useState(emptyRunBudget);
  const models = detail.preview?.defaultModels ?? [];
  const modelUnavailable =
    draft.defaultModel !== '' && !models.includes(draft.defaultModel);
  const budget = modelUnavailable ? null : parseRunBudget(draft);
  const fields = readFields(detail.inputs);
  const [values, setValues] = useState(
    () => fields?.map((field) => String(field.default ?? '')) ?? [],
  );
  if (!fields) return <p role="alert">{copy.invalid}</p>;
  const result = workflowArgs(
    fields,
    values,
    detail.preview?.argsMaxDepth ?? 64,
  );
  return (
    <>
      {fields.length ? (
        fields.map((field, index) => {
          const props = {
            value: values[index],
            required: field.required,
            onChange: (
              e: React.ChangeEvent<
                HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
              >,
            ) =>
              setValues(
                values.map((value, i) =>
                  i === index ? e.target.value : value,
                ),
              ),
          };
          return (
            <label key={field.name} className="grid gap-1">
              {field.name} ({field.type}){field.required ? ' *' : ''}
              {field.type === 'boolean' ? (
                <select
                  {...props}
                  className="h-9 rounded-md border bg-background px-2"
                >
                  <option value="">—</option>
                  <option>true</option>
                  <option>false</option>
                </select>
              ) : field.type === 'string' ? (
                <Textarea {...props} rows={2} />
              ) : (
                <Input {...props} inputMode="decimal" />
              )}
            </label>
          );
        })
      ) : (
        <label className="grid gap-1">
          {copy.raw}
          <Textarea
            spellCheck={false}
            className="font-mono"
            value={values[0] ?? ''}
            onChange={(e) => setValues([e.target.value])}
          />
        </label>
      )}
      {'error' in result ? (
        <p role="alert" className="text-destructive">
          {result.field && `${result.field}: `}
          {copy[result.error]}
        </p>
      ) : (
        <div aria-live="polite">
          {copy.args}
          <pre className="mt-1 max-h-36 overflow-auto rounded-md bg-muted p-2 whitespace-pre-wrap">
            {JSON.stringify(result.args, null, 2) ?? copy.none}
          </pre>
        </div>
      )}
      {!supported && budget !== undefined && (
        <p role="alert" className="text-destructive">
          {copy.budgetUnsupported}
        </p>
      )}
      {(supported || budget !== undefined) && (
        <WorkflowRunBudget
          draft={draft}
          models={models}
          modelUnavailable={modelUnavailable}
          onChange={setDraft}
        />
      )}
      <DialogFooter>
        <DialogClose asChild>
          <Button variant="outline">{t('common.cancel')}</Button>
        </DialogClose>
        <Button
          disabled={
            disabled ||
            'error' in result ||
            budget === null ||
            (!supported && budget !== undefined)
          }
          onClick={() => {
            if ('args' in result && budget !== null)
              onRun(detail.sessionId, result.args, ...(budget ? [budget] : []));
          }}
        >
          {copy.confirm}
        </Button>
      </DialogFooter>
    </>
  );
}
