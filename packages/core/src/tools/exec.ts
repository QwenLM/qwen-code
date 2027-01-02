/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import type { Config } from '../config/config.js';
import {
  executeCodeMode,
  CodeModeExecutionError,
  type CodeModeExecutionResult,
} from '../code-mode/host-client.js';
import {
  boundCodeModeOutput,
  EXEC_MAX_OUTPUT_CHARS,
} from '../code-mode/output.js';
import { CODE_MODE_MAX_OUTPUT_CHARS } from '../code-mode/protocol.js';
import { ToolErrorType } from './tool-error.js';
import {
  CodeModeTurnTerminated,
  getToolCallRuntime,
  type ToolCallRuntimeContext,
} from '../code-mode/tool-call-runtime.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import type { ToolResult } from './tools.js';
import {
  canonicalToolName,
  ToolDisplayNames,
  ToolNames,
} from './tool-names.js';
import {
  getExecShellReadKey,
  getToolOutputProvenance,
  isToolOutputTruncated,
} from './tool-output-size.js';

interface ExecParams {
  source: string;
}

function mergeActiveDurationMs(
  ranges: ReadonlyArray<{ start: number; end: number }>,
): number | undefined {
  if (ranges.length === 0) return undefined;
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  let total = 0;
  let { start, end } = sorted[0]!;
  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i]!;
    if (next.start <= end) {
      if (next.end > end) end = next.end;
    } else {
      total += end - start;
      start = next.start;
      end = next.end;
    }
  }
  total += end - start;
  const rounded = Math.round(total);
  return rounded > 0 ? rounded : undefined;
}

