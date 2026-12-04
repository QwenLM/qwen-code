/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AnyDeclarativeTool,
  ToolInvocation,
  ToolResult,
} from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolErrorType } from './tool-error.js';
import {
  canonicalToolName,
  resolveRegisteredToolName,
  ToolDisplayNames,
  ToolNames,
} from './tool-names.js';
import {
  deferredDeclarationFingerprint,
  type ToolRegistry,
} from './tool-registry.js';
import {
  getExcludedToolUnavailableMessage,
  getLeaderOnlyToolUnavailableMessage,
  getSubagentPlanToolUnavailableMessage,
  isLeaderOnlyToolUnavailableInSubagent,
  isPlanLifecycleToolUnavailableInSubagent,
  isSubagentLikeExecutionContext,
  isToolExcludedForCurrentContext,
} from '../agents/runtime/subagent-plan-tool-policy.js';

export interface ToolCallParams {
  name: string;
  arguments: Record<string, unknown>;
}

export type DeferredToolCallResolution =
  | {
      tool: AnyDeclarativeTool;
      arguments: Record<string, unknown>;
    }
  | {
      error: Error;
      errorType: ToolErrorType;
      /** Validated target identity for per-tool parameter-error accounting. */
      targetName?: string;
    };

export interface DeferredToolCallOptions {
  /** Omission keeps AgentTool excluded in subagent contexts. */
  maxSubagentDepth?: number;
}

export const DEFERRED_TOOL_CALL_REFUSAL_PREFIX = '[tool_call bridge refused] ';
export const DEFERRED_TOOL_CALL_CANCELLATION_PREFIX =
  '[tool_call bridge cancelled] ';

function bridgeRefusal(message: string): Error {
  return new Error(`${DEFERRED_TOOL_CALL_REFUSAL_PREFIX}${message}`);
}

/**
 * The property names a visible tool declares. Recovery uses this list
 * instead of an open schema, so extra keys do not make an unrelated tool
 * match.
 */
function declaredArgumentSchema(
  tool: AnyDeclarativeTool,
): { properties: Set<string>; required: string[] } | undefined {
  const schema = tool.schema.parametersJsonSchema;
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    return undefined;
  }
  const record = schema as Record<string, unknown>;
  const properties = record['properties'];
  if (
    properties === null ||
    typeof properties !== 'object' ||
    Array.isArray(properties)
  ) {
    return undefined;
  }
  const required = Array.isArray(record['required'])
    ? record['required'].filter((key): key is string => typeof key === 'string')
    : [];
  return { properties: new Set(Object.keys(properties)), required };
}

/**
 * The object is exactly one visible tool's arguments, and that tool accepts it.
 * `build()` validates only. The invocation is discarded, and the tool does
 * not run.
 */
function acceptsDirectArguments(
  tool: AnyDeclarativeTool,
  envelope: Record<string, unknown>,
): boolean {
  const schema = declaredArgumentSchema(tool);
  if (!schema) {
    return false;
  }
  const keys = Object.keys(envelope);
  if (
    keys.length === 0 ||
    !schema.required.every((key) => Object.hasOwn(envelope, key)) ||
    !keys.every((key) => schema.properties.has(key))
  ) {
    return false;
  }
  try {
    tool.build(structuredClone(envelope));
    return true;
  } catch {
    return false;
  }
}

/** Same declaration list as `getFunctionDeclarations`. */
function omittedFromModel(registry: ToolRegistry, name: string): boolean {
  if (typeof registry.isDeclaredToModel === 'function') {
    return !registry.isDeclaredToModel(name);
  }
  return registry.isToolDeclared?.(name) === false;
}

/** The same context denials the bridge applies to a resolved target. */
function contextRefusal(
  targetName: string,
  options?: DeferredToolCallOptions,
): DeferredToolCallResolution | undefined {
  if (isPlanLifecycleToolUnavailableInSubagent(targetName)) {
    return {
      error: bridgeRefusal(getSubagentPlanToolUnavailableMessage(targetName)),
      errorType: ToolErrorType.EXECUTION_DENIED,
    };
  }
  if (isLeaderOnlyToolUnavailableInSubagent(targetName)) {
    return {
      error: bridgeRefusal(getLeaderOnlyToolUnavailableMessage(targetName)),
      errorType: ToolErrorType.EXECUTION_DENIED,
    };
  }
  if (
    isSubagentLikeExecutionContext() &&
    isToolExcludedForCurrentContext(targetName, options?.maxSubagentDepth)
  ) {
    return {
      error: bridgeRefusal(getExcludedToolUnavailableMessage(targetName)),
      errorType: ToolErrorType.EXECUTION_DENIED,
    };
  }
  return undefined;
}

