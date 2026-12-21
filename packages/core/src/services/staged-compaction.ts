/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Staged (chunked) compaction for `ChatCompressionService`: the plan that
 * decides whether an oversized history can be condensed chunk by chunk on a
 * given window, and the notes passes that condense each chunk. The snapshot
 * pass and every accounting / truncation check stay in the service, so a
 * chunked summary goes through exactly the same checks as a one-pass one.
 */

import type { Content } from '@google/genai';
import type { Config } from '../config/config.js';
import { runSideQuery } from '../utils/sideQuery.js';
import { stripAnalysisBlock } from './postCompactAttachments.js';
import { estimateContentTokens } from './tokenEstimation.js';
import {
  buildChunkNotesDirective,
  CHUNK_NOTES_MAX_ATTEMPTS,
  CHUNK_NOTES_MAX_OUTPUT_TOKENS,
  MIN_COMPACTION_CHUNK_TOKENS,
  salvageTruncatedNotes,
  splitHistoryIntoChunks,
  splitVerbatimTail,
  verbatimTailTokens,
} from './chunked-compaction.js';

/** `chatCompression.chunkTokens` value that turns staged compaction off. */
export const CHUNKED_COMPACTION_DISABLED = -1;

/** Largest chunk the automatic size picks (measured sweet spot on a 9B). */
export const AUTO_COMPACTION_CHUNK_TOKENS_CAP = 100_000;

/** A history condensed in stages: chunks for notes, then a verbatim tail. */
export interface ChunkedCompactionPlan {
  chunks: Content[][];
  tail: Content[];
  chunkTokens: number;
}

/** A notes pass produced nothing usable on every attempt. */
export class ChunkedCompactionStageError extends Error {
  constructor(chunkIndex: number) {
    super(
      `chunked compaction: notes for chunk ${chunkIndex + 1} were empty ` +
        `after ${CHUNK_NOTES_MAX_ATTEMPTS} attempts; history left unchanged. ` +
        'This counts as a compression failure for the per-chat circuit breaker.',
    );
    this.name = 'ChunkedCompactionStageError';
  }
}

/**
 * Chunk size for one window. A positive setting is used as given, otherwise
 * half the window up to {@link AUTO_COMPACTION_CHUNK_TOKENS_CAP}; either way
 * it is clamped so that one notes request (system prompt + chunk + notes
 * output cap + safety margin) fits the window. Undefined when staged
 * compaction is disabled or the window cannot hold a minimum-size chunk.
 */
export function resolveCompactionChunkTokens(
  setting: number,
  window: number,
  notesSystemTokens: number,
  safetyMargin: number,
): number | undefined {
  if (setting < 0 || !(window > 0)) return undefined;
  const largestFitting =
    window - notesSystemTokens - CHUNK_NOTES_MAX_OUTPUT_TOKENS - safetyMargin;
  const wanted =
    setting > 0
      ? setting
      : Math.min(AUTO_COMPACTION_CHUNK_TOKENS_CAP, Math.floor(window / 2));
  const chunkTokens = Math.min(wanted, largestFitting);
  return chunkTokens >= MIN_COMPACTION_CHUNK_TOKENS ? chunkTokens : undefined;
}

/**
 * Split `history` into a small verbatim tail of recent turns and chunks of
 * whole turns before it (never between a tool call and its result). Returns
 * undefined when staged compaction cannot run on this window: disabled, no
 * chunk to condense, or a chunk that has no cut point inside it and is too
 * large for one notes request. Whether the final snapshot fits is checked
 * once the notes exist, against their real size.
 */
export function planChunkedCompaction(
  history: Content[],
  options: {
    window: number;
    chunkTokensSetting: number;
    notesSystemTokens: number;
    safetyMargin: number;
    imageTokenEstimate?: number;
  },
): ChunkedCompactionPlan | undefined {
  const chunkTokens = resolveCompactionChunkTokens(
    options.chunkTokensSetting,
    options.window,
    options.notesSystemTokens,
    options.safetyMargin,
  );
  if (chunkTokens === undefined) return undefined;
  const { head, tail } = splitVerbatimTail(
    history,
    verbatimTailTokens(chunkTokens),
    options.imageTokenEstimate,
  );
  const chunks = splitHistoryIntoChunks(
    head,
    chunkTokens,
    options.imageTokenEstimate,
  );
  if (chunks.length === 0) return undefined;
  const fits = chunks.every(
    (chunk) =>
      options.notesSystemTokens +
        estimateContentTokens(chunk, options.imageTokenEstimate) +
        CHUNK_NOTES_MAX_OUTPUT_TOKENS +
        options.safetyMargin <=
      options.window,
  );
  return fits ? { chunks, tail, chunkTokens } : undefined;
}

