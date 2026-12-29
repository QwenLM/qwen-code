/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { DaemonWorkspaceGitStatus } from '@qwen-code/sdk/daemon';
import { CircleDotIcon, GitBranchIcon, GitForkIcon } from 'lucide-react';
import { useI18n } from '../i18n';
import {
  isCoarsePointerDevice,
  MODEL_SHEET_QUERY,
} from '../hooks/useIsTouchComposer';
import { useIsLargeScreen } from '../hooks/useIsLargeScreen';
import { usePreserveImeEscape } from '../hooks/usePreserveImeEscape';
import { getShadowAwareActiveElement } from '../utils/dom';
import {
  deriveStatus,
  GitBranchChipContent,
  gitStatusPhrases,
} from './GitBranchIndicator';
import { Button } from './ui/button';
import { Drawer, DrawerContent, DrawerTitle, DrawerTrigger } from './ui/drawer';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import styles from './GitModePopover.module.css';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './ui/tooltip';

export type SessionGitIntent =
  | { mode: 'current' }
  | { mode: 'branch'; name: string }
  | {
      mode: 'worktree';
      slug?: string;
      baseRef?: string;
      branch?: string;
    };

// Byte-length caps mirroring the server predicate in session.ts; keep in sync.
// git creates loose refs as files, so each `/`-separated component is bounded
// by the filesystem's per-component name limit (~255 bytes minus git's `.lock`
// suffix). Count UTF-8 bytes, not code points, since Unicode is allowed.
const MAX_BRANCH_NAME_BYTES = 1000;
const MAX_BRANCH_COMPONENT_BYTES = 200;

const branchNameEncoder = new TextEncoder();

// UX-only validation; the server re-validates in POST /session (session.ts).
// Keep the two predicates in sync.
export function validateBranchName(name: string): boolean {
  if (!name) return false;
  return !(
    /[^\p{L}\p{N}._/-]/u.test(name) ||
    name.includes('..') ||
    name.includes('//') ||
    name.startsWith('.') ||
    name.startsWith('-') ||
    name.startsWith('/') ||
    name.endsWith('/') ||
    name.endsWith('.') ||
    name.endsWith('.git') ||
    name.includes('@{') ||
    name.split('/').some((c) => c.startsWith('.') || c.endsWith('.lock')) ||
    name.toUpperCase() === 'HEAD' ||
    branchNameEncoder.encode(name).length > MAX_BRANCH_NAME_BYTES ||
    name
      .split('/')
      .some(
        (c) => branchNameEncoder.encode(c).length > MAX_BRANCH_COMPONENT_BYTES,
      )
  );
}

export interface GitModePopoverDraft {
  selectedMode: SessionGitIntent['mode'];
  branchName: string;
  worktreeBaseRef?: string;
  worktreeBranch?: string;
}

interface GitModePopoverProps {
  branch: string;
  status?: DaemonWorkspaceGitStatus;
  compact?: boolean;
  showDetails?: boolean;
  intent: SessionGitIntent;
  onIntentChange: (intent: SessionGitIntent) => void;
  /** Effective repository-relative worktree root directory (default `.qwen/worktrees`). */
  worktreeRoot?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  draft?: GitModePopoverDraft;
  onDraftChange?: (
    update: (current: GitModePopoverDraft) => GitModePopoverDraft,
  ) => void;
}

/**
 * Formats `<worktreeRoot>/<slug>` for the copyable command preview. Ordinary
 * shell-safe relative paths (such as `.qwen/worktrees` or `.worktrees`) render
 * unquoted; any root containing whitespace or shell metacharacters is
 * single-quoted with embedded quotes escaped so copying the line cannot inject
 * extra commands.
 */
