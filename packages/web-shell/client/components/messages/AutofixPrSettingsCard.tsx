/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  GitPullRequestIcon,
  PlusIcon,
  SparklesIcon,
  XIcon,
} from 'lucide-react';
import type { DaemonModelConfiguration } from '@qwen-code/sdk/daemon';
import type {
  DaemonSettingDescriptor,
  DaemonSettingUpdateResult,
  DaemonWorkspaceProviderStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { Alert, AlertAction, AlertDescription } from '../ui/alert';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '../ui/card';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldTitle,
} from '../ui/field';
import { Input } from '../ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Separator } from '../ui/separator';
import { Spinner } from '../ui/spinner';
import { Switch } from '../ui/switch';
import { Textarea } from '../ui/textarea';
import {
  getAutofixPrSettingsMessages,
  type AutofixPrSettingsMessages,
} from './autofix-pr-settings-messages';
import {
  AUTOFIX_ESCALATE_FAILURES_MAX,
  AUTOFIX_ESCALATE_FAILURES_MIN,
  AUTOFIX_INSTRUCTIONS_MAX_CHARS,
  AUTOFIX_MAX_CONCURRENT_ROUNDS_MAX,
  AUTOFIX_MAX_CONCURRENT_ROUNDS_MIN,
  AUTOFIX_MAX_FALLBACK_MODELS,
  AUTOFIX_MAX_PUSHES_MAX,
  AUTOFIX_MAX_PUSHES_MIN,
  AUTOFIX_PRECOMPRESS_RATIO_MAX,
  AUTOFIX_PRECOMPRESS_RATIO_MIN,
  AUTOFIX_PR_SETTING_KEY,
  SERVE_AUTOFIX_PR_SETTING_KEY,
  diffAutofixPrSettingsDraft,
  extractAutofixPrSettingsDraft,
  extractConfiguredModelSuggestions,
  moveFallbackModel,
  parseModelFallbackInput,
  removeFallbackModel,
  validateAutofixPrSettingsDraft,
  type AutofixAuditReasoningEffort,
  type AutofixOnMergedMode,
  type AutofixPrSettingsDraft,
} from './autofix-pr-settings-model';

export interface AutofixPrSettingsCardProps {
  settings: readonly DaemonSettingDescriptor[];
  scope: 'workspace' | 'user';
  onSaveSetting: (
    key: string,
    value: unknown,
  ) => Promise<DaemonSettingUpdateResult | undefined>;
  onSwitchToUserScope?: () => void;
  modelSuggestions?: {
    providers?: readonly DaemonWorkspaceProviderStatus[];
    configurations?: readonly DaemonModelConfiguration[];
  };
}

interface NumericDraftStrings {
  maxConcurrentRounds: string;
  escalateAfterConsecutiveFailures: string;
  maxPushes: string;
  autoCompressContextRatio: string;
}

function numericStringsFromDraft(
  draft: AutofixPrSettingsDraft,
): NumericDraftStrings {
  return {
    maxConcurrentRounds: String(draft.serve.maxConcurrentRounds),
    escalateAfterConsecutiveFailures: String(
      draft.serve.repair.escalateAfterConsecutiveFailures,
    ),
    maxPushes: String(draft.round.maxPushes),
    autoCompressContextRatio: String(draft.round.autoCompressContextRatio),
  };
}

function parseIntegerInput(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return Number.NaN;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) ? parsed : Number.NaN;
}

