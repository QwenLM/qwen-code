/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PlusIcon, Trash2Icon } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Textarea } from '../ui/textarea';
import {
  countCodePoints,
  extractPrActionTemplates,
  isValidPrActionTemplateKey,
  PR_ACTION_TEMPLATE_MAX_CODE_POINTS,
  PR_TEMPLATE_EVENT_KEYS,
  PR_TEMPLATE_ROLES,
  serializePrActionTemplates,
  validatePrActionTemplate,
} from '../status-actions/pr-prompt-templates';
import { prActionTemplatesMessages } from './pr-action-templates-messages';

const PRIORITY_TEMPLATE_KEYS: readonly string[] = [
  'default',
  'fix:default',
  'fix:merge_conflict',
  'fix:ci_failure',
  'fix:review_changes_requested',
  'fix:unresolved_review_threads',
  'new_comment',
  'review:default',
  'verify:default',
];

function buildAllSupportedKeys(): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const add = (key: string) => {
    if (!seen.has(key)) {
      seen.add(key);
      ordered.push(key);
    }
  };
  for (const key of PRIORITY_TEMPLATE_KEYS) add(key);
  for (const event of PR_TEMPLATE_EVENT_KEYS) add(event);
  for (const role of PR_TEMPLATE_ROLES) {
    add(`${role}:default`);
    for (const event of PR_TEMPLATE_EVENT_KEYS) {
      add(`${role}:${event}`);
    }
  }
  return ordered;
}

const ALL_SUPPORTED_KEYS = buildAllSupportedKeys();

export interface PrActionTemplatesEditorProps {
  readonly value: unknown;
  readonly disabled?: boolean;
  readonly onCommit: (
    next: Record<string, string>,
  ) => Promise<boolean> | boolean;
  readonly onUnset?: () => void | Promise<boolean | void>;
  readonly modeSwitchConfirmationRequired?: boolean;
}

