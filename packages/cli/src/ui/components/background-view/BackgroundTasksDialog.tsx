/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * BackgroundTasksDialog — overlay with two modes (`list`, `detail`).
 * Key handling is scoped to this component; the composer is muted via
 * the `bgDialogOpen` branch in InputPrompt while the dialog is open.
 */

import type React from 'react';
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Box, Text } from 'ink';
import stringWidth from 'string-width';
import {
  useBackgroundTaskViewState,
  useBackgroundTaskViewActions,
} from '../../contexts/BackgroundTaskViewContext.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { keyMatchers, Command } from '../../keyMatchers.js';
import { MaxSizedBox } from '../shared/MaxSizedBox.js';
import { theme } from '../../semantic-colors.js';
import { useConfig } from '../../contexts/ConfigContext.js';
import {
  buildBackgroundEntryLabel,
  MAX_RECENT_ACTIVITIES,
} from '@qwen-code/qwen-code-core/agents/background-tasks.js';
import type {
  AgentTask,
  BackgroundApproval,
} from '@qwen-code/qwen-code-core/agents/background-tasks.js';
import {
  isActiveWorkflowStatus,
  isTerminalWorkflowStatus,
} from '@qwen-code/qwen-code-core/agents/workflow-run-registry.js';
import type {
  WorkflowApproval,
  WorkflowTask,
} from '@qwen-code/qwen-code-core/agents/workflow-run-registry.js';
import type { MonitorTask } from '@qwen-code/qwen-code-core/services/monitorRegistry.js';
import type { ToolCallConfirmationDetails } from '@qwen-code/qwen-code-core/tools/tools.js';
import { ToolConfirmationMessage } from '../messages/ToolConfirmationMessage.js';
import { WorkflowSaveOverlay } from './workflow-save-overlay.js';
import { formatDuration, formatTokenCount } from '../../utils/formatters.js';
import {
  escapeAnsiCtrlCodes,
  getCachedStringWidth,
  sanitizeMultilineForDisplay,
} from '../../utils/textUtils.js';
import { TOOL_DISPLAY_BY_NAME } from '../../utils/tool-display-map.js';
import {
  type AgentDialogEntry,
  type DialogEntry,
  type DreamDialogEntry,
  compareActiveThenTerminal,
  entryId,
} from '../../hooks/useBackgroundTaskView.js';
import {
  videoDiagnostic,
  videoOperationLabel,
  videoOutputLabel,
} from '../../utils/video-task-labels.js';
import { localizeToolDisplayName, t } from '../../../i18n/index.js';
import {
  ancestorChain,
  computeAgentTreeInfo,
  computeUserBlockingIds,
  registeredSubtreeUsage,
  statusGlyph,
  treeRowPrefix,
} from './agent-forest.js';

// `DialogEntry['status']` widens the shared terminal states with the active
// states used by agents and workflows.
type EntryStatus = DialogEntry['status'];

// Bounds MaxSizedBox's per-tick layout work when a live activity carries a
// pathological description (e.g. a heredoc script). A very large terminal
// could in principle display more than this, so on such a description the
// live row is truncated with an ellipsis; the cap trades that rare edge for
// a hard ceiling on wrap-layout cost.
const MAX_LIVE_LABEL_CHARS = 4096;

function formatActivityLabel(name: string, description: string | undefined) {
  const display = localizeToolDisplayName(TOOL_DISPLAY_BY_NAME[name] ?? name);
  const singleLineDesc = description
    ? description.replace(/\s*\n\s*/g, ' ').trim()
    : '';
  return singleLineDesc ? `${display}(${singleLineDesc})` : display;
}

function statusVerb(status: EntryStatus): string {
  switch (status) {
    case 'running':
      return t('Running');
    case 'pausing':
      return t('Pausing');
    case 'paused':
      return t('Paused');
    case 'completed':
      return t('Completed');
    case 'failed':
      return t('Failed');
    case 'cancelled':
      return t('Stopped');
    default: {
      const _exhaustive: never = status;
      throw new Error(`statusVerb: unknown status: ${String(_exhaustive)}`);
    }
  }
}

function formatSessionCount(count: number): string {
  return count === 1
    ? t('{{count}} session', { count: String(count) })
    : t('{{count}} sessions', { count: String(count) });
}

function formatTopicCount(count: number): string {
  return count === 1
    ? t('{{count}} topic', { count: String(count) })
    : t('{{count}} topics', { count: String(count) });
}

function formatToolUseCount(count: number): string {
  return count === 1
    ? t('{{count}} tool call', { count: String(count) })
    : t('{{count}} tool calls', { count: String(count) });
}

function formatEventCount(count: number): string {
  return count === 1
    ? t('{{count}} event', { count: String(count) })
    : t('{{count}} events', { count: String(count) });
}

function formatDreamRowLabel(entry: DreamDialogEntry): string {
  if (entry.sessionCount === undefined) {
    return t('[dream] memory consolidation');
  }

  return entry.sessionCount === 1
    ? t('[dream] memory consolidation (reviewing {{count}} session)', {
        count: String(entry.sessionCount),
      })
    : t('[dream] memory consolidation (reviewing {{count}} sessions)', {
        count: String(entry.sessionCount),
      });
}

interface StatusPresentation {
  icon: string;
  color: string;
  labelColor: string;
}

function statusPresentation(status: EntryStatus): StatusPresentation | null {
  switch (status) {
    case 'pausing':
      return {
        icon: '\u2026',
        color: theme.status.warning,
        labelColor: theme.status.warningDim,
      };
    case 'paused':
      return {
        icon: '\u23F8',
        color: theme.status.warning,
        labelColor: theme.status.warningDim,
      };
    case 'completed':
      return {
        icon: '\u2714',
        color: theme.status.success,
        labelColor: theme.text.secondary,
      };
    case 'failed':
      return {
        icon: '\u2716',
        color: theme.status.error,
        labelColor: theme.status.errorDim,
      };
    case 'cancelled':
      return {
        icon: '\u2716',
        color: theme.status.warning,
        labelColor: theme.status.warningDim,
      };
    default:
      return null;
  }
}

function isStoppableEntry(entry: DialogEntry): boolean {
  if (entry.kind === 'video') return false;
  return (
    entry.status === 'running' ||
    (entry.kind === 'workflow' && isActiveWorkflowStatus(entry.status))
  );
}

function workflowPauseHint(entry: DialogEntry | null): string | undefined {
  if (entry?.kind !== 'workflow' || !entry.isBackgrounded) return undefined;
  // 'pausing' deliberately gets no footer hint: it is a status, not a
  // keybinding; the detail body's Pausing explainer already carries it.
  switch (entry.status) {
    case 'running':
      return 'p pause (cooperative)';
    case 'paused':
      return 'p resume (cooperative)';
    default:
      return undefined;
  }
}

// Foreground agent rows get this prefix so users can tell at a glance
// that cancelling one will unblock — and end — the parent's current
// turn, a much heavier consequence than cancelling a truly async
// background entry. `[blocking]` reads more directly than the earlier
// `[in turn]` (which was widely misread as "queued / sequential" —
// the opposite meaning).
const FOREGROUND_ROW_PREFIX = '[blocking]';
const SHELL_ROW_PREFIX = '[shell]';

function rowLabel(entry: DialogEntry, userBlocking: boolean): string {
  switch (entry.kind) {
    case 'agent': {
      const label = buildBackgroundEntryLabel(entry, { includePrefix: false });
      // `[blocking]` warns that cancelling ends the USER's turn. That is
      // only true when the whole ancestor chain is foreground — a nested
      // foreground child awaited by a background parent blocks that
      // parent, not the user. The caller resolves the verdict via
      // computeUserBlockingIds.
      const base = userBlocking ? `${FOREGROUND_ROW_PREFIX} ${label}` : label;
      // Flag agents with a parked approval so the user can spot which row to
      // open from the list without entering each detail view.
      return entry.pendingApprovals?.length
        ? `${base} ⚠ ${t('needs approval')}`
        : base;
    }
    case 'shell':
      // Shell / monitor prefixes mirror the dialog's "section" visual hint
      // without needing per-kind section headers (which would complicate
      // the windowing math). Long commands / descriptions wrap (ListBody
      // renders rows with plain `<Text>`, no truncation helper), which
      // is acceptable for the dialog's information-density profile —
      // adding `wrap="truncate-end"` here would hide context the user
      // explicitly opened the dialog to see.
      return `${SHELL_ROW_PREFIX} ${entry.command}`;
    case 'monitor':
      return `[${entry.source ? 'mcp events' : 'monitor'}] ${entry.description}`;
    case 'workflow': {
      const label = entry.meta?.name ?? entry.runId;
      const phase = entry.currentPhase ? ` · ${entry.currentPhase}` : '';
      const counts =
        entry.agentsDispatched > 0
          ? ` (${entry.agentsCompleted}/${entry.agentsDispatched})`
          : '';
      const approval = entry.pendingApprovals.length
        ? ` ⚠ ${t('needs approval')}`
        : '';
      return `[workflow] ${label}${phase}${counts}${approval}`;
    }
    case 'video':
      return `[${t('video')}] ${videoOperationLabel(entry.operation)} · ${t(entry.phase)} · ${entry.taskId}`;
    case 'dream':
      return formatDreamRowLabel(entry);
    default: {
      const _exhaustive: never = entry;
      throw new Error(
        `rowLabel: unknown DialogEntry kind: ${JSON.stringify(_exhaustive)}`,
      );
    }
  }
}

