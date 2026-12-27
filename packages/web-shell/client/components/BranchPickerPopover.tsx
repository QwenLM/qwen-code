/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import type {
  DaemonGitBranchesResult,
  DaemonGitBranchInfo,
  DaemonGitRemoteInfo,
  DaemonWorkspaceGitStatus,
} from '@qwen-code/sdk/daemon';
import {
  ArrowDownToLineIcon,
  ArrowLeftIcon,
  ArrowUpFromLineIcon,
  CheckIcon,
  ChevronRightIcon,
  GitBranchIcon,
  GitCommitIcon,
  GitPullRequestIcon,
  FolderGit2Icon,
  GlobeIcon,
  HistoryIcon,
  Loader2Icon,
  PlusIcon,
  SearchIcon,
  StarIcon,
  TagIcon,
  Trash2Icon,
  FileDiffIcon,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { useIsLargeScreen } from '../hooks/useIsLargeScreen';
import { usePreserveImeEscape } from '../hooks/usePreserveImeEscape';
import {
  isCoarsePointerDevice,
  MODEL_SHEET_QUERY,
} from '../hooks/useIsTouchComposer';
import { Button } from './ui/button';
import { Drawer, DrawerContent, DrawerTitle, DrawerTrigger } from './ui/drawer';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import { validateBranchName } from './GitModePopover';
import { deriveStatus, hasComputedTreeSummary } from './GitBranchIndicator';
import { getShadowAwareActiveElement } from '../utils/dom';
import { CONFUSABLE_PROTOTYPES } from '../utils/unicodeConfusables';
import { remoteNameSkeleton } from '../utils/remote-name-skeleton';
import styles from './BranchPickerPopover.module.css';

// Stay above WorkspaceDetailsTooltip's popover (z = --web-shell-popover-z-index)
// while open, then drop behind modal dialogs during the closing animation so
// Commit / Worktrees / Diff dialogs handed off from the sheet are interactive.
const BRANCH_PICKER_SHEET_Z_CLASS =
  'z-[calc(var(--web-shell-popover-z-index,1000)+2)] data-[state=closed]:z-[calc(var(--web-shell-dialog-backdrop-z-index,50)-1)]';

// The daemon's stash/force pull flows chain git commands, each with its own
// 30s budget. The stash flow's worst case is 16 of them (guards, fetch,
// upstream check, listings, push, pull, abort, apply, list, drop, and the
// drop-shift compensation's log + store) = 480s; size the client fetch
// timeout above that so the request is not aborted while the daemon is
// still restoring the repository.
const GIT_PULL_FETCH_TIMEOUT_MS = 600_000;

// The checkout stash/force flows chain git commands with the same 30s
// per-command budget (guards, stash push, listings, HEAD identity probes,
// checkout, and the failure path's apply/drop) — the stash failure path
// reaches ~18 of them (540s), sized to the same 600s UX ceiling as pull
// so a slow repository surfaces as a client timeout rather than a hang.
const GIT_CHECKOUT_FETCH_TIMEOUT_MS = 600_000;

// A remote mutation chains git's add/rm plus the verification and
// upstream-cleanup spawns (each with its own 30s budget). The chain
// length grows with pointed branches and linked worktrees, so this is a
// UX CEILING mirroring the pull flow, not a strict bound on the chain:
// realistic chains (a handful of spawns) sit far below it, and a
// pathological one surfaces as a client timeout rather than a hang.
export const GIT_REMOTE_MUTATION_FETCH_TIMEOUT_MS = 600_000;

function daemonErrorBody(err: unknown): Record<string, unknown> | undefined {
  if (!(err instanceof DaemonHttpError)) return undefined;
  const body = err.body;
  return typeof body === 'object' && body !== null
    ? (body as Record<string, unknown>)
    : undefined;
}

function pullRefusalCode(err: unknown): string | undefined {
  if (!(err instanceof DaemonHttpError) || err.status !== 409) return undefined;
  const code = daemonErrorBody(err)?.['error'];
  return typeof code === 'string' ? code : undefined;
}

function isDirtyWorkingTreeError(err: unknown): boolean {
  return pullRefusalCode(err) === 'dirty_working_tree';
}

// The daemon refuses to discard from a workspace below the repository root,
// but the tree is still dirty and stashing is still viable: keep the panel
// up (with the daemon's explanation) instead of hiding the remaining option.
function isForceUnsupportedError(err: unknown): boolean {
  return pullRefusalCode(err) === 'force_unsupported';
}

// The daemon's `message` is the carrier of what went wrong — git's own
// notice, or the core's explanation of a refusal — while the SDK's error
// message only names the route and code. Prefer the former when present.
function pullErrorMessage(err: unknown): string {
  const message = daemonErrorBody(err)?.['message'];
  if (typeof message === 'string' && message.trim() !== '') return message;
  return err instanceof Error ? err.message : String(err);
}

// Display-side counterpart of the core write-gate's invisible-character
// policy, derived from Unicode properties (the set grows with Unicode, so a
// hand list always has an unlisted corner). \p{Cc} covers C0/C1 controls,
// \p{Cf} the format characters, plus the line/paragraph separators.
// Strip for RENDERING only; mutation requests must carry the raw name (git
// knows the remote by its exact configured name), and filteredRemotes must
// match these same stripped values so search finds what the row displays.
const DISPLAY_INVISIBLE_CHARS =
  /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;

function sanitizeRemoteDisplay(value: string): string {
  return value.replace(DISPLAY_INVISIBLE_CHARS, '');
}

// U+FFFC OBJECT REPLACEMENT CHARACTER and U+FFFD REPLACEMENT CHARACTER:
// VISIBLE Common-script placeholder glyphs, so neither the invisible
// class above (So, not Cc/Cf/ignorable) nor the script-mixing arm
// (Common mixes with nothing) fires on them — yet a name carrying one
// renders as a stand-in for whatever glyph a sibling name carries for
// real. The marking predicate treats them as unusual on their own.
// Escaped via RegExp because the raw chars are invisible in source.
const PLACEHOLDER_CHAR = new RegExp('[\\uFFFC\\uFFFD]');

// Git's error text in the single-line footer: the invisible class strips
// — but a stripped \n FUSES two of git's sentences (a lock line runs
// straight into the write failure). Collapse whitespace to one space
// FIRST so the sentence boundary survives, then strip.
function sanitizeStatusText(value: string): string {
  return sanitizeRemoteDisplay(value.replace(/\s+/g, ' ')).trim();
}

// The popover content may live in a shadow-portal root (Web Shell portal
// mode): document.activeElement retargets to the host and
// document.body.querySelector cannot cross the boundary, so every focus
// capture and lookup resolves from the content element's own root.
function rootScope(element: Element | null): Document | ShadowRoot {
  const root = element?.getRootNode();
  return root instanceof ShadowRoot ? root : document;
}

// Tooltip/aria escapes for remote names AND URLs: whitespace joins the
// stripped invisible class, because CSS collapses edge and repeated
// whitespace out of the inked text — `origin` and `origin ` render one
// row — so the tooltip (and the name's aria-label) spells those
// characters out too. With `nonAscii`, EVERY non-printable-ASCII
// character is spelled out — for rows marked on canonical-equivalence
// or script-mixing grounds, where the ambiguity IS an ink-identical
// glyph (a Cyrillic `о` reads as `o`).
function escapeNameChars(value: string, nonAscii = false): string {
  return value.replace(
    nonAscii
      ? /[^\x21-\x7E]/gu
      : /[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu,
    (ch) => `\\u{${ch.codePointAt(0)?.toString(16)}}`,
  );
}

// The escape for skeleton-collision rows: the ambiguity the fold caught
// can live in PRINTABLE ASCII (the table folds 1→l, m→rn), which the
// non-ASCII arm would leave unspelled — so every code point the fold
// rewrites is escaped alongside the non-ASCII class, and the tooltip
// always differs from the inked text (never the stutter a no-op tail
// would give a screen reader).
function escapeSkeletonNameChars(value: string): string {
  let out = '';
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    out +=
      cp < 0x21 || cp > 0x7e || CONFUSABLE_PROTOTYPES.has(ch)
        ? `\\u{${cp.toString(16)}}`
        : ch;
  }
  return out;
}

export interface BranchPickerPreservedState {
  scopeKey: string;
  search: string;
  newBranchMode: boolean;
  newBranchName: string;
  checkoutRefMode: boolean;
  checkoutRefValue: string;
  createBranchMode: boolean;
  createBranchValue: string;
  view: 'branches' | 'remotes';
  remoteName: string;
  remoteUrl: string;
}

interface BranchPickerPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceCwd: string;
  gitCwd?: string;
  gitSessionId?: string;
  side?: 'top' | 'right' | 'bottom' | 'left';
  onBranchChanged?: () => void;
  preservedStateRef?: React.MutableRefObject<BranchPickerPreservedState | null>;
  /**
   * Working-tree summary from the trigger chip. Seeds the hints beside the
   * Update / Commit / Push actions (dirty counts, in-progress operation) until
   * the popover's own on-open fetch lands; whichever of the two carries the
   * newer `computedAt` wins.
   */
  status?: DaemonWorkspaceGitStatus;
  /**
   * Receives the status the popover fetches for itself on open, so a caller
   * that renders a chip from the same object can update it in step.
   */
  onStatusRefreshed?: (status: DaemonWorkspaceGitStatus) => void;
  onOpenDiff?: () => void;
  onOpenCommit?: () => void;
  /** Opens the worktree manager. */
  onOpenWorktrees?: () => void;
  /** Opens the commit history graph. */
  onOpenLog?: () => void;
  /** Opens the workspace pull requests dialog. */
  onOpenPrs?: () => void;
  /**
   * "Create branch here": turn the session's detached managed worktree
   * into a named branch. Offered only for detached worktree sessions.
   */
  onCreateWorktreeBranch?: (name: string) => Promise<void>;
  /**
   * "Hand off": move the session between its managed worktree and the
   * local checkout. Direction follows gitCwd (worktree path => 'local').
   */
  onHandoff?: (to: 'local' | 'worktree') => Promise<void>;
  children: React.ReactNode;
}

type SectionKey = 'recent' | 'local' | 'remote' | 'tags';

type HintTone = 'muted' | 'info' | 'warning';

interface ActionHint {
  text: string;
  tone: HintTone;
}

interface ActionHints {
  pull?: ActionHint;
  pullDisabled: boolean;
  commit?: ActionHint;
  push?: ActionHint;
  pushDisabled: boolean;
}

type TranslateFn = ReturnType<typeof useI18n>['t'];

/**
 * Derive the per-action hints shown beside Update / Commit / Push so the user
 * can judge before clicking.
 *
 * Disabling is reserved for what is provable from the local repository
 * alone: `git pull` during a merge/rebase/cherry-pick, with unmerged
 * entries, on a detached HEAD, or without a usable upstream; `git push` only
 * on a detached HEAD. Whether a remote will accept a push is *not* locally
 * decidable — the destination depends on config git itself sometimes
 * declines to resolve (`push.default=simple` in triangular shapes),
 * `remote.<name>.push` refspecs and forcing refspecs change the answer, and
 * every count is a snapshot of the last fetch — so a push the counts call
 * doomed is warned about on an enabled row, and the click surfaces git's own
 * authoritative message. Soft states (up to date, nothing to push, clean
 * tree) only dim the row since the action is still harmless.
 *
 * The branch listing (fetched on open) provides ahead/behind/upstream; the
 * status provides the tree counters and the in-progress operation. When the
 * listing has no head entry the status fills in. Exported for tests.
 */