type VisibleDirectClass =
  | { kind: 'skip' }
  | { kind: 'ambiguous'; names: string[] }
  | { kind: 'denied'; resolution: DeferredToolCallResolution }
  | {
      kind: 'match';
      tool: AnyDeclarativeTool;
      arguments: Record<string, unknown>;
    };

/**
 * A nameless object against the tools this session actually offers the model.
 * Code Mode hides `tool_call`, so recovery is skipped there. A `name`
 * property of any type keeps the bridge error. Denied tools are counted
 * apart from allowed tools: one allowed match wins, two allowed matches are
 * named, and a single denied match returns that denial.
 */
function classifyVisibleDirectCall(
  registry: ToolRegistry | undefined,
  envelope: unknown,
  options?: DeferredToolCallOptions,
): VisibleDirectClass {
  if (
    !registry ||
    envelope === null ||
    typeof envelope !== 'object' ||
    Array.isArray(envelope)
  ) {
    return { kind: 'skip' };
  }
  const record = envelope as Record<string, unknown>;
  if (registry.isCodeModeOnly?.() || Object.hasOwn(record, 'name')) {
    return { kind: 'skip' };
  }
  const allowed: AnyDeclarativeTool[] = [];
  const denied: DeferredToolCallResolution[] = [];
  for (const name of registry.getAllToolNames?.() ?? []) {
    if (
      name === ToolNames.TOOL_CALL ||
      name === ToolNames.TOOL_SEARCH ||
      registry.isDeferredAndHidden?.(name) === true ||
      omittedFromModel(registry, name)
    ) {
      continue;
    }
    const tool = registry.getTool(name);
    if (!tool || !acceptsDirectArguments(tool, record)) {
      continue;
    }
    const refusal = contextRefusal(tool.name, options);
    if (refusal) {
      denied.push(refusal);
    } else {
      allowed.push(tool);
    }
  }
  if (allowed.length === 1) {
    return {
      kind: 'match',
      tool: allowed[0],
      arguments: structuredClone(record),
    };
  }
  if (allowed.length > 1) {
    return {
      kind: 'ambiguous',
      names: allowed.map((tool) => tool.name).sort(),
    };
  }
  if (denied.length === 1) {
    return { kind: 'denied', resolution: denied[0] };
  }
  return { kind: 'skip' };
}

/**
 * The one declared tool whose own arguments this nameless object is.
 * Undefined when the object is not that shape. Does not run the tool.
 */
export function matchVisibleDirectTool(
  registry: ToolRegistry | undefined,
  envelope: unknown,
  options?: DeferredToolCallOptions,
):
  | { tool: AnyDeclarativeTool; arguments: Record<string, unknown> }
  | undefined {
  const classified = classifyVisibleDirectCall(registry, envelope, options);
  return classified.kind === 'match'
    ? { tool: classified.tool, arguments: classified.arguments }
    : undefined;
}

function argumentRecord(args: unknown): Record<string, unknown> | undefined {
  return args !== null && typeof args === 'object' && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : undefined;
}

/**
 * Name a resumed history call should count as. A refused bridge stays
 * `tool_call`. A nameless bridge counts as the one visible tool it matches.
 */
export function resumedCompletedToolName(
  call: { name?: string; args?: unknown },
  registry: ToolRegistry | undefined,
  refused: boolean,
): string {
  const callName = call.name ?? '';
  const bridgedName = argumentRecord(call.args)?.['name'];
  if (
    callName === ToolNames.TOOL_CALL &&
    typeof bridgedName === 'string' &&
    !refused
  ) {
    return bridgedName;
  }
  if (callName === ToolNames.TOOL_CALL && !refused) {
    return (
      matchVisibleDirectTool(registry, argumentRecord(call.args))?.tool.name ??
      callName
    );
  }
  return callName;
}

/**
 * True when this `tool_call` envelope ran `toolName`, including a nameless
 * match.
 */
export function bridgedCallTargetsTool(
  args: unknown,
  registry: ToolRegistry,
  toolName: string,
): boolean {
  const callArgs = argumentRecord(args);
  const bridgedName = callArgs?.['name'];
  const targetName =
    typeof bridgedName === 'string'
      ? canonicalToolName(bridgedName)
      : matchVisibleDirectTool(registry, callArgs)?.tool.name;
  if (typeof targetName !== 'string') {
    return false;
  }
  return (
    (resolveRegisteredToolName(targetName, registry.getAllToolNames()) ??
      targetName) === toolName
  );
}

