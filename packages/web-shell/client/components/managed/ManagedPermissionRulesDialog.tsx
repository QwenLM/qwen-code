import { useEffect, useId, useState, type RefObject } from 'react';
import { PlusIcon, ShieldAlertIcon, XIcon } from 'lucide-react';
import type { EditorHandle } from '../../hooks/useComposerCore';
import { useI18n } from '../../i18n';
import type { ComposerApprovalMenuAction } from '../ChatEditor-approval-mode';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Textarea } from '../ui/textarea';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import type {
  ManagedApprovalMode,
  ManagedPermissionRules,
  ManagedSessionApproval,
} from './managed-agent-provider';
import { managedPermissionRulesEqual } from './managed-agent-provider';
import {
  addStructuredPermissionRule,
  buildManagedPermissionRule,
  clonePermissionRules,
  countManagedPermissionRules,
  EMPTY_PERMISSION_RULES,
  formatRawPermissionRulesDraft,
  MAX_RULES_BY_KIND,
  MAX_TOTAL_RULES,
  moveStructuredPermissionRule,
  parseRawPermissionRulesDraft,
  PERMISSION_RULE_KINDS,
  PRECEDENCE_RULE_KINDS,
  QUICK_PRESET_RULES,
  removeStructuredPermissionRule,
  RULE_TOOL_PRESETS,
  ruleToolNeedsPattern,
  type PermissionRuleKind,
  type RawPermissionRulesDraft,
  type RuleToolPreset,
} from './managed-permission-rules-draft';
import { useManagedPermissionRulesText } from './managed-permission-rules-messages';

type EditorMode = 'structured' | 'raw';

const ACTION_ACTIVE_STYLES: Record<PermissionRuleKind, string> = {
  allow:
    'border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  ask: 'border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300',
  deny: 'border-destructive/40 bg-destructive/15 text-destructive',
};

const ACTION_BADGE_STYLES: Record<PermissionRuleKind, string> = {
  allow:
    'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  ask: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  deny: 'border-destructive/30 bg-destructive/10 text-destructive',
};

