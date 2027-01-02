/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Resume-mode adapter: replays a real qwen-code session JSONL
 * (~/.qwen/projects/<dir>/chats/<id>.jsonl) as neutral StreamEvents so the
 * OpenTUI backend renders real conversations without API credentials.
 *
 * Session line shape: { type: 'user'|'assistant'|'system', message: { role, parts:
 * [{ text?, thought?, functionCall?, functionResponse? }] } }.
 */

import {
  recordedSkillActivation,
  toolSkillActivation,
} from '@qwen-code/qwen-code-core/services/user-input-record-payloads.js';
import { readFileSync } from 'node:fs';
import { isInternalCodeModeToolResult } from '@qwen-code/qwen-code-core/transcriptRecords';
import { restoreToolResultDisplayEnvelope } from '@qwen-code/qwen-code-core/utils/tool-result-display-envelope.js';
import {
  extractStructuredResult,
  formatToolArgs,
  renderResultDisplay,
  type OpenTuiStreamEvent,
} from './event-adapter.js';

interface SessionPart {
  text?: string;
  thought?: boolean;
  functionCall?: { id?: string; name?: string; args?: unknown };
  functionResponse?: { id?: string; response?: unknown };
}
interface SessionLine {
  type?: string;
  promptId?: string;
  /** ISO 8601 record time; ink's resume stamps it on the first display run. */
  timestamp?: string;
  message?: { role?: string; parts?: SessionPart[] };
}

export interface TranscribeOptions {
  /** Maps a raw tool name to a display title (e.g. registry displayName). */
  toolTitle?: (name: string) => string | undefined;
}

export interface TranscriptResult {
  events: OpenTuiStreamEvent[];
  prompts: string[];
}

export function transcriptToEvents(
  jsonl: string,
  opts: TranscribeOptions = {},
): OpenTuiStreamEvent[] {
  return transcribeSession(jsonl, opts).events;
}

