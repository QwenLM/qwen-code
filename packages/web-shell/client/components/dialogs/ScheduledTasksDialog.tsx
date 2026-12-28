/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { createPortal } from 'react-dom';
import {
  Clock3Icon,
  EllipsisIcon,
  HourglassIcon,
  MessageSquarePlusIcon,
  MessagesSquareIcon,
  PencilIcon,
  PlayIcon,
  TimerIcon,
  Trash2Icon,
  WebhookIcon,
} from 'lucide-react';
import {
  useWorkspace,
  useWorkspaceActions,
  type DaemonAutofixPrWatch,
  type DaemonLoopWakeup,
  type DaemonScheduledTask,
  type DaemonScheduledTaskRun,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonChannelDelivery,
  DaemonExtensionEntry,
  DaemonWorkspaceCapability,
  DaemonWorkspaceMcpServerStatus,
  DaemonWorkspaceSkillStatus,
  DaemonSessionSummary,
  DaemonSessionGroup,
  DaemonSessionGroupPresetColor,
} from '@qwen-code/sdk/daemon';
import { sanitizeDisplayText } from '../../hooks/useAtMentionMenu';
import { isDiagnosticMcpServerRow } from '../../hooks/mcp-status-row-filter';
import {
  isTaggedAbortError,
  runScheduledTaskManually,
} from '../../utils/scheduledTaskManualRun';
import { useI18n } from '../../i18n';
import { useWebShellPortalRoot } from '../../portalRoot';
import { getComposerTagIconUrl } from '../../utils/composerTag';
import { cssUrlValue } from '../../utils/cssUrlVar';
import { isFocusUnclaimed } from '../../utils/dom';
import { formatClockTime } from '../../utils/formatDateTime';
import { getModelDisplayName } from '../../utils/modelDisplay';
import { workspaceLabel, workspaceLabelForCwd } from '../../utils/workspace';
import { WorkspacePill } from '../WorkspacePill';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { DialogShell } from './DialogShell';
import { ScheduledTaskStatus } from './ScheduledTaskStatus';
import { ScheduledTaskDeliveryFields } from './ScheduledTaskDeliveryFields';
import { ScheduledTaskWebhookDialog } from './ScheduledTaskWebhookDialog';
import {
  SCHEDULED_TASK_TEMPLATES,
  type ScheduledTaskTemplate,
} from './scheduled-task-templates';
import {
  buildCron,
  describeCron,
  describeLastRun,
  formatCountdown,
  parseCronToBuilder,
  DEFAULT_BUILDER,
  type BuilderState,
  type Frequency,
  type TranslateFn,
} from './scheduledTasksSchedule';
import { useScheduledTaskList } from './ScheduledTaskListControls';
import styles from './ScheduledTasksDialog.module.css';
import { AutofixPrWatchSummary } from '../autofixPr/AutofixPrWatchSummary';
import { useAutofixPrOptional } from '../autofixPr/AutofixPrContext';
import {
  autofixPrWatchesKey,
  useAutofixPrWatches,
} from '../../hooks/useAutofixPrWatches';
import {
  parseAutofixPrTick,
  stopCommand,
  watchOfTask,
} from '../../utils/autofixPrWatches';

/** Localized absolute timestamp, resilient to a bad epoch value. */
function safeLocaleString(ms: number): string {
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(ms);
  }
}

function describeRun(run: DaemonScheduledTaskRun, t: TranslateFn) {
  const kind = t(
    run.kind === 'catch-up'
      ? 'scheduledTasks.runKind.catchUp'
      : run.kind === 'manual'
        ? 'scheduledTasks.runKind.manual'
        : 'scheduledTasks.runContext.trigger.scheduled',
  );
  return (
    <>
      <span>
        {safeLocaleString(run.at)} · {kind}
      </span>
      {run.withheld && <span>{t('scheduledTasks.runDiag.withheld')}</span>}
      {run.gate === 'failed' && (
        <span>{t('scheduledTasks.runDiag.gateFailed')}</span>
      )}
      {run.gate === 'blocked' && (
        <span>{t('scheduledTasks.runDiag.gateBlocked')}</span>
      )}
      {run.sessionDispatchFailed && (
        <span>
          {t(
            run.sessionId
              ? 'scheduledTasks.runKind.sessionDispatchFallback'
              : 'scheduledTasks.runKind.sessionDispatchFailed',
          )}
        </span>
      )}
    </>
  );
}

/** The card's gate line: "quiet ×41 · last delivered … · 0 failures",
 * led by the outcome and its reason while the gate fails or is blocked —
 * a blocked gate does not clear by itself, a failing command may. */
function describeGateStatus(
  status: DaemonScheduledTask['gateStatus'],
  t: TranslateFn,
): string {
  if (!status) return t('scheduledTasks.gate.notRunYet');
  const counts = t('scheduledTasks.gate.status', {
    quiet: status.quietSinceDelivery,
    delivered:
      status.lastDeliveredAt !== undefined
        ? safeLocaleString(status.lastDeliveredAt)
        : t('scheduledTasks.gate.neverDelivered'),
    failures: status.consecutiveFailures,
  });
  if (status.lastOutcome !== 'failed' && status.lastOutcome !== 'blocked') {
    return counts;
  }
  const outcome = t(
    status.lastOutcome === 'blocked'
      ? 'scheduledTasks.gate.lastBlocked'
      : 'scheduledTasks.gate.lastFailed',
  );
  const reason = status.lastError ? `: ${status.lastError}` : '';
  return `${outcome}${reason} · ${counts}`;
}

interface ScheduledTasksDialogProps {
  /** Manual "run now": execute the task's prompt in its bound session (so it
   * lands in the same transcript as its scheduled runs), or in the current
   * session for an unbound task. The App wiring switches to that session. */
  onRunPrompt: (
    prompt: string,
    sessionId: string | null,
    /** The task's workspace, on a multi-workspace page: its session is
     * restored there, not in the current conversation's. */
    workspaceCwd?: string,
  ) => void | Promise<void>;
  /** Switch to the chat view with the composer primed to describe a task, so
   * the agent can create it conversationally via its cron_create tool. */
  onCreateViaChat: () => void;
  /** Open a task's bound session — its transcript IS the task's run history.
   * When absent, tasks fall back to the inline fire-timestamp list. */
  onOpenSession?: (sessionId: string, workspaceCwd?: string) => void;
  /** Registered workspaces from daemon capabilities.
   * When more than one is present the page aggregates every trusted workspace's
   * tasks (each card tagged with its workspace) and the New-task form offers a
   * workspace picker. Absent or a single entry → the plain primary-only view. */
  workspaces?: DaemonWorkspaceCapability[];
  /** Explicit primary cwd for capabilities without a workspace list. */
  primaryWorkspaceCwd?: string;
  /** Forces all task operations through this workspace's route. */
  lockedWorkspace?: DaemonWorkspaceCapability;
  currentSession?: DaemonSessionSummary;
  currentSessionSchedulingAvailable?: boolean;
  /** The daemon advertises `scheduled_task_gate`: the form offers a gate
   * command and the request carries it. An older daemon would drop the field
   * silently, so it is never sent without the capability. */
  gateAvailable?: boolean;
  deliveryAvailable?: boolean;
  multiDeliveryAvailable?: boolean;
  observedContactsAvailable?: boolean;
  /** The daemon advertises `scheduled_task_webhooks`: each task card offers
   * external webhook trigger configuration and delivery history. */
  webhooksAvailable?: boolean;
  /** The daemon advertises `autofix_pr_watches`: the card of an
   * `/autofix-pr` watch's task shows the watch's state, and can stop it. */
  autofixPrWatchesAvailable?: boolean;
  /** Re-read live App state after refresh, before a manual run consumes a
   * one-shot or dispatches a fresh-session attempt that must be refused. */
  shouldRefuseManualRun?: (task: DaemonScheduledTask) => boolean;
  overloadDetail?: string;
  onOverloadRefused?: () => void;
  isTaskDeleted?: (task: {
    id: string;
    workspaceId?: string;
    sessionId?: string | null;
  }) => boolean;
  onTaskDeleted?: (task: {
    id: string;
    workspaceId?: string;
    sessionId?: string | null;
  }) => void;
  onTaskMutated?: (task?: {
    workspaceId?: string;
    sessionId?: string | null;
  }) => void;
  /** Pending one-shot loop wakeups (session-only, not persisted tasks),
   * aggregated by the App from the daemon's `GET /scheduled-tasks` `wakeups`
   * field; an older daemon without the field yields an empty map. */
  loopWakeups?: Map<string, DaemonLoopWakeup>;
  /** Sessions whose wakeup status the daemons could not read on the last
   * poll (sum of the per-workspace `wakeupsSkipped` counts). > 0 marks the
   * section as a partial read: an unreadable session's row is missing while
   * its loop is still armed (the sibling Goals surface models this with
   * its `droppedCount`). */
  loopWakeupSkipped?: number;
  /** Session names to join onto wakeup rows by session id; absent ids fall
   * back to the id's first characters. */
  loopWakeupSessionNames?: Map<string, string>;
  /** Trusted Live ("Conversations") workspaces. The App's wakeup fan-out
   * polls them like any other workspace, so a page must show their wakeups
   * (and badge them in the aggregate view) or a loop armed in a Live
   * conversation stays visible in the sidebar/header but absent here. */
  liveWorkspaces?: DaemonWorkspaceCapability[];
  onError: (error: unknown, fallback: string) => void;
}

/** The workspace a task's session is restored in, as an argument: only on
 * a page that tags tasks with theirs (several workspaces, or a locked one). */
function inWorkspace(task: DaemonScheduledTask): [] | [string] {
  return task.workspaceCwd !== undefined ? [task.workspaceCwd] : [];
}

function renderWorkspacePill(
  cwd: string,
  candidates: readonly DaemonWorkspaceCapability[],
) {
  return (
    <WorkspacePill cwd={cwd} label={workspaceLabelForCwd(cwd, candidates)} />
  );
}

/** Durable compatibility records may share an id within a workspace when they
 * belong to different sessions. Keep their card state separate as well. */
function taskKey(task: DaemonScheduledTask): string {
  return taskDeletionKey(task);
}

function taskDeletionKey(task: DaemonScheduledTask): string {
  return JSON.stringify([
    task.workspaceId ?? null,
    task.sessionId ?? null,
    task.id,
  ]);
}

const FREQUENCIES: Frequency[] = [
  'daily',
  'weekdays',
  'weekly',
  'hourly',
  'minutes',
  'custom',
];

// Divisors of 60 only: a non-divisor `*/N` is anchored to the hour and fires
// more often than "every N minutes" implies, so the picker offers only values
// that actually mean "every N minutes".
const MINUTE_INTERVALS = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30];
// The largest delay window.setTimeout handles without 32-bit overflow (~24.8
// days); larger values fire immediately.
const MAX_SET_TIMEOUT_MS = 2_147_483_647;
// A task past its nextRunAt reports the same past value on every fetch. Reload
// promptly this many times (to catch a just-fired task advancing), then fall
// back to the slow lane so a permanently-stuck task can't spin a 1 Hz GET loop.
const PAST_DUE_FAST_RELOADS = 3;
const OVERDUE_RELOAD_INTERVAL_MS = 30_000;
const MAX_PROMPT_LENGTH = 100_000;
const CREATE_GROUP_VALUE = '__create_group__';
const AT_REFERENCE_UNSAFE_CHARS = /[^\p{L}\p{N}_.-]/gu;
const PROMPT_REFERENCE_TOKEN =
  /(^|[\s])(@(?:ext|mcp):(?:\\.[^\s\\]*|[^\s\\])+|\/(?:\\.[^\s\\/]*|[^\s\\/])+)(?=$|\s)/gu;
const REFERENCE_PICKER_THEME_VARS = [
  '--background',
  '--foreground',
  '--muted',
  '--muted-foreground',
  '--border',
  '--error-color',
  '--font-mono',
];

type PromptTagKind = 'extension' | 'skill' | 'mcp';

interface PromptReferenceItem {
  id: string;
  kind: PromptTagKind;
  label: string;
  tagLabel?: string;
  description?: string;
  insertText: string;
}

interface ReferencePickerPosition {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
}

function escapeAtReferenceText(ref: string): string {
  return ref.replace(AT_REFERENCE_UNSAFE_CHARS, '\\$&');
}