export function PrActionTemplatesEditor({
  value,
  disabled = false,
  onCommit,
  onUnset,
  modeSwitchConfirmationRequired = false,
}: PrActionTemplatesEditorProps) {
  const { language } = useI18n();
  const messages = prActionTemplatesMessages[language];
  const templates = useMemo(() => extractPrActionTemplates(value), [value]);
  const entries = useMemo(() => Array.from(templates.entries()), [templates]);
  const availableKeys = useMemo(
    () => ALL_SUPPORTED_KEYS.filter((key) => !templates.has(key)),
    [templates],
  );

  const [drafts, setDrafts] = useState<Record<string, string>>(() =>
    Object.fromEntries(entries),
  );
  const dirtyKeysRef = useRef<Set<string>>(new Set());
  const [adding, setAdding] = useState(false);
  const [newKey, setNewKey] = useState<string>(() => availableKeys[0] ?? '');
  const [newDraft, setNewDraft] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirmingRemoveKey, setConfirmingRemoveKey] = useState<string | null>(
    null,
  );
  const [confirmingModeSwitch, setConfirmingModeSwitch] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const busyRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const keys = new Set(entries.map(([key]) => key));
    for (const key of dirtyKeysRef.current) {
      if (!keys.has(key)) dirtyKeysRef.current.delete(key);
    }
    setDrafts((prev) => {
      const next: Record<string, string> = {};
      for (const [key, saved] of entries) {
        next[key] =
          dirtyKeysRef.current.has(key) && key in prev ? prev[key]! : saved;
      }
      return next;
    });
  }, [entries]);

  useEffect(() => {
    if (!availableKeys.includes(newKey)) {
      setNewKey(availableKeys[0] ?? '');
    }
  }, [availableKeys, newKey]);

  const isBusy = busyKey !== null;

  async function commitUpdate(
    targetKey: string,
    updates: ReadonlyArray<readonly [string, string | undefined]>,
    onSuccess?: () => void,
    options?: { readonly unset?: boolean },
  ): Promise<void> {
    if (disabled || busyRef.current) return;
    busyRef.current = true;
    setBusyKey(targetKey);
    setLocalError(null);
    try {
      const next = serializePrActionTemplates(templates, updates);
      const ok =
        options?.unset && onUnset
          ? (await Promise.resolve(onUnset())) !== false
          : await Promise.resolve(onCommit(next));
      if (ok && mountedRef.current) {
        onSuccess?.();
      }
    } catch (error: unknown) {
      if (
        mountedRef.current &&
        error instanceof Error &&
        error.message.trim()
      ) {
        setLocalError(error.message.trim());
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setBusyKey(null);
      }
    }
  }

  function handleSaveExisting(key: string) {
    const raw = drafts[key] ?? '';
    const err = validatePrActionTemplate(raw);
    if (err === 'empty') {
      setLocalError(messages.emptyError);
      return;
    }
    if (err === 'too_long') {
      setLocalError(messages.tooLongError);
      return;
    }
    setConfirmingRemoveKey(null);
    void commitUpdate(key, [[key, raw.trim()]], () => {
      dirtyKeysRef.current.delete(key);
    });
  }

  function handleRemoveExisting(key: string) {
    if (confirmingRemoveKey !== key) {
      setConfirmingRemoveKey(key);
      return;
    }
    setConfirmingRemoveKey(null);
    void commitUpdate(
      key,
      [[key, undefined]],
      () => {
        dirtyKeysRef.current.delete(key);
      },
      { unset: templates.size === 1 && Boolean(onUnset) },
    );
  }

  function handleAddNew() {
    if (!isValidPrActionTemplateKey(newKey)) {
      setLocalError(messages.invalidKeyError);
      return;
    }
    const err = validatePrActionTemplate(newDraft);
    if (err === 'empty') {
      setLocalError(messages.emptyError);
      return;
    }
    if (err === 'too_long') {
      setLocalError(messages.tooLongError);
      return;
    }
    if (
      templates.size === 0 &&
      modeSwitchConfirmationRequired &&
      !confirmingModeSwitch
    ) {
      setConfirmingModeSwitch(true);
      return;
    }
    void commitUpdate('__new__', [[newKey, newDraft.trim()]], () => {
      setAdding(false);
      setNewDraft('');
      setConfirmingModeSwitch(false);
    });
  }

  return (
    <div data-pr-action-templates-editor="" className="space-y-3">
      <p className="font-mono text-[11px] text-muted-foreground">
        {messages.variablesHint}
      </p>

      {localError && (
        <p
          role="alert"
          data-pr-action-templates-error=""
          className="text-xs text-destructive"
        >
          {localError}
        </p>
      )}

      {entries.length === 0 ? (
        <p
          data-pr-action-templates-empty=""
          className="text-xs text-muted-foreground"
        >
          {messages.empty}
        </p>
      ) : (
        <div className="space-y-2.5">
          {entries.map(([key, saved]) => {
            const draft = drafts[key] ?? saved;
            const changed = draft.trim() !== saved;
            const charCount = countCodePoints(draft.trim());
            const overLimit = charCount > PR_ACTION_TEMPLATE_MAX_CODE_POINTS;
            const rowBusy = busyKey === key;
            const confirming = confirmingRemoveKey === key;
            return (
              <div
                key={key}
                data-pr-action-template-row={key}
                className="space-y-2 rounded-lg border border-border/70 bg-muted/20 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs font-medium text-foreground">
                    {key}
                  </code>
                  <div className="flex items-center gap-1.5">
                    <span
                      className={
                        overLimit
                          ? 'text-[11px] text-destructive tabular-nums'
                          : 'text-[11px] text-muted-foreground tabular-nums'
                      }
                    >
                      {`${charCount}/${PR_ACTION_TEMPLATE_MAX_CODE_POINTS}`}
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant="secondary"
                      data-pr-action-template-save={key}
                      disabled={
                        disabled ||
                        isBusy ||
                        !changed ||
                        !draft.trim() ||
                        overLimit
                      }
                      onClick={() => handleSaveExisting(key)}
                    >
                      {rowBusy ? messages.saving : messages.save}
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant={confirming ? 'destructive' : 'ghost'}
                      data-pr-action-template-remove={key}
                      disabled={disabled || isBusy}
                      onClick={() => handleRemoveExisting(key)}
                    >
                      <Trash2Icon className="size-3" aria-hidden="true" />
                      <span>
                        {confirming ? messages.confirmRemove : messages.remove}
                      </span>
                    </Button>
                    {confirming && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={disabled || isBusy}
                        onClick={() => setConfirmingRemoveKey(null)}
                      >
                        {messages.cancel}
                      </Button>
                    )}
                  </div>
                </div>
                <Textarea
                  aria-label={`${messages.templateLabel}: ${key}`}
                  data-pr-action-template-input={key}
                  className="min-h-20 resize-y font-sans text-xs"
                  disabled={disabled || isBusy}
                  value={draft}
                  onChange={(event) => {
                    dirtyKeysRef.current.add(key);
                    setLocalError(null);
                    setConfirmingRemoveKey(null);
                    setDrafts((prev) => ({
                      ...prev,
                      [key]: event.target.value,
                    }));
                  }}
                />
              </div>
            );
          })}
        </div>
      )}

      {adding ? (
        <div
          data-pr-action-template-add-form=""
          className="space-y-2 rounded-lg border border-border bg-background p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="text-xs font-medium text-foreground">
              {messages.keyLabel}
            </label>
            <Select
              value={newKey}
              disabled={disabled || isBusy || availableKeys.length === 0}
              onValueChange={(next) => {
                setLocalError(null);
                setConfirmingModeSwitch(false);
                setNewKey(next);
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label={messages.keyLabel}
                data-pr-action-template-new-key=""
                className="w-[min(260px,100%)] font-mono text-xs"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper" align="end">
                {availableKeys.map((key) => (
                  <SelectItem
                    key={key}
                    value={key}
                    className="font-mono text-xs"
                  >
                    {key}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Textarea
            aria-label={messages.templateLabel}
            data-pr-action-template-new-input=""
            className="min-h-20 resize-y font-sans text-xs"
            placeholder={messages.templatePlaceholder}
            disabled={disabled || isBusy}
            value={newDraft}
            onChange={(event) => {
              setLocalError(null);
              setConfirmingModeSwitch(false);
              setNewDraft(event.target.value);
            }}
          />
          <div className="flex items-center justify-between gap-2">
            <span
              className={
                countCodePoints(newDraft.trim()) >
                PR_ACTION_TEMPLATE_MAX_CODE_POINTS
                  ? 'text-[11px] text-destructive tabular-nums'
                  : 'text-[11px] text-muted-foreground tabular-nums'
              }
            >
              {`${countCodePoints(newDraft.trim())}/${PR_ACTION_TEMPLATE_MAX_CODE_POINTS}`}
            </span>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={isBusy}
                onClick={() => {
                  if (confirmingModeSwitch) {
                    setConfirmingModeSwitch(false);
                    return;
                  }
                  setAdding(false);
                  setNewDraft('');
                  setLocalError(null);
                }}
              >
                {messages.cancel}
              </Button>
              {confirmingModeSwitch ? (
                <Button
                  type="button"
                  size="xs"
                  data-pr-action-template-new-confirm=""
                  disabled={disabled || isBusy}
                  onClick={handleAddNew}
                >
                  {busyKey === '__new__'
                    ? messages.saving
                    : messages.modeSwitchConfirm}
                </Button>
              ) : (
                <Button
                  type="button"
                  size="xs"
                  data-pr-action-template-new-save=""
                  disabled={
                    disabled ||
                    isBusy ||
                    !newKey ||
                    !newDraft.trim() ||
                    countCodePoints(newDraft.trim()) >
                      PR_ACTION_TEMPLATE_MAX_CODE_POINTS
                  }
                  onClick={handleAddNew}
                >
                  {busyKey === '__new__' ? messages.saving : messages.save}
                </Button>
              )}
            </div>
          </div>
          {confirmingModeSwitch && (
            <p
              role="alert"
              data-pr-action-template-mode-confirm=""
              className="text-xs text-muted-foreground"
            >
              {messages.modeSwitchWarning}
            </p>
          )}
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-pr-action-template-add=""
            disabled={disabled || isBusy || availableKeys.length === 0}
            onClick={() => {
              setLocalError(null);
              setConfirmingModeSwitch(false);
              setConfirmingRemoveKey(null);
              setAdding(true);
            }}
          >
            <PlusIcon className="size-3.5" aria-hidden="true" />
            <span>{messages.addTemplate}</span>
          </Button>
          {availableKeys.length === 0 && (
            <span className="text-xs text-muted-foreground">
              {messages.allKeysConfigured}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
