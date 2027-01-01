/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ModToolCallInput,
  ModToolCheckInput,
  ModToolCheckResult,
  ModToolResult,
  ModToolsHeard,
} from './tool-events.js';
import type {
  ModRenderInput,
  ModRenderSite,
  ModRenderSurface,
} from './render-tree.js';

export const MOD_MAX_BYTES = 262_144;
export const MOD_MAX_SOURCE_BYTES = 1_048_576;
export const MOD_MAX_DEPTH = 512;
export const MOD_TIMEOUT_MS = 10_000;
export const MOD_END_TIMEOUT_MS = 1_500;

export interface ModSource {
  root: string;
  entry: string;
  source: string;
}

export type ModOption = string | number | boolean | string[];
export type ModOptions = Record<string, ModOption>;
export type ModToolDialect = 'native' | 'claude';
export type ModUnsupportedEvents = 'skip' | 'reject';
export type ModPluginConfigs = Record<
  string,
  {
    options?: ModOptions;
    toolDialect?: ModToolDialect;
    unsupportedEvents?: ModUnsupportedEvents;
  }
>;

export interface ModDependency {
  name: string;
  marketplace?: string;
  version?: string;
}

export interface ModDefinition extends ModSource {
  userConfig?: unknown;
  dependencies: ModDependency[];
}

export interface ModCommand {
  name: string;
  description: string;
  argumentHint?: string;
  aliases?: string[];
  isTerminalOnly?: true;
}

export interface ModCommandPresentation {
  isFullscreen: boolean;
  columns: number;
  /** Present in terminals when the user requests no color through NO_COLOR. */
  isColorless?: true;
}

export interface ModPlugin {
  id: string;
  name: string;
  source: ModSource;
  options: ModOptions;
  toolDialect?: ModToolDialect;
  unsupportedEvents?: ModUnsupportedEvents;
  /** All required Mods. Only direct Mod dependencies affect hook order. */
  requires?: Array<{ id: string; direct: boolean }>;
}

export interface ModLog {
  text: string;
  to: 'debug' | 'transcript';
  /** Set where the text tells of a hook that failed and was skipped. */
  hookFailed?: true;
}

export interface ModSessionUsage {
  startedAt: number;
  // Claude Code declares `tokens` optional; Qwen Code always reports it.
  context: { tokens?: number; window: number; percent?: number };
  rateLimits: Array<{ kind: string; percentUsed: number; resetsAt?: string }>;
}

/** What one Mod registers and calls, as its module says. */
export interface ModInspection {
  /** Each hook's event pattern, and the sites a `ui.render` hook may hear. */
  hooks: Array<{ pattern: string; sites: ModRenderSite[] | null }>;
  /** The `$.noun.method` calls written in its source. */
  calls: string[];
}

/** Read on the main thread when a dispatch starts; `$.session` answers from it. */
export interface ModSessionFacts {
  id: string;
  /** Changes on conversation adoption even if no Mod hook runs. */
  generation?: number;
  cwd: string;
  root: string;
  model: string;
  turns: number;
  usage: ModSessionUsage;
  /** How the session is authenticated; Qwen Code names no account. */
  identity: { kind: string; isVerified: false };
}

/** What a main-loop turn cost, in the API's spelling, and the last model. */
export interface ModTurnUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  model: string;
}

/** How hard a request asks the model to think, in Claude Code's levels. */
export const MOD_MODEL_EFFORTS = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;
export type ModModelEffort = (typeof MOD_MODEL_EFFORTS)[number];

/** A block of `prompt` or `system`, sent as written. */
export interface ModModelTextBlock {
  text: string;
  cache?: true;
}

/**
 * What a `model.complete` hook reads as `e`, in Claude Code's
 * `ModelCompleteInput`: the caller's blocks joined into `prompt` and
 * `system`, and kept beside them as given.
 */
export interface ModModelCompleteInput {
  model: string;
  prompt: string;
  /** `null` or `false`, written by a hook, sends none. */
  system?: string | null | false;
  promptBlocks?: ModModelTextBlock[];
  systemBlocks?: ModModelTextBlock[];
  maxTokens?: number;
  effort?: ModModelEffort;
  timeoutMs?: number;
}