function formatWorktreePreviewTarget(worktreeRoot: string): string {
  if (/^[A-Za-z0-9._/@+-]+$/.test(worktreeRoot)) {
    return `${worktreeRoot}/<slug>`;
  }
  const escaped = worktreeRoot.replace(/'/g, `'\\''`);
  return `'${escaped}/<slug>'`;
}

function formatWorktreePreviewRef(ref: string): string {
  if (/^[A-Za-z0-9._/@+~^-]+$/.test(ref)) return ref;
  const escaped = ref.replace(/'/g, `'\\''`);
  return `'${escaped}'`;
}

export function GitModePopover({
  branch,
  status,
  compact = false,
  showDetails = true,
  intent,
  onIntentChange,
  worktreeRoot = '.qwen/worktrees',
  open: openProp,
  onOpenChange,
  draft,
  onDraftChange,
}: GitModePopoverProps) {
  const { t } = useI18n();
  const [internalOpen, setInternalOpen] = useState(false);
  const open = openProp ?? internalOpen;
  const openRef = useRef(open);
  openRef.current = open;
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const suppressTooltipRef = useRef(false);
  const pointerDismissedRef = useRef(false);
  const switchingToSiblingRef = useRef(false);
  const setOpen = useCallback(
    (value: boolean) => {
      if (value) {
        pointerDismissedRef.current = false;
        switchingToSiblingRef.current = false;
      }
      openRef.current = value;
      suppressTooltipRef.current = true;
      setTooltipOpen(false);
      setInternalOpen(value);
      onOpenChange?.(value);
    },
    [onOpenChange],
  );
  const [internalSelectedMode, setInternalSelectedMode] = useState<
    'current' | 'branch' | 'worktree'
  >(intent.mode);
  const [internalBranchName, setInternalBranchName] = useState(
    intent.mode === 'branch' ? intent.name : '',
  );
  const [internalWorktreeBaseRef, setInternalWorktreeBaseRef] = useState(
    intent.mode === 'worktree' ? (intent.baseRef ?? '') : '',
  );
  const [internalWorktreeBranch, setInternalWorktreeBranch] = useState(
    intent.mode === 'worktree' ? (intent.branch ?? '') : '',
  );
  const selectedMode = draft?.selectedMode ?? internalSelectedMode;
  const branchName = draft?.branchName ?? internalBranchName;
  const worktreeBaseRef = draft?.worktreeBaseRef ?? internalWorktreeBaseRef;
  const worktreeBranch = draft?.worktreeBranch ?? internalWorktreeBranch;
  const setSelectedMode = useCallback(
    (value: SessionGitIntent['mode']) => {
      setInternalSelectedMode(value);
      onDraftChange?.((current) => ({ ...current, selectedMode: value }));
    },
    [onDraftChange],
  );
  const setBranchName = useCallback(
    (value: string) => {
      setInternalBranchName(value);
      onDraftChange?.((current) => ({ ...current, branchName: value }));
    },
    [onDraftChange],
  );
  const setWorktreeBaseRef = useCallback(
    (value: string) => {
      setInternalWorktreeBaseRef(value);
      onDraftChange?.((current) => ({
        ...current,
        worktreeBaseRef: value,
      }));
    },
    [onDraftChange],
  );
  const setWorktreeBranch = useCallback(
    (value: string) => {
      setInternalWorktreeBranch(value);
      onDraftChange?.((current) => ({
        ...current,
        worktreeBranch: value,
      }));
    },
    [onDraftChange],
  );

  const contentRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const sheetBodyRef = useRef<HTMLDivElement>(null);
  const pressWasTouchRef = useRef(false);
  const mobileSheet = useIsLargeScreen(MODEL_SHEET_QUERY);

  useEffect(() => {
    if (!open) switchingToSiblingRef.current = false;
  }, [open]);

  useEffect(() => {
    if (!mobileSheet || !open) return;
    queueMicrotask(() => {
      const body = sheetBodyRef.current;
      if (!body) return;
      const active = getShadowAwareActiveElement(body);
      if (!active || !body.contains(active)) body.focus();
    });
  }, [mobileSheet, open]);

  // Cancelling a CJK candidate with Escape must not dismiss the sheet: reopening
  // resets the branch name, so the typed draft would be lost.
  usePreserveImeEscape(open);

  const branchValid = useMemo(
    () => validateBranchName(branchName),
    [branchName],
  );
  const worktreeBaseRefValue = worktreeBaseRef.trim();
  const worktreeBranchValue = worktreeBranch.trim();
  const worktreeBranchValid = useMemo(
    () => !worktreeBranchValue || validateBranchName(worktreeBranchValue),
    [worktreeBranchValue],
  );
  const worktreeCommand = `$ git worktree add ${
    worktreeBranchValue
      ? `-b ${formatWorktreePreviewRef(worktreeBranchValue)}`
      : '--detach'
  } ${formatWorktreePreviewTarget(worktreeRoot)}${
    worktreeBaseRefValue
      ? ` ${formatWorktreePreviewRef(worktreeBaseRefValue)}`
      : ''
  }`;

  const handleOpenChange = useCallback(
    (v: boolean) => {
      setOpen(v);
      setTooltipOpen(false);
      if (v) {
        setSelectedMode(intent.mode);
        setBranchName(intent.mode === 'branch' ? intent.name : '');
        setWorktreeBaseRef(
          intent.mode === 'worktree' ? (intent.baseRef ?? '') : '',
        );
        setWorktreeBranch(
          intent.mode === 'worktree' ? (intent.branch ?? '') : '',
        );
      }
    },
    [
      intent,
      setBranchName,
      setOpen,
      setSelectedMode,
      setWorktreeBaseRef,
      setWorktreeBranch,
    ],
  );

  const handleSelectCurrent = useCallback(() => {
    onIntentChange({ mode: 'current' });
    setOpen(false);
  }, [onIntentChange, setOpen]);

  const handleConfirmBranch = useCallback(() => {
    if (!branchName || !branchValid) return;
    onIntentChange({ mode: 'branch', name: branchName });
    setOpen(false);
  }, [branchName, branchValid, onIntentChange, setOpen]);

  const handleSelectWorktree = useCallback(() => {
    setSelectedMode('worktree');
  }, [setSelectedMode]);

  const handleConfirmWorktree = useCallback(() => {
    if (worktreeBranchValue && !worktreeBranchValid) return;
    onIntentChange({
      mode: 'worktree',
      ...(intent.mode === 'worktree' && intent.slug !== undefined
        ? { slug: intent.slug }
        : {}),
      ...(worktreeBaseRefValue ? { baseRef: worktreeBaseRefValue } : {}),
      ...(worktreeBranchValue ? { branch: worktreeBranchValue } : {}),
    });
    setOpen(false);
  }, [
    intent,
    onIntentChange,
    setOpen,
    worktreeBaseRefValue,
    worktreeBranchValid,
    worktreeBranchValue,
  ]);

  const handleClear = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      onIntentChange({ mode: 'current' });
      setOpen(false);
    },
    [onIntentChange, setOpen],
  );

  const isBranch = intent.mode === 'branch';
  const isWorktree = intent.mode === 'worktree';
  const chipLabel = isBranch
    ? `→ ${intent.name}`
    : isWorktree
      ? t('gitMode.worktree')
      : branch;
  const derivedStatus = deriveStatus(status);
  const statusPhrases = status ? gitStatusPhrases(derivedStatus, t) : [];

  const touchDownGuard = {
    onTouchStart: () => {
      pressWasTouchRef.current = true;
    },
    onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => {
      pressWasTouchRef.current =
        event.pointerType === 'touch' || event.pointerType === 'pen';
    },
    onMouseDown: (event: ReactMouseEvent<HTMLButtonElement>) => {
      if (pressWasTouchRef.current) event.preventDefault();
    },
  };

  const chipTrigger = (
    <button
      type="button"
      className={`${styles.chip} ${isBranch ? styles.chipBranch : ''} ${isWorktree ? styles.chipWorktree : ''} ${compact ? styles.chipCompact : ''}`}
      data-web-shell-git-branch
      data-web-shell-context-picker-trigger
      data-compact={compact ? 'true' : undefined}
      data-git-mode={intent.mode}
      data-detached={
        derivedStatus.detached && !isBranch && !isWorktree ? 'true' : undefined
      }
      data-testid="git-mode-chip"
      aria-label={`${t('gitMode.title')}: ${chipLabel}${
        statusPhrases.length > 0 ? ` — ${statusPhrases.join(', ')}` : ''
      }`}
      {...touchDownGuard}
      onPointerEnter={() => {
        if (!openRef.current) {
          suppressTooltipRef.current = false;
        }
      }}
      onPointerLeave={() => {
        setTooltipOpen(false);
      }}
      onBlur={() => {
        if (!openRef.current) {
          suppressTooltipRef.current = false;
          setTooltipOpen(false);
        }
      }}
    >
      <GitBranchChipContent
        branch={chipLabel}
        status={status}
        compact={compact}
        showDetails={showDetails}
        worktree={isWorktree}
      />
      <svg
        className={`${styles.chevron} ${open ? styles.chevronOpen : ''}`}
        viewBox="0 1 16 16"
        fill="currentColor"
        width={9}
        height={9}
        aria-hidden="true"
      >
        <path d="M4.427 7.427l3.396 3.396a.25.25 0 0 0 .354 0l3.396-3.396A.25.25 0 0 0 11.396 7H4.604a.25.25 0 0 0-.177.427Z" />
      </svg>
    </button>
  );

  const optionsBody = (
    <>
      <div className={styles.header}>{t('gitMode.title')}</div>

      <button
        type="button"
        role="radio"
        aria-checked={selectedMode === 'current'}
        className={`${styles.option} ${selectedMode === 'current' ? styles.optionSelected : ''}`}
        onClick={handleSelectCurrent}
      >
        <span className={`${styles.optionIcon} ${styles.iconCurrent}`}>
          <CircleDotIcon size={15} strokeWidth={1.5} />
        </span>
        <span className={styles.optionText}>
          <span className={styles.optionName}>{t('gitMode.current')}</span>
          <span className={styles.optionDesc}>
            {t('gitMode.currentDesc', { branch })}
          </span>
        </span>
        {selectedMode === 'current' && (
          <span className={styles.checkCurrent} aria-hidden="true">
            ✓
          </span>
        )}
      </button>

      <button
        type="button"
        role="radio"
        aria-checked={selectedMode === 'branch'}
        className={`${styles.option} ${selectedMode === 'branch' ? styles.optionSelected : ''}`}
        onClick={() => setSelectedMode('branch')}
      >
        <span className={`${styles.optionIcon} ${styles.iconBranch}`}>
          <GitBranchIcon size={15} strokeWidth={1.5} />
        </span>
        <span className={styles.optionText}>
          <span className={styles.optionName}>{t('gitMode.branch')}</span>
          <span className={styles.optionDesc}>
            {t('gitMode.branchDesc', { branch })}
          </span>
        </span>
        {selectedMode === 'branch' && (
          <span className={styles.checkBranch} aria-hidden="true">
            ✓
          </span>
        )}
      </button>

      {selectedMode === 'branch' && (
        <div className={styles.branchBox}>
          <div className={styles.branchRow}>
            <label
              className={styles.branchLabel}
              htmlFor="git-mode-branch-input"
            >
              {t('gitMode.branchLabel')}
            </label>
            <span className={styles.branchInputWrap}>
              <input
                className={`${styles.branchInput} ${branchName && !branchValid ? styles.branchInputInvalid : ''} ${branchName && branchValid ? styles.branchInputValid : ''}`}
                value={branchName}
                onChange={(e) => setBranchName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && branchName && branchValid)
                    handleConfirmBranch();
                }}
                placeholder={t('gitMode.branchPlaceholder')}
                // The sheet surface is chosen by width, but suppressing the
                // keyboard is a pointer concern: a narrow fine-pointer window
                // still needs this field focused.
                autoFocus={!isCoarsePointerDevice()}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                autoComplete="off"
                enterKeyHint="done"
                id="git-mode-branch-input"
                data-testid="git-mode-branch-input"
              />
              {branchName && (
                <span
                  className={styles.branchStatus}
                  aria-hidden="true"
                  style={{
                    color: branchValid
                      ? 'var(--git-mode-valid)'
                      : 'var(--git-mode-invalid)',
                  }}
                >
                  {branchValid ? '✓' : '✗'}
                </span>
              )}
            </span>
          </div>
          <div
            className={`${styles.branchHint} ${branchName && !branchValid ? styles.branchHintError : ''}`}
          >
            {branchName && !branchValid
              ? t('gitMode.branchInvalidName')
              : t('gitMode.branchHint')}
          </div>
          {branchName && branchValid && (
            <div className={styles.branchHint}>
              {t('gitMode.branchConflictWarning')}
            </div>
          )}
        </div>
      )}

      <button
        type="button"
        role="radio"
        aria-checked={selectedMode === 'worktree'}
        className={`${styles.option} ${selectedMode === 'worktree' ? styles.optionSelected : ''}`}
        onClick={handleSelectWorktree}
      >
        <span className={`${styles.optionIcon} ${styles.iconWorktree}`}>
          <GitForkIcon size={15} strokeWidth={1.5} />
        </span>
        <span className={styles.optionText}>
          <span className={styles.optionName}>{t('gitMode.worktree')}</span>
          <span className={styles.optionDesc}>{t('gitMode.worktreeDesc')}</span>
        </span>
        {selectedMode === 'worktree' && (
          <span className={styles.checkWorktree} aria-hidden="true">
            ✓
          </span>
        )}
      </button>

      {selectedMode === 'worktree' && (
        <div
          className={styles.branchBox}
          data-testid="git-mode-worktree-options"
        >
          <div className={styles.worktreeRows}>
            <div className={styles.branchRow}>
              <label
                className={styles.branchLabel}
                htmlFor="git-mode-worktree-base-ref-input"
              >
                {t('gitMode.worktreeBaseRefLabel')}
              </label>
              <span className={styles.branchInputWrap}>
                <input
                  className={styles.branchInput}
                  value={worktreeBaseRef}
                  onChange={(e) => setWorktreeBaseRef(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && worktreeBranchValid)
                      handleConfirmWorktree();
                  }}
                  placeholder={t('gitMode.worktreeBaseRefPlaceholder')}
                  autoFocus={!isCoarsePointerDevice()}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  autoComplete="off"
                  enterKeyHint="done"
                  id="git-mode-worktree-base-ref-input"
                  data-testid="git-mode-worktree-base-ref-input"
                />
              </span>
            </div>
            <div className={styles.branchRow}>
              <label
                className={styles.branchLabel}
                htmlFor="git-mode-worktree-branch-input"
              >
                {t('gitMode.branchLabel')}
              </label>
              <span className={styles.branchInputWrap}>
                <input
                  className={`${styles.branchInput} ${worktreeBranchValue && !worktreeBranchValid ? styles.branchInputInvalid : ''} ${worktreeBranchValue && worktreeBranchValid ? styles.branchInputValid : ''}`}
                  value={worktreeBranch}
                  onChange={(e) => setWorktreeBranch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && worktreeBranchValid)
                      handleConfirmWorktree();
                  }}
                  placeholder={t('gitMode.branchPlaceholder')}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  autoComplete="off"
                  enterKeyHint="done"
                  id="git-mode-worktree-branch-input"
                  data-testid="git-mode-worktree-branch-input"
                />
                {worktreeBranchValue && (
                  <span
                    className={styles.branchStatus}
                    aria-hidden="true"
                    style={{
                      color: worktreeBranchValid
                        ? 'var(--git-mode-valid)'
                        : 'var(--git-mode-invalid)',
                    }}
                  >
                    {worktreeBranchValid ? '✓' : '✗'}
                  </span>
                )}
              </span>
            </div>
          </div>
          <div
            className={`${styles.branchHint} ${worktreeBranchValue && !worktreeBranchValid ? styles.branchHintError : ''}`}
          >
            {worktreeBranchValue && !worktreeBranchValid
              ? t('gitMode.branchInvalidName')
              : t('gitMode.worktreeHint')}
          </div>
        </div>
      )}

      <div className={styles.footer}>
        <span className={styles.cmd}>
          {selectedMode === 'branch'
            ? `$ git checkout -b ${branchName || '…'} ← ${branch}`
            : selectedMode === 'worktree'
              ? worktreeCommand
              : `$ git checkout ${branch}`}
        </span>
        {selectedMode === 'branch' && (
          <button
            type="button"
            className={styles.confirmBranch}
            disabled={!branchName || !branchValid}
            onClick={handleConfirmBranch}
            data-testid="git-mode-confirm-branch"
          >
            {t('gitMode.confirmBranch')}
          </button>
        )}
        {selectedMode === 'worktree' && (
          <button
            type="button"
            className={`${styles.confirmBranch} ${styles.confirmWorktree}`}
            disabled={Boolean(worktreeBranchValue) && !worktreeBranchValid}
            onClick={handleConfirmWorktree}
            data-testid="git-mode-confirm-worktree"
          >
            {t('gitMode.confirmWorktree')}
          </button>
        )}
      </div>
    </>
  );

  return (
    <span
      className={styles.wrap}
      data-web-shell-git-branch-wrap
      data-web-shell-git-branch-builtin
    >
      {mobileSheet ? (
        <Drawer
          modal={false}
          open={open}
          onOpenChange={handleOpenChange}
          shouldScaleBackground={false}
        >
          <TooltipProvider delayDuration={300}>
            <Tooltip
              open={!open && tooltipOpen}
              onOpenChange={(next) => {
                if (next && (open || suppressTooltipRef.current)) return;
                setTooltipOpen(next);
              }}
            >
              <TooltipTrigger asChild>
                <DrawerTrigger ref={triggerRef} asChild>
                  {chipTrigger}
                </DrawerTrigger>
              </TooltipTrigger>
              <TooltipContent
                side="top"
                className="pointer-events-none [overflow-wrap:anywhere]"
              >
                {isBranch ? intent.name : branch}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
          <DrawerContent
            aria-describedby={undefined}
            data-web-shell-git-mode-sheet
            // Override vaul's runtime-injected unlayered `[data-vaul-drawer]{touch-action:none}`
            // so native vertical touch scrolling works inside the sheet on iOS/Android.
            style={{ touchAction: 'pan-y' }}
            className="max-h-[min(85dvh,calc(100dvh-var(--web-shell-visual-viewport-inset-bottom,0px)-16px))]! pb-[max(1rem,env(safe-area-inset-bottom))] shadow-lg"
            onClick={(e) => e.stopPropagation()}
            onOpenAutoFocus={(e) => e.preventDefault()}
            onPointerDownOutside={(event) => {
              const target =
                (event.detail?.originalEvent?.composedPath?.()[0] ??
                  event.target) as EventTarget | null;
              const targetElement =
                target instanceof Element
                  ? target
                  : target instanceof Node
                    ? target.parentElement
                    : null;
              if (
                target instanceof Node &&
                triggerRef.current?.contains(target)
              ) {
                // Radix's own trigger check compares event.target, which is
                // retargeted to the shadow host inside a Shadow DOM portal.
                // Prevent outside dismissal here so clicking the trigger itself
                // cleanly toggles closed instead of closing on pointerdown and
                // immediately reopening on click.
                switchingToSiblingRef.current = false;
                event.preventDefault();
                return;
              }
              pointerDismissedRef.current = true;
              if (
                openProp !== undefined &&
                targetElement?.closest(
                  '[data-web-shell-context-picker-trigger]:not(:disabled)',
                )
              ) {
                // Keep the current sheet open through pointerup so the
                // sibling trigger's click switches activeContextMenu
                // atomically without collapsing the below-composer row mid-tap.
                switchingToSiblingRef.current = true;
                event.preventDefault();
              } else {
                switchingToSiblingRef.current = false;
              }
            }}
            onFocusOutside={(event) => {
              const target =
                (event.detail?.originalEvent?.composedPath?.()[0] ??
                  event.target) as EventTarget | null;
              if (
                target instanceof Node &&
                triggerRef.current?.contains(target)
              ) {
                switchingToSiblingRef.current = false;
                event.preventDefault();
                return;
              }
              if (!switchingToSiblingRef.current) return;
              switchingToSiblingRef.current = false;
              const targetElement =
                target instanceof Element
                  ? target
                  : target instanceof Node
                    ? target.parentElement
                    : null;
              if (
                targetElement?.closest(
                  '[data-web-shell-context-picker-trigger]:not(:disabled)',
                )
              ) {
                event.preventDefault();
              }
            }}
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              const skipFocusReturn = pointerDismissedRef.current;
              pointerDismissedRef.current = false;
              if (skipFocusReturn) return;
              // If focus already moved to a sibling sheet or newly opened
              // dialog (e.g. direct keyboard/click switch), do not yank it
              // back to this trigger and dismiss the sibling on focusin.
              const active = getShadowAwareActiveElement(triggerRef.current);
              const root = triggerRef.current?.getRootNode();
              if (
                active &&
                active !== (root instanceof Document ? root.body : null) &&
                active !== triggerRef.current
              ) {
                return;
              }
              if (
                triggerRef.current?.isConnected &&
                !triggerRef.current.disabled
              )
                triggerRef.current.focus();
            }}
          >
            <DrawerTitle className="sr-only">{t('gitMode.title')}</DrawerTitle>
            <div
              ref={sheetBodyRef}
              tabIndex={-1}
              className={styles.sheetBody}
              data-vaul-no-drag
            >
              {optionsBody}
            </div>
            <div className={styles.sheetFooter}>
              <Button
                className="w-full"
                data-web-shell-git-mode-sheet-done
                onClick={() => handleOpenChange(false)}
              >
                {t('common.done')}
              </Button>
            </div>
          </DrawerContent>
        </Drawer>
      ) : (
        <Popover open={open} onOpenChange={handleOpenChange}>
          <TooltipProvider delayDuration={300}>
            <Tooltip
              open={!open && tooltipOpen}
              onOpenChange={(next) => {
                if (next && (open || suppressTooltipRef.current)) return;
                setTooltipOpen(next);
              }}
            >
              <TooltipTrigger asChild>
                <PopoverTrigger ref={triggerRef} asChild>
                  {chipTrigger}
                </PopoverTrigger>
              </TooltipTrigger>
              <TooltipContent
                side="top"
                className="pointer-events-none [overflow-wrap:anywhere]"
              >
                {isBranch ? intent.name : branch}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
          <PopoverContent
            ref={contentRef}
            side="top"
            align="end"
            sideOffset={8}
            className={styles.popover}
            // The content is portaled out of the composer, but React synthetic
            // clicks still bubble through the React tree to the composer
            // surface's onClick, which calls core.focus() and steals focus out of
            // the popover — Radix then dismisses it via focus-outside. Stop the
            // bubble so option clicks keep focus inside (mirrors the composer
            // ToolbarPopover pattern in ChatEditor).
            onClick={(e) => e.stopPropagation()}
            onOpenAutoFocus={(e) => e.preventDefault()}
            onInteractOutside={(e) => {
              // The portal container fools Radix's dismissable-layer into
              // thinking clicks inside the popover are "outside". Only
              // prevent dismissal when the target is genuinely inside.
              if (contentRef.current?.contains(e.target as Node)) {
                e.preventDefault();
              }
            }}
          >
            {optionsBody}
          </PopoverContent>
        </Popover>
      )}
      {(isBranch || isWorktree) && (
        <button
          type="button"
          className={styles.clearBtn}
          onClick={handleClear}
          aria-label={t('gitMode.resetToCurrent')}
          title={t('gitMode.resetToCurrent')}
          data-testid="git-mode-clear"
          {...touchDownGuard}
        >
          ✕
        </button>
      )}
    </span>
  );
}