export function deriveActionHints(
  t: TranslateFn,
  data: DaemonGitBranchesResult | null,
  status: DaemonWorkspaceGitStatus | undefined,
): ActionHints {
  const head = data?.local.find((b) => b.isHead);
  const s = deriveStatus(status);
  const detached = data?.detached ?? s.detached;
  const ahead = head?.ahead ?? s.ahead;
  const behind = head?.behind ?? s.behind;
  const upstream = head?.upstream;
  const upstreamGone = head?.upstreamGone === true;
  const hasUpstream: boolean | undefined = head
    ? Boolean(head.upstream) && !upstreamGone
    : status?.hasUpstream;
  // Entry-granularity counters (a partially staged file counts twice, an
  // untracked directory once), so the copy says "changes", not "files".
  const changed = s.staged + s.unstaged + s.untracked + s.conflicted;

  const blocker: ActionHint | undefined = s.operation
    ? { text: t(`git.operation.${s.operation}`), tone: 'warning' }
    : s.conflicted > 0
      ? { text: t('git.conflicted', { count: s.conflicted }), tone: 'warning' }
      : detached
        ? { text: t('git.detached'), tone: 'warning' }
        : undefined;

  let pull: ActionHint | undefined;
  let pullDisabled = false;
  if (blocker) {
    pull = blocker;
    pullDisabled = true;
  } else if (hasUpstream === false) {
    pull = {
      text: t(
        upstreamGone
          ? 'branchPicker.hint.upstreamGone'
          : 'branchPicker.hint.noUpstream',
      ),
      tone: 'muted',
    };
    pullDisabled = true;
  } else if (behind > 0) {
    pull =
      changed > 0
        ? {
            text: t('branchPicker.hint.behindDirty', { count: behind }),
            tone: 'warning',
          }
        : {
            text: upstream ? `↓${behind} · ${upstream}` : `↓${behind}`,
            tone: 'info',
          };
  } else if (hasUpstream) {
    pull = { text: t('branchPicker.hint.upToDate'), tone: 'muted' };
  }

  let push: ActionHint | undefined;
  // The push row's *information* comes from the push destination — git's own
  // `%(push)` answer, which may differ from the tracking upstream in
  // triangular workflows:
  //  - `pushTarget` resolved: its counts rule; `pushGone` means the
  //    destination's ref is missing, so a push would create it.
  //  - A live upstream but no `pushTarget`: git declined to name a
  //    destination (`push.default` the branch name does not satisfy, a
  //    `remote.<name>.push` refspec, `nothing`) and refuses some of those
  //    pushes outright, so the upstream counts are no stand-in — say nothing
  //    rather than dress a pull-side number as a push-side one.
  //  - No upstream: the push publishes the branch and sets one.
  // With no listing at all the status counters are all there is.
  const pushKnown = head?.pushTarget !== undefined && head.pushGone !== true;
  const pushSideUnknown =
    head !== undefined && head.pushTarget === undefined && hasUpstream === true;
  const pushAhead = pushKnown ? (head.pushAhead ?? 0) : ahead;
  const pushBehind = pushKnown ? (head.pushBehind ?? 0) : behind;
  // Only a detached HEAD disables: it is the one push failure provable from
  // local state alone (the daemon's `--set-upstream` path refuses it).
  // Everything the counts suggest — behind, diverged — is a last-fetch
  // snapshot about a remote whose acceptance also depends on refspecs and
  // reconciliation config, so those states warn on an enabled row and let
  // git give the authoritative answer on click.
  const pushDisabled = detached;
  if (blocker) {
    push = blocker;
  } else if (head?.pushGone === true) {
    // The destination is known and its ref is missing: a push publishes the
    // branch. Named ahead of the count branches so this never reads as
    // "Nothing to push".
    push = {
      text: t('branchPicker.hint.createsPushBranch', {
        target: head.pushTarget ?? '',
      }),
      tone: 'info',
    };
  } else if (pushSideUnknown) {
    // Git declined to name the destination; any number here would be a
    // pull-side count wearing a push-side label.
    push = undefined;
  } else if (hasUpstream === false && !pushKnown) {
    push = { text: t('branchPicker.hint.setsUpstream'), tone: 'info' };
  } else if (pushAhead > 0 && pushBehind > 0) {
    push = {
      text: t('branchPicker.hint.aheadBehind', {
        ahead: pushAhead,
        behind: pushBehind,
      }),
      tone: 'warning',
    };
  } else if (pushBehind > 0) {
    // Nothing to push and the destination is ahead: a push would be
    // rejected as it stands, so this is a warning rather than a dim row.
    push = { text: `↓${pushBehind}`, tone: 'warning' };
  } else if (pushAhead > 0) {
    push = { text: `↑${pushAhead}`, tone: 'info' };
  } else if (hasUpstream || pushKnown) {
    push = { text: t('branchPicker.hint.nothingToPush'), tone: 'muted' };
  }

  let commit: ActionHint | undefined;
  if (hasComputedTreeSummary(status)) {
    commit =
      changed > 0
        ? {
            text:
              s.untracked > 0
                ? t('branchPicker.hint.changesUntracked', {
                    count: changed,
                    untracked: s.untracked,
                  })
                : t('branchPicker.hint.changes', { count: changed }),
            tone: 'info',
          }
        : { text: t('branchPicker.hint.noChanges'), tone: 'muted' };
  }

  return { pull, pullDisabled, commit, push, pushDisabled };
}

/** Of two statuses, the one the daemon computed later (a missing stamp loses). */
function newerStatus(
  a: DaemonWorkspaceGitStatus | undefined,
  b: DaemonWorkspaceGitStatus | undefined,
): DaemonWorkspaceGitStatus | undefined {
  if (!a) return b;
  if (!b) return a;
  return (b.computedAt ?? -1) >= (a.computedAt ?? -1) ? b : a;
}

/**
 * True when a status disagrees with the branch listing on a field the hints
 * take from the listing — the signal that the listing is stale and should be
 * re-fetched. Exported for tests.
 */
export function listingContradictsStatus(
  data: DaemonGitBranchesResult,
  status: DaemonWorkspaceGitStatus,
): boolean {
  if (status.detached !== undefined && status.detached !== data.detached) {
    return true;
  }
  const head = data.local.find((b) => b.isHead);
  if (!head) return false;
  // The status cannot express a gone upstream (it reports the configured
  // tracking as present), so the listing's `upstreamGone` is not a
  // disagreement — only a genuinely set/unset upstream is.
  const upstreamComparable = !head.upstreamGone;
  return (
    (upstreamComparable &&
      status.hasUpstream !== undefined &&
      status.hasUpstream !== Boolean(head.upstream)) ||
    (status.ahead !== undefined && status.ahead !== head.ahead) ||
    (status.behind !== undefined && status.behind !== head.behind)
  );
}

