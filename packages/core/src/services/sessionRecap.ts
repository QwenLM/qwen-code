/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import type { Config } from '../config/config.js';
import { withoutAutoMemorySnapshots } from '../memory/request-context.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  getStartupContextLength,
  stripSystemReminderBlocks,
} from '../core/environmentContext.js';
import { runSideQuery } from '../utils/sideQuery.js';

const debugLogger = createDebugLogger('SESSION_RECAP');

const RECENT_MESSAGE_WINDOW = 30;

export const RECAP_SYSTEM_PROMPT = `You generate session recaps for a programming assistant CLI.

The user stepped away and is coming back. Recap in under 40 words, 1-2 plain sentences, no markdown. Lead with the overall goal and current task, then the one next action. Skip root-cause narrative, fix internals, secondary to-dos, and em-dash tangents.

Write the recap in the same language as the conversation above (for example, if the conversation is in Chinese, the recap must be in Chinese). The English example below illustrates the format only — do not copy its language.

Output format — strict:
- Wrap your recap in <recap>...</recap> tags.
- Put NOTHING outside the tags. No preamble, no reasoning, no closing remarks.

Example:
<recap>Debugging the auth retry race condition. Next: add deterministic timing to the integration test.</recap>`;

const RECAP_USER_PROMPT =
  'Generate the recap now. Wrap it in <recap>...</recap>. Nothing outside the tags.';

const RECAP_OPEN_TAG = '<recap>';
const RECAP_TAG_RE = /<recap>([\s\S]*?)<\/recap>/i;

/**
 * Generate a 1-2 sentence "where did I leave off" summary of the current
 * session. Uses the configured fast model (falls back to main model) with
 * tools disabled and a very small generation budget. Prompt mirrors
 * Claude Code's away-summary prompt for behavioral parity.
 *
 * Returns null on any failure — recap is best-effort and must never break
 * the main flow or surface errors to the user.
 */
export async function generateSessionRecap(
  config: Config,
  abortSignal: AbortSignal,
): Promise<string | null> {
  try {
    const llmClient = config.getLlmClient();
    if (!llmClient) {
      debugLogger.debug('recap skipped: no llmClient available');
      return null;
    }

    const fullHistory = withoutAutoMemorySnapshots(
      llmClient.getHistoryShallow(),
    );
    if (fullHistory.length < 2) {
      debugLogger.debug(
        `recap skipped: history too short (${fullHistory.length} messages)`,
      );
      return null;
    }

    const dialog = filterToDialog(fullHistory);
    const recentHistory = takeRecentDialog(dialog, RECENT_MESSAGE_WINDOW);
    if (recentHistory.length === 0) {
      debugLogger.debug('recap skipped: no dialog messages after filtering');
      return null;
    }

    debugLogger.debug(
      `recap: sending side-query with ${recentHistory.length} messages`,
    );
    const result = await runSideQuery(config, {
      purpose: 'session-recap',
      contents: [
        ...recentHistory,
        { role: 'user', parts: [{ text: RECAP_USER_PROMPT }] },
      ],
      systemInstruction: `${RECAP_SYSTEM_PROMPT}

The recap is shown to the user. Apply the output language preference to the text inside the tags. For this preference, the user's input means the human messages in the conversation. The example shows the format and the final request only triggers recap generation.`,
      config: {
        maxOutputTokens: 300,
        temperature: 0.3,
      },
      abortSignal,
      // Recap is best-effort cosmetic — don't burn the default 7 retries.
      maxAttempts: 1,
    });

    if (abortSignal.aborted) {
      debugLogger.debug('recap aborted by signal');
      return null;
    }

    if (!result.text) {
      debugLogger.debug('recap: model returned empty text');
      return null;
    }

    const text = extractRecap(result.text);
    if (!text) {
      debugLogger.debug('recap: failed to extract <recap> tags from response');
      return null;
    }

    debugLogger.debug(`recap generated: len=${text.length}`);
    return text;
  } catch (err) {
    debugLogger.warn(
      `Recap generation failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/**
 * Extract the recap from a model response. Models often emit reasoning
 * before the actual answer; the <recap>...</recap> tag lets us isolate the
 * useful part. If the close tag is missing (e.g., hit token limit mid-output),
 * take everything after the open tag. If the open tag is missing entirely,
 * return empty — better to skip than show the reasoning preamble.
 */
function extractRecap(raw: string): string {
  const tagged = RECAP_TAG_RE.exec(raw);
  if (tagged?.[1]) return tagged[1].trim();

  const openIdx = raw.toLowerCase().indexOf(RECAP_OPEN_TAG);
  if (openIdx === -1) return '';
  return raw.slice(openIdx + RECAP_OPEN_TAG.length).trim();
}

/**
 * Strip tool calls, tool responses, and the model's hidden reasoning from
 * history; keep only user prompts and the model's user-visible text replies.
 *
 * - A single tool response can hold a 10K-token file dump that drowns the
 *   recap LLM in irrelevant detail.
 * - "Thought" parts (`part.thought` / `part.thoughtSignature`) carry the
 *   model's internal reasoning. Including them would leak hidden chain-of-
 *   thought into the recap context and risk surfacing it as user-facing
 *   summary text.
 *
 * Each remaining message keeps only its visible text parts, and messages
 * with no remaining parts are dropped entirely.
 */
export function filterToDialog(history: Content[]): Content[] {
  const out: Content[] = [];
  for (const msg of history.slice(getStartupContextLength(history))) {
    if (msg.role !== 'user' && msg.role !== 'model') continue;
    const textParts: Part[] = [];
    for (const part of msg.parts ?? []) {
      if (
        typeof part?.text !== 'string' ||
        part.text.trim() === '' ||
        part.thought ||
        part.thoughtSignature
      ) {
        continue;
      }
      const text = stripSystemReminderBlocks(part.text);
      if (text.trim() === '') continue;
      textParts.push({ ...part, text });
    }
    if (textParts.length === 0) continue;
    out.push({ role: msg.role, parts: textParts });
  }
  return out;
}

/**
 * Take the most recent N messages while preserving turn structure: never
 * start the slice on a tool/model response that would dangle without its
 * preceding user message.
 */
export function takeRecentDialog(
  history: Content[],
  windowSize: number,
): Content[] {
  if (history.length <= windowSize) return history;
  let start = history.length - windowSize;
  while (start < history.length && history[start]?.role !== 'user') {
    start++;
  }
  return history.slice(start);
}