function parseFloatInput(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return Number.NaN;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

interface SwitchFieldRowProps {
  id: string;
  label: string;
  description: string;
  checked: boolean;
  disabled: boolean;
  onCheckedChange: (checked: boolean) => void;
}

function SwitchFieldRow({
  id,
  label,
  description,
  checked,
  disabled,
  onCheckedChange,
}: SwitchFieldRowProps) {
  return (
    <Field orientation="responsive" className="gap-4">
      <FieldContent className="min-w-0">
        <FieldTitle>
          <label htmlFor={id}>{label}</label>
        </FieldTitle>
        <FieldDescription>{description}</FieldDescription>
      </FieldContent>
      <div className="flex items-center justify-end max-md:justify-start">
        <Switch
          id={id}
          checked={checked}
          disabled={disabled}
          onCheckedChange={(next) => onCheckedChange(next === true)}
        />
      </div>
    </Field>
  );
}

interface FallbackModelListEditorProps {
  id: string;
  label: string;
  description: string;
  models: readonly string[];
  datalistId: string;
  disabled: boolean;
  error?: string;
  messages: AutofixPrSettingsMessages;
  onChange: (next: string[]) => void;
}

function FallbackModelListEditor({
  id,
  label,
  description,
  models,
  datalistId,
  disabled,
  error,
  messages,
  onChange,
}: FallbackModelListEditorProps) {
  const [inputValue, setInputValue] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  const handleAdd = () => {
    if (disabled || !inputValue.trim()) return;
    const parsed = parseModelFallbackInput(inputValue, models);
    if (parsed.added.length > 0) {
      onChange(parsed.next);
    }
    if (parsed.invalid.length > 0) {
      setNotice(messages.fallbackInvalidNotice);
    } else if (parsed.truncated) {
      setNotice(messages.fallbackTruncatedNotice(AUTOFIX_MAX_FALLBACK_MODELS));
    } else {
      setNotice(null);
    }
    setInputValue('');
  };

  return (
    <Field className="gap-2">
      <FieldContent className="min-w-0">
        <FieldTitle className="flex flex-wrap items-center justify-between gap-2">
          <label htmlFor={id}>{label}</label>
          <span className="text-xs font-normal tabular-nums text-muted-foreground">
            {messages.fallbackLimitHint(
              models.length,
              AUTOFIX_MAX_FALLBACK_MODELS,
            )}
          </span>
        </FieldTitle>
        <FieldDescription>{description}</FieldDescription>
      </FieldContent>

      <div className="flex flex-wrap items-center gap-2">
        <Input
          id={id}
          list={datalistId}
          value={inputValue}
          disabled={disabled || models.length >= AUTOFIX_MAX_FALLBACK_MODELS}
          placeholder={messages.fallbackInputPlaceholder}
          className="min-w-0 flex-1 max-md:min-h-10"
          onChange={(event) => {
            setInputValue(event.target.value);
            if (notice) setNotice(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              handleAdd();
            }
          }}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="max-md:min-h-10"
          disabled={
            disabled ||
            !inputValue.trim() ||
            models.length >= AUTOFIX_MAX_FALLBACK_MODELS
          }
          onClick={handleAdd}
        >
          <PlusIcon data-icon="inline-start" aria-hidden="true" />
          {messages.fallbackAddButton}
        </Button>
      </div>

      {models.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {messages.fallbackEmpty}
        </p>
      ) : (
        <ul className="flex flex-col gap-1.5" aria-label={label}>
          {models.map((modelId, index) => (
            <li
              key={`${modelId}-${index}`}
              className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-2.5 py-1.5 text-xs"
            >
              <span className="min-w-0 flex-1 truncate font-mono text-foreground">
                <span className="me-2 tabular-nums text-muted-foreground">
                  {index + 1}.
                </span>
                {modelId}
              </span>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  disabled={disabled || index === 0}
                  aria-label={messages.fallbackMoveUpAria(modelId)}
                  onClick={() =>
                    onChange(moveFallbackModel(models, index, 'up'))
                  }
                >
                  <ArrowUpIcon aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  disabled={disabled || index === models.length - 1}
                  aria-label={messages.fallbackMoveDownAria(modelId)}
                  onClick={() =>
                    onChange(moveFallbackModel(models, index, 'down'))
                  }
                >
                  <ArrowDownIcon aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  disabled={disabled}
                  aria-label={messages.fallbackRemoveAria(modelId)}
                  onClick={() => onChange(removeFallbackModel(models, index))}
                >
                  <XIcon aria-hidden="true" />
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {notice && (
        <p className="text-xs text-muted-foreground" role="status">
          {notice}
        </p>
      )}
      {error && <FieldError>{error}</FieldError>}
    </Field>
  );
}

export function AutofixPrSettingsCard({
  settings,
  scope,
  onSaveSetting,
  onSwitchToUserScope,
  modelSuggestions,
}: AutofixPrSettingsCardProps) {
  const { language } = useI18n();
  const messages = useMemo(
    () => getAutofixPrSettingsMessages(language),
    [language],
  );
  const idPrefix = useId();
  const datalistId = `${idPrefix}-model-suggestions`;

  const serverDraft = useMemo(
    () => extractAutofixPrSettingsDraft(settings),
    [settings],
  );
  const [baseline, setBaseline] = useState<AutofixPrSettingsDraft>(serverDraft);
  const [draft, setDraft] = useState<AutofixPrSettingsDraft>(serverDraft);
  const [numericStrings, setNumericStrings] = useState<NumericDraftStrings>(
    () => numericStringsFromDraft(serverDraft),
  );
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedStatus, setSavedStatus] = useState<'hot' | 'restart' | null>(
    null,
  );
  const savingRef = useRef(false);
  const lastServerDraftRef = useRef<AutofixPrSettingsDraft>(serverDraft);
  const deferredServerDraftRef = useRef<AutofixPrSettingsDraft | null>(null);
  // Sections actually persisted by the current or an earlier failed attempt of
  // a retried combined Save; reconciliation keeps them from the local draft.
  const committedSectionsRef = useRef({ serve: false, round: false });
  const saveGenerationRef = useRef(0);
  // Bumped whenever the draft is reset so the fallback editors drop their
  // editor-local pending input and notices along with the list they describe.
  const [editorResetKey, setEditorResetKey] = useState(0);

  const savePlan = useMemo(
    () => diffAutofixPrSettingsDraft(baseline, draft, settings),
    [baseline, draft, settings],
  );
  const validationErrors = useMemo(
    () => validateAutofixPrSettingsDraft(draft),
    [draft],
  );
  const hasValidationErrors = Object.keys(validationErrors).length > 0;
  const configuredModels = useMemo(
    () => extractConfiguredModelSuggestions(modelSuggestions),
    [modelSuggestions],
  );

  // Sync only when the server snapshot itself changes, never snapping a
  // freshly committed local save back to an older prop snapshot.
  useEffect(() => {
    const serverActuallyChanged = diffAutofixPrSettingsDraft(
      lastServerDraftRef.current,
      serverDraft,
    ).hasChanges;
    if (!serverActuallyChanged) return;
    lastServerDraftRef.current = serverDraft;
    if (!savePlan.hasChanges) {
      deferredServerDraftRef.current = null;
      committedSectionsRef.current = { serve: false, round: false };
      setBaseline(serverDraft);
      setDraft(serverDraft);
      setNumericStrings(numericStringsFromDraft(serverDraft));
      setEditorResetKey((key) => key + 1);
    } else {
      deferredServerDraftRef.current = serverDraft;
    }
  }, [savePlan.hasChanges, serverDraft]);

  const isReadOnly = scope !== 'user';
  const controlsDisabled = isReadOnly || saving;

  useEffect(() => {
    if (isReadOnly) {
      saveGenerationRef.current += 1;
      const target = deferredServerDraftRef.current ?? serverDraft;
      deferredServerDraftRef.current = null;
      committedSectionsRef.current = { serve: false, round: false };
      setBaseline(target);
      setDraft(target);
      setNumericStrings(numericStringsFromDraft(target));
      setSaveError(null);
      setSavedStatus(null);
      setEditorResetKey((key) => key + 1);
    }
  }, [isReadOnly, serverDraft]);

  const updateServe = (
    updater: (
      prev: AutofixPrSettingsDraft['serve'],
    ) => AutofixPrSettingsDraft['serve'],
  ) => {
    setSavedStatus(null);
    setSaveError(null);
    setDraft((prev) => ({ ...prev, serve: updater(prev.serve) }));
  };

  const updateRound = (
    updater: (
      prev: AutofixPrSettingsDraft['round'],
    ) => AutofixPrSettingsDraft['round'],
  ) => {
    setSavedStatus(null);
    setSaveError(null);
    setDraft((prev) => ({ ...prev, round: updater(prev.round) }));
  };

  const handleDiscard = () => {
    if (controlsDisabled) return;
    const target = deferredServerDraftRef.current ?? baseline;
    deferredServerDraftRef.current = null;
    committedSectionsRef.current = { serve: false, round: false };
    setBaseline(target);
    setDraft(target);
    setNumericStrings(numericStringsFromDraft(target));
    setSaveError(null);
    setSavedStatus(null);
    setEditorResetKey((key) => key + 1);
  };

  const handleSave = async () => {
    if (isReadOnly || savingRef.current || !savePlan.hasChanges) return;
    if (hasValidationErrors) return;

    const generation = saveGenerationRef.current;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    setSavedStatus(null);

    let nextBaseline = baseline;
    let needsRestart = false;

    try {
      // Both writes are part of one explicit Save: a scope switch mid-flight
      // may only suppress the UI completion, never drop the second write.
      if (savePlan.roundChanged && savePlan.roundPayload) {
        const res = await onSaveSetting(
          AUTOFIX_PR_SETTING_KEY,
          savePlan.roundPayload,
        );
        if (saveGenerationRef.current === generation) {
          if (res?.requiresRestart) needsRestart = true;
          nextBaseline = { ...nextBaseline, round: draft.round };
          committedSectionsRef.current.round = true;
          setBaseline(nextBaseline);
        }
      }

      if (savePlan.serveChanged && savePlan.servePayload) {
        const res = await onSaveSetting(
          SERVE_AUTOFIX_PR_SETTING_KEY,
          savePlan.servePayload,
        );
        if (saveGenerationRef.current === generation) {
          if (res?.requiresRestart !== false) needsRestart = true;
          nextBaseline = { ...nextBaseline, serve: draft.serve };
          committedSectionsRef.current.serve = true;
          setBaseline(nextBaseline);
        }
      }

      if (saveGenerationRef.current !== generation) return;
      const deferredSnapshot = deferredServerDraftRef.current;
      const committedSections = committedSectionsRef.current;
      deferredServerDraftRef.current = null;
      committedSectionsRef.current = { serve: false, round: false };
      if (deferredSnapshot) {
        // A snapshot that arrived while the save was in flight is now the
        // saved server state; keep sections committed by this or an earlier
        // attempt and adopt the rest from the snapshot, then drop editor-local
        // leftovers so the card matches the same clean-reload outcome as a
        // later snapshot.
        const reconciled: AutofixPrSettingsDraft = {
          serve: committedSections.serve ? draft.serve : deferredSnapshot.serve,
          round: committedSections.round ? draft.round : deferredSnapshot.round,
        };
        setBaseline(reconciled);
        setDraft(reconciled);
        setNumericStrings(numericStringsFromDraft(reconciled));
        setEditorResetKey((key) => key + 1);
      }
      setSavedStatus(needsRestart ? 'restart' : 'hot');
    } catch (error) {
      if (saveGenerationRef.current !== generation) return;
      const detail = error instanceof Error ? error.message : String(error);
      setSaveError(`${messages.saveErrorPrefix} ${detail}`);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const ratioPercentDisplay = Number.isFinite(
    draft.round.autoCompressContextRatio,
  )
    ? `${Math.round(draft.round.autoCompressContextRatio * 100)}%`
    : '—';

  return (
    <Card data-testid="autofix-pr-settings-card">
      <CardHeader className="border-b">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2">
            <GitPullRequestIcon className="size-4" aria-hidden="true" />
            <span>{messages.title}</span>
          </CardTitle>
          {savePlan.hasChanges && !isReadOnly && (
            <Badge variant="secondary">{messages.badgeUnsaved}</Badge>
          )}
        </div>
        <CardDescription>{messages.subtitle}</CardDescription>
      </CardHeader>

      <CardContent className="flex flex-col gap-6">
        {isReadOnly && (
          <Alert data-testid="autofix-pr-scope-guard">
            <AlertDescription>
              {messages.workspaceReadOnlyNotice}
            </AlertDescription>
            {onSwitchToUserScope && (
              <AlertAction>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="max-md:min-h-10"
                  onClick={onSwitchToUserScope}
                >
                  {messages.switchToUserScope}
                </Button>
              </AlertAction>
            )}
          </Alert>
        )}

        <datalist id={datalistId}>
          {configuredModels.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </datalist>

        {/* Section 1: Orchestration & Post-Merge Closeout */}
        <section
          aria-labelledby={`${idPrefix}-sec-orchestration`}
          className="flex flex-col gap-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3
              id={`${idPrefix}-sec-orchestration`}
              className="text-sm font-semibold text-foreground"
            >
              {messages.sectionOrchestration}
            </h3>
            <Badge variant="outline">{messages.badgeRequiresRestart}</Badge>
          </div>

          <SwitchFieldRow
            id={`${idPrefix}-central-driver`}
            label={messages.centralDriverLabel}
            description={messages.centralDriverDescription}
            checked={draft.serve.centralDriver}
            disabled={controlsDisabled}
            onCheckedChange={(checked) =>
              updateServe((prev) => ({ ...prev, centralDriver: checked }))
            }
          />

          <Field orientation="responsive" className="gap-4">
            <FieldContent className="min-w-0">
              <FieldTitle>
                <label htmlFor={`${idPrefix}-max-concurrent-rounds`}>
                  {messages.maxConcurrentRoundsLabel}
                </label>
              </FieldTitle>
              <FieldDescription>
                {messages.maxConcurrentRoundsDescription}
              </FieldDescription>
              {validationErrors.maxConcurrentRounds && (
                <FieldError>
                  {
                    messages.validationErrors[
                      validationErrors.maxConcurrentRounds
                    ]
                  }
                </FieldError>
              )}
            </FieldContent>
            <div className="flex w-28 shrink-0 justify-end max-md:justify-start">
              <Input
                id={`${idPrefix}-max-concurrent-rounds`}
                type="number"
                min={AUTOFIX_MAX_CONCURRENT_ROUNDS_MIN}
                max={AUTOFIX_MAX_CONCURRENT_ROUNDS_MAX}
                step={1}
                disabled={controlsDisabled}
                aria-invalid={Boolean(validationErrors.maxConcurrentRounds)}
                value={numericStrings.maxConcurrentRounds}
                className="tabular-nums max-md:min-h-10"
                onChange={(event) => {
                  const raw = event.target.value;
                  setNumericStrings((prev) => ({
                    ...prev,
                    maxConcurrentRounds: raw,
                  }));
                  updateServe((prev) => ({
                    ...prev,
                    maxConcurrentRounds: parseIntegerInput(raw),
                  }));
                }}
              />
            </div>
          </Field>

          <Field orientation="responsive" className="gap-4">
            <FieldContent className="min-w-0">
              <FieldTitle>{messages.onMergedLabel}</FieldTitle>
              <FieldDescription>
                {messages.onMergedDescription}
              </FieldDescription>
            </FieldContent>
            <div className="flex min-w-0 justify-end max-md:justify-start">
              <Select
                value={draft.serve.onMerged}
                disabled={controlsDisabled}
                onValueChange={(next) => {
                  const onMerged = next as AutofixOnMergedMode;
                  updateServe((prev) => ({
                    ...prev,
                    onMerged,
                    deleteMergedBranch:
                      onMerged === 'safe_closeout'
                        ? prev.deleteMergedBranch
                        : false,
                  }));
                }}
              >
                <SelectTrigger
                  aria-label={messages.onMergedLabel}
                  className="min-w-52 max-md:min-h-10"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="notify_only">
                    {messages.onMergedNotifyOnly}
                  </SelectItem>
                  <SelectItem value="safe_closeout">
                    {messages.onMergedSafeCloseout}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
          </Field>

          <SwitchFieldRow
            id={`${idPrefix}-delete-merged-branch`}
            label={messages.deleteMergedBranchLabel}
            description={
              draft.serve.onMerged === 'safe_closeout'
                ? messages.deleteMergedBranchDescription
                : `${messages.deleteMergedBranchDescription} · ${messages.deleteMergedBranchDisabledHint}`
            }
            checked={
              draft.serve.onMerged === 'safe_closeout' &&
              draft.serve.deleteMergedBranch
            }
            disabled={
              controlsDisabled || draft.serve.onMerged !== 'safe_closeout'
            }
            onCheckedChange={(checked) =>
              updateServe((prev) => ({ ...prev, deleteMergedBranch: checked }))
            }
          />
        </section>

        <Separator />

        {/* Section 2: Model Routing (Repair & Audit) */}
        <section
          aria-labelledby={`${idPrefix}-sec-model-routing`}
          className="flex flex-col gap-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3
              id={`${idPrefix}-sec-model-routing`}
              className="text-sm font-semibold text-foreground"
            >
              {messages.sectionModelRouting}
            </h3>
            <Badge variant="outline">{messages.badgeRequiresRestart}</Badge>
          </div>

          <div className="flex flex-col gap-4 rounded-lg border border-border bg-muted/20 p-4">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {messages.repairGroupTitle}
            </h4>
            <Field className="gap-2">
              <FieldContent>
                <FieldTitle>
                  <label htmlFor={`${idPrefix}-repair-model`}>
                    {messages.repairPrimaryModelLabel}
                  </label>
                </FieldTitle>
                <FieldDescription>
                  {messages.repairPrimaryModelDescription}
                </FieldDescription>
              </FieldContent>
              <Input
                id={`${idPrefix}-repair-model`}
                list={datalistId}
                disabled={controlsDisabled}
                placeholder={messages.modelIdPlaceholder}
                aria-invalid={Boolean(validationErrors.repairModelServiceId)}
                value={draft.serve.repair.modelServiceId}
                className="max-md:min-h-10"
                onChange={(event) =>
                  updateServe((prev) => ({
                    ...prev,
                    repair: {
                      ...prev.repair,
                      modelServiceId: event.target.value,
                    },
                  }))
                }
              />
              {validationErrors.repairModelServiceId && (
                <FieldError>
                  {
                    messages.validationErrors[
                      validationErrors.repairModelServiceId
                    ]
                  }
                </FieldError>
              )}
            </Field>

            <FallbackModelListEditor
              key={`repair-${editorResetKey}`}
              id={`${idPrefix}-repair-fallbacks`}
              label={messages.repairFallbacksLabel}
              description={messages.repairFallbacksDescription}
              models={draft.serve.repair.fallbackModelServiceIds}
              datalistId={datalistId}
              disabled={controlsDisabled}
              error={
                validationErrors.repairFallbackModelServiceIds
                  ? messages.validationErrors[
                      validationErrors.repairFallbackModelServiceIds
                    ]
                  : undefined
              }
              messages={messages}
              onChange={(next) =>
                updateServe((prev) => ({
                  ...prev,
                  repair: { ...prev.repair, fallbackModelServiceIds: next },
                }))
              }
            />

            <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_10rem]">
              <Field className="gap-2">
                <FieldContent>
                  <FieldTitle>
                    <label htmlFor={`${idPrefix}-repair-escalation-model`}>
                      {messages.repairEscalationModelLabel}
                    </label>
                  </FieldTitle>
                  <FieldDescription>
                    {messages.repairEscalationModelDescription}
                  </FieldDescription>
                </FieldContent>
                <Input
                  id={`${idPrefix}-repair-escalation-model`}
                  list={datalistId}
                  disabled={controlsDisabled}
                  placeholder={messages.modelIdPlaceholder}
                  aria-invalid={Boolean(
                    validationErrors.repairEscalationModelServiceId,
                  )}
                  value={draft.serve.repair.escalationModelServiceId}
                  className="max-md:min-h-10"
                  onChange={(event) =>
                    updateServe((prev) => ({
                      ...prev,
                      repair: {
                        ...prev.repair,
                        escalationModelServiceId: event.target.value,
                      },
                    }))
                  }
                />
                {validationErrors.repairEscalationModelServiceId && (
                  <FieldError>
                    {
                      messages.validationErrors[
                        validationErrors.repairEscalationModelServiceId
                      ]
                    }
                  </FieldError>
                )}
              </Field>

              <Field className="gap-2">
                <FieldContent>
                  <FieldTitle>
                    <label htmlFor={`${idPrefix}-repair-escalate-failures`}>
                      {messages.repairEscalateFailuresLabel}
                    </label>
                  </FieldTitle>
                  <FieldDescription>
                    {messages.repairEscalateFailuresDescription}
                  </FieldDescription>
                </FieldContent>
                <Input
                  id={`${idPrefix}-repair-escalate-failures`}
                  type="number"
                  min={AUTOFIX_ESCALATE_FAILURES_MIN}
                  max={AUTOFIX_ESCALATE_FAILURES_MAX}
                  step={1}
                  disabled={controlsDisabled}
                  aria-invalid={Boolean(
                    validationErrors.repairEscalateAfterConsecutiveFailures,
                  )}
                  value={numericStrings.escalateAfterConsecutiveFailures}
                  className="tabular-nums max-md:min-h-10"
                  onChange={(event) => {
                    const raw = event.target.value;
                    setNumericStrings((prev) => ({
                      ...prev,
                      escalateAfterConsecutiveFailures: raw,
                    }));
                    updateServe((prev) => ({
                      ...prev,
                      repair: {
                        ...prev.repair,
                        escalateAfterConsecutiveFailures:
                          parseIntegerInput(raw),
                      },
                    }));
                  }}
                />
                {validationErrors.repairEscalateAfterConsecutiveFailures && (
                  <FieldError>
                    {
                      messages.validationErrors[
                        validationErrors.repairEscalateAfterConsecutiveFailures
                      ]
                    }
                  </FieldError>
                )}
              </Field>
            </div>
          </div>

          <div className="flex flex-col gap-4 rounded-lg border border-border bg-muted/20 p-4">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {messages.auditGroupTitle}
            </h4>

            <SwitchFieldRow
              id={`${idPrefix}-audit-enabled`}
              label={messages.auditEnabledLabel}
              description={messages.auditEnabledDescription}
              checked={draft.serve.audit.enabled}
              disabled={controlsDisabled}
              onCheckedChange={(checked) =>
                updateServe((prev) => ({
                  ...prev,
                  audit: { ...prev.audit, enabled: checked },
                }))
              }
            />

            <Field className="gap-2">
              <FieldContent>
                <FieldTitle>
                  <label htmlFor={`${idPrefix}-audit-model`}>
                    {messages.auditPrimaryModelLabel}
                  </label>
                </FieldTitle>
                <FieldDescription>
                  {messages.auditPrimaryModelDescription}
                </FieldDescription>
              </FieldContent>
              <Input
                id={`${idPrefix}-audit-model`}
                list={datalistId}
                disabled={controlsDisabled}
                placeholder={messages.modelIdPlaceholder}
                aria-invalid={Boolean(validationErrors.auditModelServiceId)}
                value={draft.serve.audit.modelServiceId}
                className="max-md:min-h-10"
                onChange={(event) =>
                  updateServe((prev) => ({
                    ...prev,
                    audit: {
                      ...prev.audit,
                      modelServiceId: event.target.value,
                    },
                  }))
                }
              />
              {validationErrors.auditModelServiceId && (
                <FieldError>
                  {
                    messages.validationErrors[
                      validationErrors.auditModelServiceId
                    ]
                  }
                </FieldError>
              )}
            </Field>

            <FallbackModelListEditor
              key={`audit-${editorResetKey}`}
              id={`${idPrefix}-audit-fallbacks`}
              label={messages.auditFallbacksLabel}
              description={messages.auditFallbacksDescription}
              models={draft.serve.audit.fallbackModelServiceIds}
              datalistId={datalistId}
              disabled={controlsDisabled}
              error={
                validationErrors.auditFallbackModelServiceIds
                  ? messages.validationErrors[
                      validationErrors.auditFallbackModelServiceIds
                    ]
                  : undefined
              }
              messages={messages}
              onChange={(next) =>
                updateServe((prev) => ({
                  ...prev,
                  audit: { ...prev.audit, fallbackModelServiceIds: next },
                }))
              }
            />

            <Field orientation="responsive" className="gap-4">
              <FieldContent className="min-w-0">
                <FieldTitle>{messages.auditReasoningEffortLabel}</FieldTitle>
                <FieldDescription>
                  {messages.auditReasoningEffortDescription}
                </FieldDescription>
              </FieldContent>
              <div className="flex justify-end max-md:justify-start">
                <Select
                  value={draft.serve.audit.reasoningEffort}
                  disabled={controlsDisabled}
                  onValueChange={(next) =>
                    updateServe((prev) => ({
                      ...prev,
                      audit: {
                        ...prev.audit,
                        reasoningEffort: next as AutofixAuditReasoningEffort,
                      },
                    }))
                  }
                >
                  <SelectTrigger
                    aria-label={messages.auditReasoningEffortLabel}
                    className="min-w-40 max-md:min-h-10"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="default">
                      {messages.effortDefault}
                    </SelectItem>
                    <SelectItem value="none">{messages.effortNone}</SelectItem>
                    <SelectItem value="low">{messages.effortLow}</SelectItem>
                    <SelectItem value="medium">
                      {messages.effortMedium}
                    </SelectItem>
                    <SelectItem value="high">{messages.effortHigh}</SelectItem>
                    <SelectItem value="max">{messages.effortMax}</SelectItem>
                    <SelectItem value="xhigh">
                      {messages.effortXhigh}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </Field>

            <SwitchFieldRow
              id={`${idPrefix}-audit-adversarial`}
              label={messages.auditAdversarialLabel}
              description={messages.auditAdversarialDescription}
              checked={draft.serve.audit.adversarial}
              disabled={controlsDisabled}
              onCheckedChange={(checked) =>
                updateServe((prev) => ({
                  ...prev,
                  audit: { ...prev.audit, adversarial: checked },
                }))
              }
            />
          </div>
        </section>

        <Separator />

        {/* Section 3: Per-Round Defaults (Hot-reloaded) */}
        <section
          aria-labelledby={`${idPrefix}-sec-round-policy`}
          className="flex flex-col gap-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3
              id={`${idPrefix}-sec-round-policy`}
              className="text-sm font-semibold text-foreground"
            >
              {messages.sectionRoundPolicy}
            </h3>
            <Badge variant="secondary">{messages.badgeHotReload}</Badge>
          </div>

          <Field className="gap-2">
            <FieldContent>
              <FieldTitle className="flex flex-wrap items-center justify-between gap-2">
                <label htmlFor={`${idPrefix}-default-instructions`}>
                  {messages.defaultInstructionsLabel}
                </label>
                <div className="flex items-center gap-2">
                  <span className="text-xs font-normal tabular-nums text-muted-foreground">
                    {messages.charCount(
                      draft.round.defaultInstructions.length,
                      AUTOFIX_INSTRUCTIONS_MAX_CHARS,
                    )}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="max-md:min-h-10"
                    disabled={controlsDisabled}
                    onClick={() =>
                      updateRound((prev) => ({
                        ...prev,
                        defaultInstructions: messages.triplePresetInstructions,
                      }))
                    }
                  >
                    <SparklesIcon data-icon="inline-start" aria-hidden="true" />
                    {messages.fillTriplePresetButton}
                  </Button>
                </div>
              </FieldTitle>
              <FieldDescription>
                {messages.defaultInstructionsDescription}
              </FieldDescription>
            </FieldContent>
            <Textarea
              id={`${idPrefix}-default-instructions`}
              rows={4}
              disabled={controlsDisabled}
              placeholder={messages.defaultInstructionsPlaceholder}
              aria-invalid={Boolean(validationErrors.defaultInstructions)}
              value={draft.round.defaultInstructions}
              onChange={(event) =>
                updateRound((prev) => ({
                  ...prev,
                  defaultInstructions: event.target.value,
                }))
              }
            />
            {validationErrors.defaultInstructions && (
              <FieldError>
                {
                  messages.validationErrors[
                    validationErrors.defaultInstructions
                  ]
                }
              </FieldError>
            )}
          </Field>

          <SwitchFieldRow
            id={`${idPrefix}-audit-on-start`}
            label={messages.auditOnStartLabel}
            description={messages.auditOnStartDescription}
            checked={draft.round.auditOnStart}
            disabled={controlsDisabled}
            onCheckedChange={(checked) =>
              updateRound((prev) => ({ ...prev, auditOnStart: checked }))
            }
          />

          <Field orientation="responsive" className="gap-4">
            <FieldContent className="min-w-0">
              <FieldTitle>
                <label htmlFor={`${idPrefix}-max-pushes`}>
                  {messages.maxPushesLabel}
                </label>
              </FieldTitle>
              <FieldDescription>
                {messages.maxPushesDescription}
              </FieldDescription>
              {validationErrors.maxPushes && (
                <FieldError>
                  {messages.validationErrors[validationErrors.maxPushes]}
                </FieldError>
              )}
            </FieldContent>
            <div className="flex w-28 shrink-0 justify-end max-md:justify-start">
              <Input
                id={`${idPrefix}-max-pushes`}
                type="number"
                min={AUTOFIX_MAX_PUSHES_MIN}
                max={AUTOFIX_MAX_PUSHES_MAX}
                step={1}
                disabled={controlsDisabled}
                aria-invalid={Boolean(validationErrors.maxPushes)}
                value={numericStrings.maxPushes}
                className="tabular-nums max-md:min-h-10"
                onChange={(event) => {
                  const raw = event.target.value;
                  setNumericStrings((prev) => ({ ...prev, maxPushes: raw }));
                  updateRound((prev) => ({
                    ...prev,
                    maxPushes: parseIntegerInput(raw),
                  }));
                }}
              />
            </div>
          </Field>

          <SwitchFieldRow
            id={`${idPrefix}-auto-compress-before-round`}
            label={messages.autoCompressBeforeRoundLabel}
            description={messages.autoCompressBeforeRoundDescription}
            checked={draft.round.autoCompressBeforeRound}
            disabled={controlsDisabled}
            onCheckedChange={(checked) =>
              updateRound((prev) => ({
                ...prev,
                autoCompressBeforeRound: checked,
              }))
            }
          />

          <Field orientation="responsive" className="gap-4">
            <FieldContent className="min-w-0">
              <FieldTitle>
                <label htmlFor={`${idPrefix}-auto-compress-ratio`}>
                  {messages.autoCompressRatioLabel}
                </label>
              </FieldTitle>
              <FieldDescription>
                {messages.autoCompressRatioDescription}
              </FieldDescription>
              {validationErrors.autoCompressContextRatio && (
                <FieldError>
                  {
                    messages.validationErrors[
                      validationErrors.autoCompressContextRatio
                    ]
                  }
                </FieldError>
              )}
            </FieldContent>
            <div className="flex items-center justify-end gap-2 max-md:justify-start">
              <Input
                id={`${idPrefix}-auto-compress-ratio`}
                type="number"
                min={AUTOFIX_PRECOMPRESS_RATIO_MIN}
                max={AUTOFIX_PRECOMPRESS_RATIO_MAX}
                step={0.05}
                disabled={controlsDisabled}
                aria-invalid={Boolean(
                  validationErrors.autoCompressContextRatio,
                )}
                value={numericStrings.autoCompressContextRatio}
                className="w-24 tabular-nums max-md:min-h-10"
                onChange={(event) => {
                  const raw = event.target.value;
                  setNumericStrings((prev) => ({
                    ...prev,
                    autoCompressContextRatio: raw,
                  }));
                  updateRound((prev) => ({
                    ...prev,
                    autoCompressContextRatio: parseFloatInput(raw),
                  }));
                }}
              />
              <span className="w-10 text-end text-xs tabular-nums text-muted-foreground">
                {ratioPercentDisplay}
              </span>
            </div>
          </Field>
        </section>

        {saveError && (
          <Alert variant="destructive" role="alert">
            <AlertDescription>{saveError}</AlertDescription>
          </Alert>
        )}
      </CardContent>

      <CardFooter className="flex flex-wrap items-center justify-between gap-3">
        <div
          className="min-w-0 text-xs text-muted-foreground"
          role="status"
          aria-live="polite"
        >
          {savedStatus === 'hot'
            ? messages.savedHotReload
            : savedStatus === 'restart'
              ? messages.savedRestartRequired
              : null}
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-md:min-h-10"
            disabled={controlsDisabled || !savePlan.hasChanges}
            onClick={handleDiscard}
          >
            {messages.discardButton}
          </Button>
          <Button
            type="button"
            size="sm"
            className="max-md:min-h-10"
            disabled={
              controlsDisabled || !savePlan.hasChanges || hasValidationErrors
            }
            onClick={() => void handleSave()}
          >
            {saving && <Spinner />}
            {saving ? messages.savingButton : messages.saveButton}
          </Button>
        </div>
      </CardFooter>
    </Card>
  );
}
