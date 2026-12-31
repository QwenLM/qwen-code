/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import type { Part } from '@google/genai';
import {
  codeModeSummary,
  type CodeModeDisplay,
  type ToolResult,
} from '../tools/tools.js';
import type { ToolUseContext } from '../tools/tool-types.js';
import { CODE_MODE_TOOL_NAME } from '../tools/tool-names.js';
import { MAX_READ_TOKENS } from '../utils/constants.js';
import { saveTruncatedToolOutput } from '../utils/fileUtils.js';
import { runLogger } from '../utils/runLogger.js';
import {
  completionStatus,
  type CellSlice,
  type CodeModeCell,
} from './cells.js';
import type { CodeModeSummary } from './host.js';
import { compactToolMatch } from './tool-catalog.js';
import { estimateTextTokens } from '../utils/tokenCalculation.js';
import {
  emitCodeModeScriptEvent,
  type CodeModeCancelReason,
} from './events.js';
import {
  fitRenderedCodeModeReport,
  limitOutput,
  renderCodeModeReport,
  renderCodeModeReportParts,
  type CodeModeReport,
} from './report.js';
import {
  CODE_MODE_RESULT_TYPE,
  SCRIPT_LIMITS,
  isFailedScriptStatus,
  type CompactToolMatch,
  type ScriptImage,
  type ScriptToolDescription,
} from './types.js';

function searchPreview(
  tools: ScriptToolDescription[],
  budget: number,
): NonNullable<CodeModeDisplay['toolSearch']> {
  const matches: CompactToolMatch[] = [];
  for (const tool of tools) {
    const match = compactToolMatch(tool);
    budget -= estimateTextTokens(JSON.stringify(match)) + 1;
    if (budget < 0) break;
    matches.push(match);
  }
  return { count: tools.length, matches };
}

/** Scales each image to the same token budget as MCP and Read images before it reaches the model. */
async function imageParts(images: readonly ScriptImage[]): Promise<Part[]> {
  const { decodeBase64ImageData, processImageBufferWithTokenBudget } =
    await import('../utils/imageReader.js');
  return Promise.all(
    images.map(async (image, index): Promise<Part> => {
      try {
        const processed = await processImageBufferWithTokenBudget(
          decodeBase64ImageData(image.data),
          { maxTokens: MAX_READ_TOKENS, originalMediaType: image.mimeType },
        );
        return {
          inlineData: { mimeType: processed.mediaType, data: processed.base64 },
        };
      } catch (error) {
        return {
          text: `[image ${index + 1} (${image.mimeType}) could not be processed: ${error instanceof Error ? error.message : String(error)}]`,
        };
      }
    }),
  );
}

/**
 * The tool result for one exec/wait/cancel response: the model report within
 * its token budget, the semantic transcript record, the TUI display and
 * telemetry, all from the same poll slice.
 */
