/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { Content, Part } from '@google/genai';
import { raceWithAbort } from '../utils/race-with-abort.js';
import {
  formatOutputLanguageInstruction,
  readOutputLanguagePreference,
} from '../utils/side-query-output-language.js';
import type { Config } from '../config/config.js';
import { isAsyncHookContextPartText } from '../hooks/async-hook-context.js';
import { withoutAutoMemorySnapshots } from '../memory/request-context.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  getStartupContextLength,
  stripSystemReminderBlocks,
} from '../core/environmentContext.js';
import { runSideQuery } from '../utils/sideQuery.js';

const debugLogger = createDebugLogger('SESSION_RECAP');

const RECENT_MESSAGE_WINDOW = 30;
const DEFAULT_RECAP_DEADLINE_MS = 55_000;
const MAX_SHARED_RECAP_WORK_MS = 110_000;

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
  return (
    await new SessionRecapGenerator().generate(config, false, abortSignal)
  ).recap;
}

type RecapResult = {
  recap: string | null;
  outcome:
    | 'success'
    | 'insufficient_context'
    | 'model_unavailable'
    | 'generation_failed'
    | 'cancelled';
  contentVersion?: string;
};

const SYSTEM_INSTRUCTION = `${RECAP_SYSTEM_PROMPT}

The recap is shown to the user. Apply the output language preference to the text inside the tags. For this preference, the user's input means the human messages in the conversation. The example shows the format and the final request only triggers recap generation.`;

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function budgetDialog(dialog: Content[], system: string): Content[] {
  // One byte per token is a conservative ceiling for byte-based tokenizers.
  const remaining =
    8192 - Buffer.byteLength(system) - Buffer.byteLength(RECAP_USER_PROMPT);
  const share = Math.floor(remaining / dialog.length);
  if (share < 4) return [];
  return dialog.map(({ role, parts }) => {
    const text = (parts ?? []).map((part) => part.text).join('\n');
    const bytes = Buffer.from(text.slice(-share));
    let start = Math.max(0, bytes.length - share);
    while ((bytes[start] & 0xc0) === 0x80) start++;
    return { role, parts: [{ text: bytes.toString('utf8', start) }] };
  });
}

type PendingRecap = {
  promise: Promise<RecapResult>;
  activeWaiters: number;
  abort: () => void;
};

export class SessionRecapGenerator {
  private readonly lifetime = new AbortController();
  private readonly pending = new Map<string, PendingRecap>();
  private completed?: { key: string; result: RecapResult };
  private latestKey?: string;

  dispose(): void {
    this.lifetime.abort();
    this.completed = undefined;
    for (const entry of this.pending.values()) {
      entry.abort();
    }
    this.pending.clear();
  }