/**
 * Classifier projection for a nameless `tool_call`. No match and several
 * allowed matches return undefined so the caller keeps the fail-closed
 * projection and does not copy the raw object.
 */
export function projectVisibleDirectToolCall(
  registry: ToolRegistry | undefined,
  envelope: unknown,
  options?: DeferredToolCallOptions,
): Record<string, unknown> | undefined {
  const match = matchVisibleDirectTool(registry, envelope, options);
  if (!match) {
    return undefined;
  }
  try {
    const projected = match.tool.toAutoClassifierInput(
      structuredClone(match.arguments) as never,
    );
    if (projected === '') {
      return { name: match.tool.name };
    }
    if (projected === undefined) {
      return {
        name: match.tool.name,
        arguments: structuredClone(match.arguments),
      };
    }
    return { name: match.tool.name, arguments: projected };
  } catch {
    return { name: match.tool.name };
  }
}

/**
 * A small model calls `tool_call` with a visible tool's own arguments and
 * no `name`. When exactly one visible tool accepts that object, run it.
 * A hidden tool is not eligible, so this does not skip schema review.
 */
function recoverVisibleDirectCall(
  registry: ToolRegistry,
  envelope: unknown,
  options?: DeferredToolCallOptions,
): DeferredToolCallResolution | undefined {
  const classified = classifyVisibleDirectCall(registry, envelope, options);
  if (classified.kind === 'skip') {
    return undefined;
  }
  if (classified.kind === 'ambiguous') {
    return {
      error: bridgeRefusal(
        `These arguments match more than one visible tool (${classified.names.join(', ')}). Call one of them directly instead of tool_call.`,
      ),
      errorType: ToolErrorType.INVALID_TOOL_PARAMS,
    };
  }
  if (classified.kind === 'denied') {
    return classified.resolution;
  }
  return { tool: classified.tool, arguments: classified.arguments };
}

/**
 * Names the target in a validation error its own `build()` raised after
 * tool_call unwrapped it. Unlabelled, "params must have required property
 * 'url'" reads as a fault in tool_call's `{name, arguments}` envelope
 * (#12889). Only relabels a rejection the target already made, so it can never
 * refuse a call the target would accept.
 */
export function describeBridgedArgumentError(
  targetName: string,
  message: string,
): string {
  return `Deferred tool "${targetName}" (called through ${ToolNames.TOOL_CALL}) rejected the arguments: ${message.replace(/\.$/, '')}. Pass arguments matching the schema returned by ${ToolNames.TOOL_SEARCH} for "${targetName}".`;
}