/**
 * One notes pass per chunk, oldest first, on `model`. A pass that comes back
 * empty or reaches {@link CHUNK_NOTES_MAX_OUTPUT_TOKENS} (a small model that
 * loops) is retried, asking for concise notes after a capped attempt; when
 * every attempt is capped, the de-duplicated notes are kept with a cut-off
 * marker. Throws {@link ChunkedCompactionStageError} only when every attempt
 * for a chunk is empty.
 */
export async function writeChunkNotes(
  config: Config,
  options: {
    chunks: Content[][];
    model: string;
    systemInstruction: string;
    abortSignal: AbortSignal;
    promptId: string;
    estimateOutputTokens: (text: string) => number;
  },
): Promise<{ notes: string[]; inputTokens: number }> {
  const { chunks } = options;
  const logger = config.getDebugLogger();
  const notes: string[] = [];
  let inputTokens = 0;
  for (let i = 0; i < chunks.length; i++) {
    const started = Date.now();
    let text = '';
    let outputTokens = 0;
    let promptTokens = 0;
    let cappedText: string | undefined;
    for (
      let attempt = 1;
      attempt <= CHUNK_NOTES_MAX_ATTEMPTS && !text;
      attempt++
    ) {
      options.abortSignal.throwIfAborted();
      const result = await runSideQuery(config, {
        purpose: 'chat-compression',
        skipOutputLanguagePreference: true,
        model: options.model,
        stream: true,
        promptCacheSystemOnly: true,
        maxAttempts: 1,
        boundedRetries: true,
        systemInstruction: options.systemInstruction,
        contents: [
          ...chunks[i],
          {
            role: 'user',
            parts: [
              {
                text: buildChunkNotesDirective(
                  i,
                  chunks.length,
                  cappedText !== undefined,
                ),
              },
            ],
          },
        ],
        config: {
          thinkingConfig: { includeThoughts: false },
          maxOutputTokens: CHUNK_NOTES_MAX_OUTPUT_TOKENS,
        },
        abortSignal: options.abortSignal,
        promptId: options.promptId,
      });
      promptTokens += result.usage?.promptTokenCount ?? 0;
      const attemptText = stripAnalysisBlock(result.text).trim();
      const attemptTokens = attemptText
        ? (result.usage?.candidatesTokenCount ??
          options.estimateOutputTokens(attemptText))
        : 0;
      if (attemptText && attemptTokens < CHUNK_NOTES_MAX_OUTPUT_TOKENS) {
        text = attemptText;
        outputTokens = attemptTokens;
        continue;
      }
      if (attemptText) cappedText = attemptText;
      logger.warn(
        `[chat-compression] chunk ${i + 1}/${chunks.length} notes attempt ` +
          `${attempt}/${CHUNK_NOTES_MAX_ATTEMPTS} ` +
          (attemptText
            ? `reached the ${CHUNK_NOTES_MAX_OUTPUT_TOKENS}-token cap.`
            : 'was empty.'),
      );
    }
    if (!text && cappedText !== undefined) {
      text = salvageTruncatedNotes(cappedText);
      outputTokens = options.estimateOutputTokens(text);
      logger.warn(
        `[chat-compression] chunk ${i + 1}/${chunks.length}: keeping ` +
          'de-duplicated notes from a capped attempt.',
      );
    }
    if (!text) throw new ChunkedCompactionStageError(i);
    notes.push(text);
    inputTokens += promptTokens;
    logger.debug(
      `[chat-compression] chunk ${i + 1}/${chunks.length} notes: ` +
        `${promptTokens} in, ${outputTokens} out, ${Date.now() - started} ms`,
    );
  }
  return { notes, inputTokens };
}