export function ManagedPermissionRulesDialog({
  rules,
  revision,
  disabled,
  busy,
  errorCode,
  onSave,
  open: controlledOpen,
  onOpenChange,
  onCloseAutoFocus,
}: {
  rules?: ManagedPermissionRules;
  revision: number;
  disabled: boolean;
  busy: boolean;
  errorCode?: string;
  onSave: (rules: ManagedPermissionRules) => Promise<boolean | undefined>;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const { t } = useI18n();
  const rt = useManagedPermissionRulesText();
  const id = useId();
  const controlled = controlledOpen !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlled ? controlledOpen : uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (!controlled) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  const [basis, setBasis] = useState(revision);
  const [mode, setMode] = useState<EditorMode>('structured');
  const [structured, setStructured] = useState<ManagedPermissionRules>(() =>
    clonePermissionRules(rules),
  );
  const [rawDraft, setRawDraft] = useState<RawPermissionRulesDraft>(() =>
    formatRawPermissionRulesDraft(rules),
  );
  const [builderAction, setBuilderAction] =
    useState<PermissionRuleKind>('allow');
  const [builderTool, setBuilderTool] = useState<RuleToolPreset>('Read');
  const [builderPattern, setBuilderPattern] = useState('');
  const [inlineError, setInlineError] = useState<string>();
  const [prevOpen, setPrevOpen] = useState(open);

  const reset = (resetMode = false) => {
    setStructured(clonePermissionRules(rules));
    setRawDraft(formatRawPermissionRulesDraft(rules));
    setBasis(revision);
    setBuilderPattern('');
    setInlineError(undefined);
    if (resetMode) setMode('structured');
  };
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) reset(true);
  }

  const shortActionLabel = (kind: PermissionRuleKind) =>
    rt(
      kind === 'allow'
        ? 'actionAllowShort'
        : kind === 'ask'
          ? 'actionAskShort'
          : 'actionDenyShort',
    );

  const toolOptionLabel = (tool: RuleToolPreset) =>
    tool === 'custom'
      ? rt('toolCustom')
      : tool === 'mcp'
        ? rt('toolMcp')
        : tool;

  const patternPlaceholder =
    builderTool === 'Bash'
      ? rt('patternBashPlaceholder')
      : builderTool === 'WebFetch'
        ? rt('patternWebFetchPlaceholder')
        : builderTool === 'mcp'
          ? rt('patternMcpPlaceholder')
          : rt('patternCustomPlaceholder');

  const parsed: ManagedPermissionRules | undefined =
    mode === 'raw' ? parseRawPermissionRulesDraft(rawDraft) : structured;
  const stale = basis !== revision;
  const canSave =
    !disabled &&
    !busy &&
    !stale &&
    parsed !== undefined &&
    !managedPermissionRulesEqual(parsed, rules);

  const previewRule = buildManagedPermissionRule(builderTool, builderPattern);
  const needsPattern = ruleToolNeedsPattern(builderTool);

  const applyAddRule = (kind: PermissionRuleKind, candidate: string) => {
    const result = addStructuredPermissionRule(structured, kind, candidate);
    if (!result.ok) {
      setInlineError(
        result.reason === 'duplicate'
          ? rt('errorDuplicate', { action: shortActionLabel(kind) })
          : result.reason === 'limit'
            ? rt('errorLimit')
            : rt('errorInvalidRule'),
      );
      return;
    }
    setStructured(result.rules);
    setRawDraft(formatRawPermissionRulesDraft(result.rules));
    setInlineError(undefined);
    setBuilderPattern('');
  };

  const handleSwitchMode = (nextMode: EditorMode) => {
    if (nextMode === mode) return;
    if (nextMode === 'raw') {
      setRawDraft(formatRawPermissionRulesDraft(structured));
      setInlineError(undefined);
      setMode('raw');
      return;
    }
    const parsedRaw = parseRawPermissionRulesDraft(rawDraft);
    if (!parsedRaw) {
      setInlineError(rt('errorRawSwitch'));
      return;
    }
    setStructured(parsedRaw);
    setInlineError(undefined);
    setMode('structured');
  };

  const handleMoveRule = (
    fromKind: PermissionRuleKind,
    rule: string,
    toKind: PermissionRuleKind,
  ) => {
    const result = moveStructuredPermissionRule(
      structured,
      fromKind,
      rule,
      toKind,
    );
    if (!result.ok) {
      setInlineError(rt('errorLimit'));
      return;
    }
    setStructured(result.rules);
    setRawDraft(formatRawPermissionRulesDraft(result.rules));
    setInlineError(undefined);
  };

  const handleRemoveRule = (kind: PermissionRuleKind, rule: string) => {
    const next = removeStructuredPermissionRule(structured, kind, rule);
    setStructured(next);
    setRawDraft(formatRawPermissionRulesDraft(next));
    setInlineError(undefined);
  };

  const handleClear = () => {
    setStructured(clonePermissionRules(EMPTY_PERMISSION_RULES));
    setRawDraft({ allow: '', ask: '', deny: '' });
    setInlineError(undefined);
  };

  const structuredEntries = PRECEDENCE_RULE_KINDS.flatMap((kind) =>
    structured[kind].map((rule) => ({ kind, rule })),
  );
  const totalRules = countManagedPermissionRules(structured);
  const availablePresets = QUICK_PRESET_RULES.filter(
    (preset) =>
      !PERMISSION_RULE_KINDS.some((kind) =>
        structured[kind].includes(preset.rule),
      ),
  );

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {!controlled && (
        <DialogTrigger asChild>
          <Button type="button" variant="outline" size="sm" disabled={disabled}>
            {t('managed.permissionRules.title')}
          </Button>
        </DialogTrigger>
      )}
      <DialogContent
        onCloseAutoFocus={onCloseAutoFocus}
        className="max-h-[calc(90vh_-_var(--web-shell-visual-viewport-inset-bottom,0px))] overflow-y-auto sm:max-w-2xl"
      >
        <DialogHeader className="gap-2 pe-8">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <DialogTitle>{t('managed.permissionRules.title')}</DialogTitle>
            <div
              role="group"
              aria-label={rt('modeLabel')}
              className="inline-flex shrink-0 items-center rounded-lg border border-border bg-muted/60 p-0.5"
            >
              <button
                type="button"
                data-rules-mode="structured"
                aria-pressed={mode === 'structured'}
                disabled={busy}
                onClick={() => handleSwitchMode('structured')}
                className={`rounded-md px-2.5 py-1 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 ${
                  mode === 'structured'
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {rt('modeStructured')}
              </button>
              <button
                type="button"
                data-rules-mode="raw"
                aria-pressed={mode === 'raw'}
                disabled={busy}
                onClick={() => handleSwitchMode('raw')}
                className={`rounded-md px-2.5 py-1 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 ${
                  mode === 'raw'
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {rt('modeRaw')}
              </button>
            </div>
          </div>
          <DialogDescription>
            {t('managed.permissionRules.description')}
          </DialogDescription>
        </DialogHeader>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!canSave || !parsed) return;
            void onSave(parsed).then((saved) => {
              if (saved) setOpen(false);
            });
          }}
          className="space-y-3"
        >
          {mode === 'structured' ? (
            <>
              <div
                data-permission-rule-builder=""
                className="space-y-2 rounded-lg border border-border bg-muted/25 p-2.5"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <div
                    role="group"
                    aria-label={rt('actionLabel')}
                    className="inline-flex shrink-0 items-center gap-1"
                  >
                    {PERMISSION_RULE_KINDS.map((kind) => {
                      const active = builderAction === kind;
                      return (
                        <button
                          key={kind}
                          type="button"
                          data-builder-action={kind}
                          aria-pressed={active}
                          disabled={busy}
                          onClick={() => {
                            setBuilderAction(kind);
                            setInlineError(undefined);
                          }}
                          className={`h-8 rounded-md border px-2.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50 ${
                            active
                              ? ACTION_ACTIVE_STYLES[kind]
                              : 'border-border/70 bg-background text-muted-foreground hover:text-foreground'
                          }`}
                        >
                          {shortActionLabel(kind)}
                        </button>
                      );
                    })}
                  </div>

                  <Select
                    value={builderTool}
                    disabled={busy}
                    onValueChange={(value) => {
                      setBuilderTool(value as RuleToolPreset);
                      setBuilderPattern('');
                      setInlineError(undefined);
                    }}
                  >
                    <SelectTrigger
                      aria-label={rt('toolLabel')}
                      data-builder-tool=""
                      className="min-w-32 bg-background"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent
                      position="popper"
                      className="z-[calc(var(--web-shell-dialog-backdrop-z-index,50)+10)]"
                    >
                      {RULE_TOOL_PRESETS.map((tool) => (
                        <SelectItem key={tool} value={tool}>
                          {toolOptionLabel(tool)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  {needsPattern && (
                    <Input
                      aria-label={rt('patternLabel')}
                      data-builder-pattern=""
                      value={builderPattern}
                      disabled={busy}
                      placeholder={patternPlaceholder}
                      onChange={(event) => {
                        setBuilderPattern(event.target.value);
                        setInlineError(undefined);
                      }}
                      onKeyDown={(event) => {
                        if (
                          event.key !== 'Enter' ||
                          event.nativeEvent.isComposing
                        ) {
                          return;
                        }
                        event.preventDefault();
                        applyAddRule(builderAction, previewRule);
                      }}
                      className="min-w-[min(100%,11rem)] flex-1 bg-background font-mono text-xs sm:text-sm"
                    />
                  )}

                  <Button
                    type="button"
                    variant="secondary"
                    size="default"
                    data-builder-add=""
                    disabled={busy}
                    onClick={() => applyAddRule(builderAction, previewRule)}
                    className="ms-auto shrink-0"
                  >
                    <PlusIcon className="size-3.5" aria-hidden="true" />
                    {rt('addRule')}
                  </Button>
                </div>

                {needsPattern && previewRule && (
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                    <span>{rt('previewLabel')}:</span>
                    <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground">
                      {previewRule}
                    </code>
                  </div>
                )}
              </div>

              {inlineError && (
                <p role="alert" className="text-xs text-destructive">
                  {inlineError}
                </p>
              )}

              <div
                data-permission-rules-quota=""
                className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground"
              >
                <span className="inline-flex items-center gap-1.5">
                  <ShieldAlertIcon
                    className="size-3.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span>{rt('precedenceNote')}</span>
                </span>
                <span className="tabular-nums">
                  {rt('quotaSummary', {
                    total: totalRules,
                    maxTotal: MAX_TOTAL_RULES,
                  })}
                  {' · '}
                  {rt('quotaBuckets', {
                    allow: structured.allow.length,
                    maxAllow: MAX_RULES_BY_KIND.allow,
                    ask: structured.ask.length,
                    maxAsk: MAX_RULES_BY_KIND.ask,
                    deny: structured.deny.length,
                    maxDeny: MAX_RULES_BY_KIND.deny,
                  })}
                </span>
              </div>

              {structuredEntries.length > 0 ? (
                <div
                  data-permission-rules-list=""
                  className="max-h-60 space-y-1.5 overflow-y-auto pe-0.5"
                >
                  {structuredEntries.map(({ kind, rule }) => (
                    <div
                      key={`${kind}:${rule}`}
                      data-permission-rule={rule}
                      data-permission-kind={kind}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-background px-2.5 py-1.5"
                    >
                      <code className="min-w-[min(100%,10rem)] flex-1 font-mono text-xs break-all text-foreground sm:text-sm">
                        {rule}
                      </code>
                      <div className="flex shrink-0 items-center gap-1">
                        <div
                          role="group"
                          aria-label={rt('switchActionForRule', { rule })}
                          className="inline-flex items-center rounded-md border border-border/70 bg-muted/40 p-0.5"
                        >
                          {PERMISSION_RULE_KINDS.map((targetKind) => {
                            const selected = kind === targetKind;
                            return (
                              <button
                                key={targetKind}
                                type="button"
                                data-rule-switch={targetKind}
                                aria-pressed={selected}
                                disabled={busy}
                                onClick={() =>
                                  handleMoveRule(kind, rule, targetKind)
                                }
                                className={`rounded px-1.5 py-0.5 text-[11px] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50 ${
                                  selected
                                    ? `border ${ACTION_ACTIVE_STYLES[targetKind]}`
                                    : 'border border-transparent text-muted-foreground hover:text-foreground'
                                }`}
                              >
                                {shortActionLabel(targetKind)}
                              </button>
                            );
                          })}
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          disabled={busy}
                          aria-label={rt('removeRule', { rule })}
                          onClick={() => handleRemoveRule(kind, rule)}
                        >
                          <XIcon className="size-3.5" aria-hidden="true" />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div
                  data-permission-rules-empty=""
                  className="rounded-lg border border-dashed border-border px-3 py-4 text-center"
                >
                  <p className="text-sm font-medium text-foreground">
                    {rt('emptyTitle')}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {rt('emptyHint')}
                  </p>
                </div>
              )}

              {availablePresets.length > 0 && (
                <div
                  data-permission-rules-presets=""
                  className="flex flex-wrap items-center gap-1.5"
                >
                  <span className="text-xs text-muted-foreground">
                    {rt('quickPresets')}:
                  </span>
                  {availablePresets.map((preset) => (
                    <button
                      key={`${preset.kind}:${preset.rule}`}
                      type="button"
                      data-quick-preset={`${preset.kind}:${preset.rule}`}
                      disabled={busy}
                      onClick={() => applyAddRule(preset.kind, preset.rule)}
                      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs outline-none transition-colors hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50 ${ACTION_BADGE_STYLES[preset.kind]}`}
                    >
                      <PlusIcon className="size-3" aria-hidden="true" />
                      <span>{shortActionLabel(preset.kind)}</span>
                      <code className="font-mono">{preset.rule}</code>
                    </button>
                  ))}
                </div>
              )}
            </>
          ) : (
            <>
              <p className="text-xs text-muted-foreground" id={`${id}-syntax`}>
                {t('managed.permissionRules.syntax')}
              </p>
              {PERMISSION_RULE_KINDS.map((kind) => (
                <div key={kind} className="space-y-1">
                  <label
                    htmlFor={`${id}-${kind}`}
                    className="text-sm font-medium"
                  >
                    {t(`managed.permissionRules.${kind}`)}
                  </label>
                  <Textarea
                    id={`${id}-${kind}`}
                    value={rawDraft[kind]}
                    rows={3}
                    aria-describedby={`${id}-syntax`}
                    disabled={busy}
                    onChange={(event) => {
                      setRawDraft({ ...rawDraft, [kind]: event.target.value });
                      setInlineError(undefined);
                    }}
                    className="font-mono text-sm"
                  />
                </div>
              ))}
              {!parsed && (
                <p role="alert" className="text-sm text-destructive">
                  {t('managed.permissionRules.invalid')}
                </p>
              )}
              {inlineError && (
                <p role="alert" className="text-xs text-destructive">
                  {inlineError}
                </p>
              )}
            </>
          )}

          {stale && (
            <div
              role="alert"
              className="flex flex-wrap items-center gap-2 text-sm text-destructive"
            >
              <span>{t('managed.approvalChange.conflict')}</span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => reset(false)}
              >
                {t('managed.approvalChange.reload')}
              </Button>
            </div>
          )}
          {errorCode && (
            <p role="alert" className="text-sm text-destructive">
              {t(
                errorCode === 'unconfirmed'
                  ? 'managed.approvalChange.unconfirmed'
                  : errorCode === 'approval_selection_conflict'
                    ? 'managed.approvalChange.conflict'
                    : 'managed.approvalChange.failed',
              )}
            </p>
          )}
          <DialogFooter className="sm:items-center sm:justify-between">
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={handleClear}
              className="sm:me-auto"
            >
              {t('managed.permissionRules.clear')}
            </Button>
            <div className="flex flex-col-reverse gap-2 sm:flex-row">
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => setOpen(false)}
              >
                {rt('cancel')}
              </Button>
              <Button type="submit" disabled={!canSave}>
                {t(
                  busy
                    ? 'managed.approvalChange.changing'
                    : 'managed.permissionRules.save',
                )}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function useManagedPermissionRulesControl({
  storageKey,
  sessionId,
  interactive,
  approvalMode,
  options,
  disabled,
  busy,
  errorCode,
  onSave,
  composerContainerRef,
  composerRef,
  isTouchComposer,
}: {
  storageKey: string;
  sessionId?: string;
  interactive: boolean;
  approvalMode?: ManagedApprovalMode;
  options?: ManagedSessionApproval;
  disabled: boolean;
  busy: boolean;
  errorCode?: string;
  onSave: (
    mode: ManagedApprovalMode,
    rules: ManagedPermissionRules,
  ) => Promise<boolean | undefined>;
  composerContainerRef: RefObject<HTMLDivElement | null>;
  composerRef: RefObject<EditorHandle | null>;
  isTouchComposer: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    setOpen(false);
  }, [storageKey, sessionId, interactive]);
  useEffect(() => {
    if (open && options && !options.permissionRulesSupported) {
      setOpen(false);
    }
  }, [open, options]);

  const supported = Boolean(
    interactive && approvalMode && options?.permissionRulesSupported,
  );
  const count = countManagedPermissionRules(options?.permissionRules);
  const menuAction: ComposerApprovalMenuAction | undefined = supported
    ? {
        label: t('managed.permissionRules.title'),
        badge: count > 0 ? count : undefined,
        disabled,
        onSelect: () => {
          if (!disabled) setOpen(true);
        },
      }
    : undefined;
  const dialog =
    supported && options && approvalMode ? (
      <ManagedPermissionRulesDialog
        key={`permission-rules:${storageKey}:${sessionId}`}
        open={open}
        onOpenChange={setOpen}
        rules={options.permissionRules}
        revision={options.approvalRevision}
        busy={busy}
        errorCode={errorCode}
        disabled={disabled}
        onSave={(nextRules) => onSave(approvalMode, nextRules)}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const modeButton =
            composerContainerRef.current?.querySelector<HTMLButtonElement>(
              '[data-web-shell-mode-button]:not(:disabled)',
            );
          if (modeButton) {
            modeButton.focus({ preventScroll: true });
          } else if (!isTouchComposer) {
            composerRef.current?.focus();
          }
        }}
      />
    ) : null;

  return { open, menuAction, dialog };
}