export async function resolveDeferredToolCall(
  registry: ToolRegistry,
  envelope: Record<string, unknown>,
  options?: DeferredToolCallOptions,
): Promise<DeferredToolCallResolution> {
  let bridge: AnyDeclarativeTool | undefined;
  try {
    bridge = await registry.ensureTool(ToolNames.TOOL_CALL);
  } catch (error) {
    return {
      error: bridgeRefusal(
        `tool_call could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
      ),
      errorType: ToolErrorType.TOOL_NOT_REGISTERED,
    };
  }
  if (!bridge) {
    return {
      error: bridgeRefusal('tool_call is not registered in this session.'),
      errorType: ToolErrorType.TOOL_NOT_REGISTERED,
    };
  }

  let invocation: ToolInvocation<ToolCallParams, ToolResult>;
  try {
    invocation = bridge.build(envelope) as ToolInvocation<
      ToolCallParams,
      ToolResult
    >;
  } catch (error) {
    const recovered = recoverVisibleDirectCall(registry, envelope, options);
    if (recovered) {
      return recovered;
    }
    return {
      error: bridgeRefusal(
        error instanceof Error ? error.message : String(error),
      ),
      errorType: ToolErrorType.INVALID_TOOL_PARAMS,
    };
  }

  let targetName = canonicalToolName(invocation.params.name);
  // Same resolution as tool_search's select: mode, so the tool invoked is
  // the tool whose schema was reviewed.
  const resolved = resolveRegisteredToolName(
    targetName,
    registry.getAllToolNames?.() ?? [],
  );
  if (Array.isArray(resolved)) {
    return {
      error: bridgeRefusal(
        `"${invocation.params.name}" matches more than one registered tool by case (${resolved.join(', ')}). Call tool_call with the exact name.`,
      ),
      errorType: ToolErrorType.INVALID_TOOL_PARAMS,
    };
  }
  if (resolved !== undefined) {
    targetName = resolved;
  }
  if (
    targetName === ToolNames.TOOL_CALL ||
    targetName === ToolNames.TOOL_SEARCH
  ) {
    return {
      error: bridgeRefusal(
        `tool_call cannot invoke bridge tool "${targetName}".`,
      ),
      errorType: ToolErrorType.INVALID_TOOL_PARAMS,
      targetName,
    };
  }

  let target: AnyDeclarativeTool | undefined;
  try {
    target = await registry.ensureTool(targetName);
  } catch (error) {
    return {
      error: bridgeRefusal(
        `Deferred tool "${invocation.params.name}" could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
      ),
      errorType: ToolErrorType.TOOL_NOT_REGISTERED,
    };
  }
  if (!target) {
    // The remedy must not advertise a bridge half that is not registered in
    // this session (a `tool_search` deny rule or `--exclude-tools tool_search`
    // leaves tool_call as the only half).
    const remedy = registry.getTool(ToolNames.TOOL_SEARCH)
      ? ' Run tool_search again to inspect the available tools.'
      : ' No deferred-tool discovery is available in this session.';
    return {
      error: bridgeRefusal(
        `Deferred tool "${invocation.params.name}" is not registered in this session.${remedy}`,
      ),
      errorType: ToolErrorType.TOOL_NOT_REGISTERED,
    };
  }
  // Policy denials precede the hidden-tool gate because excluded control
  // tools are often non-deferred and need their specific denial messages.
  const denied = contextRefusal(target.name, options);
  if (denied) {
    return denied;
  }

  if (!registry.isDeferredAndHidden(target.name)) {
    return {
      error: bridgeRefusal(
        `Tool "${target.name}" is already visible to the model or is not deferred. Call it directly instead of using tool_call.`,
      ),
      errorType: ToolErrorType.INVALID_TOOL_PARAMS,
      targetName: target.name,
    };
  }
  // Invocation must honor the same capability gate as declaration and
  // discovery. Test registries without the optional gate remain valid.
  if (registry.isToolDeclared?.(target.name) === false) {
    return {
      error: bridgeRefusal(
        `Deferred tool "${target.name}" is not declared in this session, so it cannot be invoked via tool_call.`,
      ),
      errorType: ToolErrorType.EXECUTION_DENIED,
    };
  }
  // The bridge has two halves: discovery (tool_search) and invocation
  // (tool_call). When tool_search is unregistered the hidden target cannot
  // be reviewed, and client.ts already reports such tools as unreachable for
  // the session — resolution must agree instead of invoking by name.
  if (!registry.getTool(ToolNames.TOOL_SEARCH)) {
    return {
      error: bridgeRefusal(
        `Deferred tool "${target.name}" is unreachable in this session: tool_search is not registered, so the ToolSearch + ToolCall bridge is incomplete and deferred tools cannot be invoked via tool_call.`,
      ),
      errorType: ToolErrorType.EXECUTION_DENIED,
    };
  }

  // The arguments must be written against a schema the model currently has.
  // A review is recorded when tool_search returns the schema and rebuilt
  // from surviving results after history replacement, so a tool
  // never reviewed here, or whose review left context with a compaction,
  // clear or rewind, is refused rather than run by name (#12569). A registry
  // that does not define the lookup at all is deliberately not gated: both
  // production callers (coreToolScheduler, the ACP Session) pass a
  // ToolRegistry, which always defines it, so only partial test registries
  // reach that branch.
  const reviewed = registry.getReviewedDeclaration?.(target.name);
  if (
    typeof registry.getReviewedDeclaration === 'function' &&
    reviewed === undefined
  ) {
    return {
      error: bridgeRefusal(
        `Deferred tool "${target.name}" has no verified schema review in the current context. Run tool_search with select:${target.name} and call it with the returned schema.`,
      ),
      errorType: ToolErrorType.INVALID_TOOL_PARAMS,
      targetName: target.name,
    };
  }
  // A hidden tool whose declaration or MCP server changed since tool_search
  // returned it would run arguments written against a schema the model no
  // longer has, possibly on a replacement server.
  if (
    reviewed !== undefined &&
    reviewed !== deferredDeclarationFingerprint(target)
  ) {
    return {
      error: bridgeRefusal(
        `Deferred tool "${target.name}" changed since tool_search last returned it. Run tool_search with select:${target.name} and call it with the current schema.`,
      ),
      errorType: ToolErrorType.INVALID_TOOL_PARAMS,
      targetName: target.name,
    };
  }

  return {
    tool: target,
    arguments: structuredClone(invocation.params.arguments),
  };
}

