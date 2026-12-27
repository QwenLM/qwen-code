/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentResultDisplay } from '@qwen-code/qwen-code-core/tools/tools.js';
import { ToolDisplayNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { ToolCallStatus, type IndividualToolCallDisplay } from '../types.js';
import { t } from '../../i18n/index.js';
import { SHELL_COMMAND_NAME } from '../constants.js';
import { getCachedStringWidth, sanitizeTerminalLine } from './textUtils.js';

type ToolCategory =
  | 'read'
  | 'edit'
  | 'write'
  | 'search'
  | 'list'
  | 'command'
  | 'agent'
  | 'other';

const TOOL_NAME_TO_CATEGORY: Record<string, ToolCategory> = {
  [ToolDisplayNames.READ_FILE]: 'read',
  [ToolDisplayNames.EDIT]: 'edit',
  [ToolDisplayNames.WRITE_FILE]: 'write',
  [ToolDisplayNames.NOTEBOOK_EDIT]: 'edit',
  [ToolDisplayNames.GREP]: 'search',
  [ToolDisplayNames.GLOB]: 'search',
  [ToolDisplayNames.LS]: 'list',
  [ToolDisplayNames.SHELL]: 'command',
  [SHELL_COMMAND_NAME]: 'command',
  [ToolDisplayNames.AGENT]: 'agent',
  [ToolDisplayNames.WORKFLOW]: 'agent',
  [ToolDisplayNames.SEND_MESSAGE]: 'agent',
  'Read File': 'read',
  'Read File(s)': 'read',
  'Read Directory': 'list',
  // Legacy display names (keys from ToolDisplayNamesMigration)
  SearchFiles: 'search',
  FindFiles: 'search',
  ReadFolder: 'list',
  Task: 'agent',
  TodoWrite: 'other',
};

type SummaryForms = { one: string; many: string };
type CategoryTemplate = {
  // Count-based phrasing (i18n keys; also the English source strings).
  // `{{count}}` is interpolated via t() so every locale supplies a natural
  // phrase — keep these as literals here so they stay greppable and aligned
  // with the locale files. Used for the multi-tool case and the single-tool
  // case that has no usable description.
  past: SummaryForms;
  active: SummaryForms;
  // Bare verb prefixed to a concrete single-tool description ("Read a.ts").
  // Intentionally NOT run through t(): the description it precedes is a raw,
  // language-neutral file path or command, and single-word verb keys would
  // collide with unrelated existing i18n entries. English matches upstream
  // behavior (#6448); the localized count phrases above still cover the
  // multi-tool and no-description paths.
  pastVerb: string;
  activeVerb: string;
};

const CATEGORY_TEMPLATES: Record<ToolCategory, CategoryTemplate> = {
  read: {
    past: { one: 'Read {{count}} file', many: 'Read {{count}} files' },
    active: { one: 'Reading {{count}} file', many: 'Reading {{count}} files' },
    pastVerb: 'Read',
    activeVerb: 'Reading',
  },
  edit: {
    past: { one: 'Edited {{count}} file', many: 'Edited {{count}} files' },
    active: { one: 'Editing {{count}} file', many: 'Editing {{count}} files' },
    pastVerb: 'Edited',
    activeVerb: 'Editing',
  },
  write: {
    past: { one: 'Wrote {{count}} file', many: 'Wrote {{count}} files' },
    active: { one: 'Writing {{count}} file', many: 'Writing {{count}} files' },
    pastVerb: 'Wrote',
    activeVerb: 'Writing',
  },
  search: {
    past: {
      one: 'Searched {{count}} pattern',
      many: 'Searched {{count}} patterns',
    },
    active: {
      one: 'Searching {{count}} pattern',
      many: 'Searching {{count}} patterns',
    },
    pastVerb: 'Searched',
    activeVerb: 'Searching',
  },
  list: {
    past: {
      one: 'Listed {{count}} directory',
      many: 'Listed {{count}} directories',
    },
    active: {
      one: 'Listing {{count}} directory',
      many: 'Listing {{count}} directories',
    },
    pastVerb: 'Listed',
    activeVerb: 'Listing',
  },
  command: {
    past: { one: 'Ran {{count}} command', many: 'Ran {{count}} commands' },
    active: {
      one: 'Running {{count}} command',
      many: 'Running {{count}} commands',
    },
    pastVerb: 'Ran',
    activeVerb: 'Running',
  },
  agent: {
    past: { one: 'Ran {{count}} agent', many: 'Ran {{count}} agents' },
    active: {
      one: 'Running {{count}} agent',
      many: 'Running {{count}} agents',
    },
    pastVerb: 'Ran',
    activeVerb: 'Running',
  },
  other: {
    past: { one: 'Used {{count}} tool', many: 'Used {{count}} tools' },
    active: { one: 'Using {{count}} tool', many: 'Using {{count}} tools' },
    pastVerb: 'Used',
    activeVerb: 'Using',
  },
};

const CATEGORY_ORDER: ToolCategory[] = [
  'search',
  'read',
  'list',
  'command',
  'edit',
  'write',
  'agent',
  'other',
];

const COLLAPSIBLE_CATEGORIES: ReadonlySet<ToolCategory> = new Set([
  'read',
  'search',
  'list',
]);

function getToolCategory(toolName: string): ToolCategory {
  return TOOL_NAME_TO_CATEGORY[toolName] ?? 'other';
}

/**
 * Whether a tool is information-gathering (read/search/list) vs mutation/action.
 *
 * Used at two decision points:
 * 1. ToolGroupMessage — partitions collapsible tools into a summary line
 * 2. ToolMessage.shouldCollapseResult — hides completed text/ANSI output
 *
 * Adding a category here suppresses individual rendering AND result output
 * for completed tools of that type. Only add categories whose results are
 * disposable (file contents, search hits) — never agent/command results.
 */
export function isCollapsibleTool(toolName: string): boolean {
  return COLLAPSIBLE_CATEGORIES.has(getToolCategory(toolName));
}

/**
 * Strip ANSI control sequences and reject JSON-looking error fallbacks.
 *
 * When a tool call errors, `useReactToolScheduler` sets description to
 * `JSON.stringify(request.args)` which produces `{...}` blobs. Return
 * `undefined` for those so the caller falls back to count format.
 */
function safeDescription(raw: string | undefined): string | undefined {
  if (!raw) return undefined;

  // The shared line sanitizer preserves DEL for editing. Flatten it here.
  const cleaned = sanitizeTerminalLine(raw).replaceAll('\x7f', ' ').trim();

  // Reject JSON blobs (error fallback from args) without rejecting legitimate
  // paths such as "[id].tsx" or "{draft}.md".
  if (cleaned.startsWith('{') || cleaned.startsWith('[')) {
    try {
      const parsed = JSON.parse(cleaned) as unknown;
      if (typeof parsed === 'object' && parsed !== null) return undefined;
    } catch {
      // The description only resembles JSON, so keep it.
    }
  }

  return cleaned || undefined;
}

export function getActiveToolHint(
  toolCalls: IndividualToolCallDisplay[],
): string | undefined {
  if (toolCalls.length < 2) return undefined;

  const statuses = [
    ToolCallStatus.Confirming,
    ToolCallStatus.Executing,
    ToolCallStatus.Pending,
  ];
  for (const status of statuses) {
    for (let index = toolCalls.length - 1; index >= 0; index--) {
      const tool = toolCalls[index];
      if (tool.status === status) {
        return safeDescription(tool.description);
      }
    }
  }

  return undefined;
}

function readPathPreview(
  reads: IndividualToolCallDisplay[],
  width: number,
): string {
  if (width <= 0) return '';

  const paths: string[] = [];
  for (const read of reads) {
    if (read.status !== ToolCallStatus.Success) return '';
    const path = safeDescription(read.description);
    if (!path) return '';
    paths.push(path);
  }

  // Descriptions are already display paths and may come from a different OS.
  let common = paths[0];
  for (const path of paths) {
    let i = 0;
    while (i < common.length && common[i] === path[i]) i++;
    common = common.slice(0, i);
  }
  const end = Math.max(common.lastIndexOf('/'), common.lastIndexOf('\\'));
  const directory = common.slice(0, end + 1);

  let used = getCachedStringWidth(directory);
  let visible = 0;
  let suffix = '';
  for (const [i, path] of paths.entries()) {
    used += getCachedStringWidth(path.slice(directory.length)) + (i ? 2 : 0);
    const cells = used + (directory && i > 0 ? 2 : 0);
    if (cells > width) break;
    // The full list can be shorter than a partial list with a remainder.
    const hidden = paths.length - i - 1;
    const more = hidden
      ? `, ${t('{{count}} more', { count: `+${hidden}` })}`
      : '';
    if (cells + getCachedStringWidth(more) <= width) {
      visible = i + 1;
      suffix = more;
    }
  }

  if (!visible) return '';
  if (visible === 1) return paths[0] + suffix;
  const names = paths
    .slice(0, visible)
    .map((path) => path.slice(directory.length))
    .join(', ');
  return (directory ? `${directory}{${names}}` : names) + suffix;
}

/**
 * Build a semantic summary line from a batch of tool calls.
 *
 * Single tool (with description) → "Read a.ts" / "Ran ls -la"
 * Single tool (no description)   → "Read 1 file" / "Ran 1 command"
 * Completed reads with room     → "Read 3 files · src/{a.ts, b.ts, c.ts}"
 * Mixed categories              → "Read 2 files, ran 1 command"
 *
 * Uses past tense when all tools are done, present progressive when active.
 * Falls back to count format when description is missing, cleans to empty,
 * or parses as a JSON object or array (e.g. error args).
 */
export function buildToolSummary(
  toolCalls: IndividualToolCallDisplay[],
  isActive: boolean,
  maxWidth = 0,
): string {
  if (toolCalls.length === 0) return '';

  // Group by category to preserve tool references for description access
  const toolsByCategory = new Map<ToolCategory, IndividualToolCallDisplay[]>();

  for (const tool of toolCalls) {
    const cat = getToolCategory(tool.name);
    const arr = toolsByCategory.get(cat) ?? [];
    arr.push(tool);
    toolsByCategory.set(cat, arr);
  }

  const parts: string[] = [];
  for (const cat of CATEGORY_ORDER) {
    const tools = toolsByCategory.get(cat);
    if (!tools || tools.length === 0) continue;

    const template = CATEGORY_TEMPLATES[cat];
    const verb = isActive ? template.activeVerb : template.pastVerb;
    let part: string;
    if (toolCalls.length === 1) {
      const safeDesc = safeDescription(tools[0].description);
      if (safeDesc !== undefined) {
        // Single tool with a concrete description: show it ("Read a.ts").
        // Verb is English (see CategoryTemplate note) but the description is
        // language-neutral, so the line reads correctly in every locale.
        part = `${verb} ${safeDesc}`;
      } else {
        // No usable description → localized count phrase ("Read 1 file").
        part = t(isActive ? template.active.one : template.past.one, {
          count: '1',
        });
      }
    } else {
      const forms = isActive ? template.active : template.past;
      part = t(tools.length === 1 ? forms.one : forms.many, {
        count: String(tools.length),
      });
    }
    // Lowercase the leading character for every part after the first ("Read 3
    // files, edited 2 files"). Operating on the first char only keeps already-
    // lowercase nouns intact and is a no-op for caseless scripts (e.g. CJK).
    if (parts.length > 0) {
      part = part.charAt(0).toLowerCase() + part.slice(1);
    }
    parts.push(part);
  }

  const summary = parts.join(', ');
  const reads = toolsByCategory.get('read');
  if (isActive || maxWidth <= 0 || !reads || reads.length < 2) return summary;

  const prefix = `${summary} · `;
  const preview = readPathPreview(
    reads,
    maxWidth - getCachedStringWidth(prefix),
  );
  return preview ? prefix + preview : summary;
}

/**
 * Predicate: tool entry whose `resultDisplay` is an `AgentResultDisplay`
 * (i.e. a `task_execution` subagent invocation), regardless of status.
 */
export function isSubagentToolEntry(tool: IndividualToolCallDisplay): boolean {
  const rd = tool.resultDisplay;
  return (
    typeof rd === 'object' &&
    rd !== null &&
    'type' in rd &&
    (rd as AgentResultDisplay).type === 'task_execution'
  );
}
