/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 上下文注入机制
 *
 * - prependUserContext()   : 将项目指令、记忆和 SDK 上下文注入为第一条用户消息
 *
 * 参考：system-prompts/system-prompt-assembly.md §9
 */

import type { Message } from '../protocol/transcript/message.js';
import { createUserMessage } from '../protocol/transcript/conversions.js';
import type { Config } from '../config/config.js';
import {
  getProjectInstructionBytes,
  getProjectRuleRoots,
  markProjectInstructionBytes,
  markProjectRuleRoots,
} from '../utils/projectInstructionBudget.js';
import type { ContextMemoryEntry } from '../context-usage/types.js';

function nativeContextKey(entry: ContextMemoryEntry): string {
  return entry.fileType === 'auto_memory' ? 'autoMemory' : 'agentsMd';
}

export function createStartupMemoryContext(
  config: Config,
): Readonly<Record<string, string>> | undefined {
  const manager = config.getMemoryContextManager?.();
  const loadedNativeMemoryContext = manager?.getUserContext();
  const nativeMemoryContext = config.shouldSuppressNativeAutoMemoryForSdk?.()
    ? Object.fromEntries(
        Object.entries(loadedNativeMemoryContext ?? {}).filter(
          ([key]) => key !== 'autoMemory',
        ),
      )
    : loadedNativeMemoryContext;
  const sdkMemoryContext = config.getSdkMemoryContext?.();
  if (!nativeMemoryContext && !sdkMemoryContext) return undefined;
  const context = Object.fromEntries([
    ...Object.entries(nativeMemoryContext ?? {}),
    ...Object.entries(sdkMemoryContext ?? {}),
  ]);
  const nativeInstructionsIncluded =
    nativeMemoryContext?.['agentsMd'] &&
    (!sdkMemoryContext || !Object.hasOwn(sdkMemoryContext, 'agentsMd'));
  const bytes = nativeInstructionsIncluded
    ? manager?.getProjectInstructionBytes?.()
    : undefined;
  markProjectRuleRoots(context, getProjectRuleRoots(loadedNativeMemoryContext));
  return Object.freeze(markProjectInstructionBytes(context, bytes));
}

/**
 * Per-file memory entries matching the context createStartupMemoryContext builds.
 *
 * Read live from the same manager/Config state, so entries and prefix are the
 * same version by construction (MCM's refresh read-view pairs them). Wrappers
 * and separators are not peeled here; calibration attributes their tokens to
 * messages, exactly like the skill/agent listing wrappers.
 */
export function getStartupMemoryEntries(
  config: Config,
): readonly ContextMemoryEntry[] {
  const suppress = config.shouldSuppressNativeAutoMemoryForSdk?.();
  const sdkContext = config.getSdkMemoryContext?.();
  const native = (config.getMemoryContextManager?.()?.getContextUsageMemoryEntries?.() ?? [])
    .filter((entry) => !suppress || entry.fileType !== 'auto_memory')
    // An SDK key overrides the native one, so its native entries no longer inject.
    .filter((entry) => !Object.hasOwn(sdkContext ?? {}, nativeContextKey(entry)));
  const sdk = config.getSdkMemoryContextUsageEntries?.() ?? [];
  return [...native, ...sdk];
}

// ---------------------------------------------------------------------------
// User context（注入为第一条用户消息）
// ---------------------------------------------------------------------------

/**
 * Project instructions and background context have separate reminder blocks,
 * even when they share the same user turn after API normalization.
 */
export function prependUserContext(
  messages: readonly Message[],
  context: Readonly<Record<string, string>>,
): Message[] {
  const { agentsMd, ...background } = context;
  const prefix: Message[] = [];
  const instructions = agentsMd?.trim();
  if (instructions) {
    prefix.push(
      markProjectInstructionBytes(
        createUserMessage(
          `<system-reminder>\nCodebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.\n\n${instructions}\n</system-reminder>`,
          { isMeta: true },
        ),
        getProjectInstructionBytes(context),
      ),
    );
  }
  const backgroundText = renderUserContextText(background);
  if (backgroundText) {
    prefix.push(createUserMessage(backgroundText, { isMeta: true }));
  }
  if (prefix[0]) {
    markProjectRuleRoots(prefix[0], getProjectRuleRoots(context));
  }
  return [...prefix, ...messages];
}

/**
 * Materialize the exact ephemeral runtime prefix used for startup memory.
 *
 * Keep this prefix as messages, rather than rebuilding it from Config inside
 * forked consumers, so the parent request and every cache-sharing fork project
 * the same bytes through normalizeMessagesForAPI().
 */
export function buildStartupMemoryPrefix(
  context: Readonly<Record<string, string>> | undefined,
): Message[] {
  return context ? prependUserContext([], context) : [];
}

/**
 * Wrap background information such as auto-memory or SDK context.
 */
export function renderUserContextText(
  context: Readonly<Record<string, string>>,
): string {
  const entries = Object.entries(context);
  if (entries.length === 0) return '';
  const body = entries.map(([key, value]) => `# ${key}\n${value}`).join('\n');
  return (
    `<system-reminder>\n` +
    `As you answer the user's questions, you can use the following context:\n` +
    `${body}\n\n` +
    `IMPORTANT: this context may or may not be relevant to your tasks. ` +
    `You should not respond to this context unless it is highly relevant to your task.\n` +
    `</system-reminder>\n`
  );
}