/**
 * The detail view's Parent line for a nested agent: a breadcrumb of the
 * present ancestor chain (`main › researcher — <description>`), rooted at
 * '…' when the chain breaks before the top level, or the launch-time
 * `parentName` when the immediate parent is already gone. Undefined for
 * top-level agents (they get no Parent section).
 */
function formatParentBreadcrumb(
  entry: AgentDialogEntry,
  lookup: (id: string) => AgentTask | undefined,
): string | undefined {
  if (entry.parentAgentId == null) return undefined;
  const { chain, terminatedBy } = ancestorChain(entry, lookup);
  if (chain.length === 0) {
    return `${entry.parentName ?? t('unknown agent')} · ${t('no longer running')}`;
  }
  // ancestorChain returns nearest-first; the breadcrumb reads root-first.
  const rootFirst = [...chain].reverse();
  const crumbs = [
    terminatedBy === 'root' ? 'main' : '…',
    ...rootFirst.map((p) => p.subagentType ?? 'agent'),
  ].join(' › ');
  const immediateParent = chain[0];
  const desc = immediateParent.description
    ? ` — ${immediateParent.description}`
    : '';
  return `${crumbs}${desc}`;
}

function elapsedFor(entry: { startTime: number; endTime?: number }): string {
  const elapsedMs = Math.max(
    0,
    (entry.endTime ?? Date.now()) - entry.startTime,
  );
  // Round down to whole seconds — the detail subtitle is a glanceable
  // indicator, not a stopwatch, and sub-second precision flickers distract
  // from the actual status change.
  const wholeSeconds = Math.floor(elapsedMs / 1000);
  return formatDuration(wholeSeconds * 1000, { hideTrailingZeros: true });
}

// Manually truncate to an exact cell width so each row lines up with the
// others regardless of content length. Relying on Ink's `wrap="truncate-end"`
// inside MaxSizedBox produced inconsistent row widths when some rows fit and
// others needed ellipsis, breaking the left-column alignment of the prefix.
function truncateToWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  // Cache the full-string measurement: the detail view re-renders every
  // second and this runs once per (unchanged) history row. The per-char
  // loop below only executes on the rare row that actually needs an
  // ellipsis, so it stays on the uncached primitive.
  if (getCachedStringWidth(text) <= maxWidth) return text;
  const ellipsis = '…';
  const ellipsisWidth = stringWidth(ellipsis);
  const target = Math.max(0, maxWidth - ellipsisWidth);
  let width = 0;
  let result = '';
  for (const char of text) {
    const charWidth = stringWidth(char);
    if (width + charWidth > target) break;
    width += charWidth;
    result += char;
  }
  return result + ellipsis;
}

// ─── List mode ─────────────────────────────────────────────

const ListBody: React.FC<{
  entries: readonly DialogEntry[];
  selectedIndex: number;
  maxRows: number;
}> = ({ entries, selectedIndex, maxRows }) => {
  // Keep the "Background tasks (N)" section header rendered even when the
  // list is empty, so the overlay doesn't collapse into a single line of
  // empty-state text when the last task finishes while the dialog is open.
  if (entries.length === 0) {
    return (
      <Box flexDirection="column">
        <Box paddingX={1}>
          <Text bold>{t('Background tasks')}</Text>
          <Text color={theme.text.secondary}> (0)</Text>
        </Box>
        <Box paddingX={1}>
          <Text color={theme.text.secondary}>
            {t('No tasks currently running')}
          </Text>
        </Box>
      </Box>
    );
  }

  // Window entries around selectedIndex. When the list fits, show
  // everything; otherwise centre the selection and clamp to the ends.
  // "+N more above/below" lines consume one row each on the respective
  // side, so subtract them from the available row budget.
  const fits = entries.length <= maxRows;
  const effectiveRows = Math.max(1, fits ? maxRows : maxRows - 2);
  const windowStart = fits
    ? 0
    : Math.max(
        0,
        Math.min(
          selectedIndex - Math.floor(effectiveRows / 2),
          entries.length - effectiveRows,
        ),
      );
  const windowEnd = fits
    ? entries.length
    : Math.min(entries.length, windowStart + effectiveRows);
  const hiddenAbove = windowStart;
  const hiddenBelow = entries.length - windowEnd;
  const visible = entries.slice(windowStart, windowEnd);

  // Nested-agent affordances, computed over the FULL roster (not the
  // window) so indent and the [blocking] verdict don't change as the
  // selection scrolls a parent out of view. The entries arrive already
  // grouped depth-first (useBackgroundTaskView applies
  // reorderChildrenUnderParents), so indentation lines up with position.
  const treeInfo = computeAgentTreeInfo(entries);
  const blockingIds = computeUserBlockingIds(entries);

  return (
    <Box flexDirection="column">
      <Box paddingX={1}>
        <Text bold>{t('Background tasks')}</Text>
        <Text color={theme.text.secondary}> ({entries.length})</Text>
      </Box>
      <Box flexDirection="column">
        {hiddenAbove > 0 && (
          <Box paddingX={1}>
            <Text color={theme.text.secondary}>
              {`  ^ ${t('{{count}} more above', { count: String(hiddenAbove) })}`}
            </Text>
          </Box>
        )}
        {visible.map((entry, visibleIdx) => {
          const idx = windowStart + visibleIdx;
          const isSelected = idx === selectedIndex;
          const presentation = statusPresentation(entry.status);
          const labelColor = isSelected
            ? theme.text.accent
            : presentation
              ? presentation.labelColor
              : theme.text.primary;
          const treePrefix =
            entry.kind === 'agent'
              ? treeRowPrefix(entry, treeInfo.get(entry.agentId))
              : '';
          return (
            <Box key={entryId(entry)} flexDirection="row" paddingX={1}>
              <Text color={isSelected ? theme.text.accent : undefined}>
                {isSelected ? '> ' : '  '}
              </Text>
              {treePrefix !== '' && (
                <Text color={theme.text.secondary}>{treePrefix}</Text>
              )}
              <Text color={labelColor}>
                {escapeAnsiCtrlCodes(
                  rowLabel(
                    entry,
                    entry.kind === 'agent' && blockingIds.has(entry.agentId),
                  ),
                )}
              </Text>
            </Box>
          );
        })}
        {hiddenBelow > 0 && (
          <Box paddingX={1}>
            <Text color={theme.text.secondary}>
              {`  v ${t('{{count}} more below', { count: String(hiddenBelow) })}`}
            </Text>
          </Box>
        )}
      </Box>
    </Box>
  );
};

// ─── Detail mode ───────────────────────────────────────────

const DetailBody: React.FC<{
  entry: DialogEntry;
  maxHeight: number;
  maxWidth: number;
}> = ({ entry, maxHeight, maxWidth }) => {
  switch (entry.kind) {
    case 'agent':
      return (
        <AgentDetailBody
          entry={entry}
          maxHeight={maxHeight}
          maxWidth={maxWidth}
        />
      );
    case 'shell':
      return (
        <ShellDetailBody
          entry={entry}
          maxHeight={maxHeight}
          maxWidth={maxWidth}
        />
      );
    case 'monitor':
      return (
        <MonitorDetailBody
          entry={entry}
          maxHeight={maxHeight}
          maxWidth={maxWidth}
        />
      );
    case 'workflow':
      return (
        <WorkflowDetailBody
          entry={entry}
          maxHeight={maxHeight}
          maxWidth={maxWidth}
        />
      );
    case 'video':
      return (
        <Box flexDirection="column">
          <Text>{rowLabel(entry, false)}</Text>
          {entry.outputs.map((item) => (
            <Text key={item.role}>
              {videoOutputLabel(item.role)} ·{' '}
              {item.workspacePath ?? t(item.state)}
            </Text>
          ))}
          {entry.error && (
            <Text>
              {sanitizeMultilineForDisplay(videoDiagnostic(entry.error))}
            </Text>
          )}
          {entry.canRetry && <Text>/tasks retry {entry.taskId}</Text>}
        </Box>
      );
    case 'dream':
      return (
        <DreamDetailBody
          entry={entry}
          maxHeight={maxHeight}
          maxWidth={maxWidth}
        />
      );
    default: {
      const _exhaustive: never = entry;
      throw new Error(
        `DetailBody: unknown DialogEntry kind: ${JSON.stringify(_exhaustive)}`,
      );
    }
  }
};