  private async awaitSharedWork(
    entry: PendingRecap,
    abortSignal: AbortSignal,
  ): Promise<RecapResult> {
    if (abortSignal.aborted) {
      if (entry.activeWaiters === 0) {
        entry.abort();
      }
      abortSignal.throwIfAborted();
    }
    entry.activeWaiters++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      entry.activeWaiters--;
      if (entry.activeWaiters === 0) {
        entry.abort();
      }
    };
    abortSignal.addEventListener('abort', release, { once: true });
    try {
      return await raceWithAbort(abortSignal, () => entry.promise);
    } finally {
      abortSignal.removeEventListener('abort', release);
      if (abortSignal.aborted) {
        release();
      }
    }
  }

  async generate(
    config: Config,
    automatic: boolean,
    signal?: AbortSignal,
  ): Promise<RecapResult> {
    let callerTimer: ReturnType<typeof setTimeout> | undefined;
    let callerSignal: AbortSignal;
    if (signal) {
      callerSignal = signal;
    } else {
      const callerTimeout = new AbortController();
      callerTimer = setTimeout(() => {
        callerTimeout.abort(
          new DOMException('Recap request timed out', 'TimeoutError'),
        );
      }, DEFAULT_RECAP_DEADLINE_MS);
      callerTimer.unref?.();
      callerSignal = callerTimeout.signal;
    }
    const abortSignal = AbortSignal.any([this.lifetime.signal, callerSignal]);
    let contentVersion: string | undefined;
    try {
      abortSignal.throwIfAborted();
      const client = config.getLlmClient();
      if (!client || client.isInitialized?.() === false)
        return { recap: null, outcome: 'model_unavailable' };
      const history = withoutAutoMemorySnapshots(client.getHistoryShallow());
      const dialog = takeRecentDialog(
        filterToDialog(history),
        RECENT_MESSAGE_WINDOW,
      );
      if (dialog.length < 2)
        return { recap: null, outcome: 'insufficient_context' };
      const language = formatOutputLanguageInstruction(
        await raceWithAbort(abortSignal, () =>
          readOutputLanguagePreference(config.getOutputLanguageFilePath?.()),
        ),
      );
      abortSignal.throwIfAborted();
      const systemInstruction = language
        ? `${SYSTEM_INSTRUCTION}\n\n${language}`
        : SYSTEM_INSTRUCTION;
      const recent = budgetDialog(dialog, systemInstruction);
      if (!recent.length)
        return { recap: null, outcome: 'insufficient_context' };
      contentVersion = digest(recent);
      const primary = config.getModel?.();
      const model = config.getFastModel?.() ?? primary;
      if (!model)
        return { recap: null, outcome: 'model_unavailable', contentVersion };
      try {
        config.getBaseLlmClient();
      } catch {
        return { recap: null, outcome: 'model_unavailable', contentVersion };
      }
      const provider = config.getContentGeneratorConfig?.();
      const key = digest([
        contentVersion,
        model,
        primary,
        provider?.authType,
        provider?.baseUrl,
        systemInstruction,
        RECAP_USER_PROMPT,
      ]);
      abortSignal.throwIfAborted();
      let entry = this.pending.get(key);
      if (!entry) {
        if (automatic && this.completed?.key === key)
          return this.completed.result;
        if (this.pending.size >= 4)
          return { recap: null, outcome: 'generation_failed', contentVersion };
        this.latestKey = key;
        const workController = new AbortController();
        const workSignal = workController.signal;
        const created: PendingRecap = {
          promise: undefined as unknown as Promise<RecapResult>,
          activeWaiters: 0,
          abort: () => {
            clearTimeout(workTimer);
            if (this.pending.get(key) === created) {
              this.pending.delete(key);
            }
            if (!workSignal.aborted) {
              workController.abort();
            }
          },
        };
        const workTimer = setTimeout(() => {
          created.abort();
        }, MAX_SHARED_RECAP_WORK_MS);
        workTimer.unref?.();
        created.promise = raceWithAbort(workSignal, () =>
          runSideQuery(config, {
            purpose: 'session-recap',
            model,
            systemInstruction,
            skipOutputLanguagePreference: true,
            contents: [
              ...recent,
              { role: 'user', parts: [{ text: RECAP_USER_PROMPT }] },
            ],
            config: { maxOutputTokens: 300, temperature: 0.3 },
            abortSignal: workSignal,
            maxAttempts: 1,
          }),
        )
          .then(({ text }): RecapResult => {
            workSignal.throwIfAborted();
            if (!text) {
              debugLogger.debug('recap: model returned empty text');
              return {
                recap: null,
                outcome: 'generation_failed',
                contentVersion,
              };
            }
            const recap = extractRecap(text);
            if (!recap) {
              debugLogger.debug(
                'recap: failed to extract <recap> tags from response',
              );
              return {
                recap: null,
                outcome: 'generation_failed',
                contentVersion,
              };
            }
            const result: RecapResult = {
              recap,
              outcome: 'success',
              contentVersion,
            };
            if (!this.lifetime.signal.aborted && this.latestKey === key) {
              this.completed = { key, result };
            }
            return result;
          })
          .catch((error: unknown): RecapResult => {
            if (workSignal.aborted || this.lifetime.signal.aborted)
              return { recap: null, outcome: 'cancelled', contentVersion };
            debugLogger.warn(
              `Recap generation failed: ${error instanceof Error ? error.message : String(error)}`,
            );
            return {
              recap: null,
              outcome: 'generation_failed',
              contentVersion,
            };
          })
          .finally(() => {
            clearTimeout(workTimer);
            if (this.pending.get(key) === created) {
              this.pending.delete(key);
            }
          });
        this.pending.set(key, created);
        entry = created;
      }
      return await this.awaitSharedWork(entry, abortSignal);
    } catch (error) {
      if (
        abortSignal.aborted ||
        (error instanceof Error && error.name === 'AbortError')
      )
        return { recap: null, outcome: 'cancelled', contentVersion };
      debugLogger.warn(
        `Recap generation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { recap: null, outcome: 'generation_failed', contentVersion };
    } finally {
      clearTimeout(callerTimer);
    }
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
  if (tagged) return tagged[1].trim();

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
        part.thoughtSignature ||
        (msg.role === 'user' && isAsyncHookContextPartText(part.text))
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