export async function buildCodeModeResult(
  ctx: ToolUseContext,
  cell: CodeModeCell,
  slice: CellSlice,
  options: {
    maxOutputTokens?: number;
    /** The wait this response was allowed. */
    yieldMs: number;
    /** Who stopped the script, when this response reports a cancellation. */
    cancelReason?: CodeModeCancelReason;
  },
): Promise<ToolResult> {
  const { maxOutputTokens } = options;
  const completion = slice.completion;
  const summary: CodeModeSummary = completion?.summary ?? {
    calls: [],
    ...cell.getProgress?.(),
    endsTurn: false,
    newMessages: [],
  };
  const result = completion?.result;
  const children = summary.children ?? [];
  const receipt = cell.callReceipt(summary.calls, children);
  const budget = Math.max(
    SCRIPT_LIMITS.minOutputTokens,
    Math.min(
      maxOutputTokens ?? SCRIPT_LIMITS.defaultOutputTokens,
      SCRIPT_LIMITS.maxOutputTokens,
    ),
  );
  // Delivered with the completion, so a poll boundary cannot detach it.
  const returnValue = result?.returnValue;
  const printed = slice.output.join('\n');
  // The semantic output keeps the return value last, where callers have always
  // seen it, while the report keeps the two apart so truncation can favour it.
  const output = limitOutput(
    returnValue === undefined
      ? printed
      : printed
        ? `${printed}\n${returnValue}`
        : returnValue,
    budget,
  );
  const shownImages = cell.images.length;
  const returnedImages = summary.calls.reduce(
    (sum, call) => sum + (call.images ?? 0),
    0,
  );
  const status = completion ? completionStatus(completion) : 'running';
  const error = result?.error ?? summary.stopReason;
  const silent =
    !cell.output.length && !cell.images.length && returnValue === undefined;
  const report: CodeModeReport = {
    status,
    error,
    errorKind: result?.errorKind,
    limitKind: result?.limitKind,
    cellId: cell.id,
    calls: summary.calls,
    changedCalls: receipt.calls,
    storeError: summary.storeError,
    storeWrites: summary.storeWrites,
    output: printed,
    ...(returnValue === undefined ? {} : { returnValue }),
    ...(result && returnedImages > shownImages
      ? { unshownImages: returnedImages - shownImages }
      : {}),
    ...(result && silent ? { noOutput: true } : {}),
    durationMs: performance.now() - cell.started,
    pendingCalls: result?.pendingCalls,
    fence: randomBytes(8).toString('hex'),
    ...(slice.waitReason === 'input' ? { newInput: true } : {}),
  };
  const rendered = renderCodeModeReportParts(report);
  let outputFile: string | undefined;
  let modelOutput = limitOutput(rendered.text, budget);
  if (modelOutput.truncated) {
    // Persist through the existing host output mechanism; no extra VM capability.
    try {
      ({ outputFile } = await saveTruncatedToolOutput(
        renderCodeModeReport({ ...report, output: cell.output.join('\n') }, true),
        CODE_MODE_TOOL_NAME,
        ctx.callId!,
        ctx.agentLoopContext!.config.storage.getProjectTempDir(),
        ctx.promptId,
      ));
    } catch (error) {
      runLogger.warn('[CodeMode] Unable to persist truncated output', error);
    }
    modelOutput = fitRenderedCodeModeReport(rendered, budget, outputFile);
  }
  const { discovery } = summary;
  const toolSearch = discovery
    ? {
        ...searchPreview(discovery.tools, budget),
        ...(discovery.outputs.has(output.text) ? { coversOutput: true } : {}),
      }
    : undefined;
  const searchDisplay = toolSearch ? { toolSearch } : {};
  const semantic = {
    type: CODE_MODE_RESULT_TYPE,
    status,
    output: output.text,
    truncated: modelOutput.truncated,
    error,
    errorKind: result?.errorKind,
    cellId: cell.id,
    calls: receipt.calls,
    callsMode: 'delta',
    rootToolUseId: cell.origin.callId,
    totalCalls: summary.calls.length,
    ...searchDisplay,
    ...(summary.storeError ? { storeError: summary.storeError } : {}),
    ...(result?.pendingCalls?.length
      ? { pendingCalls: result.pendingCalls }
      : {}),
    ...(summary.storeWrites ? { storeWrites: summary.storeWrites } : {}),
    ...(slice.images.length ? { images: slice.images.length } : {}),
    outputFile,
  };
  emitCodeModeScriptEvent(
    {
      sessionId: ctx.sessionId ?? cell.origin.sessionId,
      promptId: ctx.promptId,
      callId: ctx.callId,
      mode: cell.origin.mode,
    },
    {
      cellId: cell.id,
      status,
      errorKind: result?.errorKind,
      calls: summary.calls,
      pendingCalls: result?.pendingCalls?.length ?? 0,
      durationMs: report.durationMs,
      outputBytes: Buffer.byteLength(output.text),
      truncated: modelOutput.truncated,
      ...cell.usage,
      search: summary.search,
      unshownImages: report.unshownImages,
      waitReason: slice.waitReason,
      yieldMs: options.yieldMs,
      cancelReason: options.cancelReason,
    },
  );
  const returnDisplay: CodeModeDisplay = {
    isCodeModeDisplay: true,
    status,
    children: receipt.children,
    totalCalls: children.length,
    ...searchDisplay,
    summary: codeModeSummary({
      error,
      storeError: summary.storeError,
      output: output.text,
      toolSearch,
    }),
  };
  receipt.commit();
  return {
    llmContent: slice.images.length
      ? [{ text: modelOutput.text }, ...(await imageParts(slice.images))]
      : modelOutput.text,
    returnDisplay,
    toolUseResult: semantic,
    isError: isFailedScriptStatus(status),
    endsTurn: summary.endsTurn,
    newMessages: summary.newMessages,
    ...(outputFile ? { data: { outputFile } } : {}),
  };
}
