/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isShellResultDisplay, mapShellResultText } from './shell-result.js';
import type {
  AgentResultDisplay,
  AnsiOutputDisplay,
  FileDiff,
  FindingsResultDisplay,
  McpAppResultDisplay,
  McpToolProgressData,
  PlanResultDisplay,
  ReportedFinding,
  TaskListResultDisplay,
  TeamResultDisplay,
  TodoResultDisplay,
  ToolResultDisplay,
} from '../tools/tools.js';
import type { AnsiLine, AnsiOutput } from './terminalSerializer.js';

export const MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS = 32_000;
export const MAX_RETAINED_AGENT_FIELD_CHARS = 8_000;
export const MAX_RETAINED_FILE_DIFF_CHARS = 50_000;
export const MAX_RETAINED_FILE_CONTENT_CHARS = 16_000;
export const MAX_RETAINED_ANSI_OUTPUT_LINES = 200;

type CompactionPurpose = 'history' | 'recording';

function copyString(value: string): string {
  return value.split('').join('');
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function splitSurrogatePairAt(value: string, index: number): boolean {
  return (
    index > 0 &&
    index < value.length &&
    isHighSurrogate(value.charCodeAt(index - 1)) &&
    isLowSurrogate(value.charCodeAt(index))
  );
}

export function safeHeadEnd(value: string, index: number): number {
  return splitSurrogatePairAt(value, index) ? index - 1 : index;
}

function safeTailStart(value: string, index: number): number {
  return splitSurrogatePairAt(value, index) ? index + 1 : index;
}

function buildStringCompactionMarker(
  value: string,
  purpose: CompactionPurpose,
): string {
  if (purpose === 'recording') {
    return `\n[... truncated for saved session preview; original length: ${value.length} characters ...]\n`;
  }

  return `\n[... truncated from ${value.length} characters for CLI history display ...]\n`;
}

function buildAnsiOutputCompactionMarker(
  omitted: number,
  purpose: CompactionPurpose,
): string {
  const target =
    purpose === 'recording' ? 'saved session preview' : 'CLI history display';
  return `[... ${omitted} terminal lines omitted from ${target} ...]`;
}

function compactString(
  value: string,
  purpose: CompactionPurpose,
  limit = MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
): string {
  if (value.length <= limit) {
    return value;
  }

  const marker = buildStringCompactionMarker(value, purpose);

  // The marker is 60-80 characters and was appended whatever the limit was,
  // so a caller-supplied limit below that got back more than it asked for --
  // and for a limit under the input length, more characters than it passed
  // in. `compactStringForRecording('x'.repeat(70), 60)` returned 79. When the
  // marker cannot fit alongside any content there is nothing to announce, so
  // hard-truncate instead of explaining the truncation at greater length than
  // the truncated text.
  if (marker.length >= limit) {
    return copyString(value.slice(0, safeHeadEnd(value, Math.max(0, limit))));
  }

  const contentBudget = Math.max(0, limit - marker.length);
  const headLength = Math.ceil(contentBudget * 0.6);
  const tailLength = contentBudget - headLength;
  const headEnd = safeHeadEnd(value, headLength);
  const tailStart = safeTailStart(value, value.length - tailLength);
  const head = copyString(value.slice(0, headEnd));
  const tail = tailLength > 0 ? copyString(value.slice(tailStart)) : '';

  return head + marker + tail;
}

export function compactStringForHistory(
  value: string,
  limit = MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
): string {
  return compactString(value, 'history', limit);
}

export function compactStringForRecording(
  value: string,
  limit = MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
): string {
  return compactString(value, 'recording', limit);
}

/**
 * Field-level compaction for displays reconstructed from transcripts: a
 * persisted display may omit fields its live producer always sets (a blocked
 * spawn carries no task prompt, older versions recorded leaner shapes), so
 * non-string values pass through untouched instead of throwing.
 */
function compactMaybeString<T>(
  value: T,
  purpose: CompactionPurpose,
  limit = MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
): T {
  return (
    typeof value === 'string' ? compactString(value, purpose, limit) : value
  ) as T;
}

function isFileDiffDisplay(resultDisplay: unknown): resultDisplay is FileDiff {
  if (
    typeof resultDisplay !== 'object' ||
    resultDisplay === null ||
    !('fileDiff' in resultDisplay) ||
    !('fileName' in resultDisplay) ||
    !('originalContent' in resultDisplay) ||
    !('newContent' in resultDisplay)
  ) {
    return false;
  }

  const display = resultDisplay as Record<string, unknown>;
  const originalContent = display['originalContent'];
  return (
    typeof display['fileDiff'] === 'string' &&
    typeof display['fileName'] === 'string' &&
    typeof display['newContent'] === 'string' &&
    (originalContent === null || typeof originalContent === 'string')
  );
}

function compactFileDiff(
  display: FileDiff,
  purpose: CompactionPurpose,
): FileDiff {
  const fileDiffLength = display.fileDiff.length;
  const originalContentLength =
    typeof display.originalContent === 'string'
      ? display.originalContent.length
      : 0;
  const newContentLength = display.newContent.length;
  const fileDiffTruncated = fileDiffLength > MAX_RETAINED_FILE_DIFF_CHARS;
  const originalContentTruncated =
    originalContentLength > MAX_RETAINED_FILE_CONTENT_CHARS;
  const newContentTruncated =
    newContentLength > MAX_RETAINED_FILE_CONTENT_CHARS;

  if (!fileDiffTruncated && !originalContentTruncated && !newContentTruncated) {
    return display;
  }

  return {
    ...display,
    fileDiff: compactString(
      display.fileDiff,
      purpose,
      MAX_RETAINED_FILE_DIFF_CHARS,
    ),
    originalContent:
      typeof display.originalContent === 'string'
        ? compactString(
            display.originalContent,
            purpose,
            MAX_RETAINED_FILE_CONTENT_CHARS,
          )
        : display.originalContent,
    newContent: compactString(
      display.newContent,
      purpose,
      MAX_RETAINED_FILE_CONTENT_CHARS,
    ),
    truncatedForSession: true,
    fileDiffLength,
    originalContentLength,
    newContentLength,
    fileDiffTruncated,
    originalContentTruncated,
    newContentTruncated,
  };
}

function isAnsiOutputDisplay(
  resultDisplay: unknown,
): resultDisplay is AnsiOutputDisplay {
  return (
    typeof resultDisplay === 'object' &&
    resultDisplay !== null &&
    'ansiOutput' in resultDisplay &&
    Array.isArray((resultDisplay as { ansiOutput?: unknown }).ansiOutput)
  );
}

function markerAnsiLine(text: string): AnsiLine {
  return [
    {
      text,
      bold: false,
      italic: false,
      underline: false,
      dim: true,
      inverse: false,
      fg: '',
      bg: '',
    },
  ];
}

function compactAnsiLine(line: AnsiLine, purpose: CompactionPurpose): AnsiLine {
  if (!Array.isArray(line)) return line;
  let changed = false;
  const compactedLine = line.map((token) => {
    const tokenText = (token as { text?: unknown } | null | undefined)?.text;
    if (typeof tokenText !== 'string') return token;
    const compactedText = compactString(tokenText, purpose);
    if (compactedText !== tokenText) {
      changed = true;
      return {
        ...token,
        text: compactedText,
      };
    }

    return token;
  });
  return changed ? compactedLine : line;
}

function compactAnsiOutput(
  output: AnsiOutput,
  purpose: CompactionPurpose,
): AnsiOutput {
  if (output.length <= MAX_RETAINED_ANSI_OUTPUT_LINES) {
    let changed = false;
    const compactedOutput = output.map((line) => {
      const compactedLine = compactAnsiLine(line, purpose);
      if (compactedLine !== line) {
        changed = true;
      }
      return compactedLine;
    });
    return changed ? compactedOutput : output;
  }

  const omitted = output.length - MAX_RETAINED_ANSI_OUTPUT_LINES + 1;
  return [
    markerAnsiLine(buildAnsiOutputCompactionMarker(omitted, purpose)),
    ...output
      .slice(-(MAX_RETAINED_ANSI_OUTPUT_LINES - 1))
      .map((line) => compactAnsiLine(line, purpose)),
  ];
}

function compactAnsiOutputDisplay(
  display: AnsiOutputDisplay,
  purpose: CompactionPurpose,
): AnsiOutputDisplay {
  const ansiOutput = compactAnsiOutput(display.ansiOutput, purpose);
  if (ansiOutput === display.ansiOutput) {
    return display;
  }

  return {
    ...display,
    ansiOutput,
  };
}

function isAgentResultDisplay(
  resultDisplay: unknown,
): resultDisplay is AgentResultDisplay {
  return (
    typeof resultDisplay === 'object' &&
    resultDisplay !== null &&
    'type' in resultDisplay &&
    resultDisplay.type === 'task_execution'
  );
}

function compactAgentResultDisplay(
  display: AgentResultDisplay,
  purpose: CompactionPurpose,
): AgentResultDisplay {
  return {
    ...display,
    taskDescription: compactMaybeString(
      display.taskDescription,
      purpose,
      MAX_RETAINED_AGENT_FIELD_CHARS,
    ),
    taskPrompt: compactMaybeString(
      display.taskPrompt,
      purpose,
      MAX_RETAINED_AGENT_FIELD_CHARS,
    ),
    ...(display.terminateReason !== undefined && {
      terminateReason: compactMaybeString(
        display.terminateReason,
        purpose,
        MAX_RETAINED_AGENT_FIELD_CHARS,
      ),
    }),
    ...(display.result !== undefined && {
      result: compactMaybeString(
        display.result,
        purpose,
        MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
      ),
    }),
    ...(Array.isArray(display.toolCalls) && {
      toolCalls: display.toolCalls.map((toolCall) => {
        if (toolCall === null || typeof toolCall !== 'object') return toolCall;
        const {
          args: _args,
          responseParts: _responseParts,
          result: _result,
          resultDisplay,
          error,
          description,
          ...rest
        } = toolCall;
        return {
          ...rest,
          ...(description !== undefined && {
            description: compactMaybeString(
              description,
              purpose,
              MAX_RETAINED_AGENT_FIELD_CHARS,
            ),
          }),
          ...(error !== undefined && {
            error: compactMaybeString(
              error,
              purpose,
              MAX_RETAINED_AGENT_FIELD_CHARS,
            ),
          }),
          ...(resultDisplay !== undefined && {
            resultDisplay: compactMaybeString(resultDisplay, purpose),
          }),
        };
      }),
    }),
  };
}

function isTodoResultDisplay(
  resultDisplay: unknown,
): resultDisplay is TodoResultDisplay {
  return (
    typeof resultDisplay === 'object' &&
    resultDisplay !== null &&
    'type' in resultDisplay &&
    resultDisplay.type === 'todo_list'
  );
}

function compactTodoResultDisplay(
  display: TodoResultDisplay,
  purpose: CompactionPurpose,
): TodoResultDisplay {
  if (!Array.isArray(display.todos)) return display;
  return {
    ...display,
    todos: display.todos.map((todo) =>
      todo !== null && typeof todo === 'object'
        ? {
            ...todo,
            content: compactMaybeString(
              todo.content,
              purpose,
              MAX_RETAINED_AGENT_FIELD_CHARS,
            ),
          }
        : todo,
    ),
  };
}

function isFindingsResultDisplay(
  resultDisplay: unknown,
): resultDisplay is FindingsResultDisplay {
  return (
    typeof resultDisplay === 'object' &&
    resultDisplay !== null &&
    'type' in resultDisplay &&
    resultDisplay.type === 'findings_list'
  );
}

// Deterministic size estimate of one finding as retained: every string field
// at its post-compaction length. The enum and boolean fields are bounded
// constants, so a fixed per-entry allowance covers them and the JSON shape.
function findingRetainedSize(finding: ReportedFinding): number {
  return (
    (finding.id?.length ?? 0) +
    (finding.severity?.length ?? 0) +
    (finding.confidence?.length ?? 0) +
    (finding.source?.length ?? 0) +
    (finding.file?.length ?? 0) +
    String(finding.line ?? '').length +
    (finding.summary?.length ?? 0) +
    (finding.shortSummary?.length ?? 0) +
    (finding.failureScenario?.length ?? 0) +
    (finding.category?.length ?? 0) +
    (finding.direction?.length ?? 0) +
    (finding.baseline?.length ?? 0) +
    (finding.outcome?.length ?? 0) +
    (finding.outcomeNote?.length ?? 0) +
    20
  );
}

function compactFindingsResultDisplay(
  display: FindingsResultDisplay,
  purpose: CompactionPurpose,
): FindingsResultDisplay {
  if (!Array.isArray(display.findings)) return display;
  const compacted: FindingsResultDisplay = {
    ...display,
    findings: display.findings.map((finding) =>
      finding !== null && typeof finding === 'object'
        ? {
            ...finding,
            summary: compactMaybeString(
              finding.summary,
              purpose,
              MAX_RETAINED_AGENT_FIELD_CHARS,
            ),
            failureScenario: compactMaybeString(
              finding.failureScenario,
              purpose,
              MAX_RETAINED_AGENT_FIELD_CHARS,
            ),
            ...(finding.outcomeNote !== undefined && {
              outcomeNote: compactMaybeString(
                finding.outcomeNote,
                purpose,
                MAX_RETAINED_AGENT_FIELD_CHARS,
              ),
            }),
          }
        : finding,
    ),
  };

  // Per-field caps alone leave a schema-maximal list (50 findings x the
  // field maxima) at several hundred retained KB, bypassing the budget every
  // other display type obeys. The list arrives sorted most-severe-first and
  // compaction never reorders, so a prefix keeps the most severe entries;
  // the evicted tail is counted, never dropped silently. (A single finding
  // cannot outgrow the budget: the schema's field maxima bound one to a
  // third of it.)
  let total = 0;
  let kept = 0;
  for (const finding of compacted.findings) {
    const size =
      finding !== null && typeof finding === 'object'
        ? findingRetainedSize(finding)
        : 0;
    if (total + size > MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS) {
      break;
    }
    total += size;
    kept += 1;
  }
  if (kept === compacted.findings.length) {
    return compacted;
  }
  return {
    ...compacted,
    findings: compacted.findings.slice(0, kept),
    omittedFindings: compacted.findings.length - kept,
  };
}

function isPlanResultDisplay(
  resultDisplay: unknown,
): resultDisplay is PlanResultDisplay {
  return (
    typeof resultDisplay === 'object' &&
    resultDisplay !== null &&
    'type' in resultDisplay &&
    resultDisplay.type === 'plan_summary'
  );
}

function compactPlanResultDisplay(
  display: PlanResultDisplay,
  purpose: CompactionPurpose,
): PlanResultDisplay {
  return {
    ...display,
    message: compactMaybeString(
      display.message,
      purpose,
      MAX_RETAINED_AGENT_FIELD_CHARS,
    ),
    plan: compactMaybeString(
      display.plan,
      purpose,
      MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
    ),
  };
}

function isMcpToolProgressData(
  resultDisplay: unknown,
): resultDisplay is McpToolProgressData {
  return (
    typeof resultDisplay === 'object' &&
    resultDisplay !== null &&
    'type' in resultDisplay &&
    resultDisplay.type === 'mcp_tool_progress'
  );
}

function compactMcpToolProgressData(
  display: McpToolProgressData,
  purpose: CompactionPurpose,
): McpToolProgressData {
  return {
    ...display,
    ...(display.message !== undefined && {
      message: compactMaybeString(
        display.message,
        purpose,
        MAX_RETAINED_AGENT_FIELD_CHARS,
      ),
    }),
  };
}

function isTeamResultDisplay(
  resultDisplay: unknown,
): resultDisplay is TeamResultDisplay {
  return (
    typeof resultDisplay === 'object' &&
    resultDisplay !== null &&
    'type' in resultDisplay &&
    resultDisplay.type === 'team_result'
  );
}

function compactTeamResultDisplay(
  display: TeamResultDisplay,
  purpose: CompactionPurpose,
): TeamResultDisplay {
  return {
    ...display,
    teamName: compactMaybeString(
      display.teamName,
      purpose,
      MAX_RETAINED_AGENT_FIELD_CHARS,
    ),
  };
}

function isTaskListResultDisplay(
  resultDisplay: unknown,
): resultDisplay is TaskListResultDisplay {
  return (
    typeof resultDisplay === 'object' &&
    resultDisplay !== null &&
    'type' in resultDisplay &&
    resultDisplay.type === 'task_list'
  );
}

function isMcpAppResultDisplay(
  resultDisplay: unknown,
): resultDisplay is McpAppResultDisplay {
  return (
    typeof resultDisplay === 'object' &&
    resultDisplay !== null &&
    'type' in resultDisplay &&
    resultDisplay.type === 'mcp_app'
  );
}

function compactMcpAppResultDisplay(
  display: McpAppResultDisplay,
  purpose: CompactionPurpose,
): McpAppResultDisplay {
  // A transcript recorded by a non-interactive (daemon) runtime is replayed by
  // the Web Shell, which mounts the sandboxed iframe only when `html` is
  // non-empty and never re-fetches the `ui://` resource
  // (packages/web-shell/client/components/messages/McpApp.tsx). Wiping the
  // payload for the recording purpose made every daemon-recorded MCP App fall
  // back to plain text on replay (#10369). Interactive TUI sessions are not
  // covered here: coreToolScheduler history-compacts the display before handing
  // it to the recorder, so those transcripts still carry blanks.
  //
  // `html` is retained whole: the producer rejects any resource over
  // the configured App limit (default 1 MiB, tools/mcp-tool.ts), and a document
  // truncated mid-markup would not render either, so `''` -- which degrades to
  // `fallbackText` -- is the only useful over-budget value.
  //
  // `toolResult` has no producer bound (it carries `content[].data` base64 and
  // `structuredContent` verbatim) and is only handed to the mounted app through
  // `bridge.sendToolResult`, so an over-budget payload is dropped whole here
  // rather than persisted: the record is the single copy resume, replay and the
  // renderer all read. Terminal history only ever renders `fallbackText`, so it
  // keeps dropping both fields.
  const retainAppPayload = purpose === 'recording';
  const retainedToolResult =
    retainAppPayload &&
    (JSON.stringify(display.toolResult) ?? '').length <=
      MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS
      ? display.toolResult
      : {};
  return {
    ...display,
    html: retainAppPayload ? display.html : '',
    toolResult: retainedToolResult,
    fallbackText: compactMaybeString(
      display.fallbackText,
      purpose,
      MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
    ),
  };
}

function compactTaskListResultDisplay(
  display: TaskListResultDisplay,
  purpose: CompactionPurpose,
): TaskListResultDisplay {
  if (!Array.isArray(display.tasks)) return display;
  return {
    ...display,
    tasks: display.tasks.map((task) =>
      task !== null && typeof task === 'object'
        ? {
            ...task,
            subject: compactMaybeString(
              task.subject,
              purpose,
              MAX_RETAINED_AGENT_FIELD_CHARS,
            ),
            ...(task.owner !== undefined && {
              owner: compactMaybeString(
                task.owner,
                purpose,
                MAX_RETAINED_AGENT_FIELD_CHARS,
              ),
            }),
          }
        : task,
    ),
  };
}

function compactToolResultDisplay<T extends ToolResultDisplay | undefined>(
  resultDisplay: T,
  purpose: CompactionPurpose,
): T {
  if (isShellResultDisplay(resultDisplay)) {
    return mapShellResultText(resultDisplay, (value) =>
      compactString(value, purpose),
    ) as T;
  }

  if (typeof resultDisplay === 'string') {
    return compactString(resultDisplay, purpose) as T;
  }

  if (resultDisplay === undefined) {
    return resultDisplay;
  }

  if (
    typeof resultDisplay === 'object' &&
    resultDisplay !== null &&
    'type' in resultDisplay &&
    resultDisplay.type === 'ask_user_question_answers'
  ) {
    if (
      typeof resultDisplay.text !== 'string' ||
      !Array.isArray(resultDisplay.answers) ||
      !resultDisplay.answers.every(
        (entry) =>
          typeof entry === 'object' &&
          entry !== null &&
          typeof entry.question === 'string' &&
          typeof entry.answer === 'string',
      )
    ) {
      return resultDisplay;
    }

    return {
      ...resultDisplay,
      text: compactString(resultDisplay.text, purpose),
      answers: resultDisplay.answers.map(({ question, answer }) => ({
        question: compactString(question, purpose),
        answer: compactString(answer, purpose),
      })),
    } as T;
  }

  if (isFileDiffDisplay(resultDisplay)) {
    return compactFileDiff(resultDisplay, purpose) as T;
  }

  if (isAgentResultDisplay(resultDisplay)) {
    return compactAgentResultDisplay(resultDisplay, purpose) as T;
  }

  if (isAnsiOutputDisplay(resultDisplay)) {
    return compactAnsiOutputDisplay(resultDisplay, purpose) as T;
  }

  if (isTodoResultDisplay(resultDisplay)) {
    return compactTodoResultDisplay(resultDisplay, purpose) as T;
  }

  if (isFindingsResultDisplay(resultDisplay)) {
    return compactFindingsResultDisplay(resultDisplay, purpose) as T;
  }

  if (isPlanResultDisplay(resultDisplay)) {
    return compactPlanResultDisplay(resultDisplay, purpose) as T;
  }

  if (isMcpToolProgressData(resultDisplay)) {
    return compactMcpToolProgressData(resultDisplay, purpose) as T;
  }

  if (isTeamResultDisplay(resultDisplay)) {
    return compactTeamResultDisplay(resultDisplay, purpose) as T;
  }

  if (isTaskListResultDisplay(resultDisplay)) {
    return compactTaskListResultDisplay(resultDisplay, purpose) as T;
  }

  if (isMcpAppResultDisplay(resultDisplay)) {
    return compactMcpAppResultDisplay(resultDisplay, purpose) as T;
  }

  return resultDisplay;
}

export function compactToolResultDisplayForHistory<
  T extends ToolResultDisplay | undefined,
>(resultDisplay: T): T {
  return compactToolResultDisplay(resultDisplay, 'history');
}

export function compactToolResultDisplayForRecording<
  T extends ToolResultDisplay | undefined,
>(resultDisplay: T): T {
  return compactToolResultDisplay(resultDisplay, 'recording');
}