export function BranchPickerPopover({
  open,
  onOpenChange,
  workspaceCwd,
  gitCwd,
  gitSessionId,
  side = 'bottom',
  onBranchChanged,
  status,
  onStatusRefreshed,
  onOpenDiff,
  onOpenCommit,
  onOpenWorktrees,
  onOpenLog,
  onOpenPrs,
  onCreateWorktreeBranch,
  onHandoff,
  preservedStateRef,
  children,
}: BranchPickerPopoverProps) {
  const { t } = useI18n();
  const { client } = useWorkspace();
  const ws = useMemo(
    () => client.workspaceByCwd(workspaceCwd),
    [client, workspaceCwd],
  );
  const scopeKey = `${workspaceCwd}\0${gitCwd ?? ''}\0${gitSessionId ?? ''}`;
  const restoredOnMount =
    open && preservedStateRef?.current?.scopeKey === scopeKey
      ? preservedStateRef.current
      : null;
  const prevOpenScopeRef = useRef<string | null>(
    restoredOnMount !== null ? scopeKey : null,
  );
  const [data, setData] = useState<DaemonGitBranchesResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [statusType, setStatusType] = useState<
    'info' | 'error' | 'success' | 'warning'
  >('info');
  const [search, setSearch] = useState(restoredOnMount?.search ?? '');
  const [newBranchMode, setNewBranchMode] = useState(
    restoredOnMount?.newBranchMode ?? false,
  );
  const [newBranchName, setNewBranchName] = useState(
    restoredOnMount?.newBranchName ?? '',
  );
  const [checkoutRefMode, setCheckoutRefMode] = useState(
    restoredOnMount?.checkoutRefMode ?? false,
  );
  const [checkoutRefValue, setCheckoutRefValue] = useState(
    restoredOnMount?.checkoutRefValue ?? '',
  );
  const [createBranchMode, setCreateBranchMode] = useState(
    restoredOnMount?.createBranchMode ?? false,
  );
  const [createBranchValue, setCreateBranchValue] = useState(
    restoredOnMount?.createBranchValue ?? '',
  );
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [pullBlocked, setPullBlocked] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  // Daemon explanation shown in the panel instead of the fixed blocked line
  // when the refusal carried one worth reading — a discard the daemon
  // refused (force_unsupported). While set, the Discard action is hidden:
  // the daemon has declared it impossible for this workspace, so offering
  // it again could only loop the same refusal.
  const [pullBlockedDetail, setPullBlockedDetail] = useState<string | null>(
    null,
  );
  // Which action the resolution panel belongs to: null is the pull panel;
  // a ref is the checkout that was refused, and the panel's buttons retry
  // that checkout with the chosen resolution.
  const [blockedCheckoutRef, setBlockedCheckoutRef] = useState<string | null>(
    null,
  );
  // Whether the footer currently shows a stash-restore warning: the only
  // signal that the user's changes sit in a stash entry, so it must survive
  // the reopen reset below even when the pull settled while closed.
  const stickyWarningRef = useRef(false);
  // The standing sticky warning while the remotes view is up: a remotes
  // mutation's own footer (add/remove status) would otherwise overwrite
  // the only in-product record of the stash entry AND disarm its flag.
  const remotesStickySnapshotRef = useRef<string | null>(null);
  const [collapsed, setCollapsed] = useState<Record<SectionKey, boolean>>({
    recent: false,
    local: false,
    remote: true,
    tags: true,
  });
  const [view, setView] = useState<'branches' | 'remotes'>(
    restoredOnMount?.view ?? 'branches',
  );
  const [remotes, setRemotes] = useState<DaemonGitRemoteInfo[] | null>(null);
  const [remotesLoading, setRemotesLoading] = useState(false);
  const [remotesError, setRemotesError] = useState<string | null>(null);
  const [remoteName, setRemoteName] = useState(
    restoredOnMount?.remoteName ?? '',
  );
  const [remoteUrl, setRemoteUrl] = useState(restoredOnMount?.remoteUrl ?? '');
  // The two-click remove confirm: holds the armed remote's name, or null.
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  // The row whose removal is in flight: busyAction only says a removal is
  // running, not which row, and the row needs that to show its spinner.
  const [removingName, setRemovingName] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const sheetBodyRef = useRef<HTMLDivElement>(null);
  const mobileSheet = useIsLargeScreen(MODEL_SHEET_QUERY);
  const touchDevice = isCoarsePointerDevice();

  // The sheet cancels Radix's mount autofocus and a coarse pointer skips the
  // search-input focus, so without this the modal would open with focus still
  // on the composer behind it. Focus a non-editable container only when focus
  // has not already landed inside the sheet (e.g. a narrow fine-pointer window
  // where search autoFocus ran on mount).
  useEffect(() => {
    if (!mobileSheet || !open) return;
    queueMicrotask(() => {
      const body = sheetBodyRef.current;
      if (!body) return;
      const active = getShadowAwareActiveElement(body);
      if (!active || !body.contains(active)) body.focus();
    });
  }, [mobileSheet, open]);
  // Focus target when leaving the remotes view, so the view switch does not
  // drop keyboard focus to document.body.
  const manageRemotesRef = useRef<HTMLButtonElement>(null);
  // Set by closeRemotes and consumed once the branches view commits (the
  // target row is unmounted while the remotes view is up).
  const pendingManageFocusRef = useRef(false);
  // The add-form input that held focus when a mutation started: disabling
  // the inputs blurs them in real browsers, so focus is restored once the
  // mutation settles (see the busyAction effect below).
  const addFocusRestoreRef = useRef<string | null>(null);
  // The row whose removal is in flight: disabling every remove button
  // blurs the armed one, and success unmounts its row, so focus is
  // restored once the mutation settles (back button if the row is gone).
  const removeFocusRestoreRef = useRef<string | null>(null);
  // The in-content element (by testid) that held focus when the mutation
  // started: the settle effect skips its restore when the user re-lent
  // focus to a DIFFERENT in-content element mid-flight (the search box
  // stays enabled during a mutation), so a settle never yanks focus out
  // of a control the user moved to on purpose.
  const mutationStartFocusRef = useRef<string | null>(null);
  const requestIdRef = useRef(0);
  // Separate from requestIdRef: handleRemoteRemove calls fetchBranches,
  // which would otherwise invalidate the remotes request it is paired with.
  const remotesRequestIdRef = useRef(0);
  // Wall-clock time the current listing was received; lets a status the
  // daemon computed later trigger a listing re-fetch (see the effect below).
  const [listingFetchedAt, setListingFetchedAt] = useState<number>();
  // The popover's own on-open status fetch, so every entry point (sidebar
  // chip, composer chip, environment panel) sees fresh counters instead of
  // whatever its caller last polled.
  const [liveStatus, setLiveStatus] = useState<DaemonWorkspaceGitStatus>();
  const statusRequestIdRef = useRef(0);
  const reconciledAtRef = useRef<number | undefined>(undefined);
  // Held in a ref so an inline callback from the parent doesn't re-arm the
  // open effect on every render (callback → setState → render → refetch…).
  const onStatusRefreshedRef = useRef(onStatusRefreshed);
  onStatusRefreshedRef.current = onStatusRefreshed;
  // The busy state mirrored into a ref: the open effect reads it without
  // re-running the open reset on every mutation state flip.
  const busyActionRef = useRef(busyAction);
  busyActionRef.current = busyAction;

  // `silent` is the post-action refresh: the listing on screen is stale but
  // usable, so the refresh must neither raise the placeholder the render gate
  // swaps those rows for nor replace them with its own error.
  const fetchBranches = useCallback(
    async (silent = false) => {
      const requestId = ++requestIdRef.current;
      if (!silent) setLoading(true);
      setError(null);
      try {
        const result =
          gitSessionId === undefined
            ? await ws.workspaceGitBranches(gitCwd)
            : await ws.workspaceGitBranches(gitCwd, gitSessionId);
        if (requestId !== requestIdRef.current) return;
        setData(result);
        setListingFetchedAt(Date.now());
      } catch (err) {
        if (requestId !== requestIdRef.current || silent) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (requestId === requestIdRef.current) {
          setLoading(false);
        }
      }
    },
    [ws, gitCwd, gitSessionId],
  );

  const fetchStatus = useCallback(async () => {
    const requestId = ++statusRequestIdRef.current;
    try {
      // Mirrors the app-level poll: a worktree `?cwd=` read always computes
      // directly, so `wait` only matters for the workspace root.
      const fresh = await ws.workspaceGit(
        gitCwd ? { cwd: gitCwd, sessionId: gitSessionId } : { wait: true },
      );
      if (requestId !== statusRequestIdRef.current) return;
      setLiveStatus(fresh);
      onStatusRefreshedRef.current?.(fresh);
    } catch {
      // Keep whatever the caller passed; the hints degrade to the listing.
    }
  }, [ws, gitCwd, gitSessionId]);

  // Re-read the listing and the status together so the hints never mix a
  // fresh listing with a pre-action tree snapshot.
  const refreshAfterAction = useCallback(async () => {
    await fetchBranches(true);
    void fetchStatus();
  }, [fetchBranches, fetchStatus]);

  // A status or remotes list fetched for a previous workspace must not
  // seed the next one; focus the user lent to that workspace's controls
  // must not be restored onto the next workspace's panel either.
  useEffect(() => {
    setLiveStatus(undefined);
    statusRequestIdRef.current++;
    remotesRequestIdRef.current++;
    addFocusRestoreRef.current = null;
    removeFocusRestoreRef.current = null;
    remotesStickySnapshotRef.current = null;
  }, [ws, gitCwd, gitSessionId]);

  const effectiveStatus = useMemo(
    () => newerStatus(status, liveStatus),
    [status, liveStatus],
  );

  useEffect(() => {
    if (!preservedStateRef) return;
    if (!open) {
      preservedStateRef.current = null;
      return;
    }
    preservedStateRef.current = {
      scopeKey,
      search,
      newBranchMode,
      newBranchName,
      checkoutRefMode,
      checkoutRefValue,
      createBranchMode,
      createBranchValue,
      view,
      remoteName,
      remoteUrl,
    };
  }, [
    preservedStateRef,
    open,
    scopeKey,
    search,
    newBranchMode,
    newBranchName,
    checkoutRefMode,
    checkoutRefValue,
    createBranchMode,
    createBranchValue,
    view,
    remoteName,
    remoteUrl,
  ]);

  useEffect(() => {
    if (!open) {
      prevOpenScopeRef.current = null;
      return;
    }
    const sameOpenScope = prevOpenScopeRef.current === scopeKey;
    prevOpenScopeRef.current = scopeKey;
    void fetchBranches();
    void fetchStatus();
    if (sameOpenScope) return;
    setSearch('');
    setNewBranchMode(false);
    setCheckoutRefMode(false);
    setCreateBranchMode(false);
    setNewBranchName('');
    setCheckoutRefValue('');
    setCreateBranchValue('');
    setView('branches');
    setRemotes(null);
    setRemotesError(null);
    setRemoteName('');
    setRemoteUrl('');
    setConfirmRemove(null);
    // A dismissal while the remotes view was up (outside click, trigger
    // toggle) never runs closeRemotes, so the snapshot can still be
    // held here: restore it — message AND flag — rather than dropping
    // the only record of the stash entry. Gated on no in-flight
    // mutation: a settling mutation lands its own footer after this
    // restore would run, overwriting it — the held snapshot is
    // restored on a later open once the mutation has settled.
    if (!busyActionRef.current) {
      const stickySnapshot = remotesStickySnapshotRef.current;
      remotesStickySnapshotRef.current = null;
      // A warning armed at open time is the same warning the
      // snapshot holds (a view-up dismissal never disarms it) or a
      // newer one — either way the standing warning wins and the
      // held snapshot is dropped.
      if (stickySnapshot && !stickyWarningRef.current) {
        setStatusMsg(stickySnapshot);
        setStatusType('warning');
        stickyWarningRef.current = true;
      }
    }
    if (!stickyWarningRef.current) setStatusMsg(null);
    setPullBlocked(false);
    setConfirmDiscard(false);
    setPullBlockedDetail(null);
    setBlockedCheckoutRef(null);
    if (!isCoarsePointerDevice()) {
      setTimeout(() => searchRef.current?.focus(), 50);
    }
  }, [open, scopeKey, fetchBranches, fetchStatus]);

  // The listing is fetched once on open. If a status the daemon computed
  // after that disagrees with it (upstream unset, HEAD detached, new commits
  // from a terminal), re-fetch the listing so the rows follow the repo rather
  // than the snapshot — once per status, so a persistent disagreement can't
  // loop.
  useEffect(() => {
    if (!open || !data || !effectiveStatus || listingFetchedAt === undefined)
      return;
    const at = effectiveStatus.computedAt;
    if (at === undefined || at <= listingFetchedAt) return;
    if (reconciledAtRef.current === at) return;
    if (!listingContradictsStatus(data, effectiveStatus)) return;
    reconciledAtRef.current = at;
    void fetchBranches();
  }, [open, data, effectiveStatus, listingFetchedAt, fetchBranches]);

  usePreserveImeEscape(open);

  const showStatus = useCallback(
    (msg: string, type: 'info' | 'error' | 'success' | 'warning' = 'info') => {
      setStatusMsg(msg);
      setStatusType(type);
      stickyWarningRef.current = type === 'warning';
    },
    [],
  );

  const clearPullPanel = useCallback(() => {
    setPullBlocked(false);
    setConfirmDiscard(false);
    setPullBlockedDetail(null);
    setBlockedCheckoutRef(null);
    // The panel hides the status line while it is up; drop that stale
    // blocked message too so a competing action starts from a clean footer.
    setStatusMsg(null);
    stickyWarningRef.current = false;
  }, []);

  const handleCheckout = useCallback(
    async (ref: string, opts?: { stash?: boolean; force?: boolean }) => {
      if (busyAction) return;
      // A plain checkout is a competing action and dismisses any standing
      // panel; a resolution keeps its own panel mounted (with the button
      // spinner) while the request is in flight, like the pull panel.
      if (!opts) clearPullPanel();
      const action = opts?.stash
        ? 'checkoutStash'
        : opts?.force
          ? 'checkoutDiscard'
          : 'checkout';
      setBusyAction(action);
      try {
        const result = await ws.workspaceGitCheckout(
          ref,
          gitCwd,
          gitSessionId,
          opts,
          GIT_CHECKOUT_FETCH_TIMEOUT_MS,
        );
        clearPullPanel();
        if (result.stashSha) {
          // The kept entry is the only record of where the changes went;
          // render it sticky like the pull stash warnings. Name the ref the
          // user clicked, not the resolved HEAD (a tag detaches to a SHA).
          showStatus(
            t('branchPicker.checkoutStashKept', {
              branch: ref,
              sha: result.stashSha,
            }),
            'warning',
          );
          onBranchChanged?.();
          // Keep the picker open so the warning is painted now: closing in
          // the same update would hide the only record of the changes
          // until the next reopen. The pull flow stays open for the same
          // reason; plain checkouts keep the close-on-success contract.
          // The open list AND the tree snapshot are stale after the switch
          // (the hints would keep reporting uncommitted changes for a clean
          // tree); re-read both silently, like the pull flow's refresh.
          void refreshAfterAction();
        } else {
          showStatus(t('branchPicker.checkedOut', { branch: ref }), 'success');
          onBranchChanged?.();
          onOpenChange(false);
        }
      } catch (err) {
        if (isDirtyWorkingTreeError(err)) {
          setPullBlocked(true);
          setBlockedCheckoutRef(ref);
          setConfirmDiscard(false);
          setPullBlockedDetail(null);
          showStatus(t('branchPicker.checkoutBlocked'), 'error');
        } else if (isForceUnsupportedError(err)) {
          setPullBlocked(true);
          setBlockedCheckoutRef(ref);
          setConfirmDiscard(false);
          setPullBlockedDetail(pullErrorMessage(err));
          showStatus(t('branchPicker.checkoutBlocked'), 'error');
        } else {
          clearPullPanel();
          // The daemon's message carries git's own notice or the core's
          // explanation; the SDK's error message only names the route.
          // A kept stash entry is the only record of the user's changes:
          // render it sticky like the pull stash warnings, not a
          // dismissible error.
          const keptSha = daemonErrorBody(err)?.['stashSha'];
          showStatus(
            pullErrorMessage(err),
            typeof keptSha === 'string' ? 'warning' : 'error',
          );
        }
        // A failed resolution may still have moved the tree (a kept-stash
        // restore, a partial clean); re-read like the pull flow does. Not
        // awaited: the panel this catch opened must not sit disabled for a
        // listing round-trip it never needed.
        void refreshAfterAction();
      } finally {
        setBusyAction(null);
      }
    },
    [
      ws,
      busyAction,
      gitCwd,
      gitSessionId,
      onBranchChanged,
      onOpenChange,
      showStatus,
      clearPullPanel,
      refreshAfterAction,
      t,
    ],
  );

  const handleNewBranch = useCallback(async () => {
    if (busyAction) return;
    if (!validateBranchName(newBranchName)) {
      // An empty name just means "not typed yet"; only explain the rejection
      // once the user has actually entered something invalid.
      if (newBranchName) {
        showStatus(t('branchPicker.invalidBranchName'), 'error');
      }
      return;
    }
    // Only an actual branch creation competes with the pull panel; a
    // rejected name leaves the resolution offer in place.
    clearPullPanel();
    setBusyAction('newBranch');
    try {
      if (gitSessionId === undefined) {
        await ws.workspaceGitCreateBranch(newBranchName, undefined, gitCwd);
      } else {
        await ws.workspaceGitCreateBranch(
          newBranchName,
          undefined,
          gitCwd,
          gitSessionId,
        );
      }
      showStatus(
        t('branchPicker.createdBranch', { branch: newBranchName }),
        'success',
      );
      onBranchChanged?.();
      onOpenChange(false);
    } catch (err) {
      showStatus(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyAction(null);
    }
  }, [
    ws,
    busyAction,
    gitCwd,
    gitSessionId,
    newBranchName,
    onBranchChanged,
    onOpenChange,
    showStatus,
    clearPullPanel,
    t,
  ]);

  const handleCheckoutRef = useCallback(async () => {
    if (!checkoutRefValue.trim()) return;
    await handleCheckout(checkoutRefValue.trim());
  }, [checkoutRefValue, handleCheckout]);

  const handleCreateWorktreeBranch = useCallback(async () => {
    if (busyAction) return;
    const name = createBranchValue.trim();
    if (!name) return;
    if (!validateBranchName(name)) {
      // An invalid-but-typed name must explain the rejection; a silent
      // return makes Enter look like a dead key.
      showStatus(t('branchPicker.invalidBranchName'), 'error');
      return;
    }
    clearPullPanel();
    setBusyAction('createWorktreeBranch');
    try {
      await onCreateWorktreeBranch?.(name);
      setCreateBranchMode(false);
      setCreateBranchValue('');
      onOpenChange(false);
      onBranchChanged?.();
    } catch (err) {
      showStatus(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyAction(null);
    }
  }, [
    createBranchValue,
    busyAction,
    onCreateWorktreeBranch,
    onOpenChange,
    onBranchChanged,
    showStatus,
    clearPullPanel,
    t,
  ]);

  const handleHandoff = useCallback(async () => {
    if (busyAction || !onHandoff) return;
    clearPullPanel();
    setBusyAction('handoff');
    try {
      await onHandoff(gitCwd ? 'local' : 'worktree');
      onOpenChange(false);
      onBranchChanged?.();
    } catch (err) {
      showStatus(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyAction(null);
    }
  }, [
    busyAction,
    onHandoff,
    gitCwd,
    onOpenChange,
    onBranchChanged,
    showStatus,
    clearPullPanel,
  ]);

  const handlePush = useCallback(async () => {
    if (busyAction) return;
    clearPullPanel();
    setBusyAction('push');
    try {
      const result =
        gitSessionId === undefined
          ? await ws.workspaceGitPush({ setUpstream: true }, gitCwd)
          : await ws.workspaceGitPush(
              { setUpstream: true },
              gitCwd,
              gitSessionId,
            );
      showStatus(result.output || t('branchPicker.pushSuccess'), 'success');
      await fetchBranches();
      onBranchChanged?.();
    } catch (err) {
      showStatus(err instanceof Error ? err.message : String(err), 'error');
      // A rejected push moves no local ref, so this re-read only picks up a
      // fetch that landed elsewhere — git's message above is the authority on
      // why. Awaited so the row spinner stays up until the re-read lands.
      await refreshAfterAction();
    } finally {
      setBusyAction(null);
    }
  }, [
    ws,
    busyAction,
    gitCwd,
    gitSessionId,
    refreshAfterAction,
    fetchBranches,
    onBranchChanged,
    showStatus,
    clearPullPanel,
    t,
  ]);

  const handlePull = useCallback(
    async (opts?: { stash?: boolean; force?: boolean }) => {
      if (busyAction) return;
      // A plain pull is a competing action and dismisses any standing
      // panel (including a checkout's); a resolution keeps its own panel
      // mounted while the request is in flight.
      if (!opts) clearPullPanel();
      const action = opts?.stash
        ? 'pullStash'
        : opts?.force
          ? 'pullDiscard'
          : 'pull';
      setBusyAction(action);
      setStatusMsg(null);
      try {
        const result =
          gitSessionId === undefined
            ? await ws.workspaceGitPull(opts, gitCwd, GIT_PULL_FETCH_TIMEOUT_MS)
            : await ws.workspaceGitPull(
                opts,
                gitCwd,
                gitSessionId,
                GIT_PULL_FETCH_TIMEOUT_MS,
              );
        // The resolution panel stays mounted (with its button spinner) while
        // its own action is in flight; it only closes once the pull settles.
        clearPullPanel();
        if (result.stashRestoreConflict) {
          showStatus(
            t('branchPicker.pullStashConflict', {
              sha: result.stashSha ?? '',
            }),
            'warning',
          );
        } else if (result.stashKept) {
          // A kept or displaced stash entry: the output is the only record
          // of where it went, so render it sticky like the conflict case.
          showStatus(result.output, 'warning');
        } else {
          showStatus(result.output || t('branchPicker.pullSuccess'), 'success');
        }
        await fetchBranches();
        onBranchChanged?.();
      } catch (err) {
        if (isDirtyWorkingTreeError(err)) {
          setPullBlocked(true);
          setBlockedCheckoutRef(null);
          setConfirmDiscard(false);
          setPullBlockedDetail(null);
          showStatus(t('branchPicker.pullBlocked'), 'error');
        } else if (isForceUnsupportedError(err)) {
          setPullBlocked(true);
          setBlockedCheckoutRef(null);
          setConfirmDiscard(false);
          setPullBlockedDetail(pullErrorMessage(err));
          showStatus(t('branchPicker.pullBlocked'), 'error');
        } else {
          clearPullPanel();
          showStatus(pullErrorMessage(err), 'error');
        }
        // A failed pull has usually still fetched (the force-reset shape
        // self-heals here; a deleted upstream ref defeats the fetch itself
        // and needs a prune). Not awaited: the resolution panel this catch
        // just opened must not sit disabled for a listing round-trip it
        // never needed.
        void refreshAfterAction();
      } finally {
        setBusyAction(null);
      }
    },
    [
      ws,
      busyAction,
      gitCwd,
      gitSessionId,
      fetchBranches,
      refreshAfterAction,
      onBranchChanged,
      showStatus,
      clearPullPanel,
      t,
    ],
  );

  // `silent` is the post-refusal re-read: the list on screen is stale but
  // usable, so the refresh must neither raise the placeholder the render
  // gate swaps those rows for nor replace them with its own error (same
  // contract fetchBranches states for its silent refresh).
  const fetchRemotes = useCallback(
    async (silent = false) => {
      const requestId = ++remotesRequestIdRef.current;
      if (!silent) setRemotesLoading(true);
      setRemotesError(null);
      try {
        const result = await ws.workspaceGitRemotes(gitCwd);
        if (requestId !== remotesRequestIdRef.current) return;
        setRemotes(result.remotes);
      } catch (err) {
        if (requestId !== remotesRequestIdRef.current) return;
        if (silent) return;
        setRemotesError(sanitizeStatusText(pullErrorMessage(err)));
      } finally {
        if (requestId === remotesRequestIdRef.current && !silent) {
          setRemotesLoading(false);
        }
      }
    },
    [ws, gitCwd],
  );

  // Only these daemon answers mean the displayed list is stale; every other
  // refusal (400 validation, 503 draining, transport failure) leaves the
  // usable list on screen and speaks through the footer alone.
  const mutationMeansStaleList = useCallback((err: unknown): boolean => {
    const code = daemonErrorBody(err)?.['error'];
    return (
      code === 'remote_already_exists' ||
      code === 'no_such_remote' ||
      code === 'remote_still_configured'
    );
  }, []);

  const openRemotes = useCallback(() => {
    // Only a standing pull-resolution panel competes with the remotes view;
    // an unrelated sticky warning (a kept stash entry) must survive the
    // round trip, per stickyWarningRef's contract — so snapshot it: a
    // remotes mutation's own footer would otherwise overwrite the message
    // and disarm the flag.
    if (pullBlocked) clearPullPanel();
    // Snapshot the standing warning only when one actually stands: a
    // snapshot held through a busy view-exit (a mutation settled after
    // the exit, disarming the flag) must not be nulled here before any
    // restore point consumes it.
    if (stickyWarningRef.current) {
      remotesStickySnapshotRef.current = statusMsg;
    }
    setNewBranchMode(false);
    setCheckoutRefMode(false);
    setConfirmRemove(null);
    // The query that found the "Manage Remotes…" action row must not carry
    // over as the remotes filter (typing "remote" to find the action would
    // otherwise open a panel filtered to nothing).
    setSearch('');
    setView('remotes');
    void fetchRemotes();
  }, [pullBlocked, clearPullPanel, fetchRemotes, statusMsg]);

  useEffect(() => {
    if (
      open &&
      view === 'remotes' &&
      remotes === null &&
      !remotesLoading &&
      !remotesError
    ) {
      void fetchRemotes();
    }
  }, [open, view, remotes, remotesLoading, remotesError, fetchRemotes]);

  const closeRemotes = useCallback(() => {
    setView('branches');
    setConfirmRemove(null);
    setSearch('');
    // The row that opens the panel is unmounted while the remotes view is
    // up, so focus can only be restored after the branches view commits.
    pendingManageFocusRef.current = true;
    // Restore the sticky warning the view entry snapshotted — through
    // showStatus so the sticky flag is re-armed, not just the text. Not
    // while a mutation is in flight: its settle lands its own footer
    // after this restore would run, overwriting it — the held snapshot
    // is restored on the next open instead.
    if (!busyAction) {
      const snapshot = remotesStickySnapshotRef.current;
      remotesStickySnapshotRef.current = null;
      if (snapshot) showStatus(snapshot, 'warning');
    }
  }, [busyAction, showStatus]);

  useEffect(() => {
    if (view !== 'branches' || !pendingManageFocusRef.current) return;
    pendingManageFocusRef.current = false;
    // The row renders only when the listing and the action filter allow it;
    // fall back to the search box rather than leaving focus on the body.
    // A disabled button swallows focus(), and the row is disabled while a
    // mutation is in flight, so test focusability rather than presence.
    const target = manageRemotesRef.current;
    if (target && !target.disabled) target.focus();
    else searchRef.current?.focus();
  }, [view]);

  useEffect(() => {
    if (view !== 'remotes') {
      // A mutation left mid-view has no blurred control left to restore;
      // drop the refs so a later re-entry cannot consume them stale.
      addFocusRestoreRef.current = null;
      removeFocusRestoreRef.current = null;
      mutationStartFocusRef.current = null;
      return;
    }
    if (busyAction !== null) return;
    // Dismissed mid-mutation: the content is unmounted, so a root-scoped
    // lookup would fall back to the whole document — and could steal
    // focus into ANOTHER popover instance's remotes view.
    if (!contentRef.current) {
      addFocusRestoreRef.current = null;
      removeFocusRestoreRef.current = null;
      mutationStartFocusRef.current = null;
      return;
    }
    // The user may have re-lent focus mid-flight (the search box never
    // disables): restoring then would yank it out of the control they
    // moved to on purpose. Skip when settle-time focus is an in-content
    // element that is neither the mutation-start element nor the
    // content root/body (a real-browser blur on disable lands on body).
    const startTestId = mutationStartFocusRef.current;
    mutationStartFocusRef.current = null;
    const activeAtSettle = getShadowAwareActiveElement(contentRef.current);
    if (
      activeAtSettle instanceof HTMLElement &&
      activeAtSettle !== contentRef.current &&
      contentRef.current.contains(activeAtSettle) &&
      (activeAtSettle.dataset.testid ?? null) !== startTestId
    ) {
      addFocusRestoreRef.current = null;
      removeFocusRestoreRef.current = null;
      return;
    }
    // Disabling the add inputs while the mutation ran blurred them; put
    // focus back once they are enabled again.
    const testId = addFocusRestoreRef.current;
    if (testId) {
      addFocusRestoreRef.current = null;
      const el = rootScope(contentRef.current).querySelector<HTMLElement>(
        `[data-testid="${testId}"]`,
      );
      const disabled =
        el instanceof HTMLInputElement || el instanceof HTMLButtonElement
          ? el.disabled
          : false;
      if (el && !disabled) el.focus();
      return;
    }
    // A remove that blurred its row's button: refocus it, or the panel's
    // back button when the row itself is gone (a successful removal).
    const removedName = removeFocusRestoreRef.current;
    if (!removedName) return;
    removeFocusRestoreRef.current = null;
    let target: HTMLElement | null = null;
    for (const button of rootScope(
      contentRef.current,
    ).querySelectorAll<HTMLButtonElement>('[data-testid^="remote-remove-"]')) {
      if (
        button.dataset.testid === `remote-remove-${removedName}` &&
        !button.disabled
      ) {
        target = button;
        break;
      }
    }
    (
      target ??
      rootScope(contentRef.current).querySelector<HTMLElement>(
        '[data-testid="remotes-back"]',
      )
    )?.focus();
  }, [busyAction, view]);

  const handleRemoteAdd = useCallback(async () => {
    if (busyAction) return;
    const name = remoteName.trim();
    const url = remoteUrl.trim();
    // UX-only guard against the obvious cases; the daemon remains the
    // authority on full name/URL validation and answers 400 with its own
    // message, which lands in the status bar below.
    if (!name || !url || name.startsWith('-') || url.startsWith('-')) {
      showStatus(t('branchPicker.remotes.invalidInput'), 'error');
      return;
    }
    const requestId = remotesRequestIdRef.current;
    setConfirmRemove(null);
    const active = getShadowAwareActiveElement(contentRef.current);
    mutationStartFocusRef.current =
      active instanceof HTMLElement ? (active.dataset.testid ?? null) : null;
    addFocusRestoreRef.current =
      active instanceof HTMLElement &&
      (active.dataset.testid === 'remote-add-name' ||
        active.dataset.testid === 'remote-add-url' ||
        active.dataset.testid === 'remote-add-submit')
        ? active.dataset.testid
        : null;
    setBusyAction('remoteAdd');
    try {
      const result = await ws.workspaceGitRemoteAdd(
        name,
        url,
        gitCwd,
        GIT_REMOTE_MUTATION_FETCH_TIMEOUT_MS,
      );
      if (requestId !== remotesRequestIdRef.current) return;
      setRemotes(result.remotes);
      // A silent re-read issued before this mutation must not overwrite
      // the post-write list when it lands.
      remotesRequestIdRef.current++;
      setRemoteName('');
      setRemoteUrl('');
      // A standing filter could hide the row the success footer just
      // named.
      setSearch('');
      addFocusRestoreRef.current = 'remote-add-name';
      showStatus(
        t('branchPicker.remotes.added', {
          name: sanitizeRemoteDisplay(name),
        }),
        'success',
      );
    } catch (err) {
      if (requestId !== remotesRequestIdRef.current) return;
      // git echoes config-sourced names in its errors; the footer renders
      // verbatim, so sanitize at this display boundary too.
      showStatus(sanitizeStatusText(pullErrorMessage(err)), 'error');
      // A refused add can mean the list is stale (409 already-exists for a
      // remote the panel does not show); re-read silently so the panel
      // converges without tearing down the rows and the typed draft.
      if (mutationMeansStaleList(err)) void fetchRemotes(true);
    } finally {
      setBusyAction(null);
    }
  }, [
    ws,
    busyAction,
    gitCwd,
    remoteName,
    remoteUrl,
    fetchRemotes,
    mutationMeansStaleList,
    showStatus,
    t,
  ]);

  const handleRemoteRemove = useCallback(
    async (name: string) => {
      if (busyAction) return;
      const requestId = remotesRequestIdRef.current;
      setConfirmRemove(null);
      // Restore only focus the user actually lent: on platforms whose
      // buttons do not take focus on click (Safari) or on programmatic
      // triggers, the row button never held focus, so there is nothing to
      // restore and the settle effect must not yank focus elsewhere.
      const active = getShadowAwareActiveElement(contentRef.current);
      mutationStartFocusRef.current =
        active instanceof HTMLElement ? (active.dataset.testid ?? null) : null;
      removeFocusRestoreRef.current =
        active instanceof HTMLElement &&
        active.dataset.testid === `remote-remove-${name}`
          ? name
          : null;
      setBusyAction('remoteRemove');
      setRemovingName(name);
      try {
        const result = await ws.workspaceGitRemoteRemove(
          name,
          gitCwd,
          GIT_REMOTE_MUTATION_FETCH_TIMEOUT_MS,
        );
        if (requestId !== remotesRequestIdRef.current) return;
        setRemotes(result.remotes);
        // A silent re-read issued before this mutation must not overwrite
        // the post-write list when it lands.
        remotesRequestIdRef.current++;
        showStatus(
          t('branchPicker.remotes.removed', {
            name: sanitizeRemoteDisplay(name),
          }),
          'success',
        );
        // Removal deletes refs/remotes/<name>/* and the tracking config of
        // any branch that pointed at it, so both the branch listing and the
        // chip's upstream state are stale now — refreshed in the
        // background: holding busyAction for a whole listing round trip
        // the remotes view never renders would leave focus parked on
        // document.body the entire time.
        void fetchBranches(true);
        void fetchStatus();
        onBranchChanged?.();
      } catch (err) {
        if (requestId !== remotesRequestIdRef.current) return;
        showStatus(sanitizeStatusText(pullErrorMessage(err)), 'error');
        // git deletes refs/remotes/<name>/* and the pointing branches'
        // upstream config BEFORE the section write, so every refusal that
        // proves or leaves that destruction — no-such-remote (another
        // client already removed it, refs and all), a lock-failed write,
        // or a split section whose other half survives the verification —
        // leaves the branch list and the upstream chip stale as well.
        // Issued in the SAME synchronous block as the staleness guard:
        // after an await the caller may have switched workspace, and a
        // refresh issued later would still carry this closure's
        // ws/gitCwd — seeding the NEW workspace's panel with the old
        // workspace's branches and status.
        const code = daemonErrorBody(err)?.['error'];
        if (
          code === 'no_such_remote' ||
          code === 'git_config_write_failed' ||
          code === 'remote_still_configured'
        ) {
          void fetchBranches(true);
          void fetchStatus();
        }
        // A refused remove usually means the list is stale (git answered
        // "No such remote" for a row still on screen — a terminal removed
        // it first); re-read silently so the panel converges instead of
        // offering the same doomed click forever. Awaited LAST: the
        // converged list must commit before the settle effect restores
        // focus, or the restore lands on a row the re-read is about to
        // unmount.
        if (mutationMeansStaleList(err)) await fetchRemotes(true);
      } finally {
        setBusyAction(null);
        setRemovingName(null);
      }
    },
    [
      ws,
      busyAction,
      gitCwd,
      fetchBranches,
      fetchStatus,
      fetchRemotes,
      mutationMeansStaleList,
      onBranchChanged,
      showStatus,
      t,
    ],
  );

  const q = search.toLowerCase().trim();
  // The raw case forms feed the case-sensitive table fold in the
  // remotes filter (see inkedNeedles there).
  const qTyped = search.trim();

  const filterBranches = useCallback(
    (branches: DaemonGitBranchInfo[]) => {
      if (!q) return branches;
      return branches.filter((b) => b.name.toLowerCase().includes(q));
    },
    [q],
  );

  const filteredLocal = useMemo(
    () => (data ? filterBranches(data.local) : []),
    [data, filterBranches],
  );
  const filteredRemote = useMemo(
    () => (data ? filterBranches(data.remote) : []),
    [data, filterBranches],
  );
  const filteredTags = useMemo(() => {
    if (!data) return [];
    if (!q) return data.tags;
    return data.tags.filter((tg) => tg.name.toLowerCase().includes(q));
  }, [data, q]);
  const filteredRecent = useMemo(() => {
    if (!data) return [];
    if (!q) return data.recent;
    return data.recent.filter((r) => r.toLowerCase().includes(q));
  }, [data, q]);

  const remoteGroups = useMemo(() => {
    const groups = new Map<string, DaemonGitBranchInfo[]>();
    for (const b of filteredRemote) {
      const slash = b.name.indexOf('/');
      const remote = slash > 0 ? b.name.slice(0, slash) : 'other';
      let list = groups.get(remote);
      if (!list) {
        list = [];
        groups.set(remote, list);
      }
      list.push(b);
    }
    return groups;
  }, [filteredRemote]);

  const filteredRemotes = useMemo(() => {
    if (!remotes) return [];
    if (!q) return remotes;
    // Match the values the row actually renders (sanitized), on both sides:
    // a needle copied from a raw config string carries the same invisible
    // characters the row strips, so sanitize it too — and collapse
    // whitespace the way CSS inks it, so a needle copied from the row's
    // displayed (collapsed) text finds the row. NFKC folds the inked
    // forms (a ligature inks as its letter pair), so a row is findable
    // by the text it inks as.
    const collapse = (v: string) =>
      v.replace(/\s+/g, ' ').normalize('NFKC').toLowerCase();
    // The marking fold as an extra name-side target: NFKC alone finds
    // compatibility twins (ligatures) but not table-only folds
    // (dotless-ı, long s), so a twin the marker flags as ink-identical
    // must be reachable by the text it inks as. The table is
    // case-SENSITIVE (`['I','l']` exists, `['i','l']` does not), so a
    // needle folded only in one case misses twins whose ink-identity
    // lives in the other case's keys (`Istanbul` vs `lstanbul`): fold
    // the needle as typed AND in both whole-string case forms, and
    // match if any variant lands in the row's ink.
    const inked = (v: string) =>
      remoteNameSkeleton(sanitizeRemoteDisplay(v)).toLowerCase();
    const inkedNeedles = [
      ...new Set(
        [qTyped, qTyped.toLowerCase(), qTyped.toUpperCase()].map((v) =>
          inked(v),
        ),
      ),
    ];
    const needle = collapse(sanitizeRemoteDisplay(q));
    return remotes.filter((r) => {
      const rowInk = inked(r.name);
      return (
        collapse(sanitizeRemoteDisplay(r.name)).includes(needle) ||
        inkedNeedles.some((n) => rowInk.includes(n)) ||
        collapse(sanitizeRemoteDisplay(r.fetchUrl)).includes(needle) ||
        collapse(sanitizeRemoteDisplay(r.pushUrl)).includes(needle) ||
        collapse(sanitizeRemoteDisplay(remoteExtras(r, t))).includes(needle)
      );
    });
  }, [remotes, q, qTyped, t]);

  // TR39 fold, counted over the UNFILTERED list: a search that isolates
  // one twin must not strip the collision marker from the surviving row
  // (removing the unmarked twin would be the wrong-remote outcome the
  // marker exists to prevent).
  const remoteSkeletonGroups = useMemo(() => {
    const groups = new Map<
      string,
      {
        count: number;
        allAscii: boolean;
        skeletonAscii: boolean;
        allCanonical: boolean;
        caseTwins: Map<string, number>;
      }
    >();
    for (const r of remotes ?? []) {
      // The group key folds the SANITIZED name — the same value the
      // search memo's fold arm uses — so one invisible character cannot
      // split a genuine collision group into singletons (whitespace-only
      // variance: TAB/CR/LF are stripped by the sanitizer and merge,
      // while U+0020 survives it and stays split — the row's collapse
      // is display-only).
      // The fold itself stays case-SENSITIVE (`['I','l']` exists,
      // `['i','l']` does not); the key casefolds because a collision
      // group is a case-insensitive class — `0rigin` beside `origin`
      // must collide even though their skeletons differ by case.
      const member = sanitizeRemoteDisplay(r.name);
      const skeletonKey = remoteNameSkeleton(member).toLowerCase();
      const group = groups.get(skeletonKey) ?? {
        count: 0,
        allAscii: true,
        skeletonAscii: !/[^ -~]/.test(skeletonKey),
        allCanonical: true,
        caseTwins: new Map<string, number>(),
      };
      group.count += 1;
      // Member flags read the SANITIZED name, matching the group key:
      // an invisible character in one member must not disarm the
      // all-ASCII/canonical/case-twin evidence for its clean twins.
      if (/[^ -~]/.test(member)) group.allAscii = false;
      // A member whose NFC form IS the group key (casefold space)
      // varies only canonically (NFD/NFC twins); a table fold leaves
      // the NFC form different from the key, so allCanonical stays true
      // only for pure canonical variance — which keeps arm 4 off
      // canonical twins (single-row polarity) while the
      // prototype-script twin (`öö` beside `ةة`) flips it and marks
      // both. Case-only prototype pairs (`ẞ`/`ß`) read canonical here;
      // arm 3 (caseTwins) owns them.
      if (member.normalize('NFC').toLowerCase() !== skeletonKey)
        group.allCanonical = false;
      // caseTwins: sanitized names sharing one casefolded spelling
      // within the group (`café` beside `CAFÉ`, `ẞ` beside `ß`) are a
      // case-only pair: neither row carries visible evidence, the same
      // evidentiary failure as the all-ASCII arm, at any script (arm
      // 3 below). Per-PAIR, not per-group: an unrelated third member
      // (`οrigin` joining `origin`/`Origin`) must not disarm the pair.
      const lowerMember = member.toLowerCase();
      group.caseTwins.set(
        lowerMember,
        (group.caseTwins.get(lowerMember) ?? 0) + 1,
      );
      groups.set(skeletonKey, group);
    }
    return groups;
  }, [remotes]);

  // An armed confirm whose row left the rendered list (a search filter
  // hiding it) must not stay pre-armed for the next single click.
  useEffect(() => {
    if (
      confirmRemove !== null &&
      !filteredRemotes.some((r) => r.name === confirmRemove)
    ) {
      setConfirmRemove(null);
    }
  }, [filteredRemotes, confirmRemove]);

  const hints = useMemo(
    () => deriveActionHints(t, data, effectiveStatus),
    [t, data, effectiveStatus],
  );

  const actionsVisible =
    !q ||
    t('branchPicker.action.pull').toLowerCase().includes(q) ||
    t('branchPicker.action.push').toLowerCase().includes(q) ||
    t('branchPicker.action.commit').toLowerCase().includes(q) ||
    t('branchPicker.action.newBranch').toLowerCase().includes(q) ||
    t('branchPicker.action.checkoutRef').toLowerCase().includes(q) ||
    t('branchPicker.action.viewChanges').toLowerCase().includes(q) ||
    t('branchPicker.action.manageRemotes').toLowerCase().includes(q) ||
    t('branchPicker.action.worktrees').toLowerCase().includes(q) ||
    t('branchPicker.action.createBranchHere').toLowerCase().includes(q) ||
    t('branchPicker.action.handoffToLocal').toLowerCase().includes(q) ||
    t('branchPicker.action.moveToWorktree').toLowerCase().includes(q) ||
    t('branchPicker.action.history').toLowerCase().includes(q) ||
    (onOpenPrs !== undefined && t('githubPrs.title').toLowerCase().includes(q));

  useEffect(() => {
    if (!actionsVisible) {
      setNewBranchMode(false);
      setCheckoutRefMode(false);
      setCreateBranchMode(false);
    }
  }, [actionsVisible]);

  const toggleSection = useCallback(
    (key: SectionKey) =>
      setCollapsed((prev) => ({ ...prev, [key]: !prev[key] })),
    [],
  );

  // The resolution panel is shared by pull and checkout: dispatch to
  // whichever action was blocked, with the matching busy key and wording.
  const checkoutBlocked = blockedCheckoutRef !== null;
  const runStashResolution = () =>
    blockedCheckoutRef !== null
      ? handleCheckout(blockedCheckoutRef, { stash: true })
      : handlePull({ stash: true });
  const runDiscardResolution = () =>
    blockedCheckoutRef !== null
      ? handleCheckout(blockedCheckoutRef, { force: true })
      : handlePull({ force: true });
  const stashBusyKey = checkoutBlocked ? 'checkoutStash' : 'pullStash';
  const discardBusyKey = checkoutBlocked ? 'checkoutDiscard' : 'pullDiscard';

  const handleEscapeKeyDown = (e: KeyboardEvent) => {
    if (view === 'remotes') {
      e.preventDefault();
      if (confirmRemove !== null) setConfirmRemove(null);
      else closeRemotes();
    }
  };

  const pickerBody = (
    <>
      <div className={styles.searchWrap} data-vaul-no-drag>
        <SearchIcon size={14} className={styles.searchIcon} />
        <input
          ref={searchRef}
          className={styles.searchInput}
          placeholder={
            view === 'remotes'
              ? t('branchPicker.remotes.searchPlaceholder')
              : t('branchPicker.search')
          }
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          autoComplete="off"
          enterKeyHint="search"
          data-testid={view === 'remotes' ? 'remotes-search' : undefined}
        />
      </div>

      <div className={styles.list} data-vaul-no-drag>
        {view === 'remotes' ? (
          <RemotesView
            remotes={filteredRemotes}
            totalCount={remotes?.length ?? 0}
            skeletonGroups={remoteSkeletonGroups}
            loading={remotesLoading}
            error={remotesError}
            busyAction={busyAction}
            removingName={removingName}
            confirmRemove={confirmRemove}
            onConfirmRemove={setConfirmRemove}
            onRemove={(name) => void handleRemoteRemove(name)}
            name={remoteName}
            url={remoteUrl}
            onNameChange={setRemoteName}
            onUrlChange={setRemoteUrl}
            onAdd={() => void handleRemoteAdd()}
            onBack={closeRemotes}
          />
        ) : (
          <>
            {loading && (
              <div className={styles.loading}>{t('branchPicker.loading')}</div>
            )}
            {error && <div className={styles.empty}>{error}</div>}

            {!loading && !error && data && (
              <>
                {actionsVisible && (
                  <>
                    <button
                      type="button"
                      className={`${styles.actionItem} ${hints.pull?.tone === 'muted' ? styles.actionItemMuted : ''}`}
                      disabled={!!busyAction || hints.pullDisabled}
                      onClick={() => void handlePull()}
                      data-testid="branch-picker-pull"
                    >
                      {busyAction === 'pull' ? (
                        <Loader2Icon
                          size={14}
                          className={`${styles.actionIcon} ${styles.spin}`}
                        />
                      ) : (
                        <ArrowDownToLineIcon
                          size={14}
                          className={styles.actionIcon}
                        />
                      )}
                      <span className={styles.actionLabel}>
                        {t('branchPicker.action.pull')}
                      </span>
                      <ActionHintLabel hint={hints.pull} />
                    </button>
                    {onOpenCommit && (
                      <button
                        type="button"
                        className={`${styles.actionItem} ${hints.commit?.tone === 'muted' ? styles.actionItemMuted : ''}`}
                        disabled={!!busyAction}
                        onClick={() => {
                          onOpenCommit();
                          onOpenChange(false);
                        }}
                        data-testid="branch-picker-commit"
                      >
                        <GitCommitIcon
                          size={14}
                          className={styles.actionIcon}
                        />
                        <span className={styles.actionLabel}>
                          {t('branchPicker.action.commit')}
                        </span>
                        <ActionHintLabel hint={hints.commit} />
                      </button>
                    )}
                    <button
                      type="button"
                      className={`${styles.actionItem} ${hints.push?.tone === 'muted' ? styles.actionItemMuted : ''}`}
                      disabled={!!busyAction || hints.pushDisabled}
                      onClick={() => void handlePush()}
                      data-testid="branch-picker-push"
                    >
                      {busyAction === 'push' ? (
                        <Loader2Icon
                          size={14}
                          className={`${styles.actionIcon} ${styles.spin}`}
                        />
                      ) : (
                        <ArrowUpFromLineIcon
                          size={14}
                          className={styles.actionIcon}
                        />
                      )}
                      <span className={styles.actionLabel}>
                        {t('branchPicker.action.push')}
                      </span>
                      <ActionHintLabel hint={hints.push} />
                    </button>
                    {onOpenDiff && (
                      <button
                        type="button"
                        className={styles.actionItem}
                        onClick={() => {
                          onOpenDiff();
                          onOpenChange(false);
                        }}
                      >
                        <FileDiffIcon size={14} className={styles.actionIcon} />
                        <span className={styles.actionLabel}>
                          {t('branchPicker.action.viewChanges')}
                        </span>
                      </button>
                    )}
                    {onOpenLog && (
                      <button
                        type="button"
                        className={styles.actionItem}
                        onClick={() => {
                          onOpenLog();
                          onOpenChange(false);
                        }}
                        data-testid="branch-picker-history"
                      >
                        <HistoryIcon size={14} className={styles.actionIcon} />
                        <span className={styles.actionLabel}>
                          {t('branchPicker.action.history')}
                        </span>
                      </button>
                    )}
                    {onOpenPrs && (
                      <button
                        type="button"
                        className={styles.actionItem}
                        onClick={() => {
                          onOpenPrs();
                          onOpenChange(false);
                        }}
                        data-testid="branch-picker-prs"
                      >
                        <GitPullRequestIcon
                          size={14}
                          className={styles.actionIcon}
                        />
                        <span className={styles.actionLabel}>
                          {t('githubPrs.title')}
                        </span>
                      </button>
                    )}

                    <div className={styles.separator} />

                    <button
                      type="button"
                      className={styles.actionItem}
                      onClick={() => {
                        setNewBranchMode(!newBranchMode);
                        setCheckoutRefMode(false);
                      }}
                    >
                      <PlusIcon size={14} className={styles.actionIcon} />
                      <span className={styles.actionLabel}>
                        {t('branchPicker.action.newBranch')}
                      </span>
                    </button>
                    {newBranchMode && (
                      <div className={styles.inlineInput}>
                        <input
                          className={`${styles.inlineInputField} ${
                            newBranchName && !validateBranchName(newBranchName)
                              ? styles.inlineInputFieldInvalid
                              : ''
                          }`}
                          placeholder={t('branchPicker.newBranchPlaceholder')}
                          value={newBranchName}
                          onChange={(e) => setNewBranchName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') void handleNewBranch();
                            if (e.key === 'Escape') setNewBranchMode(false);
                          }}
                          autoFocus={!touchDevice}
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          autoComplete="off"
                          enterKeyHint="done"
                        />
                      </div>
                    )}

                    <button
                      type="button"
                      className={styles.actionItem}
                      onClick={() => {
                        setCheckoutRefMode(!checkoutRefMode);
                        setNewBranchMode(false);
                      }}
                    >
                      <TagIcon size={14} className={styles.actionIcon} />
                      <span className={styles.actionLabel}>
                        {t('branchPicker.action.checkoutRef')}
                      </span>
                    </button>
                    {checkoutRefMode && (
                      <div className={styles.inlineInput}>
                        <input
                          className={styles.inlineInputField}
                          placeholder={t('branchPicker.checkoutRefPlaceholder')}
                          value={checkoutRefValue}
                          onChange={(e) => setCheckoutRefValue(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') void handleCheckoutRef();
                            if (e.key === 'Escape') setCheckoutRefMode(false);
                          }}
                          autoFocus={!touchDevice}
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          autoComplete="off"
                          enterKeyHint="done"
                        />
                      </div>
                    )}

                    <button
                      type="button"
                      ref={manageRemotesRef}
                      className={styles.actionItem}
                      disabled={!!busyAction}
                      onClick={openRemotes}
                      data-testid="branch-picker-manage-remotes"
                    >
                      <GlobeIcon size={14} className={styles.actionIcon} />
                      <span className={styles.actionLabel}>
                        {t('branchPicker.action.manageRemotes')}
                      </span>
                    </button>
                    {onCreateWorktreeBranch &&
                      gitSessionId !== undefined &&
                      data?.detached && (
                        <>
                          <button
                            type="button"
                            className={styles.actionItem}
                            disabled={!!busyAction}
                            onClick={() =>
                              setCreateBranchMode(!createBranchMode)
                            }
                            data-testid="branch-picker-create-branch"
                          >
                            <GitBranchIcon
                              size={14}
                              className={styles.actionIcon}
                            />
                            <span className={styles.actionLabel}>
                              {t('branchPicker.action.createBranchHere')}
                            </span>
                          </button>
                          {createBranchMode && (
                            <div className={styles.inlineInput}>
                              <input
                                className={`${styles.inlineInputField} ${
                                  createBranchValue.trim() &&
                                  !validateBranchName(createBranchValue.trim())
                                    ? styles.inlineInputFieldInvalid
                                    : ''
                                }`}
                                placeholder={t(
                                  'branchPicker.createBranchPlaceholder',
                                )}
                                value={createBranchValue}
                                onChange={(e) =>
                                  setCreateBranchValue(e.target.value)
                                }
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter')
                                    void handleCreateWorktreeBranch();
                                  if (e.key === 'Escape')
                                    setCreateBranchMode(false);
                                }}
                                autoFocus={!touchDevice}
                                autoCapitalize="none"
                                autoCorrect="off"
                                spellCheck={false}
                                autoComplete="off"
                                enterKeyHint="done"
                                data-testid="branch-picker-create-branch-input"
                              />
                            </div>
                          )}
                        </>
                      )}
                    {onHandoff && (
                      <>
                        <button
                          type="button"
                          className={styles.actionItem}
                          disabled={!!busyAction}
                          onClick={() => void handleHandoff()}
                          data-testid="branch-picker-handoff"
                        >
                          <ArrowLeftIcon
                            size={14}
                            className={styles.actionIcon}
                          />
                          <span className={styles.actionLabel}>
                            {gitCwd
                              ? t('branchPicker.action.handoffToLocal')
                              : t('branchPicker.action.moveToWorktree')}
                          </span>
                        </button>
                        {!gitCwd && (
                          <ActionHintLabel
                            block
                            hint={{
                              text: t('branchPicker.moveToWorktreeHint'),
                              tone: 'info',
                            }}
                          />
                        )}
                      </>
                    )}
                    {onOpenWorktrees && (
                      <button
                        type="button"
                        className={styles.actionItem}
                        disabled={!!busyAction}
                        onClick={() => {
                          onOpenWorktrees();
                          onOpenChange(false);
                        }}
                        data-testid="branch-picker-worktrees"
                      >
                        <FolderGit2Icon
                          size={14}
                          className={styles.actionIcon}
                        />
                        <span className={styles.actionLabel}>
                          {t('branchPicker.action.worktrees')}
                        </span>
                      </button>
                    )}

                    <div className={styles.separator} />
                  </>
                )}

                {filteredRecent.length > 0 && (
                  <BranchSection
                    label={t('branchPicker.section.recent')}
                    sectionKey="recent"
                    collapsed={collapsed.recent}
                    onToggle={toggleSection}
                  >
                    {filteredRecent.map((name) => (
                      <BranchItem
                        key={name}
                        name={name}
                        isHead={name === data.head && !data.detached}
                        onClick={() => void handleCheckout(name)}
                      />
                    ))}
                  </BranchSection>
                )}

                <BranchSection
                  label={t('branchPicker.section.local')}
                  sectionKey="local"
                  collapsed={collapsed.local}
                  onToggle={toggleSection}
                >
                  {filteredLocal.length === 0 ? (
                    <div className={styles.empty}>
                      {t('branchPicker.noBranches')}
                    </div>
                  ) : (
                    filteredLocal.map((b) => (
                      <BranchItem
                        key={b.name}
                        name={b.name}
                        isHead={b.isHead}
                        ahead={b.ahead}
                        behind={b.behind}
                        upstream={b.upstream}
                        onClick={() => void handleCheckout(b.name)}
                      />
                    ))
                  )}
                </BranchSection>

                <BranchSection
                  label={t('branchPicker.section.remote')}
                  sectionKey="remote"
                  collapsed={collapsed.remote}
                  onToggle={toggleSection}
                >
                  {filteredRemote.length === 0 ? (
                    <div className={styles.empty}>
                      {t('branchPicker.noBranches')}
                    </div>
                  ) : (
                    Array.from(remoteGroups.entries()).map(
                      ([remote, branches]) => (
                        <div key={remote}>
                          <div className={styles.remoteGroupLabel}>
                            {remote}
                          </div>
                          {branches.map((b) => {
                            const slash = b.name.indexOf('/');
                            const localName =
                              slash > 0 ? b.name.slice(slash + 1) : b.name;
                            return (
                              <BranchItem
                                key={b.name}
                                name={localName}
                                isHead={false}
                                onClick={() => void handleCheckout(b.name)}
                              />
                            );
                          })}
                        </div>
                      ),
                    )
                  )}
                </BranchSection>

                <BranchSection
                  label={t('branchPicker.section.tags')}
                  sectionKey="tags"
                  collapsed={collapsed.tags}
                  onToggle={toggleSection}
                >
                  {filteredTags.length === 0 ? (
                    <div className={styles.empty}>
                      {t('branchPicker.noTags')}
                    </div>
                  ) : (
                    filteredTags.map((tg) => (
                      <button
                        key={tg.name}
                        type="button"
                        className={styles.item}
                        onClick={() =>
                          void handleCheckout(`refs/tags/${tg.name}`)
                        }
                      >
                        <TagIcon size={13} className={styles.itemIcon} />
                        <span className={styles.itemName}>{tg.name}</span>
                      </button>
                    ))
                  )}
                </BranchSection>
              </>
            )}
          </>
        )}
      </div>

      {pullBlocked ? (
        <div className={styles.pullBlocked}>
          <div className={styles.pullBlockedMessage}>
            {pullBlockedDetail ??
              t(
                checkoutBlocked
                  ? 'branchPicker.checkoutBlocked'
                  : 'branchPicker.pullBlocked',
              )}
          </div>
          {confirmDiscard ? (
            <>
              <div className={styles.pullBlockedHint}>
                {t('branchPicker.pullDiscardConfirm')}
              </div>
              <div className={styles.pullBlockedActions}>
                <button
                  type="button"
                  className={`${styles.pullBlockedButton} ${styles.pullBlockedButtonDanger}`}
                  disabled={!!busyAction}
                  onClick={() => void runDiscardResolution()}
                >
                  {busyAction === discardBusyKey && (
                    <Loader2Icon size={13} className={styles.spin} />
                  )}
                  {t(
                    checkoutBlocked
                      ? 'branchPicker.checkoutDiscardGo'
                      : 'branchPicker.pullDiscardGo',
                  )}
                </button>
                <button
                  type="button"
                  className={styles.pullBlockedButton}
                  disabled={!!busyAction}
                  onClick={() => setConfirmDiscard(false)}
                >
                  {t('branchPicker.cancel')}
                </button>
              </div>
            </>
          ) : (
            <div className={styles.pullBlockedActions}>
              <button
                type="button"
                className={styles.pullBlockedButton}
                disabled={!!busyAction}
                onClick={() => void runStashResolution()}
              >
                {busyAction === stashBusyKey ? (
                  <Loader2Icon size={13} className={styles.spin} />
                ) : (
                  <ArrowDownToLineIcon size={13} />
                )}
                {t(
                  checkoutBlocked
                    ? 'branchPicker.checkoutStash'
                    : 'branchPicker.pullStash',
                )}
              </button>
              {pullBlockedDetail === null && (
                <button
                  type="button"
                  className={`${styles.pullBlockedButton} ${styles.pullBlockedButtonDanger}`}
                  disabled={!!busyAction}
                  onClick={() => setConfirmDiscard(true)}
                >
                  {t(
                    checkoutBlocked
                      ? 'branchPicker.checkoutDiscard'
                      : 'branchPicker.pullDiscard',
                  )}
                </button>
              )}
              <button
                type="button"
                className={styles.pullBlockedButton}
                disabled={!!busyAction}
                onClick={() => clearPullPanel()}
              >
                {t('branchPicker.cancel')}
              </button>
            </div>
          )}
        </div>
      ) : (
        statusMsg && (
          <div
            className={`${styles.statusBar} ${
              statusType === 'error'
                ? styles.statusBarError
                : statusType === 'success'
                  ? styles.statusBarSuccess
                  : statusType === 'warning'
                    ? styles.statusBarWarning
                    : ''
            }`}
          >
            {statusMsg}
          </div>
        )
      )}
    </>
  );

  if (mobileSheet) {
    return (
      <Drawer
        open={open}
        onOpenChange={onOpenChange}
        shouldScaleBackground={false}
      >
        <DrawerTrigger asChild>{children}</DrawerTrigger>
        <DrawerContent
          ref={contentRef}
          aria-describedby={undefined}
          data-web-shell-branch-picker-sheet
          overlayProps={{ className: BRANCH_PICKER_SHEET_Z_CLASS }}
          // Override vaul's runtime-injected unlayered `[data-vaul-drawer]{touch-action:none}`
          // so native vertical touch scrolling works inside the sheet on iOS/Android.
          style={{ touchAction: 'pan-y' }}
          className={`${BRANCH_PICKER_SHEET_Z_CLASS} ${styles.sheet} max-h-[min(85dvh,calc(100dvh-var(--web-shell-visual-viewport-inset-bottom,0px)-16px))]! pb-[max(1rem,env(safe-area-inset-bottom))]`}
          onClick={(e) => e.stopPropagation()}
          onOpenAutoFocus={(e) => e.preventDefault()}
          onEscapeKeyDown={handleEscapeKeyDown}
        >
          <DrawerTitle className="sr-only">
            {view === 'remotes'
              ? t('branchPicker.remotes.title')
              : t('branchPicker.search')}
          </DrawerTitle>
          <div
            ref={sheetBodyRef}
            tabIndex={-1}
            className={styles.sheetBody}
            data-vaul-no-drag
          >
            {pickerBody}
          </div>
          <div className={styles.sheetFooter}>
            <Button
              className="w-full"
              data-web-shell-branch-picker-sheet-done
              onClick={() => onOpenChange(false)}
            >
              {t('common.done')}
            </Button>
          </div>
        </DrawerContent>
      </Drawer>
    );
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent
        ref={contentRef}
        className={styles.picker}
        side={side}
        align="start"
        sideOffset={4}
        // The content is portaled out of the composer, but React synthetic
        // clicks still bubble through the React tree to the composer
        // surface's onClick, which calls core.focus() and steals focus out
        // of the popover — Radix then dismisses it via focus-outside.
        // Stop the bubble so clicks inside keep focus in the popover
        // (mirrors the GitModePopover / ToolbarPopover pattern).
        onClick={(e) => e.stopPropagation()}
        onPointerDownOutside={(e) => {
          if (contentRef.current?.contains(e.target as Node)) {
            e.preventDefault();
          }
        }}
        // Escape leaves the nested remotes view first; only a second Escape
        // (from the branches view) dismisses the whole popover, so the typed
        // add draft is not destroyed by the key that means "go back". An
        // armed remove confirm gets its own tier first: the universal
        // cancel disarms the destructive confirm instead of throwing the
        // user out of the view.
        onEscapeKeyDown={handleEscapeKeyDown}
      >
        {pickerBody}
      </PopoverContent>
    </Popover>
  );
}