function unescapeReferenceText(ref: string): string {
  return ref.replace(/\\(.)/g, '$1');
}

function promptReferenceItemFromToken(
  token: string,
): PromptReferenceItem | null {
  if (token.startsWith('@ext:')) {
    const label = unescapeReferenceText(token.slice('@ext:'.length));
    return {
      id: `extension:${label}`,
      kind: 'extension',
      label,
      insertText: token,
    };
  }
  if (token.startsWith('@mcp:')) {
    const label = unescapeReferenceText(token.slice('@mcp:'.length));
    return {
      id: `mcp:${label}`,
      kind: 'mcp',
      label,
      insertText: token,
    };
  }
  if (token.startsWith('/')) {
    const label = unescapeReferenceText(token.slice(1));
    if (!label) return null;
    return {
      id: `skill:${label}`,
      kind: 'skill',
      label,
      insertText: token,
    };
  }
  return null;
}

function extensionDescription(extension: DaemonExtensionEntry) {
  if (extension.displayName && extension.displayName !== extension.name) {
    return extension.displayName;
  }
  return extension.description;
}

function skillDescription(skill: DaemonWorkspaceSkillStatus) {
  return skill.description || skill.argumentHint || skill.level;
}

function mcpDescription(server: DaemonWorkspaceMcpServerStatus) {
  return server.description || server.mcpStatus;
}

function textFromPromptNode(node: ChildNode): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent ?? '';
  }
  if (!(node instanceof HTMLElement)) return '';

  const serialized = node.dataset.promptTagSerialized;
  if (serialized) return serialized;
  if (node.tagName === 'BR') return '\n';

  let text = '';
  node.childNodes.forEach((child) => {
    text += textFromPromptNode(child);
  });
  return node.tagName === 'DIV' || node.tagName === 'P' ? `${text}\n` : text;
}

function textFromPromptChildren(root: ParentNode): string {
  let text = '';
  root.childNodes.forEach((node) => {
    text += textFromPromptNode(node);
  });
  return text;
}

function normalizePromptText(text: string): string {
  return text.replace(/\u00a0/g, ' ').replace(/\n$/, '');
}

function textFromPromptEditor(root: HTMLElement): string {
  return normalizePromptText(textFromPromptChildren(root));
}

function textFromPromptFragment(fragment: DocumentFragment): string {
  return normalizePromptText(textFromPromptChildren(fragment));
}

function clearPromptEditor(root: HTMLElement) {
  while (root.firstChild) root.removeChild(root.firstChild);
}

function appendPromptText(root: HTMLElement, text: string) {
  if (text) root.appendChild(document.createTextNode(text));
}

function setPromptEditorText(
  root: HTMLElement,
  text: string,
  removeLabel: string,
) {
  clearPromptEditor(root);
  if (!text) return;
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    if (index > 0) root.appendChild(document.createElement('br'));
    appendPromptLine(root, line, removeLabel);
  });
}

function normalizePromptEditor(root: HTMLElement, removeLabel: string): string {
  let next = textFromPromptEditor(root);
  if (next.length > MAX_PROMPT_LENGTH) {
    next = next.slice(0, MAX_PROMPT_LENGTH);
    setPromptEditorText(root, next, removeLabel);
  } else if (next.trim().length === 0) {
    clearPromptEditor(root);
    next = '';
  }
  return next;
}

function insertPlainPromptText(root: HTMLElement, text: string) {
  const remaining = MAX_PROMPT_LENGTH - textFromPromptEditor(root).length;
  if (remaining <= 0) return;
  document.execCommand('insertText', false, text.slice(0, remaining));
}

function selectedPromptText(root: HTMLElement): {
  selection: Selection;
  text: string;
} | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return null;
  return {
    selection,
    text: textFromPromptFragment(range.cloneContents()),
  };
}

function makePromptTagElement(
  item: PromptReferenceItem,
  removeLabel: string,
): HTMLElement {
  const tag = document.createElement('span');
  tag.className = styles.promptTag;
  tag.contentEditable = 'false';
  tag.dataset.promptTagSerialized = item.insertText.trim();

  const iconUrl = getComposerTagIconUrl(item.kind);
  if (iconUrl) {
    const icon = document.createElement('span');
    icon.className = styles.promptTagIcon;
    icon.style.setProperty('--composer-tag-icon-url', cssUrlValue(iconUrl));
    icon.setAttribute('aria-hidden', 'true');
    tag.appendChild(icon);
  }

  const value = document.createElement('span');
  value.className = styles.promptTagValue;
  value.textContent = item.tagLabel ?? item.label;
  tag.appendChild(value);

  const remove = document.createElement('span');
  remove.className = styles.promptTagRemove;
  remove.setAttribute('role', 'button');
  remove.tabIndex = -1;
  remove.dataset.promptTagRemove = '';
  remove.setAttribute('aria-label', `${removeLabel} ${item.label}`);
  tag.appendChild(remove);
  return tag;
}

function appendPromptLine(
  root: HTMLElement,
  line: string,
  removeLabel: string,
) {
  let cursor = 0;
  PROMPT_REFERENCE_TOKEN.lastIndex = 0;
  for (const match of line.matchAll(PROMPT_REFERENCE_TOKEN)) {
    const [matched, prefix, token] = match;
    const index = match.index ?? 0;
    const item = promptReferenceItemFromToken(token);
    if (!item) continue;
    appendPromptText(root, line.slice(cursor, index));
    appendPromptText(root, prefix);
    root.appendChild(makePromptTagElement(item, removeLabel));
    cursor = index + matched.length;
  }
  appendPromptText(root, line.slice(cursor));
}

function insertPromptTagElement(
  root: HTMLElement,
  item: PromptReferenceItem,
  removeLabel: string,
) {
  const selection = window.getSelection();
  const tag = makePromptTagElement(item, removeLabel);
  const spacer = document.createTextNode(' ');

  if (textFromPromptEditor(root).trim().length === 0) {
    clearPromptEditor(root);
  }

  const lastText = root.lastChild?.textContent ?? '';
  if (root.childNodes.length > 0 && !/\s$/.test(lastText)) {
    root.appendChild(document.createTextNode(' '));
  }
  root.appendChild(tag);
  root.appendChild(spacer);

  const range = document.createRange();
  range.setStartAfter(spacer);
  range.collapse(true);
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function removePromptTag(tag: HTMLElement) {
  const parent = tag.parentElement;
  const previous = tag.previousSibling;
  const next = tag.nextSibling;
  tag.remove();

  if (
    next?.nodeType === Node.TEXT_NODE &&
    /^[ \u00a0]/.test(next.textContent ?? '')
  ) {
    next.textContent = (next.textContent ?? '').slice(1);
  } else if (
    previous?.nodeType === Node.TEXT_NODE &&
    /[ \u00a0]$/.test(previous.textContent ?? '')
  ) {
    previous.textContent = (previous.textContent ?? '').slice(0, -1);
  }
  parent?.normalize();
}

function PromptReferenceEditor({
  value,
  label,
  placeholder,
  onChange,
  insertItem,
  onInserted,
}: {
  value: string;
  label: string;
  placeholder: string;
  onChange: (value: string) => void;
  insertItem: PromptReferenceItem | null;
  onInserted: () => void;
}) {
  const { t } = useI18n();
  const removeLabel = t('scheduledTasks.reference.remove');
  const editorRef = useRef<HTMLDivElement | null>(null);
  const lastAppliedValueRef = useRef('');
  const lastAppliedRemoveLabelRef = useRef('');

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    if (
      value === lastAppliedValueRef.current &&
      removeLabel === lastAppliedRemoveLabelRef.current
    ) {
      return;
    }
    setPromptEditorText(editor, value, removeLabel);
    lastAppliedValueRef.current = value;
    lastAppliedRemoveLabelRef.current = removeLabel;
  }, [removeLabel, value]);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !insertItem) return;
    insertPromptTagElement(editor, insertItem, removeLabel);
    const next = textFromPromptEditor(editor);
    lastAppliedValueRef.current = next;
    onChange(next);
    editor.focus();
    onInserted();
  }, [insertItem, onChange, onInserted, removeLabel]);

  return (
    <div className={styles.promptEditorWrap}>
      <div
        ref={editorRef}
        className={styles.promptEditor}
        contentEditable
        role="textbox"
        aria-label={label}
        aria-multiline="true"
        aria-placeholder={placeholder}
        onMouseDown={(event) => {
          if (
            event.target instanceof Element &&
            event.target.closest('[data-prompt-tag-remove]')
          ) {
            event.preventDefault();
          }
        }}
        onClick={(event) => {
          if (!(event.target instanceof Element)) return;
          const remove = event.target.closest('[data-prompt-tag-remove]');
          const tag = remove?.closest<HTMLElement>(
            '[data-prompt-tag-serialized]',
          );
          if (!tag || !event.currentTarget.contains(tag)) return;
          removePromptTag(tag);
          const next = normalizePromptEditor(event.currentTarget, removeLabel);
          lastAppliedValueRef.current = next;
          onChange(next);
          event.currentTarget.focus();
        }}
        onInput={(event) => {
          const next = normalizePromptEditor(event.currentTarget, removeLabel);
          lastAppliedValueRef.current = next;
          onChange(next);
        }}
        onPaste={(event) => {
          event.preventDefault();
          insertPlainPromptText(
            event.currentTarget,
            event.clipboardData.getData('text/plain'),
          );
        }}
        onDrop={(event) => {
          event.preventDefault();
          insertPlainPromptText(
            event.currentTarget,
            event.dataTransfer.getData('text/plain'),
          );
        }}
        onCopy={(event) => {
          const selected = selectedPromptText(event.currentTarget);
          if (!selected) return;
          event.preventDefault();
          event.clipboardData.setData('text/plain', selected.text);
        }}
        onCut={(event) => {
          const selected = selectedPromptText(event.currentTarget);
          if (!selected) return;
          event.preventDefault();
          event.clipboardData.setData('text/plain', selected.text);
          selected.selection.deleteFromDocument();
          const next = normalizePromptEditor(event.currentTarget, removeLabel);
          lastAppliedValueRef.current = next;
          onChange(next);
        }}
      />
      {value.trim().length === 0 && (
        <div className={styles.promptPlaceholder}>{placeholder}</div>
      )}
    </div>
  );
}

function getTaskDeliveries(task: DaemonScheduledTask): DaemonChannelDelivery[] {
  return task.deliveries ?? (task.delivery ? [task.delivery] : []);
}

function sameDeliveries(
  left: DaemonChannelDelivery[],
  right: DaemonChannelDelivery[],
): boolean {
  return (
    left.length === right.length &&
    left.every(({ target }, index) => {
      const original = right[index]?.target;
      return (
        original?.channelName === target.channelName &&
        original.type === target.type &&
        original.id === target.id
      );
    })
  );
}

