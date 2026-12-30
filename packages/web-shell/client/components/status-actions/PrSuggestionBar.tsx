/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ChevronDownIcon,
  ClockIcon,
  EyeIcon,
  GitPullRequestIcon,
  PencilIcon,
  RefreshCwIcon,
  RotateCwIcon,
  XIcon,
} from 'lucide-react';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { PrSuggestionKind } from '../../utils/pr-suggestions';
import { cn } from '../../lib/utils';
import {
  WEB_SHELL_LANGUAGES,
  type WebShellLanguage,
} from '../../i18n-language';
import { extractPrActionErrorMessage } from '../sidebar/session-pr-actions';
import { Button } from '../ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { Spinner } from '../ui/spinner';
import type {
  PrBarDirectActionResult,
  PrBarDirectActions,
} from './pr-bar-direct-actions';
import {
  prActionTemplateStarter,
  prMessages,
  type PrMessages,
} from './pr-messages';
import {
  countCodePoints,
  PR_ACTION_TEMPLATE_MAX_CODE_POINTS,
  type RenderedPrActionPrompt,
} from './pr-prompt-templates';
import {
  PrPromptEditDialog,
  PrUpdateBranchConfirmDialog,
} from './PrSuggestionBarDialogs';
import {
  formatPrConflictBarSummary,
  prConflictResolvingLabel,
  type PrConflictBarSummary,
} from './pr-conflict-bar-state';

const NARROW_BAR_QUERY = '(max-width: 520px)';

function subscribeNarrowBar(onChange: () => void): () => void {
  if (
    typeof window === 'undefined' ||
    typeof window.matchMedia !== 'function'
  ) {
    return () => {};
  }
  const media = window.matchMedia(NARROW_BAR_QUERY);
  if (typeof media.addEventListener === 'function') {
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }
  media.addListener?.(onChange);
  return () => media.removeListener?.(onChange);
}

function getNarrowBar(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(NARROW_BAR_QUERY).matches
  );
}

function inferLanguageFromMessages(
  text: PrMessages,
): WebShellLanguage | undefined {
  for (const candidate of WEB_SHELL_LANGUAGES) {
    if (prMessages[candidate] === text) return candidate;
  }
  return undefined;
}

function useBarActionGate() {
  const stateRef = useRef({
    alive: true,
    generation: 0,
    locks: new Set<string>(),
    keyGenerations: new Map<string, number>(),
  });
  useEffect(() => {
    const state = stateRef.current;
    state.alive = true;
    return () => {
      state.alive = false;
      state.generation += 1;
      state.locks.clear();
      state.keyGenerations.clear();
    };
  }, []);
  return useMemo(
    () => ({
      begin(key: string) {
        const state = stateRef.current;
        if (state.locks.has(key)) return undefined;
        state.locks.add(key);
        const generation = state.generation;
        const keyGeneration = state.keyGenerations.get(key) ?? 0;
        const isCurrent = () => {
          const current = stateRef.current;
          return (
            current.alive &&
            current.generation === generation &&
            (current.keyGenerations.get(key) ?? 0) === keyGeneration
          );
        };
        return {
          isCurrent,
          finish() {
            if (isCurrent()) stateRef.current.locks.delete(key);
          },
        };
      },
      cancel(key: string) {
        const state = stateRef.current;
        state.keyGenerations.set(key, (state.keyGenerations.get(key) ?? 0) + 1);
        state.locks.delete(key);
      },
      isLocked(key: string) {
        return stateRef.current.locks.has(key);
      },
      reset() {
        const state = stateRef.current;
        state.generation += 1;
        state.locks.clear();
        state.keyGenerations.clear();
      },
    }),
    [],
  );
}

type PendingMenuAction =
  | { readonly kind: 'fill'; readonly action: PrSuggestionBarAction }
  | { readonly kind: 'openWatch' };

export interface PrSuggestionBarAction extends RenderedPrActionPrompt {
  readonly kind: PrSuggestionKind;
  readonly label: string;
  readonly shortLabel: string;
  readonly templateKey?: string;
  readonly templateText?: string;
  readonly renderDraft?: (draft: string) => RenderedPrActionPrompt;
}

export interface PrSuggestionBarProps {
  readonly prNumber: number;
  readonly reasonSummary: string;
  readonly stale: boolean;
  readonly disabled?: boolean;
  readonly actionsDisabled?: boolean;
  readonly stateKey?: string;
  readonly text: PrMessages;
  readonly promptText?: PrMessages;
  readonly language?: WebShellLanguage;
  readonly conflictSummary?: PrConflictBarSummary;
  readonly resolvingConflict?: boolean;
  readonly actions: readonly PrSuggestionBarAction[];
  readonly individualActions?: readonly PrSuggestionBarAction[];
  readonly directActions?: PrBarDirectActions;
  readonly onFill: (
    action: PrSuggestionBarAction,
  ) => boolean | Promise<boolean>;
  readonly onInspect?: (button: HTMLButtonElement) => void;
  readonly inspectOpensPanel?: boolean;
  readonly onRefresh?: () => Promise<void>;
  readonly onOpenWatch?: () => Promise<void> | void;
  readonly onWatch?: () => Promise<string | undefined>;
  readonly watchBusy?: boolean;
  readonly watchError?: string | null;
  readonly watchLabel?: string;
  readonly watchDisabledReason?: string | null;
  readonly onSaveTemplate?: (
    templateKey: string,
    template: string,
  ) => Promise<void> | void;
  readonly requiresTemplateModeConfirmation?: boolean;
  readonly onFocusComposer?: () => void;
  readonly onDismiss: () => void;
}