function ActionHintLabel({
  hint,
  block,
}: {
  hint?: ActionHint;
  block?: boolean;
}) {
  if (!hint) return null;
  return (
    <span
      className={block ? styles.actionHintBlock : styles.actionHint}
      data-tone={hint.tone}
      data-testid="branch-picker-action-hint"
    >
      {hint.text}
    </span>
  );
}

function BranchSection({
  label,
  sectionKey: _key,
  collapsed,
  onToggle,
  children,
}: {
  label: string;
  sectionKey: SectionKey;
  collapsed: boolean;
  onToggle: (key: SectionKey) => void;
  children: React.ReactNode;
}) {
  return (
    <div className={styles.section}>
      <button
        type="button"
        className={styles.sectionHeader}
        aria-expanded={!collapsed}
        onClick={() => onToggle(_key)}
      >
        <ChevronRightIcon
          size={12}
          className={`${styles.sectionChevron} ${
            collapsed ? styles.sectionChevronCollapsed : ''
          }`}
        />
        {label}
      </button>
      {!collapsed && children}
    </div>
  );
}

function BranchItem({
  name,
  isHead,
  ahead,
  behind,
  upstream,
  onClick,
}: {
  name: string;
  isHead: boolean;
  ahead?: number;
  behind?: number;
  upstream?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`${styles.item} ${isHead ? styles.itemActive : ''}`}
      onClick={onClick}
    >
      {isHead ? (
        <StarIcon
          size={13}
          className={`${styles.itemIcon} ${styles.itemStar}`}
        />
      ) : (
        <GitBranchIcon size={13} className={styles.itemIcon} />
      )}
      <span className={styles.itemName}>{name}</span>
      <span className={styles.itemMeta}>
        {(ahead ?? 0) > 0 || (behind ?? 0) > 0 ? (
          <span className={styles.itemAheadBehind}>
            {(ahead ?? 0) > 0 && <span>↑{ahead}</span>}
            {(behind ?? 0) > 0 && <span>↓{behind}</span>}
          </span>
        ) : null}
        {upstream && <span className={styles.itemUpstream}>{upstream}</span>}
        {isHead && <CheckIcon size={12} />}
      </span>
    </button>
  );
}