// ─── Dream detail body ─────────────────────────────────────
//
// Shows what the agent is reviewing (session count), what it has
// touched (topic files, only populated on completion), and the latest
// progress text from MemoryManager. Cancellation is wired through the
// shared `x stop` keystroke (handled by `cancelSelected` in the
// context, which routes dream entries to `MemoryManager.cancelTask`).
// In-flight progress is still static — the dream's fork agent reports
// only at schedule + completion via MemoryManager.update; live
// per-turn phase reporting requires extending runForkedAgent's
// AgentPathParams with an onAssistantMessage callback (separate PR).
//
// Layout follows the Shell/Monitor convention — flat children of
// MaxSizedBox separated by empty `<Box />` spacers (nesting a
// `flexDirection="column"` container inside MaxSizedBox eats the
// children silently).
const DreamDetailBody: React.FC<{
  entry: DreamDialogEntry;
  maxHeight: number;
  maxWidth: number;
}> = ({ entry, maxHeight, maxWidth }) => {
  const title = t('Dream');
  const presentation = statusPresentation(entry.status);
  const dimSubtitleParts: string[] = [elapsedFor(entry)];
  if (entry.sessionCount !== undefined) {
    dimSubtitleParts.push(formatSessionCount(entry.sessionCount));
  }
  if (entry.touchedTopics && entry.touchedTopics.length > 0) {
    dimSubtitleParts.push(formatTopicCount(entry.touchedTopics.length));
  }

  // Topic file lists can grow for an active session sweep; cap the
  // displayed slice and add a "+N more" tail rather than letting the
  // dialog body push the hint footer off-screen.
  const MAX_TOPICS = 8;
  const topics = entry.touchedTopics ?? [];
  const visibleTopics = topics.slice(0, MAX_TOPICS);
  const hiddenTopicCount = Math.max(0, topics.length - visibleTopics.length);
  const hasError = Boolean(entry.error);

  return (
    <MaxSizedBox
      maxHeight={maxHeight}
      maxWidth={maxWidth}
      overflowDirection="bottom"
    >
      <Box>
        <Text bold color={theme.text.accent}>
          {title}
        </Text>
      </Box>
      <Box>
        {presentation && (
          <Text color={presentation.color}>
            {`${presentation.icon} ${statusVerb(entry.status)} · `}
          </Text>
        )}
        <Text color={theme.text.secondary}>{dimSubtitleParts.join(' · ')}</Text>
      </Box>

      {entry.sessionCount !== undefined && (
        <Fragment>
          <Box />
          <Box>
            <Text bold dimColor>
              {t('Sessions reviewing')}
            </Text>
          </Box>
          <Box>
            <Text>{String(entry.sessionCount)}</Text>
          </Box>
        </Fragment>
      )}

      {entry.progressText && (
        <Fragment>
          <Box />
          <Box>
            <Text bold dimColor>
              {t('Progress')}
            </Text>
          </Box>
          <Box>
            <Text wrap="wrap">{entry.progressText}</Text>
          </Box>
        </Fragment>
      )}

      {topics.length > 0 && (
        <Fragment>
          <Box />
          <Box>
            <Text bold dimColor>
              {t('Topics touched ({{count}})', {
                count: String(topics.length),
              })}
            </Text>
          </Box>
          {visibleTopics.map((topic) => (
            <Box key={topic}>
              <Text>{`  · ${topic}`}</Text>
            </Box>
          ))}
          {hiddenTopicCount > 0 && (
            <Box>
              <Text
                color={theme.text.secondary}
              >{`  · +${t('{{count}} more', { count: String(hiddenTopicCount) })}`}</Text>
            </Box>
          )}
        </Fragment>
      )}

      {hasError && (
        <Fragment>
          <Box />
          <Box>
            <Text bold color={theme.status.error}>
              {t('Error')}
            </Text>
          </Box>
          <Box>
            <Text color={theme.status.error} wrap="wrap">
              {entry.error}
            </Text>
          </Box>
        </Fragment>
      )}

      {/*
        Lock-release / metadata-write warnings on a successfully-
        completed dream. Rendered as warnings (not errors) so the
        terminal status stays Completed; explains why subsequent
        dreams may be silently skipped as 'locked' (lock release
        failure) or why the scheduler gate isn't picking up the
        latest run (metadata write failure).
      */}
      {entry.lockReleaseError && (
        <Fragment>
          <Box />
          <Box>
            <Text bold color={theme.status.warning}>
              {t('Lock release warning')}
            </Text>
          </Box>
          <Box>
            <Text color={theme.status.warning} wrap="wrap">
              {entry.lockReleaseError}
            </Text>
          </Box>
          <Box>
            <Text color={theme.text.secondary} wrap="wrap">
              {t(
                "Subsequent dreams may be skipped as locked until the next session's staleness sweep cleans the file.",
              )}
            </Text>
          </Box>
        </Fragment>
      )}
      {entry.metadataWriteError && (
        <Fragment>
          <Box />
          <Box>
            <Text bold color={theme.status.warning}>
              {t('Metadata write warning')}
            </Text>
          </Box>
          <Box>
            <Text color={theme.status.warning} wrap="wrap">
              {entry.metadataWriteError}
            </Text>
          </Box>
          <Box>
            <Text color={theme.text.secondary} wrap="wrap">
              {t(
                "The scheduler gate did not see this dream's timestamp; the next dream cycle may re-fire sooner than usual.",
              )}
            </Text>
          </Box>
        </Fragment>
      )}
    </MaxSizedBox>
  );
};

function formatAgentUsage(stats: { outputTokens: number; toolUses: number }) {
  return [
    stats.outputTokens === 1
      ? t('1 output token')
      : t('{{count}} output tokens', { count: String(stats.outputTokens) }),
    formatToolUseCount(stats.toolUses),
  ].join(' · ');
}

