/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { ToolNames } from '../tools/tool-names.js';
import { getToolOutputRecovery } from '../tools/tool-output-recovery.js';
import type { FunctionResponsePart, Part } from '@google/genai';
import type { ToolCallResponseInfo } from '../core/turn.js';

export class CodeModeTurnTerminated extends Error {}

export interface CodeModeImageContent {
  type: 'image';
  mimeType: string;
  data: string;
}

export interface CodeModeShellFields {
  exit_code?: number;
  signal?: number;
  task_id?: string;
  output_file?: string;
  truncated?: boolean;
  notices?: string[];
}

export interface CodeModeToolResult extends CodeModeShellFields {
  callId: string;
  name: string;
  status: 'success';
  output: string;
  content?: CodeModeImageContent[];
}

export type ProjectShellReceipt = (
  settledText: string,
) => CodeModeShellFields & { output: string };

/** Only expose process data while its receipt survives scheduler hooks and budgets. */
export function shellReceipt(
  receipt: string,
  output: string,
  fields: CodeModeShellFields,
): ProjectShellReceipt {
  return (settledText) => {
    if (!settledText.startsWith(receipt)) {
      return { ...fields, output: '', truncated: true, notices: [settledText] };
    }
    const appended = settledText.slice(receipt.length).trim();
    return {
      ...fields,
      output,
      ...(appended && { notices: [...(fields.notices ?? []), appended] }),
    };
  };
}

export function codeModeResultText(
  name: string,
  output: string,
  parts: Part[],
  projectShell?: ProjectShellReceipt,
): CodeModeShellFields & { output: string } {
  if (!projectShell && name !== ToolNames.SHELL) return { output };
  // Status-only shell operations, e.g. an intercepted sed edit, have no process output.
  const shell = projectShell?.(output) ?? { output: '', notices: [output] };
  if (shell.output_file) return shell;
  const recoveryFile = parts
    .map((part) => getToolOutputRecovery(part)?.persistedOutputFiles?.[0])
    .find(Boolean);
  return recoveryFile
    ? { ...shell, truncated: true, output_file: recoveryFile }
    : shell;
}

export function extractCodeModeImageContent(
  parts: Part[],
): CodeModeImageContent[] | undefined {
  const content: CodeModeImageContent[] = [];
  const appendImage = (part: Part | FunctionResponsePart): void => {
    const inlineData = part.inlineData;
    if (
      inlineData?.mimeType?.toLowerCase().startsWith('image/') &&
      inlineData.data
    ) {
      content.push({
        type: 'image',
        mimeType: inlineData.mimeType,
        data: inlineData.data,
      });
    }
  };

  for (const part of parts) {
    appendImage(part);
    for (const nested of part.functionResponse?.parts ?? []) {
      appendImage(nested);
    }
  }
  return content.length > 0 ? content : undefined;
}

export interface ToolCallRuntimeContext {
  parentCallId: string;
  allowedToolNames?: readonly string[];
  dispatch(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    onResult?: (response: ToolCallResponseInfo) => void,
  ): Promise<CodeModeToolResult>;
}

const context = new AsyncLocalStorage<ToolCallRuntimeContext>();

export function runWithToolCallRuntime<T>(
  runtime: ToolCallRuntimeContext,
  fn: () => T,
): T {
  return context.run(runtime, fn);
}

export function runWithoutToolCallRuntime<T>(fn: () => T): T {
  return context.exit(fn);
}

export function getToolCallRuntime(): ToolCallRuntimeContext | undefined {
  return context.getStore();
}

interface ToolCallSource {
  kind: 'code_mode';
  signal?: AbortSignal;
}

const sourceStorage = new AsyncLocalStorage<ToolCallSource>();

export function runWithToolCallSource<T>(
  source: ToolCallSource,
  callback: () => T,
): T {
  return sourceStorage.run(source, callback);
}

export function getCurrentToolCallSource(): ToolCallSource | undefined {
  return sourceStorage.getStore();
}