export function ScheduledTasksDialog({
  onRunPrompt,
  onCreateViaChat,
  onOpenSession,
  workspaces,
  primaryWorkspaceCwd,
  lockedWorkspace,
  currentSession,
  currentSessionSchedulingAvailable,
  gateAvailable,
  deliveryAvailable = false,
  multiDeliveryAvailable = false,
  observedContactsAvailable = false,
  webhooksAvailable,
  autofixPrWatchesAvailable = false,
  shouldRefuseManualRun,
  overloadDetail,
  onOverloadRefused,
  isTaskDeleted,
  onTaskDeleted,
  onTaskMutated,
  loopWakeups,
  loopWakeupSkipped,
  loopWakeupSessionNames,
  liveWorkspaces,
  onError,
}: ScheduledTasksDialogProps) {
  const { t } = useI18n();
  const workspace = useWorkspace();
  const workspaceClientRef = useRef(workspace.client);
  workspaceClientRef.current = workspace.client;
  const actions = useWorkspaceActions();
  const portalRoot = useWebShellPortalRoot();
  const effectiveWebhooksAvailable =
    webhooksAvailable ??
    workspace.capabilities?.features?.includes('scheduled_task_webhooks') ===
      true;
  const [webhookTask, setWebhookTask] = useState<DaemonScheduledTask | null>(
    null,
  );
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(
    null,
  );

  // Multi-workspace aggregation. `workspaces` mirrors the daemon capabilities;
  // with more than one the page lists every trusted workspace's tasks together
  // and the New form offers a workspace picker. A single (or absent) workspace
  // keeps the original primary-only routing without a picker. Memoized so the
  // derived arrays are stable identities — `reload` depends on them, and a fresh
  // array each render would re-fire its mount effect in a loop.
  const workspaceList = useMemo(() => workspaces ?? [], [workspaces]);
  const liveWorkspaceList = useMemo(
    () => liveWorkspaces ?? [],
    [liveWorkspaces],
  );
  // Label candidates include the Live workspaces: the aggregate view badges
  // every foreign row, and the fan-out polls Live workspaces like any other.
  const workspaceLabelCandidates = lockedWorkspace
    ? [lockedWorkspace, ...workspaceList]
    : [...workspaceList, ...liveWorkspaceList];
  const isMultiWorkspace = !lockedWorkspace && workspaceList.length > 1;
  // The workspaces the page can actually read + write: every trusted one, PLUS
  // the primary even when it is untrusted. The primary is reached through the
  // trust-free unqualified route (the same one the single-workspace page always
  // used), so excluding an untrusted primary would silently drop its readable
  // tasks from the aggregate AND desync the create picker (its default targets
  // the primary, so the primary must be a selectable option). Secondaries stay
  // gated on trust — their qualified route rejects an untrusted read/write.
  const operableWorkspaces = useMemo(
    () => workspaceList.filter((ws) => ws.primary || ws.trusted),
    [workspaceList],
  );
  // The workspace id to pass to the per-task actions: primary uses its
  // trust-free unqualified route (undefined), secondaries their qualified one.
  const workspaceActionId = useCallback(
    (ws: DaemonWorkspaceCapability): string | undefined =>
      ws.primary ? undefined : ws.id,
    [],
  );
  const lockedWorkspaceId = lockedWorkspace
    ? workspaceActionId(lockedWorkspace)
    : undefined;
  // The page's wakeup scope: a locked page shows only its own workspace's
  // wakeups (a primary lock is `undefined` — the same id the hook tags the
  // primary's wakeups with); the unlocked multi-workspace aggregate shows all
  // of them (rows then carry a workspace badge); the single-workspace page
  // shows the primary's plus the Live workspaces' — the App's fan-out polls
  // exactly that set on such a page (no non-primary registered workspace
  // exists, else `isMultiWorkspace` would hold), so every entry the hook can
  // produce for the page is in scope.
  const wakeupInPageView = useCallback(
    (wakeup: DaemonLoopWakeup) => {
      if (lockedWorkspace) return wakeup.workspaceId === lockedWorkspaceId;
      return true;
    },
    [lockedWorkspace, lockedWorkspaceId],
  );

  const [tasks, setTasks] = useState<DaemonScheduledTask[] | null>(null);
  const { controls, visible, searchRef } = useScheduledTaskList(
    tasks,
    workspaceLabelCandidates,
    primaryWorkspaceCwd,
  );
  const confirmedDeletionsRef = useRef(new Set<string>());
  // The watches of the workspaces whose tasks are listed, read only while a
  // task of an `/autofix-pr` watch is among them.
  const watchWorkspaceIds = useMemo(
    () =>
      lockedWorkspace
        ? [lockedWorkspaceId]
        : isMultiWorkspace
          ? operableWorkspaces.map(workspaceActionId)
          : [undefined],
    [
      isMultiWorkspace,
      lockedWorkspace,
      lockedWorkspaceId,
      operableWorkspaces,
      workspaceActionId,
    ],
  );
  const sharedAutofixPrWatches = useAutofixPrOptional();
  const hasWatchTask = !!tasks?.some(
    (task) => parseAutofixPrTick(task.prompt) !== null,
  );
  const localAutofixPrWatches = useAutofixPrWatches(
    sharedAutofixPrWatches === null &&
      autofixPrWatchesAvailable &&
      hasWatchTask,
    watchWorkspaceIds,
  );
  const sharedWatchesReload = sharedAutofixPrWatches?.reload;
  useEffect(() => {
    if (sharedWatchesReload && hasWatchTask) {
      void sharedWatchesReload({ skipIfHidden: true });
    }
  }, [hasWatchTask, sharedWatchesReload]);
  const autofixPrWatches = sharedAutofixPrWatches ?? localAutofixPrWatches;
  const [stoppingWatch, setStoppingWatch] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  // The task whose manual "run now" is mid-flight (switching to its session +
  // enqueuing). Serialized to one at a time so overlapping runs can't drop a
  // prompt on the App's single bound-run latch.
  const [runningTaskId, setRunningTaskId] = useState<string | null>(null);

  // Create / edit form. `editingId` null = create, otherwise the id of the
  // task being edited (the form is dual-mode — same fields, different verb).
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingSessionId, setEditingSessionId] = useState<
    string | null | undefined
  >(undefined);
  // The workspace the form targets. On create it's the picker's value (undefined
  // = primary); on edit it's pinned to the task's own workspace (a task can't
  // move files, so the picker is read-only). Passed to create/update actions.
  const [formWorkspaceId, setFormWorkspaceId] = useState<string | undefined>(
    lockedWorkspaceId,
  );
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [gate, setGate] = useState('');
  const [deliveries, setDeliveries] = useState<DaemonChannelDelivery[]>([]);
  const [editedDeliveries, setEditedDeliveries] = useState<
    DaemonChannelDelivery[]
  >([]);
  const hasMultipleTargets =
    deliveries.length > 1 || editedDeliveries.length > 1;
  const canEditDeliveries =
    deliveryAvailable && (multiDeliveryAvailable || !hasMultipleTargets);
  const deliveriesChanged = !sameDeliveries(deliveries, editedDeliveries);
  // The edited task's gate and recurrence as loaded: a save sends `gate` only
  // when the field changed it, and a one-shot (which refuses a gate) never
  // shows the field.
  const [editedGate, setEditedGate] = useState('');
  const [editedRecurring, setEditedRecurring] = useState(true);
  const [runDestination, setRunDestination] = useState<
    'per_run' | 'dedicated' | 'current'
  >('per_run');
  const [modelServiceId, setModelServiceId] = useState('');
  const [groupChoice, setGroupChoice] = useState('');
  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupColor, setNewGroupColor] =
    useState<DaemonSessionGroupPresetColor>('blue');
  const [sessionGroups, setSessionGroups] = useState<DaemonSessionGroup[]>([]);
  const [groupColors, setGroupColors] = useState<
    DaemonSessionGroupPresetColor[]
  >([]);
  const [modelOptions, setModelOptions] = useState<
    Array<{ id: string; label: string }>
  >([]);
  const [routingOptionsLoading, setRoutingOptionsLoading] = useState(false);
  const [routingOptionsError, setRoutingOptionsError] = useState<string | null>(
    null,
  );
  const formWorkspace =
    lockedWorkspace ??
    operableWorkspaces.find(
      (workspace) => workspaceActionId(workspace) === formWorkspaceId,
    );
  const formWorkspaceMissing =
    formWorkspaceId !== undefined &&
    (!formWorkspace || (!formWorkspace.primary && !formWorkspace.trusted));
  const formWorkspaceCwd =
    formWorkspace?.cwd ??
    (formWorkspaceId === undefined ? primaryWorkspaceCwd : undefined);
  const [builder, setBuilder] = useState<BuilderState>(DEFAULT_BUILDER);
  useEffect(() => {
    if (!currentSessionSchedulingAvailable) {
      setRunDestination((current) =>
        current === 'current' ? 'per_run' : current,
      );
    }
  }, [currentSessionSchedulingAvailable]);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const formRef = useRef<HTMLDivElement>(null);
  const menuTriggersRef = useRef(new Map<string, HTMLButtonElement>());
  const cardFocusRef = useRef<HTMLElement | null>(null);
  const newTaskRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // A refresh can remove the focused card after a dialog or menu closes.
    const trigger = cardFocusRef.current;
    if (showForm || webhookTask || !trigger || trigger.isConnected) return;
    cardFocusRef.current = null;
    const fallback = searchRef.current ?? newTaskRef.current;
    if (fallback && isFocusUnclaimed(fallback.getRootNode())) fallback.focus();
  }, [visible, showForm, webhookTask, searchRef]);
  const menuHandoffRef = useRef(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const showGate = Boolean(
    editedGate.trim() || (gateAvailable && editedRecurring) || gate.trim(),
  );
  const [referenceKind, setReferenceKind] = useState<PromptTagKind | null>(
    null,
  );
  const [referenceItems, setReferenceItems] = useState<PromptReferenceItem[]>(
    [],
  );
  const [referenceLoading, setReferenceLoading] = useState(false);
  const [referenceError, setReferenceError] = useState<string | null>(null);
  const [pendingPromptTag, setPendingPromptTag] =
    useState<PromptReferenceItem | null>(null);
  const referencePopoverRef = useRef<HTMLDivElement | null>(null);
  const referencePickerRef = useRef<HTMLDivElement | null>(null);
  const [referencePickerPosition, setReferencePickerPosition] =
    useState<ReferencePickerPosition | null>(null);
  const [referencePickerThemeVars, setReferencePickerThemeVars] =
    useState<CSSProperties>({});

  // Which task's run history is expanded inline (only one at a time).
  const [expandedRunsId, setExpandedRunsId] = useState<string | null>(null);

  // Wall-clock, ticked every second, that the per-task next-run countdowns are
  // measured against. Only runs while at least one task has a next run.
  const [now, setNow] = useState(() => Date.now());

  // Guard against setState after unmount (loads are async).
  const mountedRef = useRef(true);
  const currentSessionIdRef = useRef(currentSession?.sessionId);
  currentSessionIdRef.current = currentSession?.sessionId;
  // Monotonic reload id: a slow mount/Refresh load that resolves after a
  // create/toggle/delete's reload must not overwrite the newer list with
  // stale data. Only the latest reload is allowed to apply its result.
  const reloadSeqRef = useRef(0);
  const referenceLoadSeqRef = useRef(0);
  const routingOptionsLoadSeqRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const seq = ++routingOptionsLoadSeqRef.current;
    if (!showForm || runDestination !== 'per_run') return;
    setRoutingOptionsError(null);
    setSessionGroups([]);
    setGroupColors([]);
    setModelOptions([]);
    if (formWorkspaceMissing) {
      setRoutingOptionsLoading(false);
      return;
    }
    setRoutingOptionsLoading(true);
    void Promise.allSettled([
      actions.listSessionGroups(formWorkspaceCwd),
      actions.loadProviders(formWorkspaceCwd),
    ])
      .then(([catalogResult, providersResult]) => {
        if (!mountedRef.current || seq !== routingOptionsLoadSeqRef.current)
          return;
        const errors: string[] = [];
        if (catalogResult.status === 'fulfilled') {
          const catalog = catalogResult.value;
          setSessionGroups(catalog.groups);
          setGroupColors(catalog.colorOptions);
          setNewGroupColor(catalog.colorOptions[0] ?? 'blue');
        } else {
          errors.push(
            catalogResult.reason instanceof Error
              ? catalogResult.reason.message
              : String(catalogResult.reason),
          );
        }
        if (providersResult.status === 'fulfilled') {
          const providers = providersResult.value;
          const seen = new Set<string>();
          setModelOptions(
            providers.providers.flatMap((provider) =>
              provider.models.flatMap((model) => {
                if (seen.has(model.modelId)) return [];
                seen.add(model.modelId);
                return [
                  {
                    id: model.modelId,
                    label: getModelDisplayName(model.name || model.baseModelId),
                  },
                ];
              }),
            ),
          );
        } else {
          errors.push(
            providersResult.reason instanceof Error
              ? providersResult.reason.message
              : String(providersResult.reason),
          );
        }
        if (errors.length > 0) setRoutingOptionsError(errors.join('; '));
      })
      .finally(() => {
        if (mountedRef.current && seq === routingOptionsLoadSeqRef.current) {
          setRoutingOptionsLoading(false);
        }
      });
  }, [
    actions,
    formWorkspaceCwd,
    formWorkspaceMissing,
    runDestination,
    showForm,
  ]);

  const reload = useCallback(async () => {
    const seq = ++reloadSeqRef.current;
    try {
      let list: DaemonScheduledTask[];
      let firstError: string | null = null;
      if (lockedWorkspace) {
        list = (await actions.listScheduledTasks(lockedWorkspaceId)).map(
          (task) => ({
            ...task,
            workspaceId: lockedWorkspaceId,
            workspaceCwd: lockedWorkspace.cwd,
          }),
        );
      } else if (isMultiWorkspace) {
        // Fan out over every OPERABLE workspace (trusted secondaries + the
        // primary, which is always reachable via its trust-free route) and tag
        // each task with its workspace so the cards can badge it and the
        // mutations can target its file. One workspace failing (corrupt file,
        // etc.) must not blank the whole list — keep the others and surface the
        // first error.
        const results = await Promise.all(
          operableWorkspaces.map(async (ws) => {
            try {
              const tasks = await actions.listScheduledTasks(
                workspaceActionId(ws),
              );
              return tasks.map((task) => ({
                ...task,
                workspaceId: workspaceActionId(ws),
                workspaceCwd: ws.cwd,
              }));
            } catch (err) {
              if (!firstError) {
                firstError = err instanceof Error ? err.message : String(err);
              }
              return [] as DaemonScheduledTask[];
            }
          }),
        );
        list = results.flat();
      } else {
        // The one workspace of a single-project daemon: its tasks' sessions
        // are restored there, not in a standalone or Live conversation's
        // context.
        const sole = workspaceList.find((ws) => ws.primary);
        list = (await actions.listScheduledTasks()).map((task) =>
          sole && workspaceList.length === 1
            ? { ...task, workspaceCwd: sole.cwd }
            : task,
        );
      }
      if (!mountedRef.current || seq !== reloadSeqRef.current) return;
      // Newest first — matches the reference "sort by created, descending".
      const sorted = [...list].sort((a, b) => b.createdAt - a.createdAt);
      setTasks(sorted);
      setLoadError(firstError);
    } catch (err) {
      if (!mountedRef.current || seq !== reloadSeqRef.current) return;
      setLoadError(err instanceof Error ? err.message : String(err));
      setTasks((prev) => prev ?? []);
    }
  }, [
    actions,
    isMultiWorkspace,
    lockedWorkspace,
    lockedWorkspaceId,
    operableWorkspaces,
    workspaceActionId,
    workspaceList,
  ]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // The dialog's single 1 s clock: the task countdowns and the pending-wakeup
  // rows retire on the same tick, so a fired row never lingers a poll interval
  // (and a dialog with neither stays static — no second timer of its own).
  const hasCountdown = !!tasks?.some((task) => task.nextRunAt != null);
  const hasFutureWakeup = useMemo(
    () =>
      loopWakeups !== undefined &&
      Array.from(loopWakeups.values()).some(
        (w) => w.fireAtMs > now && wakeupInPageView(w),
      ),
    [loopWakeups, now, wakeupInPageView],
  );
  // In-scope wakeups regardless of future/fired. The rows are future-only, so
  // between a tick firing and the next poll the section is empty while the
  // loop is still armed; the empty state must follow this, not the rows, or
  // the page claims "no scheduled tasks" on a session that is actively
  // looping (a self-paced loop ticks about once a minute, so that window is
  // a substantial share of the looks).
  const hasScopedWakeup = useMemo(
    () =>
      loopWakeups !== undefined &&
      Array.from(loopWakeups.values()).some((w) => wakeupInPageView(w)),
    [loopWakeups, wakeupInPageView],
  );
  useEffect(() => {
    if (!hasCountdown && !hasFutureWakeup) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasCountdown, hasFutureWakeup]);
  // Pending wakeups scoped to this page (see `wakeupInPageView`), future-only
  // and soonest-first.
  const wakeupRows = useMemo(() => {
    if (!loopWakeups) return [];
    return Array.from(loopWakeups.values())
      .filter((w) => w.fireAtMs > now && wakeupInPageView(w))
      .sort((a, b) => a.fireAtMs - b.fireAtMs);
  }, [loopWakeups, now, wakeupInPageView]);

  // Refresh the list shortly after the soonest task is due, so its countdown
  // rolls to the next occurrence and lastFiredAt / run history refresh too.
  const pastDueReloadsRef = useRef(0);
  useEffect(() => {
    if (!tasks) return;
    let soonest = Infinity;
    for (const task of tasks) {
      if (task.nextRunAt != null && task.nextRunAt < soonest) {
        soonest = task.nextRunAt;
      }
    }
    if (!Number.isFinite(soonest)) return;
    const remaining = soonest - Date.now();
    let delay: number;
    if (remaining > 0) {
      pastDueReloadsRef.current = 0;
      // Reload just after the fire (+2s). Clamp to the 32-bit setTimeout ceiling
      // (~24.8 days) so a months-away schedule can't overflow to fire-immediately
      // and re-arm in a tight loop.
      delay = Math.min(remaining + 2000, MAX_SET_TIMEOUT_MS);
    } else {
      // Already past due. A task that just fired advances its nextRunAt within a
      // couple of prompt reloads; one that stays past due (unbound with no lock
      // owner, or a bound session that won't revive) never advances — back off
      // to a slow lane so the page doesn't spin a 1 Hz GET /scheduled-tasks loop.
      const n = pastDueReloadsRef.current++;
      delay = n < PAST_DUE_FAST_RELOADS ? 1000 : OVERDUE_RELOAD_INTERVAL_MS;
    }
    const id = window.setTimeout(() => void reload(), delay);
    return () => window.clearTimeout(id);
  }, [tasks, reload]);

  const previewCron = buildCron(builder);
  const schedule = previewCron ? describeCron(previewCron, t) : null;
  const previewLabel =
    schedule && !editedRecurring
      ? t('scheduledTasks.oneShotSchedule', { schedule })
      : schedule;
  const currentSessionDisabledReason = (() => {
    if (!currentSessionSchedulingAvailable) {
      return t('scheduledTasks.session.currentUnsupported');
    }
    if (!currentSession?.sessionId) {
      return t('scheduledTasks.session.currentUnavailable');
    }
    if (
      currentSession.hasActivePrompt ||
      (currentSession.pendingInteractionCount ?? 0) > 0
    ) {
      return t('scheduledTasks.session.currentBusy');
    }
    if (
      currentSession.parentSessionId !== undefined ||
      currentSession.sourceId !== undefined ||
      (currentSession.sourceType !== undefined &&
        currentSession.sourceType !== 'default')
    ) {
      return t('scheduledTasks.session.currentIneligible');
    }
    if (
      formWorkspace?.cwd !== undefined &&
      currentSession.workspaceCwd !== formWorkspace.cwd
    ) {
      return t('scheduledTasks.session.currentWorkspaceMismatch');
    }
    if (tasks?.some((task) => task.sessionId === currentSession.sessionId)) {
      return t('scheduledTasks.session.currentAlreadyBound');
    }
    return null;
  })();

  const updateReferencePickerPosition = useCallback(() => {
    const anchor = referencePopoverRef.current;
    if (!anchor) {
      setReferencePickerPosition(null);
      return;
    }
    const computedStyle = getComputedStyle(anchor);
    setReferencePickerThemeVars(
      Object.fromEntries(
        REFERENCE_PICKER_THEME_VARS.map((name) => [
          name,
          computedStyle.getPropertyValue(name),
        ]),
      ) as CSSProperties,
    );
    const rect = anchor.getBoundingClientRect();
    const width = Math.min(420, window.innerWidth - 24);
    const left = Math.max(
      12,
      Math.min(rect.left, window.innerWidth - width - 12),
    );
    const top = rect.bottom + 6;
    const maxHeight = Math.max(
      140,
      Math.min(320, window.innerHeight - top - 12),
    );
    setReferencePickerPosition((prev) => {
      const next = { left, top, width, maxHeight };
      return prev &&
        prev.left === next.left &&
        prev.top === next.top &&
        prev.width === next.width &&
        prev.maxHeight === next.maxHeight
        ? prev
        : next;
    });
  }, []);

  const resetReferenceState = useCallback(() => {
    referenceLoadSeqRef.current += 1;
    setReferenceKind(null);
    setReferenceItems([]);
    setReferenceLoading(false);
    setReferenceError(null);
    setPendingPromptTag(null);
    setReferencePickerPosition(null);
    setReferencePickerThemeVars({});
  }, []);

  useEffect(() => {
    resetReferenceState();
  }, [
    formWorkspaceCwd,
    formWorkspaceMissing,
    workspace.client,
    resetReferenceState,
  ]);

  const loadReferences = useCallback(
    async (kind: PromptTagKind) => {
      const seq = ++referenceLoadSeqRef.current;
      if (referenceKind === kind) {
        resetReferenceState();
        return;
      }
      updateReferencePickerPosition();
      setReferenceKind(kind);
      setReferenceLoading(true);
      setReferenceError(null);
      setReferenceItems([]);
      try {
        let items: PromptReferenceItem[];
        const scoped =
          (formWorkspaceId !== undefined || kind === 'mcp') && formWorkspaceCwd
            ? workspace.client.workspaceByCwd(formWorkspaceCwd)
            : undefined;
        if (kind === 'extension' && scoped) {
          const status = await scoped.workspaceExtensions();
          items = status.extensions
            .filter((extension) => extension.effectiveActivation === 'enabled')
            .map((extension) => ({
              id: extension.extensionId,
              kind,
              label: extension.name,
              description: extension.version,
              insertText: `@ext:${escapeAtReferenceText(extension.name)} `,
            }));
        } else if (kind === 'extension') {
          const status = await actions.loadExtensionsStatus();
          items = (status.extensions ?? [])
            .filter((extension) => extension.isActive)
            .map((extension) => ({
              id: extension.id || extension.name,
              kind,
              label: extension.name,
              tagLabel:
                sanitizeDisplayText(extension.displayName ?? '') ||
                extension.name,
              description: extensionDescription(extension),
              insertText: `@ext:${escapeAtReferenceText(extension.name)} `,
            }));
        } else if (kind === 'skill') {
          const status = scoped
            ? await scoped.workspaceSkills()
            : await actions.loadSkillsStatus();
          items = (status.skills ?? [])
            .filter((skill) => skill.modelInvocable)
            .map((skill) => ({
              id: skill.name,
              kind,
              label: skill.name,
              description: skillDescription(skill),
              insertText: `/${escapeAtReferenceText(skill.name)} `,
            }));
        } else {
          const status = scoped
            ? await scoped.runtimeMcp()
            : await actions.loadMcpStatus();
          items = (status.servers ?? [])
            .filter(
              (server) => !server.disabled && !isDiagnosticMcpServerRow(server),
            )
            .map((server) => ({
              id: server.name,
              kind,
              label: server.name,
              description: mcpDescription(server),
              insertText: `@mcp:${escapeAtReferenceText(server.name)} `,
            }));
        }
        if (!mountedRef.current || seq !== referenceLoadSeqRef.current) return;
        setReferenceItems(items);
      } catch (err) {
        if (!mountedRef.current || seq !== referenceLoadSeqRef.current) return;
        setReferenceError(err instanceof Error ? err.message : String(err));
      } finally {
        if (mountedRef.current && seq === referenceLoadSeqRef.current) {
          setReferenceLoading(false);
        }
      }
    },
    [
      actions,
      workspace.client,
      formWorkspaceId,
      formWorkspaceCwd,
      referenceKind,
      resetReferenceState,
      updateReferencePickerPosition,
    ],
  );

  useEffect(() => {
    if (!referenceKind) return;
    updateReferencePickerPosition();

    const handlePointerDown = (event: PointerEvent) => {
      const popover = referencePopoverRef.current;
      const picker = referencePickerRef.current;
      if (popover?.contains(event.target as Node)) return;
      if (picker?.contains(event.target as Node)) return;
      resetReferenceState();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        resetReferenceState();
      }
    };

    const handleReposition = () => updateReferencePickerPosition();

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('resize', handleReposition);
    window.addEventListener('scroll', handleReposition, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('resize', handleReposition);
      window.removeEventListener('scroll', handleReposition, true);
    };
  }, [referenceKind, resetReferenceState, updateReferencePickerPosition]);

  const resetForm = useCallback(() => {
    setName('');
    setPrompt('');
    setGate('');
    setEditedGate('');
    setDeliveries([]);
    setEditedDeliveries([]);
    setEditedRecurring(true);
    setRunDestination('per_run');
    setModelServiceId('');
    setGroupChoice('');
    setNewGroupName('');
    setBuilder(DEFAULT_BUILDER);
    setFormError(null);
    setAdvancedOpen(false);
    setShowForm(false);
    setEditingId(null);
    setEditingSessionId(undefined);
    setSelectedTemplateId(null);
    setFormWorkspaceId(lockedWorkspaceId);
    resetReferenceState();
  }, [lockedWorkspaceId, resetReferenceState]);

  const workspaceIdentity = JSON.stringify([
    lockedWorkspace?.cwd,
    workspaceList.find((workspace) => workspace.primary)?.cwd ??
      primaryWorkspaceCwd,
  ]);
  const previousWorkspaceIdentity = useRef(workspaceIdentity);
  useEffect(() => {
    if (previousWorkspaceIdentity.current !== workspaceIdentity) {
      previousWorkspaceIdentity.current = workspaceIdentity;
      resetForm();
    }
  }, [workspaceIdentity, resetForm]);

  const openCreate = useCallback(() => {
    cardFocusRef.current = null;
    setEditingId(null);
    setEditingSessionId(undefined);
    // Default to the locked workspace, or primary when the page is unlocked.
    // In the latter case the picker can move it to a trusted secondary.
    setFormWorkspaceId(lockedWorkspaceId);
    setName('');
    setPrompt('');
    setGate('');
    setEditedGate('');
    setDeliveries([]);
    setEditedDeliveries([]);
    setEditedRecurring(true);
    setRunDestination('per_run');
    setModelServiceId('');
    setGroupChoice('');
    setNewGroupName('');
    setBuilder(DEFAULT_BUILDER);
    setFormError(null);
    resetReferenceState();
    setShowForm(true);
  }, [lockedWorkspaceId, resetReferenceState]);

  const openEdit = useCallback(
    (task: DaemonScheduledTask) => {
      setAdvancedOpen(
        Boolean(task.gate || task.modelServiceId || task.groupId),
      );
      setEditingId(task.id);
      setEditingSessionId(task.sessionId);
      // Pin the edit to the task's own workspace — a PATCH can't move a task
      // between per-workspace files, so the picker is read-only while editing.
      setFormWorkspaceId(task.workspaceId);
      setName(task.name ?? '');
      setPrompt(task.prompt);
      setGate(task.gate ?? '');
      setEditedGate(task.gate ?? '');
      const savedDeliveries = getTaskDeliveries(task);
      setDeliveries(savedDeliveries);
      setEditedDeliveries(savedDeliveries);
      setEditedRecurring(task.recurring);
      setRunDestination(
        task.sessionMode === 'per_run' ? 'per_run' : 'dedicated',
      );
      setModelServiceId(task.modelServiceId ?? '');
      setGroupChoice(task.groupId ?? '');
      setNewGroupName('');
      // Reverse the cron back onto the pickers; an expression the pickers can't
      // represent lands in the `custom` field, never silently rewritten.
      setBuilder(parseCronToBuilder(task.cron));
      setFormError(null);
      resetReferenceState();
      setShowForm(true);
    },
    [resetReferenceState],
  );

  const handleSubmit = useCallback(async () => {
    const invalid = (message: string, selector: string) => {
      setFormError(message);
      const field = formRef.current?.querySelector<HTMLElement>(selector);
      const details = field?.closest('details');
      if (details) {
        details.open = true;
        setAdvancedOpen(true);
      }
      field?.focus();
    };
    if (
      formWorkspaceMissing ||
      previousWorkspaceIdentity.current !== workspaceIdentity
    ) {
      setFormError(t('scheduledTasks.error.workspaceUnavailable'));
      return;
    }
    if (!canEditDeliveries && deliveriesChanged) {
      return invalid(
        t('scheduledTasks.delivery.unavailable'),
        '[data-discard-delivery]',
      );
    }
    if (deliveries.length > 0 && runDestination === 'per_run') {
      return invalid(
        t('scheduledTasks.delivery.perRun'),
        '[data-run-destination]',
      );
    }
    if (
      deliveries.some(({ target }) => !target.channelName || !target.id.trim())
    ) {
      setFormError(t('scheduledTasks.delivery.required'));
      const panel = formRef.current?.querySelector<HTMLElement>(
        `.${styles.delivery}`,
      );
      const missing = Array.from(
        panel?.querySelectorAll<HTMLInputElement>('input:enabled') ?? [],
      ).find((input) => !input.value.trim());
      (missing ?? panel)?.focus();
      return;
    }
    const cron = buildCron(builder);
    if (!cron) {
      return invalid(
        t('scheduledTasks.error.invalidSchedule'),
        `.${styles.scheduleRow} input`,
      );
    }
    if (prompt.trim().length === 0) {
      return invalid(
        t('scheduledTasks.error.emptyPrompt'),
        '[contenteditable]',
      );
    }
    // Any gate change made before the daemon stopped advertising gates
    // would be dropped from the request: a typed gate would leave a task
    // that runs at every slot, a cleared one would keep the old command.
    if (!gateAvailable && gate.trim() !== editedGate.trim()) {
      return invalid(t('scheduledTasks.error.gateUnavailable'), 'textarea');
    }
    if (prompt.length > MAX_PROMPT_LENGTH) {
      return invalid(
        t('scheduledTasks.error.promptTooLong', {
          max: MAX_PROMPT_LENGTH,
        }),
        '[contenteditable]',
      );
    }
    if (!editingId && runDestination === 'current') {
      if (currentSessionDisabledReason || !currentSession?.sessionId) {
        return invalid(
          currentSessionDisabledReason ??
            t('scheduledTasks.session.currentUnavailable'),
          '[data-run-destination]',
        );
      }
    }
    if (
      runDestination === 'per_run' &&
      groupChoice === CREATE_GROUP_VALUE &&
      newGroupName.trim().length === 0
    ) {
      return invalid(
        t('scheduledTasks.group.nameRequired'),
        `.${styles.newGroupFields} input`,
      );
    }
    setSubmitting(true);
    setFormError(null);
    try {
      let resolvedGroupId =
        runDestination === 'per_run' && groupChoice !== CREATE_GROUP_VALUE
          ? groupChoice
          : '';
      if (runDestination === 'per_run' && groupChoice === CREATE_GROUP_VALUE) {
        const group = await actions.createSessionGroup(
          { name: newGroupName.trim(), color: newGroupColor },
          formWorkspaceCwd,
        );
        resolvedGroupId = group.id;
        setSessionGroups((current) => [...current, group]);
        setGroupChoice(group.id);
      }
      if (editingId) {
        // Update only the editable fields; `recurring`/`enabled` are omitted so
        // the PATCH leaves them unchanged (recurring isn't in this form, and
        // enabled is driven by the card toggle). Empty name clears it.
        await actions.updateScheduledTask(
          editingId,
          {
            cron,
            prompt: prompt.trim(),
            name: name.trim() || null,
            ...(canEditDeliveries && deliveriesChanged
              ? multiDeliveryAvailable
                ? { deliveries }
                : { delivery: deliveries[0] ?? null }
              : {}),
            sessionMode:
              runDestination === 'per_run' ? 'per_run' : 'persistent',
            modelServiceId:
              runDestination === 'per_run' ? modelServiceId || null : null,
            groupId:
              runDestination === 'per_run' ? resolvedGroupId || null : null,
            // Only a daemon that advertises the gate accepts the field (an
            // older one would drop it silently), and only a changed field is
            // sent: the route reads any `gate` key as a gate edit, which a
            // legacy guarded task refuses. Empty clears it.
            ...(gateAvailable &&
            (editedRecurring || editedGate.trim() !== '') &&
            gate.trim() !== editedGate.trim()
              ? { gate: gate.trim() || null }
              : {}),
          },
          formWorkspaceId,
          editingSessionId,
        );
      } else {
        await actions.createScheduledTask(
          {
            cron,
            prompt: prompt.trim(),
            name: name.trim() || null,
            recurring: true,
            enabled: true,
            ...(canEditDeliveries && deliveries[0]
              ? multiDeliveryAvailable
                ? { deliveries }
                : { delivery: deliveries[0] }
              : {}),
            sessionMode:
              runDestination === 'per_run' ? 'per_run' : 'persistent',
            ...(runDestination === 'per_run' && modelServiceId
              ? { modelServiceId }
              : {}),
            ...(runDestination === 'per_run' && resolvedGroupId
              ? { groupId: resolvedGroupId }
              : {}),
            ...(runDestination === 'current' && currentSession?.sessionId
              ? { sessionId: currentSession.sessionId }
              : {}),
            ...(gateAvailable && gate.trim() ? { gate: gate.trim() } : {}),
          },
          formWorkspaceId,
        );
      }
      onTaskMutated?.({
        workspaceId: formWorkspaceId,
        sessionId: editingId
          ? (editingSessionId ?? null)
          : runDestination === 'current'
            ? (currentSession?.sessionId ?? null)
            : null,
      });
      if (!mountedRef.current) return;
      resetForm();
      await reload();
    } catch (err) {
      if (!mountedRef.current) return;
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  }, [
    actions,
    builder,
    currentSession,
    currentSessionDisabledReason,
    editingId,
    editingSessionId,
    deliveries,
    deliveriesChanged,
    canEditDeliveries,
    multiDeliveryAvailable,
    formWorkspaceCwd,
    formWorkspaceId,
    formWorkspaceMissing,
    workspaceIdentity,
    editedGate,
    editedRecurring,
    gate,
    gateAvailable,
    groupChoice,
    modelServiceId,
    name,
    newGroupColor,
    newGroupName,
    prompt,
    reload,
    onTaskMutated,
    resetForm,
    runDestination,
    t,
  ]);

  const handleToggle = useCallback(
    async (task: DaemonScheduledTask) => {
      setBusyId(taskKey(task));
      try {
        await actions.updateScheduledTask(
          task.id,
          { enabled: !task.enabled },
          task.workspaceId,
          task.sessionId,
        );
        await reload();
        onTaskMutated?.({
          workspaceId: task.workspaceId,
          sessionId: task.sessionId ?? null,
        });
      } catch (err) {
        onError(err, t('scheduledTasks.error.toggleFailed'));
      } finally {
        if (mountedRef.current) setBusyId(null);
      }
    },
    [actions, onError, onTaskMutated, reload, t],
  );

  // Stopping a watch is the skill's: `/autofix-pr stop <n>` runs in the
  // session that owns the watch, as the user would type it there, and asks
  // what it asks there.
  const handleStopWatch = useCallback(
    async (
      task: DaemonScheduledTask,
      watch: DaemonAutofixPrWatch,
      sessionId: string,
    ) => {
      if (stoppingWatch !== null || runningTaskId !== null) return;
      setStoppingWatch(taskKey(task));
      try {
        await onRunPrompt(stopCommand(watch), sessionId, ...inWorkspace(task));
      } catch (err) {
        // Nothing tagged ever reached the daemon — a dropped, replaced or
        // refused stop leaves the watch firing, so all of them are reported.
        // Only an untagged abort (a cleared session) stays silent.
        const tagged = isTaggedAbortError(err);
        if (
          !tagged &&
          ((err instanceof DOMException && err.name === 'AbortError') ||
            (err instanceof Error && err.name === 'AbortError'))
        ) {
          return;
        }
        onError(err, t('autofixPrWatches.stopFailed'));
      } finally {
        if (mountedRef.current) setStoppingWatch(null);
      }
    },
    [onError, onRunPrompt, runningTaskId, stoppingWatch, t],
  );

  const handleRunNow = useCallback(
    async (task: DaemonScheduledTask) => {
      // Cheap early exit on the (possibly stale) snapshot, and serialize: only
      // one manual run in flight, since the App holds a single pending bound-run
      // latch and overlapping runs could drop a prompt.
      if (!task.enabled || runningTaskId !== null) return;
      const originalClient = workspaceClientRef.current;
      setRunningTaskId(task.id);
      try {
        await runScheduledTaskManually(task, actions, onRunPrompt, t, {
          reload: async () => {
            onTaskMutated?.({
              workspaceId: task.workspaceId,
              sessionId: task.sessionId ?? null,
            });
            if (mountedRef.current) {
              await reload();
            }
          },
          onError,
          isCurrent: () =>
            workspaceClientRef.current === originalClient &&
            (task.sessionId != null ||
              currentSessionIdRef.current === currentSession?.sessionId),
          isDirectDispatchCurrent: () => mountedRef.current,
          isStale: () =>
            confirmedDeletionsRef.current.has(taskDeletionKey(task)) ||
            isTaskDeleted?.(task) === true,
          onOneShotError: onError,
          shouldRefuseManualRun,
          overloadDetail,
          onOverloadRefused,
        });
      } finally {
        if (mountedRef.current) setRunningTaskId(null);
      }
    },
    [
      actions,
      currentSession?.sessionId,
      isTaskDeleted,
      onError,
      onOverloadRefused,
      onRunPrompt,
      onTaskMutated,
      overloadDetail,
      reload,
      runningTaskId,
      shouldRefuseManualRun,
      t,
    ],
  );

  const handleDelete = useCallback(
    async (task: DaemonScheduledTask) => {
      // Truncate: an unnamed task falls back to its prompt, which can be up to
      // MAX_PROMPT_LENGTH — too long for a confirm() dialog.
      const raw = task.name || task.prompt;
      const label = raw.length > 60 ? `${raw.slice(0, 57)}…` : raw;
      if (!window.confirm(t('scheduledTasks.deleteConfirm', { name: label }))) {
        return;
      }
      setBusyId(taskKey(task));
      try {
        await actions.deleteScheduledTask(
          task.id,
          task.workspaceId,
          task.sessionId,
        );
        confirmedDeletionsRef.current.add(taskDeletionKey(task));
        onTaskDeleted?.(task);
        await reload();
      } catch (err) {
        onError(err, t('scheduledTasks.error.deleteFailed'));
      } finally {
        if (mountedRef.current) setBusyId(null);
      }
    },
    [actions, onError, onTaskDeleted, reload, t],
  );

  const referencePicker =
    referenceKind && referencePickerPosition
      ? createPortal(
          <div
            ref={referencePickerRef}
            className={styles.referencePicker}
            role="listbox"
            aria-label={t('scheduledTasks.referencePicker')}
            style={
              {
                ...referencePickerThemeVars,
                left: referencePickerPosition.left,
                top: referencePickerPosition.top,
                width: referencePickerPosition.width,
                maxHeight: referencePickerPosition.maxHeight,
              } as CSSProperties
            }
            onWheel={(event) => {
              // Stop before Radix's document-level scroll lock cancels it.
              event.stopPropagation();
            }}
            onTouchMove={(event) => event.stopPropagation()}
          >
            {referenceLoading ? (
              <div className={styles.referenceEmpty}>
                {t('scheduledTasks.reference.loading')}
              </div>
            ) : referenceError ? (
              <div className={styles.referenceError}>{referenceError}</div>
            ) : referenceItems.length === 0 ? (
              <div className={styles.referenceEmpty}>
                {t('scheduledTasks.reference.empty')}
              </div>
            ) : (
              referenceItems.map((item) => (
                <button
                  key={`${item.kind}:${item.id}`}
                  type="button"
                  className={styles.referenceItem}
                  role="option"
                  aria-selected="false"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setPendingPromptTag(item);
                    setReferenceKind(null);
                  }}
                >
                  <span className={styles.referenceItemLabel}>
                    {item.label}
                  </span>
                  {item.description && (
                    <span className={styles.referenceItemDescription}>
                      {item.description}
                    </span>
                  )}
                </button>
              ))
            )}
          </div>,
          portalRoot ?? document.body,
        )
      : null;

  return (
    <div className={styles.root}>
      <div className={styles.intro}>{t('scheduledTasks.subtitle')}</div>

      <div className={styles.toolbar}>
        <div className={styles.count}>
          {tasks === null
            ? t('scheduledTasks.loading')
            : t('scheduledTasks.count', { count: tasks.length })}
        </div>
        <div className={styles.toolbarActions}>
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={() => void reload()}
          >
            {t('scheduledTasks.refresh')}
          </button>
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={onCreateViaChat}
          >
            {t('scheduledTasks.createViaChat')}
          </button>
          <button
            ref={newTaskRef}
            type="button"
            className={styles.primaryButton}
            onClick={openCreate}
          >
            {t('scheduledTasks.new')}
          </button>
        </div>
      </div>

      {showForm && (
        <DialogShell
          title={t(
            editingId ? 'scheduledTasks.editTitle' : 'scheduledTasks.new',
          )}
          size="md"
          modalRestoreFocusRef={cardFocusRef}
          onClose={resetForm}
          dismissible={!submitting}
        >
          <div ref={formRef} className={styles.formFields}>
            {editingId === null && (
              <div
                className={styles.templateSection}
                data-testid="scheduled-task-templates"
              >
                <div className={styles.templateHeader}>
                  <span className={styles.fieldLabel}>
                    {t('scheduledTasks.templates.label')}
                  </span>
                  <span className={styles.fieldHint}>
                    {t('scheduledTasks.templates.hint')}
                  </span>
                </div>
                <div className={styles.templateGrid}>
                  {SCHEDULED_TASK_TEMPLATES.map(
                    (template: ScheduledTaskTemplate) => {
                      const active = selectedTemplateId === template.id;
                      return (
                        <button
                          key={template.id}
                          type="button"
                          className={`${styles.templateCard} ${
                            active ? styles.templateCardActive : ''
                          }`}
                          aria-pressed={active}
                          onClick={() => {
                            setSelectedTemplateId(template.id);
                            setName(t(template.nameKey));
                            setPrompt(t(template.promptKey));
                            setBuilder(template.buildSchedule());
                            setFormError(null);
                          }}
                        >
                          <span className={styles.templateTitle}>
                            {t(template.titleKey)}
                          </span>
                          <span className={styles.templateSummary}>
                            {t(template.summaryKey)}
                          </span>
                        </button>
                      );
                    },
                  )}
                </div>
              </div>
            )}
            {isMultiWorkspace ? (
              <label className={styles.field}>
                <span className={styles.fieldLabel}>
                  {t('scheduledTasks.workspace')}
                </span>
                <select
                  className={styles.select}
                  value={formWorkspaceId ?? ''}
                  // A task lives in one workspace's file; editing can't move it,
                  // so the picker is fixed while editing and when only one
                  // workspace is operable (nothing to choose).
                  disabled={
                    submitting || !!editingId || operableWorkspaces.length <= 1
                  }
                  onChange={(e) => {
                    resetReferenceState();
                    setFormError(null);
                    setFormWorkspaceId(e.target.value || undefined);
                    setDeliveries([]);
                    setEditedDeliveries([]);
                    setModelServiceId('');
                    setGroupChoice('');
                    setNewGroupName('');
                  }}
                >
                  {operableWorkspaces.map((ws) => (
                    <option key={ws.id} value={workspaceActionId(ws) ?? ''}>
                      {workspaceLabel(ws)}
                    </option>
                  ))}
                </select>
              </label>
            ) : formWorkspaceCwd ? (
              <div
                className={styles.field}
                role="group"
                aria-label={t('scheduledTasks.workspace')}
              >
                <span className={styles.fieldLabel}>
                  {t('scheduledTasks.workspace')}
                </span>
                {renderWorkspacePill(
                  formWorkspaceCwd,
                  workspaceLabelCandidates,
                )}
                {lockedWorkspace && (
                  <span className={styles.fieldHint}>
                    {t('scheduledTasks.workspaceFixedByHost')}
                  </span>
                )}
              </div>
            ) : null}

            <label className={styles.field}>
              <span className={styles.fieldLabel}>
                {t('scheduledTasks.name')}
              </span>
              <input
                className={styles.input}
                type="text"
                value={name}
                maxLength={200}
                placeholder={t('scheduledTasks.namePlaceholder')}
                onChange={(e) => setName(e.target.value)}
              />
            </label>

            <label className={styles.field}>
              <span className={styles.fieldLabel}>
                {t('scheduledTasks.prompt')}
                <span className={styles.required}>*</span>
              </span>
              <PromptReferenceEditor
                value={prompt}
                label={t('scheduledTasks.prompt')}
                placeholder={t('scheduledTasks.promptPlaceholder')}
                onChange={setPrompt}
                insertItem={pendingPromptTag}
                onInserted={() => setPendingPromptTag(null)}
              />
            </label>
            <div ref={referencePopoverRef} className={styles.referencePopover}>
              <div className={styles.referenceBar}>
                {(['extension', 'skill', 'mcp'] as const).map((kind) => {
                  const iconUrl = getComposerTagIconUrl(kind);
                  return (
                    <button
                      key={kind}
                      type="button"
                      className={`${styles.referenceButton} ${
                        referenceKind === kind
                          ? styles.referenceButtonActive
                          : ''
                      }`}
                      disabled={formWorkspaceMissing}
                      aria-expanded={referenceKind === kind}
                      onClick={() => void loadReferences(kind)}
                    >
                      {iconUrl && (
                        <span
                          className={styles.referenceButtonIcon}
                          style={
                            {
                              '--composer-tag-icon-url': cssUrlValue(iconUrl),
                            } as CSSProperties
                          }
                          aria-hidden
                        />
                      )}
                      {t(`scheduledTasks.reference.${kind}`)}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className={styles.scheduleRow}>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>
                  {t('scheduledTasks.frequency')}
                </span>
                <select
                  className={styles.select}
                  value={builder.frequency}
                  onChange={(e) => {
                    const frequency = e.target.value as Frequency;
                    setBuilder((b) => ({
                      ...b,
                      frequency,
                      // The time picker is hidden for hourly, so reset the
                      // minute to :00 instead of silently carrying over the
                      // minute picked for a daily/weekly schedule.
                      ...(frequency === 'hourly' ? { time: '00:00' } : {}),
                    }));
                  }}
                >
                  {FREQUENCIES.map((f) => (
                    <option key={f} value={f}>
                      {t(`scheduledTasks.freq.${f}`)}
                    </option>
                  ))}
                </select>
              </label>

              {(builder.frequency === 'daily' ||
                builder.frequency === 'weekdays' ||
                builder.frequency === 'weekly') && (
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>
                    {t('scheduledTasks.time')}
                  </span>
                  <input
                    className={styles.input}
                    type="time"
                    value={builder.time}
                    onChange={(e) =>
                      setBuilder((b) => ({ ...b, time: e.target.value }))
                    }
                  />
                </label>
              )}

              {builder.frequency === 'weekly' && (
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>
                    {t('scheduledTasks.weekday')}
                  </span>
                  <select
                    className={styles.select}
                    value={builder.weekday}
                    onChange={(e) =>
                      setBuilder((b) => ({
                        ...b,
                        weekday: Number(e.target.value),
                      }))
                    }
                  >
                    {t('scheduledTasks.weekdayNames')
                      .split(',')
                      .map((label, idx) => (
                        <option key={idx} value={idx}>
                          {label}
                        </option>
                      ))}
                  </select>
                </label>
              )}

              {builder.frequency === 'minutes' && (
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>
                    {t('scheduledTasks.interval')}
                  </span>
                  <select
                    className={styles.select}
                    value={builder.minuteInterval}
                    onChange={(e) =>
                      setBuilder((b) => ({
                        ...b,
                        minuteInterval: Number(e.target.value),
                      }))
                    }
                  >
                    {MINUTE_INTERVALS.map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              {builder.frequency === 'custom' && (
                <label className={`${styles.field} ${styles.fieldGrow}`}>
                  <span className={styles.fieldLabel}>
                    {t('scheduledTasks.cron')}
                  </span>
                  <input
                    className={styles.input}
                    type="text"
                    value={builder.customCron}
                    spellCheck={false}
                    placeholder="0 9 * * 1-5"
                    onChange={(e) =>
                      setBuilder((b) => ({ ...b, customCron: e.target.value }))
                    }
                  />
                </label>
              )}
            </div>

            <div className={styles.preview}>
              {previewLabel ? (
                <>
                  <span className={styles.previewLabel}>{previewLabel}</span>
                  <code className={styles.previewCron}>{previewCron}</code>
                  {editedRecurring &&
                    (builder.frequency === 'minutes' ||
                      builder.frequency === 'hourly') && (
                      <span className={styles.fieldHint}>
                        {t('scheduledTasks.dailyTriggers', {
                          count:
                            builder.frequency === 'hourly'
                              ? 24
                              : 1440 / builder.minuteInterval,
                        })}
                        {gateAvailable && ` ${t('scheduledTasks.gateTip')}`}
                      </span>
                    )}
                </>
              ) : (
                <span className={styles.previewInvalid}>
                  {t('scheduledTasks.error.invalidSchedule')}
                </span>
              )}
            </div>

            <label className={styles.field}>
              <span className={styles.fieldLabel}>
                {t('scheduledTasks.runIn')}
              </span>
              <select
                className={styles.select}
                data-run-destination
                value={runDestination}
                onChange={(event) => {
                  const value = event.target.value;
                  setRunDestination(
                    value === 'current' || value === 'dedicated'
                      ? value
                      : 'per_run',
                  );
                }}
              >
                <option
                  value="per_run"
                  disabled={
                    !canEditDeliveries &&
                    (deliveries.length > 0 || editedDeliveries.length > 0)
                  }
                >
                  {t('scheduledTasks.sessionMode.perRun')}
                </option>
                <option value="dedicated">
                  {t('scheduledTasks.sessionMode.persistent')}
                </option>
                {!editingId && currentSessionSchedulingAvailable && (
                  <option
                    value="current"
                    disabled={currentSessionDisabledReason !== null}
                  >
                    {t('scheduledTasks.session.current')}
                  </option>
                )}
              </select>
              <span className={styles.fieldHint}>
                {runDestination === 'current'
                  ? (currentSessionDisabledReason ??
                    t('scheduledTasks.session.currentHint'))
                  : runDestination === 'per_run'
                    ? t('scheduledTasks.sessionMode.perRun.hint')
                    : t(
                        editingId
                          ? 'scheduledTasks.sessionMode.persistent.hint'
                          : 'scheduledTasks.session.dedicatedHint',
                      )}
              </span>
              {!editingId &&
                currentSessionSchedulingAvailable &&
                runDestination !== 'current' &&
                currentSessionDisabledReason && (
                  <span className={styles.fieldHint}>
                    {t('scheduledTasks.session.current')} ·{' '}
                    {currentSessionDisabledReason}
                  </span>
                )}
            </label>

            {(deliveryAvailable ||
              deliveries.length > 0 ||
              editedDeliveries.length > 0) && (
              <div className={styles.delivery} tabIndex={-1}>
                <ScheduledTaskDeliveryFields
                  key={`${formWorkspaceId ?? ''}:${formWorkspaceCwd ?? ''}`}
                  deliveries={deliveries}
                  onChange={setDeliveries}
                  multiple={multiDeliveryAvailable || hasMultipleTargets}
                  available={canEditDeliveries}
                  observedContactsAvailable={observedContactsAvailable}
                  workspaceId={formWorkspaceId}
                  workspaceCwd={formWorkspaceCwd}
                  workspaceMissing={formWorkspaceMissing}
                  perRun={runDestination === 'per_run'}
                  disabled={submitting}
                />
              </div>
            )}
            {!canEditDeliveries && deliveriesChanged && (
              <button
                data-discard-delivery
                type="button"
                className={styles.secondaryButton}
                disabled={submitting}
                onClick={() => {
                  setDeliveries(editedDeliveries);
                  setFormError(null);
                }}
              >
                {t('scheduledTasks.delivery.discardChanges')}
              </button>
            )}

            <details
              hidden={runDestination !== 'per_run' && !showGate}
              open={advancedOpen}
              onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
              className={styles.advanced}
            >
              <summary>
                {t('scheduledTasks.advanced')}
                {' · '}
                {[
                  ...(runDestination === 'per_run'
                    ? [t('scheduledTasks.model'), t('scheduledTasks.group')]
                    : []),
                  ...(showGate ? [t('scheduledTasks.gate')] : []),
                ].join(' · ')}
              </summary>
              <div className={styles.formFields}>
                {runDestination === 'per_run' && (
                  <div className={styles.routingFields}>
                    <label className={styles.field}>
                      <span className={styles.fieldLabel}>
                        {t('scheduledTasks.model')}
                      </span>
                      <select
                        className={styles.select}
                        value={modelServiceId}
                        disabled={routingOptionsLoading}
                        onChange={(event) =>
                          setModelServiceId(event.target.value)
                        }
                      >
                        <option value="">
                          {t('scheduledTasks.model.workspaceDefault')}
                        </option>
                        {modelServiceId &&
                          !modelOptions.some(
                            (option) => option.id === modelServiceId,
                          ) && (
                            <option value={modelServiceId}>
                              {modelServiceId}
                            </option>
                          )}
                        {modelOptions.map((option) => (
                          <option key={option.id} value={option.id}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                      <span className={styles.fieldHint}>
                        {t('scheduledTasks.model.hint')}
                      </span>
                    </label>

                    <label className={styles.field}>
                      <span className={styles.fieldLabel}>
                        {t('scheduledTasks.group')}
                      </span>
                      <select
                        className={styles.select}
                        value={groupChoice}
                        disabled={routingOptionsLoading}
                        onChange={(event) => setGroupChoice(event.target.value)}
                      >
                        <option value="">
                          {t('scheduledTasks.group.none')}
                        </option>
                        {groupChoice &&
                          groupChoice !== CREATE_GROUP_VALUE &&
                          !sessionGroups.some(
                            (group) => group.id === groupChoice,
                          ) && (
                            <option value={groupChoice}>{groupChoice}</option>
                          )}
                        {sessionGroups.map((group) => (
                          <option key={group.id} value={group.id}>
                            {group.name}
                          </option>
                        ))}
                        <option value={CREATE_GROUP_VALUE}>
                          {t('scheduledTasks.group.create')}
                        </option>
                      </select>
                      <span className={styles.fieldHint}>
                        {t('scheduledTasks.group.hint')}
                      </span>
                    </label>

                    {groupChoice === CREATE_GROUP_VALUE && (
                      <div className={styles.newGroupFields}>
                        <label className={styles.field}>
                          <span className={styles.fieldLabel}>
                            {t('scheduledTasks.group.name')}
                          </span>
                          <input
                            className={styles.input}
                            value={newGroupName}
                            maxLength={64}
                            onChange={(event) =>
                              setNewGroupName(event.target.value)
                            }
                          />
                        </label>
                        <label className={styles.field}>
                          <span className={styles.fieldLabel}>
                            {t('scheduledTasks.group.color')}
                          </span>
                          <select
                            className={styles.select}
                            value={newGroupColor}
                            onChange={(event) =>
                              setNewGroupColor(
                                event.target
                                  .value as DaemonSessionGroupPresetColor,
                              )
                            }
                          >
                            {(groupColors.length > 0
                              ? groupColors
                              : (['blue'] as DaemonSessionGroupPresetColor[])
                            ).map((color) => (
                              <option key={color} value={color}>
                                {t(`sidebar.groupColor.${color}`)}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                    )}

                    {routingOptionsLoading && (
                      <div className={styles.fieldHint}>
                        {t('scheduledTasks.routing.loading')}
                      </div>
                    )}
                    {routingOptionsError && (
                      <div className={styles.inlineError}>
                        {routingOptionsError}
                      </div>
                    )}
                  </div>
                )}

                {/* A change made before the daemon stopped advertising gates
                stays visible, so it can be undone: the save refuses it. */}
                {showGate && (
                  <label className={styles.field}>
                    <span className={styles.fieldLabel}>
                      {t('scheduledTasks.gate')}
                    </span>
                    {/* A textarea: a text input strips newlines, which would
                    rewrite a stored multi-line gate on the next save. */}
                    <textarea
                      className={styles.textarea}
                      rows={2}
                      value={gate}
                      readOnly={
                        !gateAvailable && gate.trim() === editedGate.trim()
                      }
                      placeholder={t('scheduledTasks.gatePlaceholder')}
                      aria-label={t('scheduledTasks.gate')}
                      onChange={(e) => setGate(e.target.value)}
                    />
                    <span className={styles.fieldHint}>
                      {t('scheduledTasks.gate.hint')}
                    </span>
                  </label>
                )}
              </div>
            </details>

            <section
              className={styles.summary}
              aria-label={t('scheduledTasks.summary')}
            >
              <strong>{t('scheduledTasks.summary')}</strong>
              <dl>
                <dt>{t('scheduledTasks.workspace')}</dt>
                <dd>
                  {formWorkspaceMissing
                    ? t('scheduledTasks.error.workspaceUnavailable')
                    : (formWorkspaceCwd ?? t('channels.workspace.primary'))}
                </dd>
                <dt>{t('scheduledTasks.schedule')}</dt>
                <dd>
                  {previewLabel ?? t('scheduledTasks.error.invalidSchedule')}
                </dd>
                <dt>{t('scheduledTasks.session.label')}</dt>
                <dd>
                  {t(
                    runDestination === 'current'
                      ? 'scheduledTasks.session.current'
                      : runDestination === 'dedicated'
                        ? 'scheduledTasks.sessionMode.persistent'
                        : 'scheduledTasks.sessionMode.perRun',
                  )}
                </dd>
                <dt>{t('scheduledTasks.model')}</dt>
                <dd>
                  {runDestination !== 'per_run'
                    ? t('scheduledTasks.sessionModel')
                    : modelServiceId
                      ? (modelOptions.find(
                          (option) => option.id === modelServiceId,
                        )?.label ?? modelServiceId)
                      : t('scheduledTasks.model.workspaceDefault')}
                </dd>
                <dt>{t('scheduledTasks.delivery.channel')}</dt>
                <dd>
                  {deliveries.length === 0
                    ? t('scheduledTasks.delivery.off')
                    : deliveries
                        .map(
                          ({ target }) =>
                            `${target.channelName} · ${target.id.trim() ? target.id : t('scheduledTasks.delivery.required')}`,
                        )
                        .join('; ')}
                </dd>
              </dl>
            </section>

            {formError && (
              <div className={styles.formError} role="alert">
                {formError}
              </div>
            )}

            <div className={styles.formActions}>
              <button
                type="button"
                className={styles.secondaryButton}
                onClick={resetForm}
                disabled={submitting}
              >
                {t('scheduledTasks.cancel')}
              </button>
              <button
                type="button"
                className={styles.primaryButton}
                onClick={() => void handleSubmit()}
                disabled={submitting}
              >
                {submitting
                  ? t(
                      editingId
                        ? 'scheduledTasks.saving'
                        : 'scheduledTasks.creating',
                    )
                  : t(
                      editingId
                        ? 'scheduledTasks.save'
                        : 'scheduledTasks.create',
                    )}
              </button>
            </div>
          </div>
        </DialogShell>
      )}
      {referencePicker}

      {loadError && <div className={styles.loadError}>{loadError}</div>}

      {tasks !== null &&
        tasks.length === 0 &&
        !hasScopedWakeup &&
        (loopWakeupSkipped ?? 0) === 0 &&
        !loadError && (
          // Gated on in-scope wakeups (not on the future-only rows): the
          // wakeup section renders independently below, and "no scheduled
          // tasks" would be wrong on a page whose only pending work is a
          // session-only wakeup — including the window right after its tick
          // fired and before the next poll retires it. Also suppressed for
          // a partial read: skipped sessions may hold armed loops the page
          // simply could not see.
          <div className={styles.empty}>{t('scheduledTasks.empty')}</div>
        )}

      {controls}
      <div
        className={styles.list}
        onFocus={(event) => {
          // Portalled menu items disappear before the card does.
          if (event.currentTarget.contains(event.target)) {
            cardFocusRef.current = event.target;
          }
        }}
      >
        {visible.map((task) => {
          const title = task.name || task.prompt;
          const taskWorkspaceCwd =
            task.workspaceCwd ??
            (!isMultiWorkspace ? primaryWorkspaceCwd : undefined);
          const savedDeliveries = getTaskDeliveries(task);
          const deliveryLabel =
            savedDeliveries.length > 0
              ? `${t('scheduledTasks.delivery.cardPrefix')} ${savedDeliveries
                  .map(({ target }) => `${target.channelName} · ${target.id}`)
                  .join('; ')}`
              : undefined;
          const busy = busyId === taskKey(task);
          const taskRuns = task.runs ?? [];
          return (
            <div
              key={taskKey(task)}
              className={`${styles.card} ${task.enabled ? '' : styles.cardDisabled}`}
            >
              <div className={styles.cardHeader}>
                <button
                  type="button"
                  role="switch"
                  aria-checked={task.enabled}
                  aria-label={
                    task.enabled
                      ? t('scheduledTasks.disable')
                      : t('scheduledTasks.enable')
                  }
                  className={`${styles.toggle} ${task.enabled ? styles.toggleOn : ''}`}
                  onClick={() => void handleToggle(task)}
                  disabled={busy}
                >
                  <span className={styles.toggleKnob} />
                </button>
                <div className={styles.cardTitle} title={title}>
                  {title}
                </div>
                <div className={styles.cardMenu}>
                  <button
                    type="button"
                    className={`${styles.iconAction} ${styles.iconActionPrimary}`}
                    onClick={() => void handleRunNow(task)}
                    disabled={!task.enabled || runningTaskId !== null}
                    title={t('scheduledTasks.runNow')}
                    aria-label={t('scheduledTasks.runNow')}
                  >
                    <PlayIcon aria-hidden="true" />
                  </button>
                  <DropdownMenu
                    onOpenChange={(open) => {
                      if (open) menuHandoffRef.current = false;
                    }}
                  >
                    <DropdownMenuTrigger
                      ref={(el) => {
                        const key = taskKey(task);
                        if (el) menuTriggersRef.current.set(key, el);
                        else menuTriggersRef.current.delete(key);
                      }}
                      className={styles.iconAction}
                      disabled={busy}
                      title={t('scheduledTasks.more')}
                      aria-label={t('scheduledTasks.more')}
                    >
                      <EllipsisIcon aria-hidden="true" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent
                      align="end"
                      className="w-max max-w-[80vw]"
                      onCloseAutoFocus={(event) => {
                        if (menuHandoffRef.current) {
                          menuHandoffRef.current = false;
                          event.preventDefault();
                        }
                      }}
                    >
                      <DropdownMenuItem
                        className="min-h-10"
                        onSelect={() => {
                          cardFocusRef.current =
                            menuTriggersRef.current.get(taskKey(task)) ?? null;
                          menuHandoffRef.current = true;
                          openEdit(task);
                        }}
                        aria-label={t('scheduledTasks.edit')}
                      >
                        <PencilIcon aria-hidden="true" />
                        {t('scheduledTasks.edit')}
                      </DropdownMenuItem>
                      {effectiveWebhooksAvailable && (
                        <DropdownMenuItem
                          className="min-h-10"
                          onSelect={() => {
                            cardFocusRef.current =
                              menuTriggersRef.current.get(taskKey(task)) ??
                              null;
                            menuHandoffRef.current = true;
                            setWebhookTask(task);
                          }}
                          title={
                            !task.recurring
                              ? t('scheduledTasks.webhook.oneShotWarning')
                              : undefined
                          }
                        >
                          <WebhookIcon aria-hidden="true" />
                          {t(
                            task.webhook?.enabled
                              ? 'scheduledTasks.webhook.badgeEnabled'
                              : task.webhook
                                ? 'scheduledTasks.webhook.badgePaused'
                                : 'scheduledTasks.webhook.action',
                          )}
                        </DropdownMenuItem>
                      )}
                      <DropdownMenuItem
                        className="min-h-10"
                        variant="destructive"
                        onSelect={() => void handleDelete(task)}
                        aria-label={t('scheduledTasks.delete')}
                      >
                        <Trash2Icon aria-hidden="true" />
                        {t('scheduledTasks.delete')}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </div>

              <ScheduledTaskStatus task={task} />
              {task.name && (
                <div
                  className={`${styles.cardPrompt} ${styles.cardPromptPreview}`}
                  title={task.prompt}
                >
                  {task.prompt}
                </div>
              )}
              {deliveryLabel && (
                <div
                  className={styles.cardPrompt}
                  data-testid="scheduled-task-delivery"
                  title={deliveryLabel}
                >
                  {deliveryLabel}
                </div>
              )}
              {task.gate && (
                <div className={styles.cardPrompt} title={task.gate}>
                  {t('scheduledTasks.gate.cardPrefix')} {task.gate}
                </div>
              )}
              {(() => {
                const match = watchOfTask(
                  task.prompt,
                  autofixPrWatches.lists.get(
                    autofixPrWatchesKey(task.workspaceId),
                  )?.watches,
                );
                if (!match) return null;
                // A task left behind by a take-over stops at its next fire,
                // as its gate sees another session owns the watch; the stop
                // goes to the session that owns it, which this task's is not.
                const stale =
                  match.stale || task.sessionId !== match.watch.session;
                const owner = !stale ? task.sessionId : null;
                return (
                  <AutofixPrWatchSummary
                    watch={match.watch}
                    stale={stale}
                    showPr
                    stopping={stoppingWatch === taskKey(task)}
                    {...(owner
                      ? {
                          onStop: () =>
                            void handleStopWatch(task, match.watch, owner),
                        }
                      : {})}
                  />
                );
              })()}

              <div className={styles.cardFooter}>
                {taskWorkspaceCwd &&
                  renderWorkspacePill(
                    taskWorkspaceCwd,
                    workspaceLabelCandidates,
                  )}
                <span className={styles.schedulePill}>
                  <span className={styles.clockIcon} aria-hidden="true">
                    <Clock3Icon />
                  </span>
                  {describeCron(task.cron, t)}
                </span>
                <span className={styles.recurringTag}>
                  {t(
                    task.recurring
                      ? 'scheduledTasks.repeats'
                      : 'scheduledTasks.runsOnce',
                  )}
                </span>
                {/* Unbound tool-created / legacy tasks have no session at all,
                    so neither mode label applies to them. */}
                {(task.sessionMode === 'per_run' || task.sessionId) && (
                  <span
                    className={styles.sessionModeTag}
                    title={t(
                      task.sessionMode === 'per_run'
                        ? 'scheduledTasks.sessionMode.perRun.hint'
                        : 'scheduledTasks.sessionMode.persistent.hint',
                    )}
                  >
                    {task.sessionMode === 'per_run' ? (
                      <MessageSquarePlusIcon aria-hidden="true" />
                    ) : (
                      <MessagesSquareIcon aria-hidden="true" />
                    )}
                    {t(
                      task.sessionMode === 'per_run'
                        ? 'scheduledTasks.sessionMode.perRun'
                        : 'scheduledTasks.sessionMode.persistent',
                    )}
                  </span>
                )}
                {task.nextRunAt != null && (
                  <span
                    className={styles.countdown}
                    data-testid="scheduled-task-next-run"
                  >
                    <span className={styles.fieldHint}>
                      {t('scheduledTasks.nextRunLocal', {
                        when: safeLocaleString(task.nextRunAt),
                      })}
                    </span>
                    <span className={styles.hourglassIcon}>
                      <HourglassIcon aria-hidden="true" />
                      {formatCountdown(task.nextRunAt - now, t)}
                    </span>
                  </span>
                )}
                <span className={styles.lastFired}>
                  {describeLastRun(task, t)}
                </span>
                {task.gate && (
                  <span className={styles.lastFired}>
                    {describeGateStatus(task.gateStatus, t)}
                  </span>
                )}
                {task.sessionMode !== 'per_run' &&
                  task.sessionId &&
                  onOpenSession && (
                    <button
                      type="button"
                      className={styles.runsToggle}
                      onClick={() =>
                        onOpenSession(task.sessionId!, ...inWorkspace(task))
                      }
                      title={t('scheduledTasks.viewHistoryHint')}
                    >
                      {taskRuns.length > 0
                        ? t('scheduledTasks.viewHistory', {
                            count: taskRuns.length,
                          })
                        : t('scheduledTasks.viewHistoryEmpty')}
                    </button>
                  )}
                {taskRuns.length > 0 && (
                  <button
                    type="button"
                    className={styles.runsToggle}
                    aria-expanded={expandedRunsId === taskKey(task)}
                    onClick={() =>
                      setExpandedRunsId((cur) =>
                        cur === taskKey(task) ? null : taskKey(task),
                      )
                    }
                  >
                    {t('scheduledTasks.runHistory', {
                      count: taskRuns.length,
                    })}
                  </button>
                )}
              </div>

              {expandedRunsId === taskKey(task) && taskRuns.length > 0 && (
                <ul className={styles.runsList}>
                  {taskRuns
                    .map((run, index) => ({ run, index }))
                    .sort((a, b) => b.run.at - a.run.at || b.index - a.index)
                    .map(({ run, index }, position) => {
                      const descriptionId = `scheduled-run-${taskKey(task)}-${index}`;
                      const when = safeLocaleString(run.at);
                      return (
                        <li
                          key={run.runId ?? `${run.at}-${index}`}
                          className={styles.runsItem}
                        >
                          <span
                            id={descriptionId}
                            className={styles.runDescription}
                          >
                            {describeRun(run, t)}
                          </span>
                          {run.sessionId && onOpenSession && (
                            <button
                              type="button"
                              className={styles.runLink}
                              onClick={() =>
                                onOpenSession(
                                  run.sessionId!,
                                  ...inWorkspace(task),
                                )
                              }
                              title={t('scheduledTasks.openRunSession')}
                              aria-label={`${t('scheduledTasks.openRunSession')}: ${when} (#${position + 1})`}
                              aria-describedby={descriptionId}
                            >
                              {t('scheduledTasks.openRunSession')}
                            </button>
                          )}
                        </li>
                      );
                    })}
                </ul>
              )}
            </div>
          );
        })}
      </div>

      {/* Session-only one-shot wakeups are not tasks: they expire on their
       * own (the 1s tick above), so they get a quiet section below the
       * durable list rather than task cards. Gated on the in-scope state,
       * not the future-only rows: a partial read (every polled session
       * skipped) and the window right after a tick fired must still render
       * their notes instead of a heading-less blank. */}
      {(wakeupRows.length > 0 ||
        (loopWakeupSkipped ?? 0) > 0 ||
        hasScopedWakeup) && (
        <div
          className={styles.loopWakeupsSection}
          data-testid="scheduled-tasks-loop-wakeups"
        >
          <div className={styles.loopWakeupsHeading}>
            {t('scheduledTasks.loopWakeups')}
          </div>
          {(loopWakeupSkipped ?? 0) > 0 && (
            // The list is a partial read: name the gap instead of letting an
            // unreadable session's missing row read as "no wakeup".
            <div className={styles.loopWakeupsSkippedNote}>
              {t('scheduledTasks.loopWakeupsSkipped', {
                count: loopWakeupSkipped ?? 0,
              })}
            </div>
          )}
          {wakeupRows.length === 0 && hasScopedWakeup && (
            // A fired entry stays in the map until the next poll retires it:
            // no future row, but the loop is still armed.
            <div className={styles.loopWakeupsSkippedNote}>
              {t('scheduledTasks.loopWakeupActive')}
            </div>
          )}
          {wakeupRows.map((wakeup) => {
            // The aggregate view mixes workspaces, so the row names its own;
            // a locked (or single-workspace) page needs no badge.
            const badgeWorkspace =
              isMultiWorkspace && wakeup.workspaceId !== undefined
                ? workspaceLabelCandidates.find(
                    (ws) => ws.id === wakeup.workspaceId,
                  )
                : undefined;
            return (
              <div key={wakeup.sessionId} className={styles.loopWakeupRow}>
                <TimerIcon
                  className={styles.loopWakeupIcon}
                  aria-hidden="true"
                />
                <span
                  className={styles.loopWakeupName}
                  title={wakeup.sessionId}
                >
                  {loopWakeupSessionNames?.get(wakeup.sessionId) ??
                    wakeup.sessionId.slice(0, 8)}
                </span>
                {badgeWorkspace && (
                  <span className={styles.loopWakeupWorkspace}>
                    {renderWorkspacePill(
                      badgeWorkspace.cwd,
                      workspaceLabelCandidates,
                    )}
                  </span>
                )}
                <span className={styles.loopWakeupNext}>
                  {t('scheduledTasks.loopWakeupNextTick', {
                    time: formatClockTime(wakeup.fireAtMs, now),
                  })}
                </span>
                <span className={styles.loopWakeupPrompt} title={wakeup.prompt}>
                  {wakeup.prompt}
                </span>
              </div>
            );
          })}
        </div>
      )}
      {webhookTask && (
        <ScheduledTaskWebhookDialog
          task={webhookTask}
          baseUrl={workspace.baseUrl}
          actions={actions}
          modalRestoreFocusRef={cardFocusRef}
          onClose={() => setWebhookTask(null)}
          onChanged={() => {
            void reload();
            onTaskMutated?.({
              workspaceId: webhookTask.workspaceId,
              sessionId: webhookTask.sessionId,
            });
          }}
          onOpenSession={
            onOpenSession
              ? (sessionId) =>
                  onOpenSession(sessionId, ...inWorkspace(webhookTask))
              : undefined
          }
        />
      )}
    </div>
  );
}