const AgentDetailBody: React.FC<{
  entry: AgentDialogEntry;
  maxHeight: number;
  maxWidth: number;
}> = ({ entry, maxHeight, maxWidth }) => {
  const config = useConfig();
  const title = escapeAnsiCtrlCodes(
    `${entry.subagentType ?? 'Agent'} \u203A ${buildBackgroundEntryLabel(entry, { includePrefix: false })}`,
  );

  const presentation = statusPresentation(entry.status);
  const dimSubtitleParts: string[] = [elapsedFor(entry)];
  // Nesting badge: launch depth is 0-based, user-facing levels are 1-based
  // (a top-level sub-agent is level 1 and gets no badge).
  if ((entry.depth ?? 0) > 0) {
    dimSubtitleParts.push(
      t('nested \u00B7 level {{level}} of {{max}}', {
        level: String((entry.depth ?? 0) + 1),
        max: String(config.getMaxSubagentDepth()),
      }),
    );
  }

  // Parent breadcrumb + live children, resolved from the registry at
  // render time (the detail body re-renders on activity ticks, so both
  // stay current). Every lookup tolerates eviction: a missing ancestor
  // truncates the breadcrumb with '\u2026', a fully-gone parent falls back to
  // the launch-time parentName captured at registration.
  const registry = config.getBackgroundTaskRegistry();
  const parentLine = formatParentBreadcrumb(entry, (id) => registry.get(id));
  // Same active-first / newest-first ordering as the main roster: getAll()
  // is insertion-ordered, so without the sort a parent with more than five
  // children would hide its still-running newest child behind its oldest
  // completed ones.
  const agents = registry.getAll();
  const childAgents = agents
    .filter((task) => task.parentAgentId === entry.agentId)
    .sort(compareActiveThenTerminal);
  const subtree = childAgents.length
    ? registeredSubtreeUsage(entry.agentId, agents)
    : undefined;
  const subtreeLine = subtree
    ? t('Registered subtree ({{reported}}/{{size}} reporting): {{usage}}', {
        reported: String(subtree.reporting),
        size: String(subtree.size),
        usage: subtree.reporting ? formatAgentUsage(subtree) : t('unavailable'),
      })
    : undefined;
  if (entry.stats || subtree) {
    dimSubtitleParts.push(
      t('Self: {{usage}}', {
        usage: entry.stats ? formatAgentUsage(entry.stats) : t('unavailable'),
      }),
    );
  }
  const visibleChildAgents = childAgents.slice(0, 5);
  const hiddenChildCount = childAgents.length - visibleChildAgents.length;

  // Registry stores activities newest-last; keep that order so the live
  // row sits at the bottom of the Progress block. Re-cap defensively in
  // case a resume path ever restores an oversized buffer.
  const activities = (entry.recentActivities ?? []).slice(
    -MAX_RECENT_ACTIVITIES,
  );
  const blockedReason = entry.resumeBlockedReason;
  const hasError = Boolean(entry.error);
  const hasBlockedReason = Boolean(blockedReason);

  // Prompt: show at most 5 newline-delimited segments, each row truncated
  // to one visual line. Append an ellipsis if the source had more.
  const promptLines = entry.prompt ? entry.prompt.split('\n') : [];
  const visiblePromptLines = promptLines.slice(0, 5);
  const promptTruncated = promptLines.length > visiblePromptLines.length;
  if (promptTruncated && visiblePromptLines.length > 0) {
    const lastIdx = visiblePromptLines.length - 1;
    visiblePromptLines[lastIdx] =
      `${visiblePromptLines[lastIdx].trimEnd()}\u2026`;
  }

  // The live row (the newest activity) is the whole reason to open this
  // view, so it always renders in full and wraps. The older history rows
  // are one-line context. `MaxSizedBox` clips from the *bottom*, so a full
  // 10-row history would push the live command \u2014 and the Transcript pointer
  // below it \u2014 off a short terminal, inverting what this view is for. Budget
  // the always-valuable sections first, then give what's left to the history,
  // dropping the OLDEST rows first so the live row survives (issue #6569).
  const liveActivity =
    activities.length > 0 ? activities[activities.length - 1] : undefined;
  const historyActivities = activities.slice(0, -1);
  const liveFullLabel = liveActivity
    ? sanitizeMultilineForDisplay(
        formatActivityLabel(liveActivity.name, liveActivity.description),
      )
    : '';
  const liveLabel =
    liveFullLabel.length > MAX_LIVE_LABEL_CHARS
      ? `${liveFullLabel.slice(0, MAX_LIVE_LABEL_CHARS)}\u2026`
      : liveFullLabel;
  const wrappedRows = (text: string) =>
    maxWidth > 0
      ? Math.max(1, Math.ceil(getCachedStringWidth(text) / maxWidth))
      : 1;
  // Reserve height for every section that is NOT a history row. Each
  // `<Box />` spacer is one line, each bold header is one line.
  const subtitle = dimSubtitleParts.join(' · ');
  const statusPrefix = presentation
    ? `${presentation.icon} ${statusVerb(entry.status)} · `
    : '';
  let reservedLines = 1 + wrappedRows(statusPrefix + subtitle);
  if (subtreeLine) reservedLines += wrappedRows(subtreeLine);
  if (parentLine !== undefined) reservedLines += 3; // spacer + header + path
  if (visibleChildAgents.length > 0) {
    reservedLines +=
      2 + visibleChildAgents.length + (hiddenChildCount > 0 ? 1 : 0);
  }
  if (liveActivity) reservedLines += 2 + wrappedRows(`> ${liveLabel}`);
  if (entry.outputFile) {
    reservedLines += 2 + wrappedRows(`  ${entry.outputFile}`);
  }
  if (visiblePromptLines.length > 0) {
    reservedLines += 2 + visiblePromptLines.length;
  }
  // Terminal-state sections (rare, and mutually exclusive with an active
  // live command); a small fixed reserve keeps the estimate conservative.
  if (hasBlockedReason) reservedLines += 3;
  if (hasError) reservedLines += 3;
  const historyBudget = Math.max(0, maxHeight - reservedLines);
  const shownHistory = historyActivities.slice(
    Math.max(0, historyActivities.length - historyBudget),
  );

  return (
    <MaxSizedBox
      maxHeight={maxHeight}
      maxWidth={maxWidth}
      overflowDirection="bottom"
    >
      <Box>
        <Text bold color={theme.text.accent}>
          {title}
        </Text>
      </Box>
      <Box>
        <Text color={theme.text.secondary}>
          {presentation && (
            <Text color={presentation.color}>{statusPrefix}</Text>
          )}
          {subtitle}
        </Text>
      </Box>

      {subtreeLine && (
        <Box>
          <Text color={theme.text.secondary}>{subtreeLine}</Text>
        </Box>
      )}

      {parentLine !== undefined && (
        <Fragment>
          <Box />
          <Box>
            <Text bold dimColor>
              {t('Parent')}
            </Text>
          </Box>
          <Box>
            <Text color={theme.text.secondary} wrap="truncate-end">
              {`  ${escapeAnsiCtrlCodes(parentLine)}`}
            </Text>
          </Box>
        </Fragment>
      )}

      {visibleChildAgents.length > 0 && (
        <Fragment>
          <Box />
          <Box>
            <Text bold dimColor>
              {t('Sub-agents')}
              <Text
                color={theme.text.secondary}
              >{` (${childAgents.length})`}</Text>
            </Text>
          </Box>
          {visibleChildAgents.map((child) => (
            <Box key={child.agentId}>
              <Text color={theme.text.secondary} wrap="truncate-end">
                {`  ${statusGlyph(child.status)} ${escapeAnsiCtrlCodes(
                  `${child.subagentType ?? 'agent'} \u2014 ${child.description}`,
                )} \u00B7 ${elapsedFor(child)}`}
              </Text>
            </Box>
          ))}
          {hiddenChildCount > 0 && (
            <Box>
              <Text color={theme.text.secondary}>
                {`  \u2026 ${t('{{count}} more', { count: String(hiddenChildCount) })}`}
              </Text>
            </Box>
          )}
        </Fragment>
      )}

      {activities.length > 0 && (
        <Fragment>
          <Box />
          <Box>
            <Text bold dimColor>
              {t('Progress')}
            </Text>
          </Box>
          {shownHistory.map((a, i) => {
            // ASCII `>` is unambiguously one cell wide in every terminal
            // font, so `> ` (2 cells) aligns with the two-space indent on
            // the history rows. Unicode chevrons rendered with inconsistent
            // width broke alignment in some fonts. History rows stay one
            // line; only the live row below wraps.
            const prefix = '  ';
            // `sanitizeMultilineForDisplay` (not just `escapeAnsiCtrlCodes`)
            // because bare C0 controls (\r, BS, BEL, DEL) pass through the
            // ANSI-sequence escape and could still corrupt the row.
            const fullLabel = sanitizeMultilineForDisplay(
              formatActivityLabel(a.name, a.description),
            );
            const label = truncateToWidth(
              fullLabel,
              Math.max(0, maxWidth - getCachedStringWidth(prefix)),
            );
            return (
              <Box key={`${a.at}-${i}`}>
                <Text color={theme.text.secondary}>
                  {prefix}
                  {label}
                </Text>
              </Box>
            );
          })}
          {liveActivity && (
            // The live row is the one the user opens this view to inspect
            // ("is this command stuck or still reasonable?"), so it renders
            // in full and wraps; the height budget above keeps it and the
            // Transcript pointer on-screen by trimming older history first.
            // Prefix and label must be ONE string child: MaxSizedBox's wrap
            // layout drops the prefix's trailing space when they arrive as
            // separate segments (`> Shell` → `>Shell`).
            <Box key="live">
              <Text color={theme.text.primary}>{`> ${liveLabel}`}</Text>
            </Box>
          )}
        </Fragment>
      )}

      {entry.outputFile && (
        <Fragment>
          <Box />
          <Box>
            <Text bold dimColor>
              {t('Transcript')}
            </Text>
          </Box>
          <Box>
            {/* `wrap="wrap"`, not `truncate-end`: a real transcript path is
                ~130 chars and only exists to be copied / `tail -f`'d, so
                truncating it withholds the one string the section is for. */}
            <Text color={theme.text.secondary} wrap="wrap">
              {`  ${escapeAnsiCtrlCodes(entry.outputFile)}`}
            </Text>
          </Box>
        </Fragment>
      )}

      {visiblePromptLines.length > 0 && (
        <Fragment>
          <Box />
          <Box>
            <Text bold dimColor>
              {t('Prompt')}
            </Text>
          </Box>
          {visiblePromptLines.map((line, i) => (
            <Box key={`prompt-${i}`}>
              <Text wrap="truncate-end">
                {escapeAnsiCtrlCodes(line) || ' '}
              </Text>
            </Box>
          ))}
        </Fragment>
      )}

      {hasBlockedReason && (
        <Fragment>
          <Box />
          <Box>
            <Text bold color={theme.status.error}>
              {t('Resume blocked')}
            </Text>
          </Box>
          <Box>
            <Text color={theme.status.error} wrap="wrap">
              {blockedReason}
            </Text>
          </Box>
        </Fragment>
      )}

      {hasError && (
        <Fragment>
          <Box />
          <Box>
            <Text bold color={theme.status.error}>
              {t('Error')}
            </Text>
          </Box>
          <Box>
            <Text color={theme.status.error} wrap="wrap">
              {entry.error}
            </Text>
          </Box>
        </Fragment>
      )}
    </MaxSizedBox>
  );
};

const ShellDetailBody: React.FC<{
  entry: import('@qwen-code/qwen-code-core').ShellTask;
  maxHeight: number;
  maxWidth: number;
}> = ({ entry, maxHeight, maxWidth }) => {
  const title = `${t('Shell')} \u203A ${entry.command}`;

  const presentation = statusPresentation(entry.status);
  const dimSubtitleParts: string[] = [elapsedFor(entry)];
  if (entry.pid !== undefined) {
    dimSubtitleParts.push(t('pid {{pid}}', { pid: String(entry.pid) }));
  }
  if (entry.status === 'completed' && entry.exitCode !== undefined) {
    dimSubtitleParts.push(
      t('exit {{exitCode}}', { exitCode: String(entry.exitCode) }),
    );
  }

  const hasError = entry.status === 'failed' && Boolean(entry.error);

  return (
    <MaxSizedBox
      maxHeight={maxHeight}
      maxWidth={maxWidth}
      overflowDirection="bottom"
    >
      <Box>
        <Text bold color={theme.text.accent}>
          {title}
        </Text>
      </Box>
      <Box>
        {presentation && (
          <Text color={presentation.color}>
            {`${presentation.icon} ${statusVerb(entry.status)} \u00B7 `}
          </Text>
        )}
        <Text color={theme.text.secondary}>
          {dimSubtitleParts.join(' \u00B7 ')}
        </Text>
      </Box>

      <Box />
      <Box>
        <Text bold dimColor>
          {t('Working dir')}
        </Text>
      </Box>
      <Box>
        <Text wrap="truncate-end">{entry.cwd}</Text>
      </Box>

      <Box />
      <Box>
        <Text bold dimColor>
          {t('Output file')}
        </Text>
      </Box>
      <Box>
        <Text wrap="truncate-end">{entry.outputFile}</Text>
      </Box>

      {hasError && (
        <Fragment>
          <Box />
          <Box>
            <Text bold color={theme.status.error}>
              {t('Error')}
            </Text>
          </Box>
          <Box>
            <Text color={theme.status.error} wrap="wrap">
              {entry.error}
            </Text>
          </Box>
        </Fragment>
      )}
    </MaxSizedBox>
  );
};