class ExecInvocation extends BaseToolInvocation<ExecParams, ToolResult> {
  constructor(
    private readonly config: Config,
    params: ExecParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return 'Execute isolated JavaScript with access to registered tools. Use text(), image(), audio(), or generatedImage() to return output.';
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    const runtime = getToolCallRuntime();
    if (!runtime) {
      throw new Error(
        'exec is unavailable outside the audited tool-call runtime.',
      );
    }
    const plan = this.config
      .getToolRegistry()
      .getCodeModeBindingPlan(
        runtime.allowedToolNames
          ? new Set(runtime.allowedToolNames)
          : undefined,
      );
    const media: Part[] = [];
    let retainedOmniMedia = false;
    const metadata: Pick<
      ToolResult,
      'modelOverride' | 'terminateTurn' | 'hookStopReason'
    > = {};
    const turnEnded = () =>
      metadata.terminateTurn === true || metadata.hookStopReason !== undefined;
    let skillAttempted = false;
    const skillOutputs: string[] = [];
    const sessionId = this.config.getSessionId();
    const clearSkillTracking = () => {
      if (this.config.getSessionId() !== sessionId) return;
      const skill = this.config.getToolRegistry().getTool(ToolNames.SKILL);
      if (
        skill &&
        'clearLoadedSkills' in skill &&
        typeof skill.clearLoadedSkills === 'function'
      ) {
        skill.clearLoadedSkills();
      }
    };
    const clearSkillsOnAbort = () => {
      if (skillAttempted) clearSkillTracking();
    };
    const active = new Set<Promise<unknown>>();
    let goalBarrier: Promise<unknown> = Promise.resolve();
    let nestedShellReadsOnly = true;
    const nestedShellReads: Array<{ callId: string; key: string } | undefined> =
      [];
    const nestedShellReadRanges: Array<{ start: number; end: number }> = [];
    const contextRuntime: ToolCallRuntimeContext = {
      ...runtime,
      dispatch: (name, args, nestedSignal, onResult) => {
        const isSkill = name === ToolNames.SKILL;
        const isShell = canonicalToolName(name) === ToolNames.SHELL;
        const shellReadSlot = nestedShellReads.push(undefined) - 1;
        if (!isShell) nestedShellReadsOnly = false;
        const predecessors =
          name === ToolNames.UPDATE_GOAL
            ? Promise.allSettled([...active])
            : goalBarrier;
        const task = (async () => {
          await predecessors;
          if (turnEnded()) throw new CodeModeTurnTerminated();
          if (nestedSignal.aborted) throw nestedSignal.reason;
          if (isSkill) skillAttempted = true;
          const dispatchAt = performance.now();
          const pending = runtime.dispatch(
            name,
            args,
            nestedSignal,
            (response) => {
              onResult?.(response);
              // A hook stop ends the turn whatever the call's outcome.
              if (
                response.hookStopReason !== undefined &&
                metadata.hookStopReason === undefined
              ) {
                metadata.hookStopReason = response.hookStopReason;
              }
              if (
                isSkill &&
                !signal.aborted &&
                !nestedSignal.aborted &&
                response.executionStatus === 'cancelled'
              ) {
                clearSkillTracking();
              }
              const fnPart = response.responseParts.find(
                (part) => part.functionResponse,
              );
              const native = fnPart?.functionResponse;
              if (
                signal.aborted ||
                nestedSignal.aborted ||
                response.error ||
                response.executionStatus === 'cancelled' ||
                response.executionStatus === 'error' ||
                native?.response?.['error']
              ) {
                nestedShellReadsOnly = false;
                return;
              }
              const nestedSource = fnPart && getToolOutputProvenance(fnPart);
              if (
                isShell &&
                !isToolOutputTruncated(response.responseParts) &&
                nestedSource?.toolType === 'native' &&
                nestedSource.callId === response.callId &&
                nestedSource.callId === native?.id &&
                nestedSource.truncated === false &&
                nestedSource.shellReadKey
              ) {
                nestedShellReads[shellReadSlot] = {
                  callId: response.callId,
                  key: nestedSource.shellReadKey,
                };
                const durationMs = nestedSource.shellReadDurationMs;
                if (
                  typeof durationMs === 'number' &&
                  Number.isFinite(durationMs) &&
                  durationMs > 0
                ) {
                  const settledAt = performance.now();
                  nestedShellReadRanges.push(
                    settledAt - dispatchAt >= durationMs
                      ? { start: settledAt - durationMs, end: settledAt }
                      : { start: dispatchAt, end: dispatchAt + durationMs },
                  );
                }
              } else {
                nestedShellReadsOnly = false;
              }
              if ('modelOverride' in response)
                metadata.modelOverride = response.modelOverride;
              if (response.terminateTurn) metadata.terminateTurn = true;
              const nestedParts = (native?.parts ?? []) as Part[];
              const hasOmniMedia =
                this.config.isOmniEnabled() &&
                nestedParts.some(
                  (part) => part.fileData || part.text !== undefined,
                );
              if (hasOmniMedia) {
                retainedOmniMedia = true;
                media.push(...nestedParts);
              } else if (name === 'capture_screen_context') {
                for (const part of nestedParts) {
                  if (part.inlineData)
                    media.push({ inlineData: part.inlineData });
                  if (part.fileData) media.push({ fileData: part.fileData });
                }
              }
            },
          );
          return pending
            .then(
              (result) => {
                const noticeChars =
                  result.notices?.reduce(
                    (total, notice) => total + notice.length,
                    0,
                  ) ?? 0;
                if (
                  result.truncated ||
                  noticeChars > CODE_MODE_MAX_OUTPUT_CHARS / 2 ||
                  result.output.length >
                    CODE_MODE_MAX_OUTPUT_CHARS - noticeChars
                ) {
                  nestedShellReadsOnly = false;
                }
                if (isSkill) skillOutputs.push(result.output);
                if (name === 'capture_screen_context') {
                  const { content: _content, ...textResult } = result;
                  return textResult;
                }
                return result;
              },
              (error) => {
                nestedShellReadsOnly = false;
                throw error;
              },
            )
            .finally(() => {
              // A rejected tool call can carry the same stop signal.
              if (turnEnded()) throw new CodeModeTurnTerminated();
            });
        })();
        active.add(task);
        const release = () => active.delete(task);
        const settled = task.then(release, release);
        if (name === ToolNames.UPDATE_GOAL) goalBarrier = settled;
        return task;
      },
    };
    let result: CodeModeExecutionResult;
    let failure: string | undefined;
    signal.addEventListener('abort', clearSkillsOnAbort, { once: true });
    try {
      result = await executeCodeMode(
        this.params.source,
        plan,
        contextRuntime,
        signal,
        {
          session: runtime.allowedToolNames
            ? undefined
            : this.config.getCodeModeSession?.(),
        },
      );
    } catch (error) {
      if (signal.aborted) throw error;
      if (skillAttempted && skillOutputs.length === 0) clearSkillTracking();
      result =
        error instanceof CodeModeExecutionError ? error.result : { output: '' };
      failure = error instanceof Error ? error.message : String(error);
    } finally {
      signal.removeEventListener('abort', clearSkillsOnAbort);
    }
    const sections: string[] = [];
    if (result.output) sections.push(result.output);
    if (failure !== undefined) sections.push(`Script error:\n${failure}`);
    const rawOutput = sections.join('\n');
    const outputTruncated = rawOutput.length > EXEC_MAX_OUTPUT_CHARS;
    const output = boundCodeModeOutput(rawOutput, EXEC_MAX_OUTPUT_CHARS);
    const completedShellReads =
      nestedShellReadsOnly &&
      active.size === 0 &&
      failure === undefined &&
      !signal.aborted &&
      !outputTruncated &&
      !retainedOmniMedia &&
      media.length === 0 &&
      !result.content?.length &&
      Object.keys(metadata).length === 0 &&
      nestedShellReads.length > 0 &&
      nestedShellReads.every(
        (entry): entry is { callId: string; key: string } =>
          entry !== undefined,
      )
        ? nestedShellReads
        : undefined;
    const shellReadKey = completedShellReads
      ? getExecShellReadKey(completedShellReads, output)
      : undefined;
    const shellReadDurationMs = shellReadKey
      ? mergeActiveDurationMs(nestedShellReadRanges)
      : undefined;
    // A skill result the script never printed did not reach the model, so
    // the skill must stay reloadable instead of answering "already loaded".
    // text() prints objects as JSON, which escapes the body.
    if (
      skillOutputs.some(
        (skillOutput) =>
          !output.includes(skillOutput) &&
          !output.includes(JSON.stringify(skillOutput).slice(1, -1)),
      )
    ) {
      clearSkillTracking();
    }
    const display = output;
    const llmContent: Part[] = [{ text: display }, ...media];
    for (const item of result.content ?? []) {
      llmContent.push({
        inlineData: {
          mimeType: item.mimeType,
          data: item.data,
        },
      });
    }
    return {
      llmContent: retainedOmniMedia
        ? [
            {
              functionResponse: {
                id: runtime.parentCallId,
                name: ToolNames.EXEC,
                response: { output: display },
                parts: llmContent.slice(1),
              },
            },
          ]
        : llmContent,
      returnDisplay: display,
      ...metadata,
      ...(shellReadKey ? { shellReadKey } : {}),
      ...(shellReadDurationMs !== undefined ? { shellReadDurationMs } : {}),
      persistedOutputFiles: [],
      // The error path would drop native media and the nested turn metadata.
      ...(failure === undefined ||
      media.length > 0 ||
      Object.keys(metadata).length > 0
        ? {}
        : {
            error: { message: output, type: ToolErrorType.EXECUTION_FAILED },
          }),
    };
  }
}

export class ExecTool extends BaseDeclarativeTool<ExecParams, ToolResult> {
  constructor(private readonly config: Config) {
    super(
      ToolNames.EXEC,
      ToolDisplayNames.EXEC,
      'Execute JavaScript in an isolated runtime. Use text(), image(), audio(), or generatedImage() to return output.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          source: {
            type: 'string',
            description: 'JavaScript source to execute.',
          },
        },
        required: ['source'],
        additionalProperties: false,
      },
      false,
      false,
      false,
      true,
    );
  }

  override get maxOutputChars(): number {
    return Number.POSITIVE_INFINITY;
  }

  protected createInvocation(params: ExecParams): ExecInvocation {
    return new ExecInvocation(this.config, params);
  }
}
