/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part, PartListUnion } from '@google/genai';
import { createHash } from 'node:crypto';
import type { Config } from '../config/config.js';
import { isShellResultDisplay } from '../utils/shell-result.js';
import { classifyShellCommandSafetyInDirectory } from '../utils/shellAstParser.js';
import type { ShellToolParams } from './shell.js';
import { getToolCallRepeatKey } from './tool-call-repeat-key.js';
import { ToolNames } from './tool-names.js';
import type { ToolResult } from './tools.js';
import {
  DEFAULT_IMAGE_TOKEN_ESTIMATE,
  estimatePartChars,
  resolveSlimmingConfig,
  TOKEN_TO_CHAR_RATIO,
} from '../services/compactionInputSlimming.js';

export interface ToolOutputSize {
  chars: number;
  estimatedTokens: number;
}

export type ToolOutputBudgetSource =
  | 'per_tool'
  | 'global'
  | 'explicit'
  | 'batch'
  | 'send_guard';

export interface ShellFailure {
  commandKey: string;
  exitCode: number;
}

export interface ToolOutputProvenance {
  callId: string;
  toolName: string;
  promptId: string;
  toolType: 'native' | 'mcp';
  rawSize?: ToolOutputSize;
  budget?: number;
  budgetSource?: ToolOutputBudgetSource;
  truncated?: boolean;
  /** The scheduler needed confirmation but had no way to ask. */
  approvalRequired?: true;
  shellFailure?: ShellFailure;
  /** Executed read-only command and complete output, without renderer metadata. */
  shellReadKey?: string;
  /** Executed unknown-effect foreground command and complete exit-0 output (never writes). */
  shellUnknownKey?: string;
  /** Active execution duration (ms) of the verified read-only shell command(s), excluding approval waits. */
  shellReadDurationMs?: number;
}

const provenanceKey = Symbol('tool-output-provenance');
type MeasuredPart = Part & { [provenanceKey]?: ToolOutputProvenance };

export function measureToolOutput(
  content: PartListUnion,
  imageConfig:
    | number
    | Pick<Config, 'getChatCompression'> = DEFAULT_IMAGE_TOKEN_ESTIMATE,
): ToolOutputSize {
  const imageTokenEstimate =
    typeof imageConfig === 'number'
      ? imageConfig
      : resolveSlimmingConfig(imageConfig.getChatCompression?.())
          .imageTokenEstimate;
  const parts = (Array.isArray(content) ? content : [content]).map((part) =>
    typeof part === 'string' ? { text: part } : part,
  );
  let chars = 0;
  let estimatedChars = 0;
  for (const part of parts) {
    let partChars = 0;
    let structuredChars = 0;
    if (typeof part.text === 'string') partChars += part.text.length;
    const response = part.functionResponse?.response;
    if (response) {
      for (const value of Object.values(response)) {
        if (typeof value === 'string') {
          partChars += value.length;
          continue;
        }
        let nested = 0;
        try {
          nested = JSON.stringify(value)?.length ?? 0;
        } catch {
          // Unserializable payloads (circular, BigInt) contribute nothing here;
          // the wrapper floor still applies via estimatePartChars.
        }
        partChars += nested;
        structuredChars += nested;
      }
    }
    chars += partChars;
    // ponytail: estimatePartChars bills a structured functionResponse only its
    // wrapper floor, so bill the structured values here instead of changing the
    // estimator that compaction, retention and /context all share. The guard
    // keeps this helper total: a part the estimator cannot serialize (circular,
    // BigInt) degrades to its counted textual chars instead of failing the tool
    // or model request this measurement only observes.
    let estimated: number;
    try {
      estimated = estimatePartChars(part, imageTokenEstimate) + structuredChars;
    } catch {
      /* Telemetry is observational. */
      estimated = partChars;
    }
    estimatedChars += estimated;
  }
  return {
    chars,
    estimatedTokens: Math.ceil(estimatedChars / TOKEN_TO_CHAR_RATIO),
  };
}

export function getToolOutputProvenance(
  part: Part,
): ToolOutputProvenance | undefined {
  return (part as MeasuredPart)[provenanceKey];
}