const MonitorDetailBody: React.FC<{
  entry: MonitorTask;
  maxHeight: number;
  maxWidth: number;
}> = ({ entry, maxHeight, maxWidth }) => {
  const title = `${entry.source ? 'MCP events' : t('Monitor')} › ${entry.description}`;

  const presentation = statusPresentation(entry.status);
  const dimSubtitleParts: string[] = [elapsedFor(entry)];
  if (entry.pid !== undefined) {
    dimSubtitleParts.push(t('pid {{pid}}', { pid: String(entry.pid) }));
  }
  dimSubtitleParts.push(formatEventCount(entry.eventCount));
  if (entry.droppedLines > 0) {
    dimSubtitleParts.push(
      t('{{count}} dropped', { count: String(entry.droppedLines) }),
    );
  }
  if (entry.exitCode !== undefined) {
    dimSubtitleParts.push(
      t('exit {{exitCode}}', { exitCode: String(entry.exitCode) }),
    );
  }

  // `entry.error` is set on `failed` (spawn error) and on `completed`
  // when the monitor was auto-stopped (max events / idle timeout). Worth
  // surfacing whenever it exists, regardless of terminal status.
  const hasError = Boolean(entry.error);
  const errorIsFailure = entry.status === 'failed';
  const errorColor = errorIsFailure ? theme.status.error : theme.status.warning;

  return (
    <MaxSizedBox
      maxHeight={maxHeight}
      maxWidth={maxWidth}
      overflowDirection="bottom"
    >
      <Box>
        <Text bold color={theme.text.accent}>
          {title}
        </Text>
      </Box>
      <Box>
        {presentation && (
          <Text color={presentation.color}>
            {`${presentation.icon} ${statusVerb(entry.status)} · `}
          </Text>
        )}
        <Text color={theme.text.secondary}>{dimSubtitleParts.join(' · ')}</Text>
      </Box>

      <Box />
      <Box>
        <Text bold dimColor>
          {t('Command')}
        </Text>
      </Box>
      <Box>
        <Text wrap="truncate-end">{entry.command}</Text>
      </Box>

      {hasError && (
        <Fragment>
          <Box />
          <Box>
            <Text bold color={errorColor}>
              {errorIsFailure ? t('Error') : t('Stopped because')}
            </Text>
          </Box>
          <Box>
            <Text color={errorColor} wrap="wrap">
              {entry.error}
            </Text>
          </Box>
        </Fragment>
      )}
    </MaxSizedBox>
  );
};

// ─── Workflow detail body ──────────────────────────────────
//
// Shows the workflow's declared meta (name + description + whenToUse),
// the phase tree with truncation, per-phase dispatch counts, and the
// log tail. Phase tree is capped at MAX_VISIBLE_PHASES with a "+N more
// above" header so deeply nested fan-outs don't blow the dialog body.
// Logs are the most recent tail; the registry caps at 100 lines but
// the body further truncates to fit the available height.

const MAX_VISIBLE_PHASES = 20;
const MAX_VISIBLE_LOG_LINES = 10;

const WorkflowDetailBody: React.FC<{
  entry: WorkflowTask;
  maxHeight: number;
  maxWidth: number;
}> = ({ entry, maxHeight, maxWidth }) => {
  const title = `${t('Workflow')} › ${entry.meta?.name ?? entry.runId}`;
  const presentation = statusPresentation(entry.status);
  const dimSubtitleParts: string[] = [elapsedFor(entry)];
  if (entry.agentsDispatched > 0) {
    dimSubtitleParts.push(
      `${entry.agentsCompleted}/${entry.agentsDispatched} ${t('agents')}`,
    );
  }
  dimSubtitleParts.push(
    `${entry.phases.length} ${entry.phases.length === 1 ? t('phase') : t('phases')}`,
  );
  // P5: surface the per-run token usage when there's anything to report
  // (cap set OR tokens spent). Skipped when both are absent so legacy
  // / test runs don't show a noisy `0 tokens` chip.
  // P5 R1 (#7): apply `formatTokenCount` for consistency with
  // `statusLinePresets` and other token-bearing UI surfaces.
  if (entry.tokensSpent > 0 || entry.tokenBudgetTotal !== null) {
    dimSubtitleParts.push(
      entry.tokenBudgetTotal !== null
        ? `${formatTokenCount(entry.tokensSpent)}/${formatTokenCount(entry.tokenBudgetTotal)} ${t('tokens')}`
        : `${formatTokenCount(entry.tokensSpent)} ${t('tokens')}`,
    );
  }

  // Phase tree: collapse the head when over the visible cap, keeping
  // the most recent N entries (the user almost always wants to see the
  // current state, not the launch sequence).
  const phaseOverflow = Math.max(0, entry.phases.length - MAX_VISIBLE_PHASES);
  const visiblePhases = entry.phases.slice(-MAX_VISIBLE_PHASES);

  // Log tail: similar truncation logic; show "+N more above" header if
  // the registry has more than the visible window.
  const logOverflow = Math.max(
    0,
    entry.recentLogs.length - MAX_VISIBLE_LOG_LINES,
  );
  const visibleLogs = entry.recentLogs.slice(-MAX_VISIBLE_LOG_LINES);

  const hasError = Boolean(entry.error);

  return (
    <MaxSizedBox
      maxHeight={maxHeight}
      maxWidth={maxWidth}
      overflowDirection="bottom"
    >
      <Box>
        <Text bold color={theme.text.accent}>
          {title}
        </Text>
      </Box>
      <Box>
        {presentation && (
          <Text color={presentation.color}>
            {`${presentation.icon} ${statusVerb(entry.status)} · `}
          </Text>
        )}
        <Text color={theme.text.secondary}>{dimSubtitleParts.join(' · ')}</Text>
      </Box>

      {entry.meta?.description && (
        <Fragment>
          <Box />
          <Box>
            <Text wrap="wrap">{entry.meta.description}</Text>
          </Box>
        </Fragment>
      )}

      {(entry.status === 'pausing' || entry.status === 'paused') && (
        <Fragment>
          <Box />
          <Box>
            <Text color={theme.status.warning}>
              {entry.status === 'pausing'
                ? t(
                    'Pause is cooperative; in-flight work may finish before the workflow is paused. An agent call waiting on a tool approval keeps the run in this state and still counts against the active-time limit until the approval is answered.',
                  )
                : t(
                    'Paused: no new agents will start; script code between agent calls keeps running. Press p to resume. /clear, /branch, and switching sessions cancel paused runs.',
                  )}
            </Text>
          </Box>
        </Fragment>
      )}

      {entry.sizeWarning && (
        <Fragment>
          <Box />
          <Box>
            <Text color={theme.status.warning} wrap="wrap">
              {`⚠ ${
                entry.sizeWarning.axis === 'agents'
                  ? t(
                      'Large workflow: {{agents}} agents scheduled (warning threshold {{cap}}).',
                      {
                        agents: String(entry.sizeWarning.scheduledAgents),
                        cap: String(entry.sizeWarning.agentCap),
                      },
                    )
                  : t(
                      'Large workflow: ~{{tokens}} output tokens projected (warning threshold {{cap}}).',
                      {
                        tokens: formatTokenCount(
                          entry.sizeWarning.projectedTokens,
                        ),
                        cap: formatTokenCount(entry.sizeWarning.tokenCap),
                      },
                    )
              }`}
            </Text>
          </Box>
        </Fragment>
      )}

      <Box />
      <Box>
        <Text bold dimColor>
          {t('Phases')}
        </Text>
      </Box>
      {entry.phases.length === 0 ? (
        <Box>
          <Text dimColor>{t('(no phase recorded yet)')}</Text>
        </Box>
      ) : (
        <Fragment>
          {phaseOverflow > 0 && (
            <Box>
              <Text dimColor>{`+${phaseOverflow} ${t('more above')}`}</Text>
            </Box>
          )}
          {visiblePhases.map((phaseTitle, i) => {
            const isCurrent =
              isActiveWorkflowStatus(entry.status) &&
              i === visiblePhases.length - 1 &&
              entry.currentPhase === phaseTitle;
            const marker = isCurrent ? '▸' : '·';
            // P5: per-phase token tally appended to the phase row.
            // Skipped when no tokens attributed yet so empty phases
            // (early register, schema-mode-pending) don't render a
            // misleading `· 0` chip.
            // P5 R1 (#7): apply `formatTokenCount` for consistency.
            const phaseTokens = entry.perPhaseTokens.get(phaseTitle) ?? 0;
            const tokenChip =
              phaseTokens > 0 ? ` · ${formatTokenCount(phaseTokens)}t` : '';
            return (
              <Box key={`${phaseTitle}-${i}`}>
                <Text color={isCurrent ? theme.status.success : undefined}>
                  {`  ${marker} ${phaseTitle}${tokenChip}`}
                </Text>
              </Box>
            );
          })}
          {/* P5 R1 (#6): surface null-sentinel attribution — tokens
              spent BEFORE the first `phase()` call accumulate under the
              `null` key. Without this row the entire pre-phase spend is
              hidden in the UI. */}
          {(entry.perPhaseTokens.get(null) ?? 0) > 0 && (
            <Box>
              <Text dimColor>
                {`  · ${t('(no phase)')} · ${formatTokenCount(
                  entry.perPhaseTokens.get(null) ?? 0,
                )}t`}
              </Text>
            </Box>
          )}
        </Fragment>
      )}

      {entry.recentLogs.length > 0 && (
        <Fragment>
          <Box />
          <Box>
            <Text bold dimColor>
              {t('Logs')}
            </Text>
          </Box>
          {logOverflow > 0 && (
            <Box>
              <Text dimColor>{`+${logOverflow} ${t('more above')}`}</Text>
            </Box>
          )}
          {visibleLogs.map((line, i) => (
            <Box key={`log-${i}`}>
              <Text wrap="truncate-end" dimColor>
                {line}
              </Text>
            </Box>
          ))}
        </Fragment>
      )}

      {hasError && (
        <Fragment>
          <Box />
          <Box>
            <Text bold color={theme.status.error}>
              {t('Error')}
            </Text>
          </Box>
          <Box>
            <Text color={theme.status.error} wrap="wrap">
              {entry.error}
            </Text>
          </Box>
        </Fragment>
      )}
    </MaxSizedBox>
  );
};