function RemotesView({
  remotes,
  totalCount,
  skeletonGroups,
  loading,
  error,
  busyAction,
  removingName,
  confirmRemove,
  onConfirmRemove,
  onRemove,
  name,
  url,
  onNameChange,
  onUrlChange,
  onAdd,
  onBack,
}: {
  remotes: DaemonGitRemoteInfo[];
  /** Pre-search count, so a filtered-to-empty list does not claim the
   * repository has no remotes at all. */
  totalCount: number;
  /** TR39 skeleton → row count over the UNFILTERED list: a search that
   * isolates one twin must not strip the survivor's collision marker. */
  skeletonGroups: ReadonlyMap<
    string,
    {
      count: number;
      allAscii: boolean;
      skeletonAscii: boolean;
      allCanonical: boolean;
      caseTwins: ReadonlyMap<string, number>;
    }
  >;
  loading: boolean;
  error: string | null;
  busyAction: string | null;
  removingName: string | null;
  confirmRemove: string | null;
  onConfirmRemove: (name: string) => void;
  onRemove: (name: string) => void;
  name: string;
  url: string;
  onNameChange: (value: string) => void;
  onUrlChange: (value: string) => void;
  onAdd: () => void;
  onBack: () => void;
}) {
  const { t } = useI18n();
  const backRef = useRef<HTMLButtonElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  // The view replaces the branch list, so focus must land inside it rather
  // than on the unmounted rows' former position (document.body).
  useEffect(() => {
    backRef.current?.focus();
  }, []);
  return (
    <>
      <div className={styles.remotesHeader}>
        <button
          type="button"
          ref={backRef}
          className={styles.backButton}
          onClick={onBack}
          aria-label={t('branchPicker.remotes.back')}
          data-testid="remotes-back"
        >
          <ArrowLeftIcon size={14} className="rtl:-scale-x-100" />
        </button>
        <span className={styles.remotesTitle}>
          {t('branchPicker.remotes.title')}
        </span>
      </div>
      {loading && (
        <div className={styles.loading}>
          {t('branchPicker.remotes.loading')}
        </div>
      )}
      {error && <div className={styles.empty}>{error}</div>}
      {!loading && !error && (
        <>
          {remotes.length === 0 ? (
            <div className={styles.empty}>
              {totalCount === 0
                ? t('branchPicker.remotes.empty')
                : t('branchPicker.remotes.noMatches')}
            </div>
          ) : (
            remotes.map((r) => {
              const displayName = sanitizeRemoteDisplay(r.name);
              // A config-held name can sanitize to the same text as a
              // sibling row (origin vs ori\u200bgin): flag every row whose
              // rendered text differs from its raw name, and carry the
              // escaped raw name into the tooltip and the aria-labels so
              // two lookalikes never present one identity. CSS also
              // collapses edge and repeated whitespace out of the inked
              // text, so a name differing only by whitespace (origin vs
              // "origin ") flags the same way. Four more structural
              // arms, because the class list alone has no last corner:
              // canonical-equivalence twins (an NFD name inks like its
              // NFC twin), a name mixing scripts (any Latin + non-Latin
              // mix — the Cyrillic-`о` homoglyph is the motivating
              // shape, but the arm is script-mixing generally, in the
              // conservative direction), a name carrying U+FFFC/U+FFFD
              // (VISIBLE Common-script stand-ins both per-property
              // arms miss), and the TR39
              // skeleton collision below (an ink-identical twin INSIDE
              // Latin/Common, like a ligature — the table closes what
              // per-property arms cannot enumerate). The first three
              // mark the UNUSUAL row; the collision marks per its four
              // disjuncts — a plain sibling row stays unmarked.
              // URLs are a bounded ASCII-only surface (RFC 3986: anything
              // else is percent-encoded/punycoded), so a non-ASCII byte in
              // one is a homoglyph or garbage — fail closed: the row
              // marks and the tooltip spells every such character out.
              const fetchNonAscii = /[^\x20-\x7E]/.test(r.fetchUrl);
              const pushNonAscii = /[^\x20-\x7E]/.test(r.pushUrl);
              const nfcName = r.name.normalize('NFC');
              const mixedScripts =
                /\p{Script=Latin}/u.test(r.name) &&
                /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(
                  r.name,
                );
              // U+FFFC OBJECT REPLACEMENT CHARACTER is the corner both
              // per-property arms miss: a VISIBLE Common-script symbol,
              // so neither the invisible class nor script-mixing fires,
              // yet it renders as a stand-in glyph a sibling name may
              // carry the real character for.
              const placeholderChar = PLACEHOLDER_CHAR.test(r.name);
              // The table-driven fold's half: a sibling's skeleton
              // matches while the raw name differs (the ligature twin).
              // The row carrying the non-canonical spelling marks — raw
              // ≠ skeleton — keeping the house polarity: the canonical
              // sibling row stays plain.
              const skeleton = remoteNameSkeleton(r.name);
              // Lookup mirrors the group key (sanitized fold); `skeleton`
              // above stays RAW because the polarity arm compares it to
              // the raw name.
              const group = skeletonGroups.get(
                remoteNameSkeleton(displayName).toLowerCase(),
              );
              // For an all-printable-ASCII group the "raw ≠ skeleton"
              // test carries no evidence about which spelling is the
              // impostor (the table's `m → rn` expansion makes the
              // LEGITIMATE `main` the deviant-looking side), so both
              // rows mark; a group carrying a non-ASCII member keeps
              // the odd-character polarity (the visible evidence) —
              // EXCEPT when the group's skeleton is itself non-ASCII
              // and the variance is a table fold, not canonical: there
              // the fixed-point row (a prototype-script twin like
              // Arabic ةة against Latin öö) carries no visible oddity
              // either, so the same evidentiary failure applies and
              // both rows mark. Pure canonical variance (NFD/NFC
              // twins) keeps the single-row polarity. Both halves read
              // in CASEFOLD space, matching the group key: a row whose
              // skeleton differs from its raw name only by case is the
              // canonical spelling of its class, not an impostor.
              const skeletonCollision =
                (group?.count ?? 0) > 1 &&
                (skeleton.toLowerCase() !== r.name.toLowerCase() ||
                  (group?.allAscii ?? false) ||
                  (group?.caseTwins?.get(displayName.toLowerCase()) ?? 0) > 1 ||
                  (!(group?.skeletonAscii ?? true) &&
                    !(group?.allCanonical ?? false)));
              const nameUnusual =
                displayName !== r.name ||
                r.name.replace(/\s+/g, ' ').trim() !== r.name ||
                nfcName !== r.name ||
                mixedScripts ||
                placeholderChar ||
                skeletonCollision;
              const hiddenChars = nameUnusual || fetchNonAscii || pushNonAscii;
              // The marker copy keys on the evidence: a row marked ONLY
              // by a skeleton collision inside printable ASCII (the
              // table folds 1→l, m→rn) has nothing hidden —
              // "(lookalike name)" names it, and the tooltip's escapes
              // spell the fold-covered code points.
              const asciiSkeletonOnly =
                skeletonCollision &&
                displayName === r.name &&
                r.name.replace(/\s+/g, ' ').trim() === r.name &&
                nfcName === r.name &&
                !mixedScripts &&
                !fetchNonAscii &&
                !pushNonAscii &&
                !/[^\x20-\x7E]/.test(r.name);
              // A row marked ONLY by the placeholder arm carries a
              // VISIBLE stand-in glyph (U+FFFC/U+FFFD), not an invisible
              // character — "(lookalike name)" names that evidence, and
              // the tooltip's escapes spell the glyph out.
              const placeholderOnly =
                placeholderChar &&
                displayName === r.name &&
                r.name.replace(/\s+/g, ' ').trim() === r.name &&
                nfcName === r.name &&
                !mixedScripts &&
                !fetchNonAscii &&
                !pushNonAscii &&
                !skeletonCollision;
              // The marker's visible part shows the name as CSS inks it
              // (whitespace collapsed, edges trimmed) so the raw name's
              // padding does not double the separator before the marker;
              // the raw name itself is in the tooltip/aria escapes.
              const visibleName = displayName.replace(/\s+/g, ' ').trim();
              const rowName = hiddenChars
                ? visibleName
                  ? `${visibleName} ${t(
                      asciiSkeletonOnly || placeholderOnly
                        ? 'branchPicker.remotes.lookalikeName'
                        : 'branchPicker.remotes.hiddenChars',
                    )}`
                  : t('branchPicker.remotes.invisibleName')
                : displayName;
              // The escaped tail exists to disambiguate the NAME; a row
              // marked only for a URL homoglyph has a clean name, and
              // appending it would stutter in screen readers. A skeleton
              // row's ambiguity can live in printable ASCII, so its
              // escape spells the fold-covered code points too — always
              // differing from the raw name there.
              const skeletonEscape = escapeSkeletonNameChars(r.name);
              const escapedName = nameUnusual
                ? skeletonCollision
                  ? skeletonEscape !== r.name
                    ? skeletonEscape
                    : undefined
                  : escapeNameChars(
                      r.name,
                      nfcName !== r.name || mixedScripts || placeholderChar,
                    )
                : undefined;
              const ariaName = escapedName
                ? `${rowName} ${escapedName}`
                : rowName;
              const fetchDisplay = sanitizeRemoteDisplay(r.fetchUrl);
              const pushDisplay = sanitizeRemoteDisplay(r.pushUrl);
              // Same lookalike treatment as the name: two URLs that differ
              // only by invisible characters OR whitespace must not
              // tooltip identically (CSS collapses the latter out of the
              // inked text, so the tooltip carries the escapes).
              const fetchTitle = fetchNonAscii
                ? escapeNameChars(r.fetchUrl, true)
                : fetchDisplay === r.fetchUrl &&
                    r.fetchUrl.replace(/\s+/g, ' ').trim() === r.fetchUrl
                  ? fetchDisplay
                  : escapeNameChars(r.fetchUrl);
              const pushTitle = pushNonAscii
                ? escapeNameChars(r.pushUrl, true)
                : pushDisplay === r.pushUrl &&
                    r.pushUrl.replace(/\s+/g, ' ').trim() === r.pushUrl
                  ? pushDisplay
                  : escapeNameChars(r.pushUrl);
              const extras = remoteExtras(r, t);
              return (
                <div
                  key={r.name}
                  className={styles.remoteRow}
                  data-testid="remote-row"
                >
                  <GlobeIcon size={13} className={styles.itemIcon} />
                  <span
                    className={styles.remoteName}
                    title={escapedName ?? displayName}
                    data-testid="remote-name"
                  >
                    {rowName}
                  </span>
                  {extras && (
                    <span
                      className={styles.remoteBadge}
                      title={extras}
                      data-testid="remote-badge"
                    >
                      {extras}
                    </span>
                  )}
                  <span
                    className={styles.remoteUrl}
                    data-testid="remote-url"
                    title={
                      r.pushUrl !== r.fetchUrl
                        ? `${t('branchPicker.remotes.urlTooltipFetch', { url: fetchTitle })}\n${t('branchPicker.remotes.urlTooltipPush', { url: pushTitle })}`
                        : fetchTitle
                    }
                  >
                    {fetchDisplay}
                  </span>
                  <button
                    type="button"
                    className={`${styles.remoteRemove} ${
                      confirmRemove === r.name ? styles.remoteRemoveConfirm : ''
                    }`}
                    disabled={!!busyAction}
                    onClick={() =>
                      confirmRemove === r.name
                        ? onRemove(r.name)
                        : onConfirmRemove(r.name)
                    }
                    aria-label={
                      confirmRemove === r.name
                        ? t('branchPicker.remotes.removeConfirmFor', {
                            name: ariaName,
                            extras,
                          })
                        : t('branchPicker.remotes.remove', {
                            name: ariaName,
                          })
                    }
                    data-testid={`remote-remove-${r.name}`}
                  >
                    {busyAction === 'remoteRemove' &&
                    removingName === r.name ? (
                      <Loader2Icon size={13} className={styles.spin} />
                    ) : confirmRemove === r.name ? (
                      t('branchPicker.remotes.removeConfirm')
                    ) : (
                      <Trash2Icon size={13} />
                    )}
                  </button>
                </div>
              );
            })
          )}
          <div className={styles.addRemoteForm} data-testid="remote-add-form">
            <input
              ref={nameInputRef}
              className={styles.inlineInputField}
              placeholder={t('branchPicker.remotes.namePlaceholder')}
              value={name}
              disabled={!!busyAction}
              onChange={(e) => onNameChange(e.target.value)}
              onKeyDown={(e) => {
                // An IME-owned Enter commits the composition, not the
                // form (WebKit marks it keyCode 229 while isComposing is
                // still false — the house guard shape).
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229)
                  return;
                if (e.key !== 'Enter') return;
                if (name.trim() && url.trim()) {
                  onAdd();
                  return;
                }
                // The key is labelled Next, so it must advance to the URL
                // field rather than do nothing while that field is blank.
                if (name.trim()) urlInputRef.current?.focus();
              }}
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              enterKeyHint="next"
              data-testid="remote-add-name"
            />
            <input
              ref={urlInputRef}
              className={styles.inlineInputField}
              placeholder={t('branchPicker.remotes.urlPlaceholder')}
              value={url}
              disabled={!!busyAction}
              onChange={(e) => onUrlChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229)
                  return;
                if (e.key !== 'Enter') return;
                if (name.trim() && url.trim()) {
                  onAdd();
                } else if (url.trim() && !name.trim()) {
                  nameInputRef.current?.focus();
                }
              }}
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              enterKeyHint="done"
              data-testid="remote-add-url"
            />
            <button
              type="button"
              className={styles.addRemoteButton}
              disabled={!!busyAction || !name.trim() || !url.trim()}
              onClick={onAdd}
              data-testid="remote-add-submit"
            >
              {busyAction === 'remoteAdd' ? (
                <Loader2Icon size={13} className={styles.spin} />
              ) : (
                <PlusIcon size={13} />
              )}
              {t('branchPicker.remotes.add')}
            </button>
          </div>
        </>
      )}
    </>
  );
}