// Hooks can change the executed command. Record its identity at settlement,
// before the model sees an error whose text may vary on every attempt.
export function recordShellFailure(
  parts: Part[],
  params: object,
  display: unknown,
): void {
  if (
    !isShellResultDisplay(display) ||
    display.outcome !== 'failed' ||
    !display.exitCode ||
    display.signal ||
    display.error !== null
  ) {
    return;
  }
  const source = parts[0] && getToolOutputProvenance(parts[0]);
  const {
    command,
    timeout,
    is_background: background,
  } = params as Partial<ShellToolParams>;
  if (!source || !command || background) return;
  source.shellFailure = {
    commandKey: getToolCallRepeatKey(ToolNames.SHELL, {
      command,
      directory: display.directory,
      timeout,
    }),
    exitCode: display.exitCode,
  };
}

export interface ShellStallKeys {
  shellReadKey?: string;
  shellUnknownKey?: string;
}

// Classify the command after hook rewrites. The model-facing text includes a
// different process group ID on each run, so fingerprint the process output.
// The classifier needs the directory the command ran in, which is also the
// field the fingerprint below uses: a local `diff.external` or `core.fsmonitor`
// makes `git diff`/`git status` run an external program.
export async function getShellStallKeys(
  params: object,
  result: Pick<ToolResult, 'returnDisplay' | 'persistedOutputFiles'>,
): Promise<ShellStallKeys> {
  const display = result.returnDisplay;
  const {
    command,
    timeout,
    is_background: background,
  } = params as Partial<ShellToolParams>;
  if (
    background ||
    typeof command !== 'string' ||
    !isShellResultDisplay(display) ||
    display.outcome !== 'completed' ||
    display.exitCode !== 0 ||
    display.signal ||
    display.error !== null ||
    display.truncated ||
    // Even an empty file list means the producer cut the body but could not save it.
    result.persistedOutputFiles !== undefined ||
    display.outputFiles.length > 0 ||
    display.output.length > 256_000
  ) {
    return {};
  }
  const safety = await classifyShellCommandSafetyInDirectory(
    command,
    display.directory,
  );
  if (safety === 'write') {
    return {};
  }
  const commandKey = getToolCallRepeatKey(ToolNames.SHELL, {
    command: command.trim(),
    directory: display.directory,
    timeout,
  });
  const outputKey = createHash('sha256').update(display.output).digest('hex');
  const key = `${commandKey}:${outputKey}`;
  return safety === 'read-only'
    ? { shellReadKey: key }
    : { shellUnknownKey: key };
}

export async function getShellReadKey(
  params: object,
  result: Pick<ToolResult, 'returnDisplay' | 'persistedOutputFiles'>,
): Promise<string | undefined> {
  return (await getShellStallKeys(params, result)).shellReadKey;
}

export function getExecShellReadKey(
  reads: ReadonlyArray<{ callId: string; key: string }>,
  output: string,
): string | undefined {
  if (reads.length === 0 || output.length > 256_000) return undefined;
  // Scripts that serialize a nested shell result object include its per-call
  // nested callId; normalize each callId to its dispatch slot so identical
  // reads with identical outputs match while changed outputs stay distinct.
  let normalizedOutput = output;
  const replacements = reads
    .map((entry, index) => ({ callId: entry.callId, token: `#${index}` }))
    .sort((a, b) => b.callId.length - a.callId.length);
  for (const { callId, token } of replacements) {
    if (callId) normalizedOutput = normalizedOutput.replaceAll(callId, token);
  }
  // Keep dispatch order, but never let a nested result change command identity.
  const nested = reads.map(({ key }) => key.split(':'));
  const readsKey = getToolCallRepeatKey(
    ToolNames.EXEC,
    nested.map(([command]) => command),
  );
  const outputKey = getToolCallRepeatKey(ToolNames.EXEC, {
    results: nested.map(([, result]) => result),
    output: normalizedOutput,
  });
  return `${readsKey}:${outputKey}`;
}

export function isToolOutputTruncated(parts: Part[]): boolean {
  return parts.some((part) => getToolOutputProvenance(part)?.truncated);
}

export function attachToolOutputProvenance(
  parts: Part[],
  provenance: ToolOutputProvenance,
): Part[] {
  return parts.map(
    (part): MeasuredPart => ({ ...part, [provenanceKey]: provenance }),
  );
}

export function updateToolOutputBudget(
  parts: Part[],
  budget: number,
  source: ToolOutputBudgetSource,
): void {
  for (const part of parts) {
    const provenance = getToolOutputProvenance(part);
    if (!provenance) continue;
    provenance.truncated = true;
    provenance.budget = budget;
    provenance.budgetSource = source;
  }
}