// ─── Dialog shell ──────────────────────────────────────────

interface BackgroundTasksDialogProps {
  availableTerminalHeight: number;
  terminalWidth: number;
}

export const BackgroundTasksDialog: React.FC<BackgroundTasksDialogProps> = ({
  availableTerminalHeight,
  terminalWidth,
}) => {
  const { entries, selectedIndex, dialogOpen, dialogMode, autoOpened } =
    useBackgroundTaskViewState();
  const isDetailMode =
    dialogMode === 'detail' || dialogMode === 'detail-from-panel';
  const {
    moveSelectionUp,
    moveSelectionDown,
    closeDialog,
    enterDetail,
    exitDetail,
    acknowledgeAutoOpen,
    cancelSelected,
    resumeSelected,
    toggleSelectedWorkflowPause,
    setSelectedIndex,
  } = useBackgroundTaskViewActions();
  const config = useConfig();

  // Progress (up to 10 rows + the wrapped live row), Transcript (3 rows:
  // spacer + label + path) and Prompt (5 rows) are each bounded inside
  // DetailBody, so the body never grows unbounded. DetailBody also budgets
  // this height across those sections so the live row and Transcript survive
  // a short terminal. Pass all available height (minus the dialog chrome) as
  // the MaxSizedBox budget so nothing gets clipped just because the terminal
  // is short. Chrome = border(2) + title(1) + two marginTops(2) + hint(1) = 6
  // rows.
  const detailContentHeight = Math.max(10, availableTerminalHeight - 6);
  // Rounded border + paddingX=1 on the outer Box ≈ 4 horizontal cells.
  const detailContentWidth = Math.max(10, terminalWidth - 4);

  // List mode row budget: terminal height minus chrome (border 2 + title 1
  // + two marginTops 2 + hint 1) and list header ("N active agents" 1 +
  // marginTop 1 + "Background tasks (N)" 1) = 10.
  const listMaxRows = Math.max(3, availableTerminalHeight - 10);

  // Activity tick — bumped whenever the watched agent emits an activity
  // update, *and* used as a useMemo dep below to refresh the live agent
  // entry from the registry. The snapshot in useBackgroundTaskView
  // intentionally only refreshes on `statusChange` (so the footer pill
  // and AppContainer stay quiet during heavy tool traffic), but the
  // detail body must see fresh `recentActivities` / `stats` between
  // those transitions — so we re-read from the registry here.
  const [activityTick, setActivityTick] = useState(0);

  // Two-step cancel for foreground entries: cancelling one ends the
  // parent's current turn with a partial result for that subagent —
  // a much heavier consequence than cancelling a background async task.
  // `pendingCancelEntryId` records the entry that has been armed for
  // cancellation; the next `x` press confirms. Esc resets.
  const [pendingCancelEntryId, setPendingCancelEntryId] = useState<
    string | null
  >(null);

  // P7b-A3: when true, the workflow save overlay owns the keyboard (the main
  // dialog handler yields). Reset whenever we leave detail mode so an armed
  // save can't bleed into the list view.
  const [saveActive, setSaveActive] = useState(false);
  useEffect(() => {
    if (!isDetailMode) setSaveActive(false);
  }, [isDetailMode]);

  // A rejected cooperative pause/resume (the registry returns false when the
  // run's state raced away mid-request) flashes a short footer note instead
  // of being swallowed, matching the explicit error /workflows p reports.
  // The flash is keyed to the entry that produced it (moving the selection
  // away hides it); each rejection sets a fresh object, so the effect's
  // timer re-arms on a repeat rejection, and an accepted retry clears it.
  const [pauseRejected, setPauseRejected] = useState<{
    entryKey: string;
  } | null>(null);
  useEffect(() => {
    if (!pauseRejected) return;
    const timer = setTimeout(() => setPauseRejected(null), 3000);
    return () => clearTimeout(timer);
  }, [pauseRejected]);

  const toggleWorkflowPauseWithFeedback = useCallback(() => {
    const target = entries[selectedIndex];
    const verdict = toggleSelectedWorkflowPause();
    if (verdict === false && target) {
      setPauseRejected({ entryKey: entryId(target) });
    } else if (verdict === true) {
      setPauseRejected(null);
    }
  }, [entries, selectedIndex, toggleSelectedWorkflowPause]);

  const selectedEntry = useMemo(() => {
    const fromSnapshot = entries[selectedIndex] ?? null;
    if (!fromSnapshot) return fromSnapshot;
    // Re-read the entry from the registry on each activityTick so
    // detail-body fields the registry mutates between status transitions
    // are fresh. The snapshot in useBackgroundTaskView only refreshes on
    // statusChange (so the pill / AppContainer don't churn under heavy
    // tool / event traffic), so for the detail view we have to re-resolve
    // explicitly:
    //   - agent: `recentActivities` is reassigned by `appendActivity`,
    //     which fires `activityChange` (subscribed below).
    //   - monitor: `eventCount` / `droppedLines` are mutated by
    //     `emitEvent`, which intentionally does NOT fire `statusChange`
    //     to avoid per-event refresh churn. The 1s wall-clock tick below
    //     drives the recompute instead.
    // Shells don't mutate detail-visible fields between statusChange
    // events, so the snapshot stays correct for them.
    if (fromSnapshot.kind === 'agent') {
      const live = config.getBackgroundTaskRegistry().get(fromSnapshot.agentId);
      return live ? { ...live, kind: 'agent' as const } : fromSnapshot;
    }
    if (fromSnapshot.kind === 'monitor') {
      const live = config.getMonitorRegistry().get(fromSnapshot.monitorId);
      return live ? { ...live, kind: 'monitor' as const } : fromSnapshot;
    }
    return fromSnapshot;
    // activityTick is a dep on purpose: the registry mutation is invisible
    // to useMemo otherwise and we need to recompute on each activity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries, selectedIndex, config, activityTick]);

  const selectedEntryId = selectedEntry ? entryId(selectedEntry) : undefined;
  // Activity callback is agent-only — shells don't emit per-tool events.
  const selectedAgentIdForActivity =
    selectedEntry?.kind === 'agent' ? selectedEntry.agentId : undefined;

  // Permission bubbling: the oldest tool call this background agent has
  // parked awaiting user approval. `selectedEntry` is re-read from the
  // registry above (and useBackgroundTaskView refreshes `entries` on the
  // registry's approval-change callback), so `pendingApprovals` is current.
  // When present in detail mode, the dialog renders the shared
  // ToolConfirmationMessage and yields keyboard focus to it.
  const selectedApproval:
    | { kind: 'agent'; approval: BackgroundApproval; ownerId: string }
    | { kind: 'workflow'; approval: WorkflowApproval; ownerId: string }
    | undefined =
    selectedEntry?.kind === 'agent' && selectedEntry.pendingApprovals?.[0]
      ? {
          kind: 'agent',
          approval: selectedEntry.pendingApprovals[0],
          ownerId: selectedEntry.agentId,
        }
      : selectedEntry?.kind === 'workflow' && selectedEntry.pendingApprovals[0]
        ? {
            kind: 'workflow',
            approval: selectedEntry.pendingApprovals[0],
            ownerId: selectedEntry.runId,
          }
        : undefined;
  const approvalActive = isDetailMode && Boolean(selectedApproval);
  const approvalUsesQuestionDialog =
    selectedApproval?.approval.confirmationDetails.type === 'ask_user_question';

  // Reconstruct the full confirmation details (the parked approval omits
  // the runtime-owned `onConfirm`) and route the user's outcome back
  // through the registry, which invokes the parked call's `respond` to
  // resume the parked tool call.
  const approvalConfirmationDetails: ToolCallConfirmationDetails | undefined =
    selectedApproval
      ? // The spread restores every field except `onConfirm`; the cast is
        // needed because TS can't prove the discriminated-union shape across
        // an object spread.
        ({
          ...selectedApproval.approval.confirmationDetails,
          hideAlwaysAllow: true,
          onConfirm: async (
            outcome: Parameters<ToolCallConfirmationDetails['onConfirm']>[0],
            payload?: Parameters<ToolCallConfirmationDetails['onConfirm']>[1],
          ) => {
            if (selectedApproval.kind === 'agent') {
              await config
                .getBackgroundTaskRegistry()
                .resolvePendingApproval(
                  selectedApproval.ownerId,
                  selectedApproval.approval.callId,
                  outcome,
                  payload,
                  selectedApproval.approval.subagentId,
                );
              return;
            }
            await config
              .getWorkflowRunRegistry()
              .resolvePendingApproval(
                selectedApproval.ownerId,
                selectedApproval.approval.approvalId,
                outcome,
                payload,
              );
          },
        } as ToolCallConfirmationDetails)
      : undefined;
  useEffect(() => {
    if (!dialogOpen || !isDetailMode || !selectedAgentIdForActivity) return;
    const registry = config.getBackgroundTaskRegistry();
    const onActivity = (entry: AgentTask) => {
      if (entry.agentId !== selectedAgentIdForActivity) return;
      setActivityTick((n) => n + 1);
    };
    registry.setActivityChangeCallback(onActivity);
    return () => registry.setActivityChangeCallback(undefined);
  }, [
    dialogOpen,
    dialogMode,
    isDetailMode,
    config,
    selectedAgentIdForActivity,
  ]);

  // Wall-clock tick for the running agent's duration. Activity callbacks
  // fire when tools run, but duration needs to advance even when the agent
  // is quietly thinking — otherwise the "33s" line freezes between tool uses.
  const selectedStatus = selectedEntry?.status;
  // A completed parent may still have running background descendants.
  const selectedShouldTick =
    selectedEntry?.kind === 'workflow'
      ? isActiveWorkflowStatus(selectedEntry.status)
      : selectedStatus === 'running' ||
        (isDetailMode &&
          selectedEntry?.kind === 'agent' &&
          entries.some(
            (task) =>
              task.kind === 'agent' &&
              task.status === 'running' &&
              ancestorChain(task, (id) =>
                config.getBackgroundTaskRegistry().get(id),
              ).chain.some(
                (ancestor) => ancestor.agentId === selectedEntry.agentId,
              ),
          ));
  useEffect(() => {
    if (!dialogOpen || !isDetailMode || !selectedEntryId || !selectedShouldTick)
      return;
    const id = setInterval(() => setActivityTick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [
    dialogOpen,
    dialogMode,
    isDetailMode,
    selectedEntryId,
    selectedShouldTick,
  ]);

  // Auto-fallback to the list view when the selected entry reaches a
  // terminal state while the user is watching it live. We only exit on
  // an active → terminal *transition* — if the user deliberately
  // opened an already-completed entry, they stay on it. The detail
  // view itself renders terminal state fine, so this is a UX choice
  // (return focus to the running roster) rather than a correctness fix.
  const initialDetailStatusRef = useRef<{
    entryId: string;
    status: EntryStatus;
  } | null>(null);
  useEffect(() => {
    if (!dialogOpen || !isDetailMode) {
      initialDetailStatusRef.current = null;
      return;
    }
    // Defensive fallback: if the viewed entry has somehow gone missing,
    // drop back to the list so we don't sit on a "No entry to show" screen.
    // Hitting this path now is unlikely — terminal entries stay in the
    // registry — but the entry could disappear if the registry is reset.
    if (!selectedEntryId) {
      initialDetailStatusRef.current = null;
      // Match every key-handler exit: leaving detail must never carry an
      // armed confirm step into list mode (stale footer hint + swallowed
      // first Esc).
      setPendingCancelEntryId(null);
      exitDetail();
      return;
    }
    const seen = initialDetailStatusRef.current;
    if (seen && seen.entryId !== selectedEntryId) {
      // The provider preserves selection by identity across roster updates.
      // Defensively restore the viewed entry if another action changed the
      // selection while detail was open; only exit when the entry is gone.
      const driftedIndex = entries.findIndex(
        (candidate) => entryId(candidate) === seen.entryId,
      );
      if (driftedIndex >= 0) {
        setSelectedIndex(driftedIndex);
        return;
      }
      initialDetailStatusRef.current = null;
      // Match every key-handler exit: leaving detail must never carry an
      // armed confirm step into list mode (stale footer hint + swallowed
      // first Esc).
      setPendingCancelEntryId(null);
      exitDetail();
      return;
    }
    if (!seen) {
      // First render in detail mode for this entry — remember the status we
      // opened with so we can detect a transition away from 'running' later.
      if (selectedStatus) {
        initialDetailStatusRef.current = {
          entryId: selectedEntryId,
          status: selectedStatus,
        };
      }
      return;
    }
    const seenWasActive =
      seen.status === 'running' ||
      seen.status === 'pausing' ||
      seen.status === 'paused';
    const selectedIsTerminal =
      selectedStatus === 'completed' ||
      selectedStatus === 'failed' ||
      selectedStatus === 'cancelled';
    if (seenWasActive && selectedIsTerminal) {
      setPendingCancelEntryId(null);
      exitDetail();
    }
  }, [
    dialogOpen,
    dialogMode,
    isDetailMode,
    selectedEntryId,
    selectedStatus,
    exitDetail,
    entries,
    setSelectedIndex,
  ]);

  // Encapsulates the cancel flow with the foreground confirm-step.
  // Foreground entries: first `x` arms; second `x` confirms. Background
  // and shell entries: one-shot cancel (no behavior change).
  const handleCancelKey = () => {
    if (!selectedEntry) return;
    // `x` only has a meaning for entries the user can still act on:
    // Active workflows and running tasks → cancel; paused agents → abandon. Terminal
    // statuses (completed/failed/cancelled) ignore the keypress so a
    // foreground entry that just settled can't display the misleading
    // "x again to confirm stop" line during the brief window before it
    // unregisters.
    const isCancelable = isStoppableEntry(selectedEntry);
    const isAbandonable =
      selectedEntry.kind === 'agent' && selectedEntry.status === 'paused';
    if (!isCancelable && !isAbandonable) return;
    const entryKey = entryId(selectedEntry);
    // Two-step confirm only when cancelling would end the USER's turn —
    // the same chain-aware verdict as the `[blocking]` row prefix. A
    // foreground child awaited by a *background* parent unblocks that
    // parent, not the user, so it cancels on the first press like any
    // background entry.
    const isUserBlockingAgent =
      selectedEntry.kind === 'agent' &&
      computeUserBlockingIds(entries).has(selectedEntry.agentId);
    if (isUserBlockingAgent && pendingCancelEntryId !== entryKey) {
      setPendingCancelEntryId(entryKey);
      return;
    }
    setPendingCancelEntryId(null);
    cancelSelected();
  };

  useKeypress(
    (key) => {
      if (!dialogOpen) return;
      // P7b-A3: the save overlay owns the keyboard while open — yield every
      // key to it (its own `useKeypress` handles name input / scope / save).
      if (saveActive) return;
      // While a parked approval is shown, the embedded ToolConfirmationMessage
      // owns the selection keys (↑/↓/numbers/Enter, Esc = deny this call).
      // Keep two escape hatches for compact approvals that don't have their
      // own free-text or tab-navigation UI:
      //   ← : back to the list (the approval stays parked; the pill keeps
      //       its "needs approval" marker)
      //   x : stop the agent entirely (also auto-rejects its parked calls)
      // Everything else yields so the dialog's own Enter/Esc handlers don't
      // double-fire against the confirmation's.
      if (approvalActive && !approvalUsesQuestionDialog) {
        if (key.name === 'left') {
          exitDetail();
          return;
        }
        if (key.sequence === 'x' && !key.ctrl && !key.meta) {
          handleCancelKey();
          return;
        }
        return;
      }
      if (approvalActive && approvalUsesQuestionDialog) {
        return;
      }

      if (dialogMode === 'list') {
        // Only keys prose cannot produce acknowledge the auto-open. The
        // selection matchers also carry bare `k`/`j` and Ctrl+P/Ctrl+N, and
        // ordinary typed letters satisfy them — acknowledging on those let
        // the next letter of the same sentence cancel or pause the run
        // (#16432 R2-1). Bare k/j still move the selection; the disarm
        // simply stays armed until a real arrow key arrives.
        if (key.name === 'up' || key.name === 'down') {
          acknowledgeAutoOpen();
        }
        if (keyMatchers[Command.SELECTION_UP](key)) {
          moveSelectionUp();
          setPendingCancelEntryId(null);
          return;
        }
        if (keyMatchers[Command.SELECTION_DOWN](key)) {
          moveSelectionDown();
          setPendingCancelEntryId(null);
          return;
        }
        // An auto-open lands mid-keystroke and keypress dispatch is a
        // broadcast, so a letter still aimed at the unmounted composer
        // would cancel or pause the run, and Enter would arm the approval.
        // Disarm those keys until a navigation key (above) acknowledges
        // the open; user-initiated opens never carry the tag (#16432).
        if (
          autoOpened &&
          (key.name === 'return' ||
            ((key.sequence === 'x' ||
              key.sequence === 'p' ||
              key.sequence === 'r') &&
              !key.ctrl &&
              !key.meta))
        ) {
          return;
        }
        if (key.name === 'return') {
          if (selectedEntry) enterDetail();
          return;
        }
        if (key.name === 'escape' || key.name === 'left') {
          if (pendingCancelEntryId) {
            // Esc backs out of the confirm step before closing the dialog.
            setPendingCancelEntryId(null);
            return;
          }
          closeDialog();
          return;
        }
        if (key.sequence === 'r' && !key.ctrl && !key.meta) {
          void resumeSelected();
          return;
        }
        if (key.sequence === 'p' && !key.ctrl && !key.meta) {
          toggleWorkflowPauseWithFeedback();
          return;
        }
        if (key.sequence === 'x' && !key.ctrl && !key.meta) {
          handleCancelKey();
          return;
        }
        // Note: the "stop all agents" chord (ctrl+x ctrl+k in claw-code)
        // is intentionally deferred. `useKeypress` fires per keystroke,
        // so collapsing the chord to plain ctrl+k makes a destructive
        // action too easy to trigger by mistake. Stop-all will land in
        // a follow-up PR once proper chord handling is in place.
        return;
      }

      // detail mode
      // P7b-A3: `s` opens the save overlay for a completed workflow run that
      // still carries its script source. Gated to terminal workflow entries
      // so it never collides with a live run's controls.
      if (
        key.sequence === 's' &&
        !key.ctrl &&
        !key.meta &&
        config &&
        selectedEntry?.kind === 'workflow' &&
        isTerminalWorkflowStatus(selectedEntry.status) &&
        !!selectedEntry.script
      ) {
        setSaveActive(true);
        return;
      }
      if (key.name === 'left') {
        // Reset the foreground confirm-step before leaving detail so the
        // armed state can't carry into list mode and turn a stray `x` into
        // an unintended cancel on the same entry.
        setPendingCancelEntryId(null);
        exitDetail();
        return;
      }
      if (
        key.name === 'escape' ||
        key.name === 'return' ||
        key.name === 'space'
      ) {
        if (pendingCancelEntryId && key.name === 'escape') {
          setPendingCancelEntryId(null);
          return;
        }
        closeDialog();
        return;
      }
      if (key.sequence === 'r' && !key.ctrl && !key.meta) {
        void resumeSelected();
        return;
      }
      if (key.sequence === 'p' && !key.ctrl && !key.meta) {
        toggleWorkflowPauseWithFeedback();
        return;
      }
      if (key.sequence === 'x' && !key.ctrl && !key.meta) {
        handleCancelKey();
        return;
      }
    },
    { isActive: dialogOpen },
  );

  if (!dialogOpen) return null;

  const selectedEntryAllowsResume =
    selectedEntry?.kind === 'agent' &&
    selectedEntry.status === 'paused' &&
    !selectedEntry.resumeBlockedReason;

  // P7b-A3: a completed workflow run that still carries its script source can
  // be saved to `.qwen/workflows/<name>.js` from the detail view.
  const workflowSaveTarget =
    config &&
    selectedEntry?.kind === 'workflow' &&
    isTerminalWorkflowStatus(selectedEntry.status) &&
    selectedEntry.script
      ? selectedEntry
      : null;

  // Hint footer — context-sensitive.
  const selectedEntryKey = selectedEntry ? entryId(selectedEntry) : null;
  const selectedWorkflowPauseHint = workflowPauseHint(selectedEntry);
  const showCancelConfirmHint =
    pendingCancelEntryId !== null && pendingCancelEntryId === selectedEntryKey;
  const hints: string[] = [];
  if (approvalActive) {
    // The embedded ToolConfirmationMessage renders its own selectable
    // options; for free-text question dialogs, yield every key to the
    // embedded dialog so typing and navigation cannot also trigger the
    // background-task dialog's shortcuts.
    hints.push(t('Approve or deny the request above'));
    if (!approvalUsesQuestionDialog) {
      hints.push('← back', 'x stop');
    }
  } else if (showCancelConfirmHint) {
    // Force the confirmation step into the hint row so the user sees
    // exactly what the next `x` will do. Phrasing matches the
    // `[blocking]` row prefix \u2014 "blocking turn" reads as "your input
    // is waiting on this", which is what the cancel actually unblocks.
    hints.push(
      'x again to confirm stop \u00b7 ends the blocking turn',
      'Esc cancel',
    );
  } else if (dialogMode === 'list') {
    if (autoOpened) {
      // Every destructive list key is swallowed until a navigation key
      // acknowledges the auto-open, so advertising `Enter view` / `x stop`
      // here would document keys that do nothing (#16432 R3-3).
      hints.push('\u2191/\u2193 activate');
    } else {
      hints.push('\u2191/\u2193 select', 'Enter view');
      if (selectedEntry && isStoppableEntry(selectedEntry)) {
        hints.push('x stop');
      }
      if (selectedWorkflowPauseHint) hints.push(selectedWorkflowPauseHint);
      if (selectedEntryAllowsResume) hints.push('r resume');
      if (
        selectedEntry?.kind === 'agent' &&
        selectedEntry.status === 'paused'
      ) {
        hints.push('x abandon');
      }
      hints.push('\u2190/Esc close');
    }
  } else {
    hints.push('\u2190 back', 'Esc close');
    if (selectedEntry && isStoppableEntry(selectedEntry)) {
      hints.push('x stop');
    }
    if (selectedWorkflowPauseHint) hints.push(selectedWorkflowPauseHint);
    if (selectedEntryAllowsResume) hints.push('r resume');
    if (selectedEntry?.kind === 'agent' && selectedEntry.status === 'paused') {
      hints.push('x abandon');
    }
    if (workflowSaveTarget) hints.push('s save');
  }

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.border.default}
      marginTop={1}
      paddingX={1}
    >
      {dialogMode === 'list' && (
        <Box paddingX={1}>
          <Text bold color={theme.text.accent}>
            {t('Background tasks')}
          </Text>
        </Box>
      )}
      <Box marginTop={dialogMode === 'list' ? 1 : 0} flexDirection="column">
        {dialogMode === 'list' ? (
          <ListBody
            entries={entries}
            selectedIndex={selectedIndex}
            maxRows={listMaxRows}
          />
        ) : selectedEntry ? (
          <DetailBody
            entry={selectedEntry}
            // Halve the detail body budget when an approval banner is shown
            // below so both fit; the body self-caps internally anyway.
            maxHeight={
              approvalActive
                ? Math.max(6, Math.floor(detailContentHeight / 2))
                : detailContentHeight
            }
            maxWidth={detailContentWidth}
          />
        ) : (
          <Box paddingX={1}>
            <Text color={theme.text.secondary}>{t('No entry to show.')}</Text>
          </Box>
        )}
        {approvalActive && approvalConfirmationDetails && (
          <Box flexDirection="column" marginTop={1} paddingX={1}>
            <Text bold color={theme.status.warning}>
              {selectedApproval?.kind === 'workflow'
                ? `[workflow] ${t('needs approval')}`
                : t('Background agent needs approval')}
            </Text>
            {/* subagentId is set only on approvals bridged from a NESTED
                agent onto this entry (see AgentTool's nested approval
                bridge). Name the actual waiter so the user knows which of
                the descendants is blocked. */}
            {selectedApproval?.kind === 'agent' &&
              selectedApproval.approval.subagentId !== undefined && (
                <Text color={theme.text.secondary}>
                  {t('from nested agent')}:{' '}
                  {selectedApproval.approval.subagentId}
                </Text>
              )}
            <ToolConfirmationMessage
              confirmationDetails={approvalConfirmationDetails}
              config={config}
              isFocused={approvalActive}
              contentWidth={detailContentWidth - 2}
              availableTerminalHeight={Math.max(
                6,
                Math.floor(detailContentHeight / 2),
              )}
              compactMode
            />
          </Box>
        )}
      </Box>
      {saveActive && workflowSaveTarget && config ? (
        <WorkflowSaveOverlay
          script={workflowSaveTarget.script}
          initialName={workflowSaveTarget.meta?.name ?? ''}
          config={config}
          isActive={saveActive}
          onClose={() => setSaveActive(false)}
        />
      ) : (
        <Box marginTop={1} paddingX={1}>
          {pauseRejected && pauseRejected.entryKey === selectedEntryKey ? (
            <Text color={theme.status.warning}>
              {t(
                'Pause/resume was rejected; the workflow state changed. Try again.',
              )}
            </Text>
          ) : (
            <Text color={theme.text.secondary}>{hints.join(' \u00B7 ')}</Text>
          )}
        </Box>
      )}
    </Box>
  );
};