/**
 * What removal would destroy beyond the URL the row shows: git deletes the
 * whole `remote.<name>` section, and re-adding restores only the URL and
 * git's default refspec. Surfaced on the row so the two-click confirm names
 * the consequence instead of certifying a lossless round trip.
 */
function remoteExtras(
  r: DaemonGitRemoteInfo,
  t: ReturnType<typeof useI18n>['t'],
): string {
  const parts: string[] = [];
  // The filter is destroyed by removal even when the promisor flag itself
  // is unset, so the badge gates on either half of the pair.
  if (r.promisor || r.partialCloneFilter) {
    parts.push(
      r.partialCloneFilter
        ? t('branchPicker.remotes.partialClone', {
            // Config-sourced string: sanitize at the render boundary like
            // every other value on the row.
            filter: sanitizeRemoteDisplay(r.partialCloneFilter),
          })
        : t('branchPicker.remotes.promisor'),
    );
  }
  if (r.customRefspec) parts.push(t('branchPicker.remotes.customRefspec'));
  if (r.extraFetchUrls > 0 || r.extraPushUrls > 0) {
    parts.push(
      t('branchPicker.remotes.extraUrls', {
        count: r.extraFetchUrls + r.extraPushUrls,
      }),
    );
  }
  if (r.otherSettings > 0) {
    parts.push(
      t('branchPicker.remotes.otherSettings', { count: r.otherSettings }),
    );
  }
  return parts.join(' · ');
}