export function transcribeSession(
  jsonl: string,
  opts: TranscribeOptions = {},
): TranscriptResult {
  const events: OpenTuiStreamEvent[] = [];
  const prompts: string[] = [];
  const invocationRows = new Map<string, { event: number; prompt: number }>();
  let toolSeq = 0;
  const pendingIdlessIds: string[] = [];
  for (const line of jsonl.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let o: SessionLine & {
      subtype?: string;
      systemPayload?: {
        phase?: string;
        rawCommand?: string;
        hiddenInvocation?: boolean;
        sentToModel?: boolean;
        displayText?: string;
        attachmentReferences?: unknown[];
      };
      toolCallResult?: {
        callId?: string;
        status?: string;
        resultDisplay?: unknown;
      };
    };
    try {
      o = restoreToolResultDisplayEnvelope(JSON.parse(t) as object) as typeof o;
    } catch {
      continue;
    }
    const parts = o.message?.parts ?? [];
    if (o.type === 'user') {
      // Subtyped user records are side-band (goal_runtime, cron, …) except
      // mid_turn_user_message — U-32 steering, a real user message ink
      // replays on resume.
      if (o.subtype && o.subtype !== 'mid_turn_user_message') continue;
      const partsText = parts
        .filter((p) => p.text && !p.thought)
        .map((p) => p.text as string)
        .join('\n');
      // Ink's resume resolution (resumeHistoryUtils): the parts are the
      // model-facing content (@-expanded, ACP-prefixed) — the row shows the
      // typed text, with a placeholder for image-only steers, and only falls
      // back to the parts when the record predates displayText.
      const hasAttachmentReferences =
        Array.isArray(o.systemPayload?.attachmentReferences) &&
        o.systemPayload.attachmentReferences.length > 0;
      const text =
        o.systemPayload?.displayText ||
        (hasAttachmentReferences
          ? '[User message with attachments]'
          : partsText);
      if (text) {
        const activation = recordedSkillActivation(o.systemPayload);
        const skill = 'skillActivation' in activation;
        const promptId =
          skill && typeof o.promptId === 'string' ? o.promptId : undefined;
        const row: OpenTuiStreamEvent = {
          type: 'user',
          text,
          ...activation,
          ...(skill && { sentToModel: true }),
          ...(promptId && { promptId }),
        };
        const pending = promptId ? invocationRows.get(promptId) : undefined;
        if (pending && promptId) {
          events[pending.event] = row;
          prompts[pending.prompt] = text;
          invocationRows.delete(promptId);
        } else {
          events.push(row);
          prompts.push(text);
        }
      }
      continue;
    }
    if (o.type === 'system') {
      if (
        o.subtype === 'slash_command' &&
        o.systemPayload?.phase === 'invocation' &&
        o.systemPayload?.rawCommand &&
        !o.systemPayload?.hiddenInvocation
      ) {
        if (
          typeof o.promptId === 'string' &&
          o.promptId &&
          o.systemPayload.sentToModel === false
        ) {
          invocationRows.set(o.promptId, {
            event: events.length,
            prompt: prompts.length,
          });
        }
        const cmd = o.systemPayload.rawCommand;
        events.push({ type: 'user', text: cmd });
        prompts.push(cmd);
      }
      continue;
    }
    if (o.type === 'tool_result' && !isInternalCodeModeToolResult(o)) {
      const r = o.toolCallResult ?? {};
      const id = r.callId ?? pendingIdlessIds.shift() ?? `tool-${++toolSeq}`;
      if (r.resultDisplay) {
        // A structured payload rides as tool-result so the tool card keeps its
        // own renderer; flattened text stays the incremental event, as in the
        // live path. Bare `String(obj)` would render "[object Object]".
        const structured = extractStructuredResult(r.resultDisplay);
        if (structured) {
          events.push({ type: 'tool-result', id, display: '', ...structured });
        } else {
          events.push({
            type: 'tool-output',
            id,
            output: renderResultDisplay(r.resultDisplay),
          });
        }
      }
      const status = r.status ?? 'success';
      const ok = status !== 'error' && status !== 'cancelled';
      events.push({
        type: 'tool-end',
        id,
        success: ok,
        summary: ok ? 'ok' : status === 'cancelled' ? 'cancelled' : 'error',
      });
      continue;
    }
    if (o.type === 'assistant') {
      let thinkingOpen = false;
      const recorded = o.timestamp ? Date.parse(o.timestamp) : NaN;
      let stamped = false;
      for (const p of parts) {
        if (p.thought && p.text) {
          events.push({ type: 'thinking', delta: p.text });
          thinkingOpen = true;
        } else {
          if (thinkingOpen) {
            events.push({ type: 'thinking-end' });
            thinkingOpen = false;
          }
          if (p.functionCall) {
            const name = p.functionCall.name ?? 'tool';
            let id = p.functionCall.id;
            if (!id) {
              id = `tool-${++toolSeq}`;
              pendingIdlessIds.push(id);
            }
            events.push({
              type: 'tool-start',
              id,
              tool: name,
              ...toolSkillActivation(name, p.functionCall.args),
              title: opts.toolTitle?.(name) ?? name,
            });
            const args = formatToolArgs(
              p.functionCall.args as Record<string, unknown> | undefined,
            );
            if (args) events.push({ type: 'tool-args', id, args });
          } else if (p.text) {
            const stamp =
              !stamped && Number.isFinite(recorded)
                ? { timestamp: recorded }
                : {};
            stamped = true;
            events.push({ type: 'text', delta: p.text, ...stamp });
          }
        }
      }
      if (thinkingOpen) events.push({ type: 'thinking-end' });
    }
  }
  events.push({ type: 'done' });
  return { events, prompts };
}

export function loadTranscriptEvents(path: string): OpenTuiStreamEvent[] {
  return transcriptToEvents(readFileSync(path, 'utf8'));
}
