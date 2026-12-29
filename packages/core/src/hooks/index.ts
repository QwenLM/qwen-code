/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Export types
export * from './types.js';

// Export core components
export { HookSystem } from './hookSystem.js';
export { HookRegistry } from './hookRegistry.js';
export { HookRunner } from './hookRunner.js';
export { HookAggregator } from './hookAggregator.js';
export { HookPlanner, hookEventSupportsMatcher } from './hookPlanner.js';
export { HookEventHandler } from './hookEventHandler.js';
export { createInstructionsLoadedCallback } from './instructionsLoadedCallback.js';
export { buildHooksListing, describeHookConfig } from './hooks-listing.js';
export type {
  HooksListing,
  HooksListingConfig,
  HooksListingDisabledReason,
  HooksListingOrigin,
  HooksListingRow,
} from './hooks-listing.js';
export {
  collectDisabledHookEntries,
  computeHookKey,
  isHookDisabledByList,
  matchesHookIdentifier,
} from './hook-key.js';
export { inspectHookHealth } from './hook-health.js';
export type { HookHealthStatus } from './hook-health.js';
export {
  HookCircuitBreaker,
  DEFAULT_HOOK_FAILURE_THRESHOLD,
  getCircuitBreakerKey,
} from './hook-circuit-breaker.js';
export type { HookMuteReason, HookMuteState } from './hook-circuit-breaker.js';

// Export new hook runners
export { HttpHookRunner } from './httpHookRunner.js';
export { FunctionHookRunner } from './functionHookRunner.js';

// Export session and async hook management
export { SessionHooksManager } from './sessionHooksManager.js';
export type { SessionHookEntry } from './sessionHooksManager.js';
export { AsyncHookRegistry, generateHookId } from './asyncHookRegistry.js';
export {
  registerSkillHooks,
  unregisterSkillHooks,
} from './registerSkillHooks.js';

// Export utilities
export {
  interpolateEnvVars,
  interpolateHeaders,
  interpolateUrl,
  hasEnvVarReferences,
  extractEnvVarNames,
} from './envInterpolator.js';
export { UrlValidator, createUrlValidator } from './urlValidator.js';
export { HOOK_EVENT_DISPLAY, hookEventDisplay } from './hook-event-display.js';
export type { HookEventDisplayMeta } from './hook-event-display.js';
export {
  DEFAULT_COMMAND_HOOK_TIMEOUT_SECONDS,
  DEFAULT_HTTP_HOOK_TIMEOUT_SECONDS,
  DEFAULT_PROMPT_HOOK_TIMEOUT_SECONDS,
  DEFAULT_FUNCTION_HOOK_TIMEOUT_MS,
  describeHookTimeout,
  isLegacyMillisecondHookTimeout,
  resolveCommandHookTimeoutMs,
} from './hook-timeout.js';
export type {
  HookTimeoutDescription,
  HookTimeoutSource,
} from './hook-timeout.js';

// Export interfaces and enums
export type { HookRegistryEntry } from './hookRegistry.js';
export { HooksConfigSource as ConfigSource } from './types.js';
export type { AggregatedHookResult } from './hookAggregator.js';
export type { HookEventContext } from './hookPlanner.js';
