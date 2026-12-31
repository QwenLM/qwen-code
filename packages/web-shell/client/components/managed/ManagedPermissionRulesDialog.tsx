import { useEffect, useId, useState, type RefObject } from 'react';
import { parseManagedPermissionRules } from '@qwen-code/qwen-code-core/managed-runtime/managed-permission-rules.js';
import type { EditorHandle } from '../../hooks/useComposerCore';
import { useI18n } from '../../i18n';
import type { ComposerApprovalMenuAction } from '../ChatEditor-approval-mode';
import { Button } from '../ui/button';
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

const KINDS = ['allow', 'ask', 'deny'] as const;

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
  const id = useId();
  const controlled = controlledOpen !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlled ? controlledOpen : uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (!controlled) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  const [basis, setBasis] = useState(revision);
  const [draft, setDraft] = useState(() => ({
    allow: rules?.allow.join('\n') ?? '',
    ask: rules?.ask.join('\n') ?? '',
    deny: rules?.deny.join('\n') ?? '',
  }));
  const [prevOpen, setPrevOpen] = useState(open);
  const reset = () => {
    setDraft({
      allow: rules?.allow.join('\n') ?? '',
      ask: rules?.ask.join('\n') ?? '',
      deny: rules?.deny.join('\n') ?? '',
    });
    setBasis(revision);
  };
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) reset();
  }
  let parsed: ManagedPermissionRules | undefined;
  try {
    parsed = parseManagedPermissionRules(
      Object.fromEntries(
        KINDS.map((kind) => [
          kind,
          draft[kind]
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter(Boolean),
        ]),
      ),
    );
  } catch {
    // The form displays the portable grammar before any request is persisted.
  }
  const stale = basis !== revision;
  const canSave =
    !disabled &&
    !busy &&
    !stale &&
    parsed !== undefined &&
    !managedPermissionRulesEqual(parsed, rules);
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
        className="max-h-[calc(90vh_-_var(--web-shell-visual-viewport-inset-bottom,0px))] overflow-y-auto sm:max-w-xl"
      >
        <DialogHeader>
          <DialogTitle>{t('managed.permissionRules.title')}</DialogTitle>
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
          <p className="text-sm text-muted-foreground" id={`${id}-syntax`}>
            {t('managed.permissionRules.syntax')}
          </p>
          {KINDS.map((kind) => (
            <div key={kind} className="space-y-1">
              <label htmlFor={`${id}-${kind}`} className="text-sm font-medium">
                {t(`managed.permissionRules.${kind}`)}
              </label>
              <Textarea
                id={`${id}-${kind}`}
                value={draft[kind]}
                rows={3}
                aria-describedby={`${id}-syntax`}
                disabled={busy}
                onChange={(event) =>
                  setDraft({ ...draft, [kind]: event.target.value })
                }
                className="font-mono text-sm"
              />
            </div>
          ))}
          {!parsed && (
            <p role="alert" className="text-sm text-destructive">
              {t('managed.permissionRules.invalid')}
            </p>
          )}
          {stale && (
            <div role="alert" className="text-sm text-destructive">
              {t('managed.approvalChange.conflict')}
              <Button type="button" variant="ghost" size="sm" onClick={reset}>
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
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => setDraft({ allow: '', ask: '', deny: '' })}
            >
              {t('managed.permissionRules.clear')}
            </Button>
            <Button type="submit" disabled={!canSave}>
              {t(
                busy
                  ? 'managed.approvalChange.changing'
                  : 'managed.permissionRules.save',
              )}
            </Button>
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
  const rules = options?.permissionRules;
  const count = rules
    ? rules.allow.length + rules.ask.length + rules.deny.length
    : 0;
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
