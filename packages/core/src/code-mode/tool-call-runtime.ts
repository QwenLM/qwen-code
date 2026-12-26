/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { CODE_MODE_MAX_OUTPUT_CHARS } from './protocol.js';
import { getToolOutputRecovery } from '../tools/tool-output-recovery.js';
import type { FunctionResponsePart, Part } from '@google/genai';
import type { CodeModeFieldData } from '../utils/tool-call-source.js';
import type { ToolResult } from '../tools/tools.js';
import type { ToolCallResponseInfo } from '../core/turn.js';

export {
  codeModeFields,
  getCurrentToolCallSource,
  runWithCodeModeFields,
  runWithToolCallSource,
  wantsCodeModeFields,
} from '../utils/tool-call-source.js';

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
  status_file?: string;
  truncated?: boolean;
  notices?: string[];
}

export interface CodeModeMatch {
  path: string;
  line: number;
  text: string;
}

export interface CodeModeDirectoryEntry {
  name: string;
  isDirectory: boolean;
}

export type CodeModeData =
  | CodeModeFieldData
  | { entries: CodeModeDirectoryEntry[]; truncated: boolean }
  | { paths: string[]; truncated: boolean }
  | { matches: CodeModeMatch[]; truncated: boolean }
  | { structuredContent: unknown; truncated?: true };

interface CodeModeResultFields extends CodeModeShellFields {
  paths?: string[];
  entries?: CodeModeDirectoryEntry[];
  matches?: CodeModeMatch[];
  structuredContent?: unknown;
}

export interface CodeModeToolResult extends CodeModeResultFields {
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
      return {
        ...(fields.exit_code !== undefined && { exit_code: fields.exit_code }),
        ...(fields.signal !== undefined && { signal: fields.signal }),
        output: '',
        truncated: true,
        notices: [settledText],
      };
    }
    const appended = settledText.slice(receipt.length).trim();
    return {
      ...fields,
      output,
      ...(appended && { notices: [...(fields.notices ?? []), appended] }),
    };
  };
}

export type ProjectCodeModeResult = (
  output: string,
) => CodeModeResultFields & { output: string };

export function getCodeModeResultProjection(
  result: ToolResult,
  emptyOutput?: string,
): ProjectCodeModeResult | undefined {
  const data = result.codeModeData;
  if (!data) return result.projectCodeModeShell;
  if ('structuredContent' in data) {
    const json = JSON.stringify(data.structuredContent);
    return (output) =>
      json !== undefined && output.includes(json)
        ? { output, ...data }
        : { output, truncated: true };
  }

  if ('fields' in data) {
    const parts = Array.isArray(result.llmContent)
      ? result.llmContent
      : [result.llmContent];
    const textParts = parts.flatMap((part) =>
      typeof part === 'string'
        ? [part]
        : typeof part.text === 'string'
          ? [part.text]
          : [],
    );
    const receipt = textParts.join('\n');
    return (output) => {
      const intact =
        receipt.trim() === ''
          ? output === receipt ||
            (emptyOutput !== undefined &&
              (output === emptyOutput || output.startsWith(emptyOutput + '\n')))
          : output.startsWith(receipt);
      if (!textParts.length || !intact) return { output, truncated: true };

      const available =
        CODE_MODE_MAX_OUTPUT_CHARS - JSON.stringify(data.fields).length;
      if (output.length <= available) return { ...data.fields, output };

      // A text page duplicates its contents for display. Shorten only that
      // copy, keeping both the raw lines and any appended host notices intact.
      if (
        typeof data.fields['rawText'] === 'string' &&
        output.startsWith(receipt) &&
        output.length > receipt.length
      ) {
        const notices = output.slice(receipt.length);
        const marker = '... [truncated]';
        let keep = available - notices.length - marker.length;
        // The page header and notices are indivisible. Round down if the
        // display boundary would leave half a UTF-16 surrogate pair.
        if (keep > 0 && (receipt.codePointAt(keep - 1) ?? 0) > 0xffff) keep--;
        if (keep >= (data.displayPrefixLength ?? 0)) {
          return {
            ...data.fields,
            output: receipt.slice(0, keep) + marker + notices,
            truncated: true,
          };
        }
      }
      return { output, truncated: true };
    };
  }

  const receipt = result.llmContent;
  return (output) => {
    if (typeof receipt === 'string' && output.startsWith(receipt)) {
      return { output, ...data };
    }
    // A replacement or shorter receipt cannot vouch for the original entries.
    if ('paths' in data) return { output, paths: [], truncated: true };
    if ('entries' in data) return { output, entries: [], truncated: true };
    return { output, matches: [], truncated: true };
  };
}

export function codeModeResultText(
  isNativeShell: boolean,
  output: string,
  parts: Part[],
  project?: ProjectCodeModeResult,
): CodeModeResultFields & { output: string } {
  if (!isNativeShell) return project?.(output) ?? { output };
  // Status-only shell operations, e.g. an intercepted sed edit, have no process output.
  const shell = project?.(output) ?? { output: '', notices: [output] };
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