export function PrSuggestionBar({
  prNumber,
  reasonSummary,
  stale,
  disabled = false,
  actionsDisabled = false,
  stateKey,
  text,
  promptText,
  language,
  conflictSummary,
  resolvingConflict = false,
  actions,
  individualActions,
  directActions,
  onFill,
  onInspect,
  inspectOpensPanel = false,
  onRefresh,
  onOpenWatch,
  onWatch,
  watchBusy = false,
  watchError,
  watchLabel,
  watchDisabledReason,
  onSaveTemplate,
  requiresTemplateModeConfirmation = false,
  onFocusComposer,
  onDismiss,
}: PrSuggestionBarProps) {
  const isNarrow = useSyncExternalStore(
    subscribeNarrowBar,
    getNarrowBar,
    () => false,
  );

  const analyzeAction = actions.find((action) => action.kind === 'analyze');
  const deepAction = actions.find((action) => action.kind === 'deep');
  const primaryAction = actions.find(
    (action) => action.kind !== 'analyze' && action.kind !== 'deep',
  );
  const effectivePrimaryAction = primaryAction ?? analyzeAction;
  const secondaryAnalyzeAction = primaryAction ? analyzeAction : undefined;
  const effectiveLanguage = language ?? inferLanguageFromMessages(text) ?? 'en';
  const formattedConflictSummary = formatPrConflictBarSummary(
    conflictSummary,
    effectiveLanguage,
  );
  const resolvingLabel = prConflictResolvingLabel(effectiveLanguage);
  const fullSummary = formattedConflictSummary
    ? `${reasonSummary} · ${formattedConflictSummary}`
    : reasonSummary;
  const effectiveStateKey =
    stateKey ??
    `${prNumber}\0${fullSummary}\0${effectivePrimaryAction?.kind ?? ''}`;

  const directUpdateBranch =
    primaryAction?.kind === 'behind' ? directActions?.updateBranch : undefined;
  const directRerunCi = directActions?.rerunFailedChecks;
  const isDirectBehindPrimary = Boolean(
    primaryAction?.kind === 'behind' && directUpdateBranch,
  );

  const [startingWatch, setStartingWatch] = useState(false);
  const [openingWatch, setOpeningWatch] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [updatingBranch, setUpdatingBranch] = useState(false);
  const [rerunningCi, setRerunningCi] = useState(false);
  const [confirmUpdateOpen, setConfirmUpdateOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [fillBlocked, setFillBlocked] = useState(false);
  const [localWatchError, setLocalWatchError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [directFeedback, setDirectFeedback] =
    useState<PrBarDirectActionResult | null>(null);
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [fillPending, setFillPending] = useState(false);
  const [saveError, setSaveError] = useState<string | undefined>();
  const [modeSwitchConfirm, setModeSwitchConfirm] = useState(false);
  const [edit, setEdit] = useState<
    | {
        readonly stateKey: string;
        readonly action: PrSuggestionBarAction;
        readonly text: string;
      }
    | undefined
  >();

  const actionGate = useBarActionGate();
  const fillAliveRef = useRef(true);
  const fillInFlightRef = useRef(false);
  const fillSeqRef = useRef(0);
  const activeEditRef = useRef<typeof edit>(undefined);
  useEffect(() => {
    fillAliveRef.current = true;
    return () => {
      fillAliveRef.current = false;
      fillInFlightRef.current = false;
      fillSeqRef.current += 1;
    };
  }, []);
  const stateKeyRef = useRef(effectiveStateKey);
  stateKeyRef.current = effectiveStateKey;
  const moreTriggerRef = useRef<HTMLButtonElement | null>(null);
  const pendingMenuActionRef = useRef<PendingMenuAction | null>(null);
  const openingEditorRef = useRef(false);
  const closeFocusRef = useRef<'trigger' | 'composer'>('trigger');

  const splitFixActions: PrSuggestionBarAction[] = [];
  if (primaryAction?.kind === 'all' && individualActions) {
    const seen = new Set<PrSuggestionKind>();
    for (const action of individualActions) {
      if (
        action.kind === primaryAction.kind ||
        action.kind === 'analyze' ||
        action.kind === 'deep' ||
        seen.has(action.kind)
      ) {
        continue;
      }
      seen.add(action.kind);
      splitFixActions.push(action);
    }
    if (splitFixActions.length <= 1) {
      splitFixActions.length = 0;
    }
  }

  const hasOpenWatch = Boolean(onOpenWatch);
  const isWatchUnavailable = Boolean(!hasOpenWatch && watchDisabledReason);
  const hasStartWatch = Boolean(!hasOpenWatch && onWatch);
  const hasWatchControl = Boolean(hasStartWatch || isWatchUnavailable);
  const foldAnalyzeInMenu = Boolean(isNarrow && secondaryAnalyzeAction);
  const foldWatchInMenu = Boolean(
    isNarrow && effectivePrimaryAction && (hasOpenWatch || hasWatchControl),
  );
  const foldRefreshInMenu = Boolean(isNarrow && stale && onRefresh);
  const canEditPrimaryPrompt = Boolean(primaryAction?.templateKey);

  const hasPromptGroup =
    splitFixActions.length > 0 ||
    Boolean(deepAction) ||
    isDirectBehindPrimary ||
    foldAnalyzeInMenu;
  const hasUtilityGroup = Boolean(
    directRerunCi || canEditPrimaryPrompt || foldRefreshInMenu,
  );
  const hasMoreMenu = Boolean(
    effectivePrimaryAction &&
      (hasPromptGroup || hasUtilityGroup || foldWatchInMenu),
  );

  useEffect(() => {
    return () => {
      pendingMenuActionRef.current = null;
    };
  }, []);

  useEffect(() => {
    actionGate.reset();
    pendingMenuActionRef.current = null;
    openingEditorRef.current = false;
    setMenuOpen(false);
    setStartingWatch(false);
    setOpeningWatch(false);
    setFillBlocked(false);
    setLocalWatchError(null);
    setRefreshError(null);
    setDirectFeedback(null);
    setRefreshing(false);
    setUpdatingBranch(false);
    setRerunningCi(false);
    setConfirmUpdateOpen(false);
    setSavingTemplate(false);
    fillSeqRef.current += 1;
    fillInFlightRef.current = false;
    setFillPending(false);
    setSaveError(undefined);
    setModeSwitchConfirm(false);
    closeFocusRef.current = 'trigger';
    setEdit(undefined);
  }, [prNumber, reasonSummary, effectiveStateKey, actionGate]);

  useEffect(() => {
    if (!hasStartWatch) {
      setLocalWatchError(null);
    }
  }, [hasStartWatch]);

  useEffect(() => {
    if (!stale) {
      setRefreshError(null);
    }
  }, [stale]);

  useEffect(() => {
    if (!isDirectBehindPrimary) {
      setConfirmUpdateOpen(false);
    }
  }, [isDirectBehindPrimary]);

  useEffect(() => {
    if (!hasMoreMenu) {
      pendingMenuActionRef.current = null;
      setMenuOpen(false);
    }
  }, [hasMoreMenu]);

  const activeEdit =
    edit && edit.stateKey === effectiveStateKey ? edit : undefined;
  activeEditRef.current = activeEdit;
  const resolvingPrimary = resolvingConflict && Boolean(primaryAction);
  const isWatchBusy = watchBusy || startingWatch;
  const watchDisabled = disabled || isWatchBusy || isWatchUnavailable;
  const openWatchDisabled = disabled || openingWatch;
  const refreshDisabled = disabled || refreshing;
  const actionControlsDisabled = disabled || actionsDisabled;
  const primaryDisabled =
    actionControlsDisabled ||
    resolvingPrimary ||
    fillPending ||
    (isDirectBehindPrimary && updatingBranch);
  const displayedWatchError =
    watchError !== undefined ? watchError : localWatchError;
  const effectiveWatchLabel = watchLabel ?? text.bar.watch;
  const watchTitle = isWatchUnavailable
    ? (watchDisabledReason ?? effectiveWatchLabel)
    : isWatchBusy
      ? text.bar.startingWatch
      : `PR #${prNumber}: ${effectiveWatchLabel}`;

  const handleFill = (
    action: PrSuggestionBarAction,
  ): boolean | Promise<boolean> => {
    if (resolvingConflict && action.kind !== 'analyze') return false;
    if (fillInFlightRef.current) return false;
    let result: boolean | Promise<boolean>;
    try {
      result = onFill(action);
    } catch {
      result = false;
    }
    if (typeof result === 'boolean') {
      setFillBlocked(!result);
      if (result) {
        setDirectFeedback(null);
        setRefreshError(null);
        setLocalWatchError(null);
      }
      return result;
    }
    fillInFlightRef.current = true;
    setFillPending(true);
    setFillBlocked(false);
    const seq = ++fillSeqRef.current;
    return Promise.resolve(result).then(
      (filled) => {
        if (seq === fillSeqRef.current) {
          fillInFlightRef.current = false;
          if (fillAliveRef.current) {
            setFillPending(false);
            setFillBlocked(!filled);
            if (filled) {
              setDirectFeedback(null);
              setRefreshError(null);
              setLocalWatchError(null);
            }
          }
        }
        return filled;
      },
      () => {
        if (seq === fillSeqRef.current) {
          fillInFlightRef.current = false;
          if (fillAliveRef.current) {
            setFillPending(false);
            setFillBlocked(true);
          }
        }
        return false;
      },
    );
  };

  const handleWatch = () => {
    if (!onWatch || watchDisabled) return;
    const guard = actionGate.begin('watch');
    if (!guard) return;
    setStartingWatch(true);
    setLocalWatchError(null);
    setRefreshError(null);
    setDirectFeedback(null);
    setFillBlocked(false);
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(onWatch());
    } catch (error: unknown) {
      pending = Promise.reject(error);
    }
    void pending
      .then((error) => {
        if (!guard.isCurrent()) return;
        if (typeof error === 'string' && error) setLocalWatchError(error);
      })
      .catch(() => {
        if (guard.isCurrent()) setLocalWatchError(text.bar.watchFailed);
      })
      .finally(() => {
        const current = guard.isCurrent();
        guard.finish();
        if (current) setStartingWatch(false);
      });
  };

  const handleOpenWatch = () => {
    if (!onOpenWatch || openWatchDisabled) return;
    const guard = actionGate.begin('openWatch');
    if (!guard) return;
    setOpeningWatch(true);
    setFillBlocked(false);
    let result: Promise<void> | void;
    try {
      result = onOpenWatch();
    } catch {
      // openAutofixPrWatch reports failures via reportError and degrades
      // listScheduledTasks failures to opening the watches dialog.
      guard.finish();
      setOpeningWatch(false);
      return;
    }
    if (result && typeof result.then === 'function') {
      void Promise.resolve(result)
        .catch(() => {
          // Failures are surfaced upstream by openAutofixPrWatch.
        })
        .finally(() => {
          const current = guard.isCurrent();
          guard.finish();
          if (current) setOpeningWatch(false);
        });
    } else {
      guard.finish();
      setOpeningWatch(false);
    }
  };

  const handleRefresh = () => {
    if (!onRefresh || refreshDisabled) return;
    const guard = actionGate.begin('refresh');
    if (!guard) return;
    setRefreshing(true);
    setRefreshError(null);
    setDirectFeedback(null);
    setFillBlocked(false);
    let pending: Promise<void>;
    try {
      pending = Promise.resolve(onRefresh());
    } catch (error: unknown) {
      pending = Promise.reject(error);
    }
    void pending
      .catch((error: unknown) => {
        if (!guard.isCurrent()) return;
        const detail =
          error == null ? '' : extractPrActionErrorMessage(error).trim();
        setRefreshError(
          detail
            ? `${text.bar.refreshFailed}: ${detail}`
            : text.bar.refreshFailed,
        );
      })
      .finally(() => {
        const current = guard.isCurrent();
        guard.finish();
        if (current) setRefreshing(false);
      });
  };

  const runDirectAction = (
    key: string,
    run: () => Promise<PrBarDirectActionResult>,
    setBusy: (busy: boolean) => void,
    fallbackError: string,
  ) => {
    if (disabled) return;
    const guard = actionGate.begin(key);
    if (!guard) return;
    setBusy(true);
    setDirectFeedback(null);
    setRefreshError(null);
    setLocalWatchError(null);
    setFillBlocked(false);
    void run()
      .then((result) => {
        if (!guard.isCurrent()) return;
        setDirectFeedback(result);
      })
      .catch((error: unknown) => {
        if (!guard.isCurrent()) return;
        const detail = extractPrActionErrorMessage(error).trim();
        setDirectFeedback({
          kind: 'error',
          message: detail ? `${fallbackError} ${detail}` : fallbackError,
        });
      })
      .finally(() => {
        const current = guard.isCurrent();
        guard.finish();
        if (current) setBusy(false);
      });
  };

  const executeUpdateBranch = () => {
    if (!directUpdateBranch) return;
    runDirectAction(
      'updateBranch',
      directUpdateBranch.run,
      setUpdatingBranch,
      text.bar.updateBranchFailed,
    );
  };

  const handlePrimaryClick = () => {
    if (!effectivePrimaryAction || resolvingPrimary) return;
    if (isDirectBehindPrimary && directUpdateBranch) {
      if (disabled || actionGate.isLocked('updateBranch')) return;
      if (directUpdateBranch.requiresApprovalConfirmation) {
        setConfirmUpdateOpen(true);
        return;
      }
      executeUpdateBranch();
      return;
    }
    handleFill(effectivePrimaryAction);
  };

  const handleRerunFailedCi = () => {
    if (!directRerunCi) return;
    runDirectAction(
      'rerunCi',
      directRerunCi.run,
      setRerunningCi,
      text.bar.rerunCiFailed,
    );
  };

  const handleFillOnce = () => {
    if (!activeEdit || disabled || savingTemplate || fillInFlightRef.current) {
      return;
    }
    if (!activeEdit.text.trim()) return;
    const clickedEdit = activeEdit;
    const rendered = activeEdit.action.renderDraft?.(activeEdit.text) ?? {
      prompt: activeEdit.text,
    };
    const applyResult = (filled: boolean) => {
      if (!fillAliveRef.current || activeEditRef.current !== clickedEdit) {
        return;
      }
      if (filled) {
        closeFocusRef.current = 'composer';
        setModeSwitchConfirm(false);
        setEdit(undefined);
        setSaveError(undefined);
      } else {
        setSaveError(text.bar.fillBlocked);
      }
    };
    const result = handleFill({ ...activeEdit.action, ...rendered });
    if (typeof result === 'boolean') {
      applyResult(result);
    } else {
      void result.then(applyResult);
    }
  };

  const saveTemplateAndFill = (modeSwitchConfirmed = false) => {
    const templateKey = activeEdit?.action.templateKey;
    if (
      !activeEdit ||
      !onSaveTemplate ||
      !templateKey ||
      disabled ||
      savingTemplate ||
      fillInFlightRef.current
    ) {
      return;
    }
    const trimmed = activeEdit.text.trim();
    if (!trimmed) return;
    if (countCodePoints(trimmed) > PR_ACTION_TEMPLATE_MAX_CODE_POINTS) {
      setSaveError(text.bar.templateTooLong);
      return;
    }
    if (requiresTemplateModeConfirmation && !modeSwitchConfirmed) {
      setModeSwitchConfirm(true);
      return;
    }
    setModeSwitchConfirm(false);
    const guard = actionGate.begin('saveTemplate');
    if (!guard) return;
    const { action } = activeEdit;
    const editAtClick = activeEdit;
    const targetStateKey = effectiveStateKey;
    setSavingTemplate(true);
    setSaveError(undefined);
    let pending: Promise<void>;
    try {
      pending = Promise.resolve(onSaveTemplate(templateKey, trimmed));
    } catch (error) {
      pending = Promise.reject(error);
    }
    void pending
      .then(async () => {
        if (!guard.isCurrent() || stateKeyRef.current !== targetStateKey) {
          return;
        }
        const rendered = action.renderDraft?.(trimmed) ?? { prompt: trimmed };
        const applyResult = (filled: boolean) => {
          if (
            !fillAliveRef.current ||
            stateKeyRef.current !== targetStateKey ||
            activeEditRef.current !== editAtClick
          ) {
            return;
          }
          if (filled) {
            closeFocusRef.current = 'composer';
            setEdit((current) =>
              current?.stateKey === targetStateKey ? undefined : current,
            );
            setSaveError(undefined);
          } else {
            setSaveError(text.bar.fillBlocked);
          }
        };
        const fillResult = handleFill({ ...action, ...rendered });
        if (typeof fillResult === 'boolean') {
          applyResult(fillResult);
        } else {
          applyResult(await fillResult);
        }
      })
      .catch((error: unknown) => {
        if (!guard.isCurrent() || stateKeyRef.current !== targetStateKey) {
          return;
        }
        const detail = error instanceof Error ? error.message.trim() : '';
        setSaveError(detail || text.bar.saveTemplateFailed);
      })
      .finally(() => {
        const current = guard.isCurrent();
        guard.finish();
        if (current) setSavingTemplate(false);
      });
  };

  const handleSaveTemplateAndFill = () => {
    saveTemplateAndFill();
  };

  const handleConfirmSaveTemplateAndFill = () => {
    saveTemplateAndFill(true);
  };

  const runPendingMenuAction = (pending: PendingMenuAction): boolean => {
    if (pending.kind === 'fill') {
      if (disabled) return false;
      const result = handleFill(pending.action);
      if (typeof result === 'boolean') return result;
      void result;
      return true;
    }
    handleOpenWatch();
    return true;
  };

  const inspectLabel = inspectOpensPanel
    ? text.bar.openPrPanel
    : text.bar.inspectPr;
  const summaryTitle = stale
    ? `${fullSummary} · ${inspectLabel} · ${text.bar.staleHint}`
    : `${fullSummary} · ${inspectLabel}`;
  const refreshLabel = refreshing ? text.bar.refreshing : text.bar.refresh;

  const summaryContent = (
    <>
      {!isNarrow && (
        <GitPullRequestIcon
          className="size-3.5 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
      )}
      <span
        data-web-shell-pr-suggestion-number=""
        className="shrink-0 font-medium text-foreground"
      >
        #{prNumber}
      </span>
      {!isNarrow && (
        <span aria-hidden="true" className="shrink-0 opacity-50">
          ·
        </span>
      )}
      <span data-web-shell-pr-suggestion-reason="" className="min-w-0 truncate">
        {reasonSummary}
      </span>
      {formattedConflictSummary && (
        <>
          <span aria-hidden="true" className="shrink-0 opacity-50">
            ·
          </span>
          <span
            data-web-shell-pr-suggestion-conflict-summary=""
            className="min-w-0 truncate tabular-nums text-muted-foreground"
          >
            {formattedConflictSummary}
          </span>
        </>
      )}
      {resolvingConflict && !primaryAction && (
        <>
          <span aria-hidden="true" className="shrink-0 opacity-50">
            ·
          </span>
          <span
            role="status"
            data-web-shell-pr-suggestion-resolving=""
            className="inline-flex shrink-0 items-center gap-1 text-muted-foreground"
          >
            <Spinner className="size-3 shrink-0" />
            <span>{resolvingLabel}</span>
          </span>
        </>
      )}
      {stale && !isNarrow && (
        <ClockIcon className="size-3 shrink-0 opacity-65" aria-hidden="true" />
      )}
    </>
  );

  const primaryIsStandaloneAnalyze = Boolean(
    !primaryAction && effectivePrimaryAction && !hasMoreMenu,
  );
  const primaryTitle = resolvingPrimary
    ? resolvingLabel
    : isDirectBehindPrimary
      ? updatingBranch
        ? text.bar.updatingBranch
        : effectivePrimaryAction?.shortLabel
      : effectivePrimaryAction?.label;
  const primaryAriaLabel = effectivePrimaryAction
    ? resolvingPrimary
      ? `PR #${prNumber}: ${resolvingLabel}`
      : isDirectBehindPrimary
        ? `PR #${prNumber}: ${updatingBranch ? text.bar.updatingBranch : effectivePrimaryAction.shortLabel}`
        : `PR #${prNumber}: ${effectivePrimaryAction.label}`
    : undefined;
  const primaryContent = resolvingPrimary ? (
    <>
      <Spinner className="size-3" />
      <span>{resolvingLabel}</span>
    </>
  ) : isDirectBehindPrimary && updatingBranch ? (
    <>
      <Spinner className="size-3" />
      <span>{text.bar.updatingBranch}</span>
    </>
  ) : (
    effectivePrimaryAction?.shortLabel
  );

  return (
    <div
      role="group"
      aria-label={`PR #${prNumber}: ${fullSummary}`}
      aria-busy={resolvingConflict ? 'true' : undefined}
      data-web-shell-pr-suggestion-bar=""
      data-pr-number={prNumber}
      data-stale={stale ? 'true' : undefined}
      data-resolving-conflict={resolvingConflict ? 'true' : undefined}
      data-compact={isNarrow ? 'true' : undefined}
      className={cn(
        'mb-1.5 flex min-w-0 flex-col gap-1 rounded-lg border border-border/70 bg-muted/35 py-1 text-xs text-muted-foreground transition-colors',
        isNarrow ? 'px-2' : 'px-2.5',
        stale && 'border-dashed opacity-85',
      )}
    >
      <div
        className={cn(
          'flex min-w-0 items-center justify-between gap-y-1',
          isNarrow ? 'flex-nowrap gap-x-1' : 'flex-wrap gap-x-2',
        )}
      >
        {onInspect ? (
          <button
            type="button"
            data-web-shell-pr-suggestion-summary=""
            className={cn(
              'flex min-w-0 flex-1 cursor-pointer items-center overflow-hidden rounded-md border-0 bg-transparent py-0.5 text-start text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-[44px]',
              isNarrow ? 'gap-1 px-0' : 'gap-1.5 px-0.5',
            )}
            aria-label={`PR #${prNumber}: ${fullSummary} — ${inspectLabel}`}
            title={summaryTitle}
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation();
              onInspect(event.currentTarget);
            }}
          >
            {summaryContent}
          </button>
        ) : (
          <div
            data-web-shell-pr-suggestion-summary=""
            title={stale ? text.bar.staleHint : fullSummary}
            className={cn(
              'flex min-w-0 flex-1 items-center overflow-hidden py-0.5',
              isNarrow ? 'gap-1 px-0' : 'gap-1.5 px-0.5',
            )}
          >
            {summaryContent}
          </div>
        )}

        <div
          className={cn(
            'ms-auto flex max-w-full shrink-0 items-center justify-end',
            isNarrow ? 'flex-nowrap gap-0.5' : 'flex-wrap gap-1',
          )}
        >
          {stale && onRefresh && !foldRefreshInMenu && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={refreshDisabled}
              aria-busy={refreshing}
              title={refreshLabel}
              aria-label={`PR #${prNumber}: ${refreshLabel}`}
              data-web-shell-pr-suggestion-refresh=""
              className="text-muted-foreground hover:text-foreground pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                handleRefresh();
              }}
            >
              <RefreshCwIcon
                className={cn('size-3', refreshing && 'animate-spin')}
                aria-hidden="true"
              />
            </Button>
          )}

          {secondaryAnalyzeAction && !foldAnalyzeInMenu && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={actionControlsDisabled}
              title={secondaryAnalyzeAction.label}
              aria-label={`PR #${prNumber}: ${secondaryAnalyzeAction.label}`}
              data-web-shell-pr-suggestion-action={secondaryAnalyzeAction.kind}
              className="font-normal text-muted-foreground hover:text-foreground pointer-coarse:min-h-[44px]"
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                handleFill(secondaryAnalyzeAction);
              }}
            >
              {secondaryAnalyzeAction.shortLabel}
            </Button>
          )}

          {effectivePrimaryAction && hasMoreMenu ? (
            <div className="inline-flex items-center">
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={primaryDisabled}
                aria-busy={
                  isDirectBehindPrimary && updatingBranch ? true : undefined
                }
                title={primaryTitle}
                aria-label={primaryAriaLabel}
                data-web-shell-pr-suggestion-action={
                  effectivePrimaryAction.kind
                }
                data-web-shell-pr-suggestion-resolving={
                  resolvingConflict ? '' : undefined
                }
                data-direct-action={
                  isDirectBehindPrimary ? 'update-branch' : undefined
                }
                className={cn(
                  'rounded-e-none border-e-0 font-medium text-foreground pointer-coarse:min-h-[44px]',
                  isNarrow && 'px-1.5',
                )}
                onMouseDown={(event) => event.preventDefault()}
                onClick={(event) => {
                  event.stopPropagation();
                  handlePrimaryClick();
                }}
              >
                {primaryContent}
              </Button>
              <DropdownMenu
                modal={false}
                open={menuOpen}
                onOpenChange={(nextOpen) => {
                  if (nextOpen) {
                    openingEditorRef.current = false;
                    const pending = pendingMenuActionRef.current;
                    pendingMenuActionRef.current = null;
                    if (pending) runPendingMenuAction(pending);
                  }
                  setMenuOpen(nextOpen);
                }}
              >
                <DropdownMenuTrigger asChild>
                  <Button
                    ref={moreTriggerRef}
                    type="button"
                    variant="outline"
                    size="icon-xs"
                    disabled={
                      actionControlsDisabled ||
                      (primaryDisabled && !foldAnalyzeInMenu)
                    }
                    title={text.bar.moreOptions}
                    aria-label={text.bar.moreOptions}
                    data-web-shell-pr-suggestion-more=""
                    className="rounded-s-none text-muted-foreground hover:text-foreground pointer-coarse:min-h-[44px] pointer-coarse:w-[36px]"
                    onClick={(event) => event.stopPropagation()}
                  >
                    {rerunningCi ? (
                      <Spinner className="size-3" />
                    ) : (
                      <ChevronDownIcon className="size-3" aria-hidden="true" />
                    )}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  className="w-auto min-w-48"
                  onPointerDownOutside={(event) => {
                    if (
                      event.target instanceof Node &&
                      moreTriggerRef.current?.contains(event.target)
                    ) {
                      event.preventDefault();
                    }
                  }}
                  onCloseAutoFocus={(event) => {
                    if (openingEditorRef.current) {
                      openingEditorRef.current = false;
                      event.preventDefault();
                      return;
                    }
                    const pending = pendingMenuActionRef.current;
                    if (pending) {
                      pendingMenuActionRef.current = null;
                      if (runPendingMenuAction(pending)) {
                        event.preventDefault();
                      }
                    }
                  }}
                >
                  {splitFixActions.map((action) => (
                    <DropdownMenuItem
                      key={action.kind}
                      disabled={primaryDisabled}
                      data-web-shell-pr-suggestion-menu-action={action.kind}
                      className="pointer-coarse:min-h-[44px]"
                      onSelect={() => {
                        pendingMenuActionRef.current = {
                          kind: 'fill',
                          action,
                        };
                      }}
                    >
                      {action.label}
                    </DropdownMenuItem>
                  ))}
                  {deepAction && (
                    <DropdownMenuItem
                      disabled={primaryDisabled}
                      data-web-shell-pr-suggestion-menu-action={deepAction.kind}
                      className="pointer-coarse:min-h-[44px]"
                      onSelect={() => {
                        pendingMenuActionRef.current = {
                          kind: 'fill',
                          action: deepAction,
                        };
                      }}
                    >
                      {deepAction.label}
                    </DropdownMenuItem>
                  )}
                  {isDirectBehindPrimary && primaryAction && (
                    <DropdownMenuItem
                      disabled={primaryDisabled}
                      data-web-shell-pr-suggestion-menu-action={
                        primaryAction.kind
                      }
                      className="pointer-coarse:min-h-[44px]"
                      onSelect={() => {
                        pendingMenuActionRef.current = {
                          kind: 'fill',
                          action: primaryAction,
                        };
                      }}
                    >
                      {text.bar.updateBranchWithAgent}
                    </DropdownMenuItem>
                  )}
                  {foldAnalyzeInMenu && secondaryAnalyzeAction && (
                    <DropdownMenuItem
                      data-web-shell-pr-suggestion-menu-action={
                        secondaryAnalyzeAction.kind
                      }
                      className="pointer-coarse:min-h-[44px]"
                      onSelect={() => {
                        pendingMenuActionRef.current = {
                          kind: 'fill',
                          action: secondaryAnalyzeAction,
                        };
                      }}
                    >
                      {secondaryAnalyzeAction.label}
                    </DropdownMenuItem>
                  )}
                  {hasPromptGroup && (hasUtilityGroup || foldWatchInMenu) && (
                    <DropdownMenuSeparator />
                  )}
                  {foldRefreshInMenu && (
                    <DropdownMenuItem
                      disabled={refreshDisabled}
                      data-web-shell-pr-suggestion-menu-refresh=""
                      className="pointer-coarse:min-h-[44px]"
                      onSelect={() => {
                        pendingMenuActionRef.current = null;
                        handleRefresh();
                      }}
                    >
                      <RefreshCwIcon
                        className={cn('size-3.5', refreshing && 'animate-spin')}
                        aria-hidden="true"
                      />
                      <span>{refreshLabel}</span>
                    </DropdownMenuItem>
                  )}
                  {directRerunCi && (
                    <DropdownMenuItem
                      disabled={primaryDisabled || rerunningCi}
                      data-web-shell-pr-suggestion-menu-rerun-ci=""
                      className="pointer-coarse:min-h-[44px]"
                      onSelect={() => {
                        pendingMenuActionRef.current = null;
                        handleRerunFailedCi();
                      }}
                    >
                      {rerunningCi ? (
                        <Spinner className="size-3.5" />
                      ) : (
                        <RotateCwIcon className="size-3.5" aria-hidden="true" />
                      )}
                      <span>
                        {rerunningCi ? text.bar.rerunningCi : text.bar.rerunCi}
                      </span>
                    </DropdownMenuItem>
                  )}
                  {canEditPrimaryPrompt && primaryAction && (
                    <DropdownMenuItem
                      disabled={actionControlsDisabled || resolvingPrimary}
                      data-web-shell-pr-suggestion-edit=""
                      className="pointer-coarse:min-h-[44px]"
                      onSelect={() => {
                        openingEditorRef.current = true;
                        closeFocusRef.current = 'trigger';
                        setModeSwitchConfirm(false);
                        setSaveError(undefined);
                        setEdit({
                          stateKey: effectiveStateKey,
                          action: primaryAction,
                          text:
                            primaryAction.templateText ??
                            prActionTemplateStarter(
                              promptText ?? text,
                              primaryAction.kind,
                            ),
                        });
                      }}
                    >
                      <PencilIcon className="size-3.5" aria-hidden="true" />
                      <span>{text.bar.previewAndEdit}</span>
                    </DropdownMenuItem>
                  )}
                  {hasUtilityGroup && foldWatchInMenu && (
                    <DropdownMenuSeparator />
                  )}
                  {foldWatchInMenu && hasOpenWatch && (
                    <DropdownMenuItem
                      disabled={openWatchDisabled}
                      data-web-shell-pr-suggestion-menu-open-watch=""
                      className="pointer-coarse:min-h-[44px]"
                      onSelect={() => {
                        pendingMenuActionRef.current = { kind: 'openWatch' };
                      }}
                    >
                      <EyeIcon className="size-3.5" aria-hidden="true" />
                      <span>{text.bar.viewWatch}</span>
                    </DropdownMenuItem>
                  )}
                  {foldWatchInMenu && hasWatchControl && (
                    <DropdownMenuItem
                      disabled={watchDisabled}
                      data-web-shell-pr-suggestion-menu-watch=""
                      data-watch-unavailable={
                        isWatchUnavailable ? 'true' : undefined
                      }
                      className="pointer-coarse:min-h-[44px]"
                      onSelect={() => {
                        pendingMenuActionRef.current = null;
                        handleWatch();
                      }}
                    >
                      <EyeIcon className="size-3.5" aria-hidden="true" />
                      <span className="flex min-w-0 flex-col">
                        <span>
                          {isWatchBusy
                            ? text.bar.startingWatch
                            : effectiveWatchLabel}
                        </span>
                        {isWatchUnavailable && (
                          <span
                            data-web-shell-pr-suggestion-watch-unavailable=""
                            className="text-[11px] font-normal text-muted-foreground"
                          >
                            {watchDisabledReason}
                          </span>
                        )}
                      </span>
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          ) : effectivePrimaryAction ? (
            <Button
              type="button"
              variant={primaryIsStandaloneAnalyze ? 'ghost' : 'outline'}
              size="xs"
              disabled={primaryDisabled}
              aria-busy={
                isDirectBehindPrimary && updatingBranch ? true : undefined
              }
              title={primaryTitle}
              aria-label={primaryAriaLabel}
              data-web-shell-pr-suggestion-action={effectivePrimaryAction.kind}
              data-web-shell-pr-suggestion-resolving={
                resolvingConflict ? '' : undefined
              }
              data-direct-action={
                isDirectBehindPrimary ? 'update-branch' : undefined
              }
              className={cn(
                'pointer-coarse:min-h-[44px]',
                primaryIsStandaloneAnalyze
                  ? 'font-normal text-muted-foreground hover:text-foreground'
                  : 'font-medium text-foreground',
              )}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                handlePrimaryClick();
              }}
            >
              {primaryContent}
            </Button>
          ) : null}

          {hasOpenWatch && !foldWatchInMenu && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={openWatchDisabled}
              title={`PR #${prNumber}: ${text.bar.viewWatch}`}
              aria-label={`PR #${prNumber}: ${text.bar.viewWatch}`}
              data-web-shell-pr-suggestion-open-watch=""
              className="font-normal text-muted-foreground hover:text-foreground pointer-coarse:min-h-[44px]"
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                handleOpenWatch();
              }}
            >
              <EyeIcon className="size-3" aria-hidden="true" />
              <span>{text.bar.viewWatch}</span>
            </Button>
          )}

          {hasWatchControl && !foldWatchInMenu && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={watchDisabled}
              title={watchTitle}
              aria-label={`PR #${prNumber}: ${effectiveWatchLabel}`}
              data-web-shell-pr-suggestion-watch=""
              data-watch-unavailable={isWatchUnavailable ? 'true' : undefined}
              className="font-normal text-muted-foreground hover:text-foreground pointer-coarse:min-h-[44px]"
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                handleWatch();
              }}
            >
              <EyeIcon className="size-3" aria-hidden="true" />
              <span>
                {isWatchBusy ? text.bar.startingWatch : effectiveWatchLabel}
              </span>
            </Button>
          )}

          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={text.bar.dismiss}
            title={text.bar.dismiss}
            data-web-shell-pr-suggestion-dismiss=""
            className="text-muted-foreground/75 hover:text-foreground pointer-coarse:size-[44px]"
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation();
              setFillBlocked(false);
              onDismiss();
            }}
          >
            <XIcon className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>

      {fillBlocked && (
        <span
          role="status"
          aria-live="polite"
          data-web-shell-pr-suggestion-fill-blocked=""
          className="w-full text-xs text-muted-foreground"
        >
          {text.bar.fillBlocked}
        </span>
      )}

      {directFeedback ? (
        <span
          role={directFeedback.kind === 'error' ? 'alert' : 'status'}
          data-web-shell-pr-suggestion-direct-feedback={directFeedback.kind}
          className={cn(
            'w-full text-xs [overflow-wrap:anywhere]',
            directFeedback.kind === 'error'
              ? 'text-destructive'
              : 'text-emerald-700 dark:text-emerald-400',
          )}
        >
          {directFeedback.message}
        </span>
      ) : rerunningCi ? (
        <span
          role="status"
          data-web-shell-pr-suggestion-direct-feedback="pending"
          className="w-full text-xs text-muted-foreground"
        >
          {text.bar.rerunningCi}
        </span>
      ) : null}

      {refreshError ? (
        <span
          role="alert"
          data-web-shell-pr-suggestion-refresh-error=""
          className="w-full text-xs text-destructive"
        >
          {refreshError}
        </span>
      ) : displayedWatchError && hasStartWatch ? (
        <span
          role="alert"
          data-web-shell-pr-suggestion-watch-error=""
          className="w-full text-xs text-destructive"
        >
          {displayedWatchError}
        </span>
      ) : null}

      {isWatchUnavailable && !foldWatchInMenu && (
        <span
          role="status"
          data-web-shell-pr-suggestion-watch-unavailable=""
          className="w-full text-xs text-muted-foreground"
        >
          {watchDisabledReason}
        </span>
      )}

      {isDirectBehindPrimary && (
        <PrUpdateBranchConfirmDialog
          open={confirmUpdateOpen}
          prNumber={prNumber}
          disabled={disabled}
          updating={updatingBranch}
          text={text}
          onOpenChange={setConfirmUpdateOpen}
          onConfirm={() => {
            if (disabled || actionGate.isLocked('updateBranch')) return;
            setConfirmUpdateOpen(false);
            executeUpdateBranch();
          }}
        />
      )}

      <PrPromptEditDialog
        open={Boolean(activeEdit)}
        value={activeEdit?.text ?? ''}
        disabled={disabled}
        saving={savingTemplate}
        filling={fillPending}
        canSaveTemplate={Boolean(
          onSaveTemplate && activeEdit?.action.templateKey,
        )}
        saveError={saveError}
        modeSwitchConfirm={modeSwitchConfirm}
        text={text}
        onOpenChange={(open) => {
          if (!open) {
            actionGate.cancel('saveTemplate');
            closeFocusRef.current = 'trigger';
            setSavingTemplate(false);
            setModeSwitchConfirm(false);
            setEdit(undefined);
            setSaveError(undefined);
          }
        }}
        onChange={(nextValue) => {
          if (!activeEdit) return;
          setSaveError(undefined);
          setModeSwitchConfirm(false);
          setEdit({ ...activeEdit, text: nextValue });
        }}
        onFillOnce={handleFillOnce}
        onSaveTemplateAndFill={handleSaveTemplateAndFill}
        onCancelModeSwitch={() => setModeSwitchConfirm(false)}
        onConfirmModeSwitch={handleConfirmSaveTemplateAndFill}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const target = closeFocusRef.current;
          closeFocusRef.current = 'trigger';
          if (target === 'composer') onFocusComposer?.();
          else moreTriggerRef.current?.focus();
        }}
      />
    </div>
  );
}