/** What one model call cost, in the API's spelling. */
export interface ModModelUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

/** What `$.model.complete` resolves to, in Claude Code's shape. */
export type ModModelCompleteResult =
  | { isAnswered: true; text: string; usage: ModModelUsage }
  | {
      isAnswered: false;
      reason: 'api-error';
      status: number | null;
      error: string;
      usage: ModModelUsage;
    }
  | {
      isAnswered: false;
      reason: 'empty-reply' | 'aborted';
      usage: ModModelUsage;
    };

/**
 * Runs one completion for a Mod on the host. It rejects only a request the
 * host refuses to send; what the provider did is a result.
 */
export type ModModelHost = (
  input: ModModelCompleteInput,
  signal: AbortSignal,
) => Promise<ModModelCompleteResult>;

export interface ModTurnStart {
  text: string;
  turnId: string;
  /** Set when `text` kept only its head and tail to fit the Mod payload. */
  isTextTruncated?: true;
}

/** Where a submitted prompt came from, in Claude Code's `PromptOrigin`. */
export type ModPromptOrigin =
  | { kind: 'composer' }
  | { kind: 'sdk' }
  | { kind: 'plugin'; name: string; asUser?: true };

/**
 * A prompt a Mod submitted with `$.prompt.submit`, as it arrived beneath the
 * hooks: it waits for the session to be idle and then starts a turn.
 */
export interface ModQueuedPrompt {
  plugin: string;
  text: string;
  context?: string[];
  asUser?: true;
}

export interface ModPromptSubmit {
  text: string;
  wait: boolean;
  origin: ModPromptOrigin;
}

/**
 * How a submitted prompt fared: what arrived beneath the hooks, or why it
 * did not enter. `byHook` tells a hook's own drop from one that answered
 * without passing the prompt on.
 */
export type ModPromptSubmitted =
  | { text: string; context?: string[] }
  | { drop: string; byHook: boolean };

export interface ModTurnComplete {
  answer: string;
  durationMs: number;
  isAborted: boolean;
  turnId: string;
  reason: 'answer' | 'aborted' | 'error';
  usage?: ModTurnUsage;
  /** Set when `answer` kept only its head and tail to fit the Mod payload. */
  isAnswerTruncated?: true;
}

export type ModSettingsSource =
  | 'user'
  | 'project'
  | 'local'
  | 'flag'
  | 'policy';

/** One layer of a settings read: what one source holds, as it loaded. */
export interface ModSettingsLayer {
  source: ModSettingsSource;
  settings: Record<string, unknown>;
}

/** A tool call of an assistant row, with its outcome once answered. */
export interface ModToolUse {
  tool_use_id: string;
  tool: string;
  input: Record<string, unknown>;
  text?: string;
  isError?: true;
}

/** One message of the transcript, as `$.session.messages()` answers it. */
export interface ModSessionMessage {
  role: 'user' | 'assistant';
  text: string;
  toolUses: ModToolUse[];
  toolResults?: Array<{ tool_use_id: string; text: string; isError: boolean }>;
  /** On a read that names `last` or `after`. */
  uuid?: string;
}

/** Which rows a transcript read asks for: the newest `last`, or those after a row. */
export interface ModMessagesRange {
  last?: number;
  after?: string;
}

/** What a Mod may read of the host's environment, settings and transcript. */
export interface ModHostReads {
  /** A variable's value, or undefined when it is unset or kept from Mods. */
  env(name: string): string | undefined;
  /** Each source's settings, lowest precedence first, and their merge. */
  settings(): {
    layers: ModSettingsLayer[];
    merged: Record<string, unknown>;
  };
  /** The main conversation's rows, oldest first, or why they cannot be read. */
  messages(
    range: ModMessagesRange,
  ): Promise<ModSessionMessage[] | { deny: string }>;
}