class ToolCallInvocation extends BaseToolInvocation<
  ToolCallParams,
  ToolResult
> {
  getDescription(): string {
    return this.params.name;
  }

  execute(_signal: AbortSignal): Promise<ToolResult> {
    const message =
      'tool_call must be dispatched through the tool scheduler so the underlying tool keeps its permissions, hooks, and approvals.';
    return Promise.resolve({
      llmContent: `Error: ${message}`,
      returnDisplay: message,
      error: { message, type: ToolErrorType.EXECUTION_FAILED },
    });
  }
}

export class ToolCallTool extends BaseDeclarativeTool<
  ToolCallParams,
  ToolResult
> {
  static readonly Name = ToolNames.TOOL_CALL;

  constructor(private readonly registry?: ToolRegistry) {
    super(
      ToolCallTool.Name,
      ToolDisplayNames.TOOL_CALL,
      'Invokes a deferred tool after its schema has been reviewed with tool_search. Pass the exact deferred tool name and arguments matching the reviewed schema. Permissions, hooks, and approvals apply to the underlying tool.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Exact deferred tool name returned by tool_search.',
            minLength: 1,
          },
          arguments: {
            type: 'object',
            description:
              'Arguments matching the deferred tool schema returned by tool_search.',
          },
        },
        required: ['name', 'arguments'],
        additionalProperties: false,
      },
      true,
      false,
      false,
      true,
      'deferred bridge invoke execute',
    );
  }

  override toAutoClassifierInput(
    params: ToolCallParams,
  ): Record<string, unknown> {
    // A nameless object may be one visible tool's own arguments. Project
    // that tool. Anything else stays name-only so the raw object cannot leak.
    if (
      params === null ||
      typeof params !== 'object' ||
      Array.isArray(params) ||
      !Object.hasOwn(params, 'name')
    ) {
      return (
        projectVisibleDirectToolCall(this.registry, params) ?? { name: '' }
      );
    }
    // History parts are unvalidated: a malformed bridged entry may carry a
    // non-string name. Dereferencing it would throw, and the caller's catch
    // falls back to the raw envelope — leaking unredacted arguments into the
    // classifier prompt. Coerce first and fail closed on the name alone.
    const rawName = typeof params.name === 'string' ? params.name : '';
    const targetName = canonicalToolName(rawName);
    if (rawName === '') {
      return { name: targetName };
    }
    let target = this.registry?.getTool(targetName);

    // Keep classifier projection aligned with deferred-call resolution. A
    // name that matches several tools by case is refused there, so it
    // resolves to no target here and projects name-only.
    if (!target && this.registry) {
      const resolved = resolveRegisteredToolName(
        targetName,
        this.registry.getAllToolNames?.() ?? [],
      );
      if (typeof resolved === 'string') {
        target = this.registry.getTool(resolved);
      }
    }

    // Never expose the raw bridge envelope when the target is unavailable:
    // it may contain secrets that only the target's projection knows how to
    // redact. The target identity still preserves the prior-action chain.
    if (!target) {
      return { name: targetName };
    }

    // A nested tool_call envelope resolves back to this wrapper (the
    // case-insensitive lookup above admits case variants too), and
    // unwrapping it would recurse without a depth bound.
    // resolveDeferredToolCall refuses to execute that nesting and the
    // sibling fallback in classifier-transcript.ts stops at one bridge
    // layer, so the projection must agree: name-only, under the resolved
    // registered name.
    if (target.name === ToolNames.TOOL_CALL) {
      return { name: target.name };
    }

    try {
      const projected = target.toAutoClassifierInput(
        structuredClone(params.arguments) as never,
      );
      if (projected === '') {
        return { name: target.name };
      }
      if (projected === undefined) {
        return {
          name: target.name,
          arguments: structuredClone(params.arguments),
        };
      }
      return { name: target.name, arguments: projected };
    } catch {
      // Projection errors must fail closed rather than leaking unprojected
      // arguments into the AUTO classifier transcript.
      return { name: target.name };
    }
  }

  protected createInvocation(
    params: ToolCallParams,
  ): ToolInvocation<ToolCallParams, ToolResult> {
    return new ToolCallInvocation(params);
  }
}