export type ModHostRead =
  | { method: 'env.get'; name: string }
  | { method: 'settings.read'; source?: ModSettingsSource }
  | ({ method: 'session.messages' } & ModMessagesRange);

/** A `$.store` call the host answers for the plugin that made it. */
export type ModStoreOperation =
  | { method: 'store.get' | 'store.delete'; plugin: string; key: string }
  | { method: 'store.set'; plugin: string; key: string; value: unknown }
  | { method: 'store.keys'; plugin: string };

export type ModRequest =
  | {
      type: 'load';
      plugins: ModPlugin[];
      cwd: string;
      surface: ModRenderSurface | null;
      version: string;
      /** The render sites this host draws; `ui.render` runs only where one is offered. */
      sites?: readonly ModRenderSite[];
      /** Whether the host raises `prompt.submit`; its hooks are skipped otherwise. */
      prompts?: boolean;
      /** Whether the host raises `tool.call` and `tool.check`; their hooks are skipped otherwise. */
      tools?: boolean;
      /** Whether the host runs the prompts `$.prompt.submit` submits. */
      submits?: boolean;
      /** Whether the host runs `$.model.complete` calls. */
      models?: boolean;
      /** Whether the host keeps each plugin's `$.store`. */
      stores?: boolean;
      /** Whether the host answers `$.env.get` and `$.settings.read`. */
      reads?: boolean;
    }
  /** Loads one Mod and says what it registers; no hook runs. */
  | { type: 'inspect'; plugins: [ModPlugin] }
  | {
      type: 'command';
      command: string;
      args: string;
      presentation?: ModCommandPresentation;
    }
  | { type: 'tool'; input: ModToolCallInput; builtinTool?: string }
  | { type: 'native'; id: number }
  | { type: 'host-result'; id: number; result?: ModToolResult; error?: string }
  | {
      type: 'tool-check';
      id: number;
      operation: number;
      input: ModToolCheckInput;
      verdict: ModToolCheckResult;
    }
  | { type: 'end'; sessionId: string; reason: 'clear' | 'resume' | 'other' }
  | { type: 'turn-start'; input: ModTurnStart }
  | { type: 'prompt-submit'; input: ModPromptSubmit }
  | { type: 'turn-complete'; input: ModTurnComplete }
  | { type: 'render'; input: ModRenderInput }
  | { type: 'turn-abort-result'; id: number; error?: string }
  | { type: 'prompt-queue-result'; id: number; refused?: string }
  | {
      type: 'model-result';
      id: number;
      result?: ModModelCompleteResult;
      error?: string;
    }
  | { type: 'store-result'; id: number; value?: unknown; error?: string }
  | { type: 'read-result'; id: number; value?: unknown; error?: string };

export type ModReply =
  | {
      type: 'result';
      json: string;
      /** The load's bounded tool summary uses space outside the JSON result. */
      toolsHeard?: ModToolsHeard;
    }
  | { type: 'error'; message: string }
  | { type: 'host-call'; id: number; input: ModToolCallInput }
  | { type: 'host-cancel'; ids: number[] }
  | { type: 'activity'; revision: number; operation?: number }
  | {
      type: 'check-result';
      id: number;
      result?: ModToolCheckResult;
      error?: string;
    }
  | { type: 'turn-abort'; id: number; turnId: string }
  | { type: 'prompt-queue'; id: number; prompt: ModQueuedPrompt }
  | {
      type: 'model-complete';
      id: number;
      input: ModModelCompleteInput;
      deadline: number;
      cancellation: Int32Array;
    }
  | {
      type: 'store';
      id: number;
      operation: ModStoreOperation;
      deadline: number;
    }
  | { type: 'read'; id: number; read: ModHostRead }
  | { type: 'invalidate'; plugin: string; event: string }
  | { type: 'skipped'; pluginId: string; patterns: string[] }
  | ({ type: 'log'; plugin: string } & ModLog);

export type ModWorkerRequest = ModRequest & {
  root: number;
  phase: number;
  facts?: ModSessionFacts;
  debugLogEnabled?: boolean;
};
export type ModWorkerReply = ModReply & { root: number; phase: number };
