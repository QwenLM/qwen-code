/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { executionLaunch } from '../utils/execution-launcher.js';
import { isMcpEventsActive } from '../mcp/events/register-event-tools.js';
import type { Content, FunctionDeclaration } from '@google/genai';
import type {
  AnyDeclarativeTool,
  ToolResult,
  ToolResultDisplay,
  ToolInvocation,
} from './tools.js';
import { Kind, BaseDeclarativeTool, BaseToolInvocation } from './tools.js';
import type { Config } from '../config/config.js';
import { canDeclareAsyncQuestions } from '../config/interaction-tools.js';
import {
  isMcpServerExcluded,
  matchesAnyServerPattern,
} from '../config/mcp-server-config.js';
import { isMediaPolicyToolHiddenFromModel } from '../omni/policy/model-access.js';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { SendSdkMcpMessage } from './mcp-client.js';
import { McpClientManager } from './mcp-client-manager.js';
import { DiscoveredMCPTool } from './mcp-tool.js';
import { parse } from 'shell-quote';
import { ToolErrorType } from './tool-error.js';
import { AGENT_HOST_TOOL_NAMES, ToolNames } from './tool-names.js';
import { findTurnedOffTools, type TurnedOffTools } from './turned-off-tools.js';
import {
  MANAGED_RUNTIME_TOOL_NAMES,
  type ExecutionEnvironment,
} from '../services/execution-environment.js';
import { safeJsonStringify } from '../utils/safeJsonStringify.js';
import type { EventEmitter } from 'node:events';
import { createDebugLogger } from '../utils/debugLogger.js';
import { sanitizeChildEnv } from '../utils/sanitize-child-env.js';
import { normalizePathEnvForWindows } from '../utils/windowsPath.js';
import type { ReadResourceResult } from '@modelcontextprotocol/sdk/types.js';
import { normalizeMcpToolName } from '../utils/tool-name-utils.js';
import { CHARS_PER_TOKEN } from '../services/tokenEstimation.js';
import { getCurrentAgentChat } from '../agents/runtime/agent-context.js';
import type { LlmChat } from '../core/llm-chat.js';
import {
  buildExecDeclaration,
  getToolExposure,
  planCodeModeBindings,
  ToolMode,
  type CodeModeBindingPlan,
} from './code-mode.js';

type ToolParams = Record<string, unknown>;

/** Factory function for lazy tool instantiation via dynamic import. */
export type ToolFactory = () => Promise<AnyDeclarativeTool>;

export interface DeferredToolSummary {
  name: string;
  description: string;
  alwaysListsWhenToUse?: boolean;
  serverName?: string;
}

const debugLogger = createDebugLogger('TOOL_REGISTRY');

/**
 * What a deferred tool looked like when tool_search returned it: the parameter
 * contract its arguments were written against plus, for an MCP tool, the server
 * it belongs to. `tool_call` recomputes it and refuses a bridged call whose
 * live value differs (#11321); a direct call never reaches that comparison.
 *
 * The free-text `description` is deliberately excluded. Shipped deferred tools
 * rebuild it from mutable state on every `schema` access — `WebSearchTool`
 * interpolates the current month/year and `ReadFileTool` the effective input
 * modalities — intentionally, so a long-lived `qwen serve`/ACP process is not
 * stale across a month boundary or a mid-session `/model` switch. Hashing that
 * prose made an unchanged tool's fingerprint drift and refuse a legitimate call
 * whose parameters still matched the reviewed schema.
 */
export function deferredDeclarationFingerprint(
  tool: AnyDeclarativeTool,
): string {
  const server = tool instanceof DiscoveredMCPTool ? tool.serverName : '';
  const schema = tool.schema;
  return `${server}\u0000${schema.name ?? tool.name}\u0000${JSON.stringify(
    schema.parametersJsonSchema,
  )}`;
}

class DiscoveredToolInvocation extends BaseToolInvocation<
  ToolParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    private readonly toolName: string,
    params: ToolParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return safeJsonStringify(this.params);
  }

  async execute(
    _signal: AbortSignal,
    _updateOutput?: (output: ToolResultDisplay) => void,
  ): Promise<ToolResult> {
    const callCommand = this.config.getToolCallCommand()!;
    // The user-configured tool-call command is a child process launched on the
    // agent's behalf, so it must not inherit Qwen-internal daemon secrets.
    // Passing `env` explicitly loses the native inheritance that resolved
    // Windows' case-insensitive PATH keys, so normalize as the shell and MCP
    // spawn sites do (a no-op off win32).
    const launch = executionLaunch(callCommand, [this.toolName]);
    const child = spawn(launch.command, launch.args, {
      env: normalizePathEnvForWindows(sanitizeChildEnv(process.env)),
    });
    child.stdin.write(JSON.stringify(this.params));
    child.stdin.end();

    let stdout = '';
    let stderr = '';
    let error: Error | null = null;
    let code: number | null = null;
    let signal: NodeJS.Signals | null = null;

    await new Promise<void>((resolve) => {
      const onStdout = (data: Buffer) => {
        stdout += data?.toString();
      };

      const onStderr = (data: Buffer) => {
        stderr += data?.toString();
      };

      const onError = (err: Error) => {
        error = err;
      };

      const onClose = (
        _code: number | null,
        _signal: NodeJS.Signals | null,
      ) => {
        code = _code;
        signal = _signal;
        cleanup();
        resolve();
      };

      const cleanup = () => {
        child.stdout.removeListener('data', onStdout);
        child.stderr.removeListener('data', onStderr);
        child.removeListener('error', onError);
        child.removeListener('close', onClose);
        if (child.connected) {
          child.disconnect();
        }
      };

      child.stdout.on('data', onStdout);
      child.stderr.on('data', onStderr);
      child.on('error', onError);
      child.on('close', onClose);
    });

    // if there is any error, non-zero exit code, signal, or stderr, return error details instead of stdout
    if (error || code !== 0 || signal || stderr) {
      const llmContent = [
        `Stdout: ${stdout || '(empty)'}`,
        `Stderr: ${stderr || '(empty)'}`,
        `Error: ${error ?? '(none)'}`,
        `Exit Code: ${code ?? '(none)'}`,
        `Signal: ${signal ?? '(none)'}`,
      ].join('\n');
      return {
        llmContent,
        returnDisplay: llmContent,
        error: {
          message: llmContent,
          type: ToolErrorType.DISCOVERED_TOOL_EXECUTION_ERROR,
        },
      };
    }

    return {
      llmContent: stdout,
      returnDisplay: stdout,
    };
  }
}

export class DiscoveredTool extends BaseDeclarativeTool<
  ToolParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    name: string,
    override readonly description: string,
    override readonly parameterSchema: Record<string, unknown>,
  ) {
    const discoveryCmd = config.getToolDiscoveryCommand()!;
    const callCommand = config.getToolCallCommand()!;
    description += `

This tool was discovered from the project by executing the command \`${discoveryCmd}\` on project root.
When called, this tool will execute the command \`${callCommand} ${name}\` on project root.
Tool discovery and call commands can be configured in project or user settings.

When called, the tool call command is executed as a subprocess.
On success, tool output is returned as a json string.
Otherwise, the following information is returned:

Stdout: Output on stdout stream. Can be \`(empty)\` or partial.
Stderr: Output on stderr stream. Can be \`(empty)\` or partial.
Error: Error or \`(none)\` if no error was reported for the subprocess.
Exit Code: Exit code or \`(none)\` if terminated by signal.
Signal: Signal number or \`(none)\` if no signal was received.
`;
    super(
      name,
      name,
      description,
      Kind.Other,
      parameterSchema,
      false, // isOutputMarkdown
      false, // canUpdateOutput
    );
  }

  protected createInvocation(
    params: ToolParams,
  ): ToolInvocation<ToolParams, ToolResult> {
    return new DiscoveredToolInvocation(this.config, this.name, params);
  }
}

export class ToolRegistry {
  // The tools keyed by tool name as seen by the LLM.
  private tools: Map<string, AnyDeclarativeTool> = new Map();
  private mcpAppTools = new Map<string, DiscoveredMCPTool>();
  // Lazy tool factories keyed by tool name — resolved on first use.
  private factories: Map<string, ToolFactory> = new Map();
  // In-flight factory promises — ensures concurrent ensureTool() calls for the
  // same name share one promise instead of running the factory multiple times.
  private inflight: Map<string, Promise<AnyDeclarativeTool | undefined>> =
    new Map();
  // Deferred tools promoted into the declaration list by session setup,
  // compatibility replay, or an explicit runtime flow.
  private revealedDeferred: Set<string> = new Set();
  // Fingerprint of each tool as tool_search last returned it into the current
  // history. tool_call refuses a hidden tool with no entry, so an entry is the
  // claim "the model has this schema in context": history replacement rebuilds
  // it from surviving tool_search results (#12569). It survives tool
  // removal: a disconnect does not take the schema out of history, and a
  // reconnect is compared by fingerprint, so an identical republish still
  // matches while a changed one asks for a fresh review.
  private reviewedDeferredDeclarations: Map<string, string> = new Map();
  private reviewedDeclarationsByChat = new WeakMap<
    LlmChat,
    Map<string, string>
  >();
  private codeModeCollisionWarnings = new Set<string>();
  // Built-in tools demoted to deferred by an active `settings.tools.eager`
  // allowlist (#9827, #10075). They are fully registered — listed
  // in `/tools`, discoverable via ToolSearch, callable through ToolCall and
  // the normal approval flow — but their schemas are kept out of the eager
  // model request exactly like `shouldDefer=true` tools. Unlike ordinary
  // deferred tools they are never auto-revealed by the budget preload:
  // re-adding their schemas at startup would defeat the allowlist's
  // schema-shrink purpose (#9827).
  private permissionDeferred: Set<string> = new Set();
  private config: Config;
  private mcpClientManager: McpClientManager;
  /**
   * Agent-scoped registries (in-process teammates) set this so their MCP
   * clients stay out of the process-global, name-keyed status registry: a
   * teammate shadowing a session server of the same name would otherwise
   * republish the leader's entry and mark it DISCONNECTED on teardown. A
   * field, not a method, so a stub registry reads it falsy instead of
   * throwing.
   */
  mcpStatusIsolated = false;
  /**
   * Whether this registry's MCP clients carry the Events extension. Never on
   * an agent-scoped registry: only the main agent subscribes.
   */
  readonly mcpEvents: boolean;

  constructor(
    config: Config,
    eventEmitter?: EventEmitter,
    sendSdkMcpMessage?: SendSdkMcpMessage,
    options?: { forSubAgent?: boolean },
  ) {
    this.config = config;
    this.mcpEvents = !options?.forSubAgent && isMcpEventsActive(config);
    // options-bag
    // ctor; previously 7 positional args with `undefined, undefined`
    // sentinels for `healthConfig` / `budgetConfig`. `pool` is
    // forwarded from Config (set by daemon-mode QwenAgent in
    // `newSessionConfig`); when undefined the manager keeps its previous
    // per-session spawn behavior, when defined non-SDK MCP discovery
    // goes through `pool.acquire` so N sessions in the same workspace
    // share one transport per unique server config.
    this.mcpClientManager = new McpClientManager(this.config, this, {
      eventEmitter,
      sendSdkMcpMessage,
      pool: this.config.getMcpTransportPool(),
    });
  }

  // Stable declaration order keeps the serialized tools block independent of
  // async registration history (MCP discovery, reconnects, deferred reveals).
  private static compareToolsByDeclarationName(
    a: AnyDeclarativeTool,
    b: AnyDeclarativeTool,
  ): number {
    const aName = a.schema.name ?? a.name;
    const bName = b.schema.name ?? b.name;
    const byName = aName.localeCompare(bName);
    if (byName !== 0) return byName;
    return a.displayName.localeCompare(b.displayName);
  }

  private static compareCodeModeTools(
    a: AnyDeclarativeTool,
    b: AnyDeclarativeTool,
  ): number {
    const aName = a.schema.name ?? a.name;
    const bName = b.schema.name ?? b.name;
    if (aName !== bName) return aName < bName ? -1 : 1;
    return a.displayName < b.displayName
      ? -1
      : a.displayName > b.displayName
        ? 1
        : 0;
  }

  /**
   * Returns true when Config disables `name` or the Host profile withholds it,
   * in which case tool registration will skip it. This is
   * the chokepoint for the daemon mutation route at `POST /workspace/
   * tools/:name/enable {enabled:false}`; both
   * built-ins and MCP-discovered tools flow through `registerTool`, so
   * gating here covers every registration path.
   */
  private isToolDisabled(
    name: string,
    aliases: readonly string[] = [],
  ): boolean {
    if (
      this.config.getSessionSourceType?.() === 'agent-host' &&
      !AGENT_HOST_TOOL_NAMES.includes(name)
    ) {
      return true;
    }
    const disabledTools = this.config.getDisabledTools();
    const hasExactMatch =
      disabledTools.has(name) ||
      aliases.some((alias) => disabledTools.has(alias));
    if (hasExactMatch || !name.startsWith('mcp__')) {
      return hasExactMatch;
    }

    for (const disabledName of disabledTools) {
      if (normalizeMcpToolName(disabledName) === name) {
        return true;
      }
    }
    return false;
  }

  /**
   * The permission aliases a registered tool advertises (the exact raw
   * identity followed by the MCP legacy spelling, as
   * `DiscoveredMCPTool.permissionAliases` publishes), or `undefined` for
   * tools that advertise none. Permission matchers thread these so a rule
   * written in a legacy spelling still reaches the tool it names (#10199).
   */
  getPermissionAliases(name: string): readonly string[] | undefined {
    const tool = this.tools.get(name);
    if (!(tool instanceof DiscoveredMCPTool)) return undefined;
    const aliases = tool.permissionAliases;
    return aliases.length ? aliases : undefined;
  }

  /**
   * A Managed session never runs a tool's side effect in the host process,
   * so its registry takes no tool from any path, including tools registered
   * after the session starts (image generation, workflows, advisor).
   */
  private refusesHostTools(): boolean {
    return this.config.getSessionExecutionEngine?.() === 'managed';
  }

  private refusesHostTool(name: string): boolean {
    if (!this.refusesHostTools()) return false;
    debugLogger.info(
      `Tool "${name}" skipped: a Managed session has no host tools.`,
    );
    return true;
  }

  /**
   * The producer-carried identity of an MCP tool (`serverName` /
   * `serverToolName`), or `undefined` for non-MCP tools. Permission matchers
   * prefer this over re-deriving the boundary from a flattened
   * `mcp__<server>__<tool>` rendering, which cannot tell `foo` from `foo_`.
   */
  getMcpToolIdentity(
    name: string,
  ): { serverName: string; serverToolName: string } | undefined {
    const tool = this.tools.get(name);
    if (tool instanceof DiscoveredMCPTool) {
      return {
        serverName: tool.serverName,
        serverToolName: tool.serverToolName,
      };
    }
    return undefined;
  }

  getMcpToolIdentities(): Array<{
    serverName: string;
    serverToolName: string;
  }> {
    const tools = new Map(this.mcpAppTools);
    for (const tool of this.tools.values()) {
      if (tool instanceof DiscoveredMCPTool) {
        tools.set(JSON.stringify([tool.serverName, tool.serverToolName]), tool);
      }
    }
    return Array.from(tools.values(), ({ serverName, serverToolName }) => ({
      serverName,
      serverToolName,
    }));
  }

  private mcpToolsVersion = 0;

  /**
   * Counts changes to the model-visible MCP tools in this registry, whatever
   * path made them (discovery, a pool replay, a runtime add, a disconnect).
   * App-only MCP tools don't count. A caller that remembers the value can tell
   * whether the tools changed since it last looked without being told by
   * whoever changed them.
   */
  getMcpToolsVersion(): number {
    return this.mcpToolsVersion;
  }

  /**
   * Registers a tool definition.
   * @param tool - The tool object containing schema and execution logic.
   */
  registerTool(tool: AnyDeclarativeTool): void {
    if (this.refusesHostTool(tool.name)) return;
    if (
      this.isToolDisabled(
        tool.name,
        tool instanceof DiscoveredMCPTool ? tool.disabledToolAliases : [],
      )
    ) {
      debugLogger.info(
        `Tool "${tool.name}" skipped: disabled for this session.`,
      );
      return;
    }
    // A name collision can happen against either the eager `tools` map
    // (already-instantiated tools) or the lazy `factories` map (registered
    // but not yet constructed — `structured_output` lives here when
    // `--json-schema` is set, but the same is true for every other lazy
    // built-in). Without considering factories, an MCP server registering
    // a tool with a name that shadows a built-in factory would silently
    // win: `tools.has(name)` returns false, no rename happens, then the
    // first `ensureTool(name)` resolves from `tools` and the factory is
    // discarded. For MCP tools we resolve this by appending the server-
    // qualified suffix; for other internal callers we keep the existing
    // overwrite-with-warning behaviour for parity with the eager-only
    // path.
    const collidesWithEager = this.tools.has(tool.name);
    const collidesWithFactory = this.factories.has(tool.name);
    if (collidesWithEager || collidesWithFactory) {
      if (tool instanceof DiscoveredMCPTool) {
        tool = tool.asFullyQualifiedTool();
      } else {
        debugLogger.warn(
          `Tool with name "${tool.name}" is already registered. Overwriting.`,
        );
      }
    }
    // Re-check the disabled set against
    // the FINAL registration name. Without this, an MCP tool that
    // collides with a lazy factory and gets renamed via
    // `asFullyQualifiedTool()` (e.g. `structured_output` →
    // `mcp__server__structured_output`) would slip past the up-front
    // `isToolDisabled(tool.name)` gate above when the operator
    // disabled the renamed-and-exposed name. Re-evaluating after the
    // rename closes that hole.
    if (
      this.isToolDisabled(
        tool.name,
        tool instanceof DiscoveredMCPTool ? tool.disabledToolAliases : [],
      )
    ) {
      debugLogger.info(
        `Tool "${tool.name}" skipped (post-rename): present in disabledTools set.`,
      );
      return;
    }
    // Pool discovery uses a bootstrap Config. Admission, trust and the repair of
    // a lost connection belong to this owner.
    if (
      tool instanceof DiscoveredMCPTool &&
      this.config.getMcpTransportPool?.()
    ) {
      tool = tool.withSessionConfig(tool.trust, tool.alwaysLoad, this.config);
    }
    if (tool instanceof DiscoveredMCPTool) {
      if (tool.isAppVisible) {
        this.mcpAppTools.set(
          JSON.stringify([tool.serverName, tool.serverToolName]),
          tool,
        );
      }
      if (!tool.isModelVisible) return;
    }
    if (
      tool instanceof DiscoveredMCPTool ||
      this.tools.get(tool.name) instanceof DiscoveredMCPTool
    ) {
      this.mcpToolsVersion++;
    }
    this.tools.set(tool.name, tool);
  }

  /**
   * Registers a lazy tool factory. The tool module is not imported and the tool
   * is not instantiated until {@link ensureTool} or {@link warmAll} is called.
   */
  registerFactory(name: string, factory: ToolFactory): void {
    if (this.refusesHostTool(name)) return;
    if (this.isToolDisabled(name)) {
      debugLogger.info(
        `Tool factory "${name}" skipped: disabled for this session.`,
      );
      return;
    }
    this.factories.set(name, factory);
  }

  /**
   * Registers one of the tools a Managed session runs in its Runtime worker.
   * Only these pass the Managed refusal, and only as the tool built for the
   * session's own environment: any other name, environment, or tool under the
   * name, is refused.
   */
  registerRuntimeBackedFactory(
    name: string,
    factory: ToolFactory,
    environment: ExecutionEnvironment,
    deferred: boolean,
  ): void {
    if (
      !this.refusesHostTools() ||
      !MANAGED_RUNTIME_TOOL_NAMES.has(name) ||
      environment !== this.config.getManagedRuntimeEnvironment?.()
    ) {
      debugLogger.info(`Tool "${name}" skipped: it is not Runtime-backed.`);
      return;
    }
    if (this.isToolDisabled(name)) {
      debugLogger.info(
        `Tool factory "${name}" skipped: present in disabledTools set.`,
      );
      return;
    }
    this.factories.set(name, async () => {
      const tool = await factory();
      if (
        tool.name !== name ||
        (tool as { environment?: unknown }).environment !== environment
      ) {
        throw new Error(`Tool "${name}" is not Runtime-backed.`);
      }
      return tool;
    });
    if (deferred) this.permissionDeferred.add(name);
  }

  unregisterTool(name: string): void {
    const removed = this.tools.get(name);
    this.tools.delete(name);
    this.factories.delete(name);
    this.permissionDeferred.delete(name);
    this.revealedDeferred.delete(name);
    if (removed instanceof DiscoveredMCPTool) this.mcpToolsVersion++;
  }

  /**
   * Registers a lazy tool factory for a tool that an active
   * `settings.tools.eager` allowlist demoted to deferred (#9827,
   * #10075). Registration is identical to {@link registerFactory}; the name
   * is additionally tracked so every deferred-hiding decision
   * ({@link getFunctionDeclarations}, {@link isDeferredAndHidden},
   * {@link getDeferredToolSummary}) treats it like a `shouldDefer=true`
   * tool while {@link preloadDeferredToolsWithinBudget} skips it.
   */
  registerPermissionDeferredFactory(name: string, factory: ToolFactory): void {
    if (this.refusesHostTool(name)) return;
    if (this.isToolDisabled(name)) {
      debugLogger.info(
        `Tool factory "${name}" skipped: disabled for this session.`,
      );
      return;
    }
    this.factories.set(name, factory);
    this.permissionDeferred.add(name);
  }

  /**
   * Whether a registered tool instance is permission-deferred (see
   * {@link registerPermissionDeferredFactory}).
   */
  isPermissionDeferred(name: string): boolean {
    return this.permissionDeferred.has(name);
  }

  /**
   * Whether a tool is deferred for hiding purposes: either the tool class
   * opted in via `shouldDefer=true`, or an active `settings.tools.eager`
   * allowlist demoted it (#10075).
   */
  private isEffectivelyDeferred(tool: AnyDeclarativeTool): boolean {
    return tool.shouldDefer || this.permissionDeferred.has(tool.name);
  }

  private isToolAvailable(name: string): boolean {
    const tool = this.tools.get(name);
    // Background MCP discovery can still register the tool after a startup toggle.
    if (
      tool instanceof DiscoveredMCPTool &&
      this.config.isBundledGeneratedUiServer?.(tool.serverName) &&
      !this.config.getBundledGeneratedUiStatus().enabled
    ) {
      return false;
    }
    return (
      (name !== ToolNames.IMAGE_GEN ||
        this.config.isImageGenerationEnabled()) &&
      (name !== ToolNames.VIDEO_GEN || this.config.isVideoGenerationEnabled())
    );
  }

  /**
   * Ensures a specific tool is loaded. Returns the cached instance if already
   * loaded, otherwise invokes the factory, caches the result, and returns it.
   * Concurrent calls for the same name share a single in-flight promise so the
   * factory is never executed more than once.
   */
  async ensureTool(name: string): Promise<AnyDeclarativeTool | undefined> {
    if (!this.isToolAvailable(name)) return undefined;
    const cached = this.tools.get(name);
    if (cached) {
      // Clean up any stale factory for this name so warmAll() and bulk
      // accessors don't treat it as still pending.
      this.factories.delete(name);
      return cached;
    }

    const existing = this.inflight.get(name);
    if (existing) return existing;

    const factory = this.factories.get(name);
    if (!factory) return undefined;

    const load = factory()
      .then((tool) => {
        this.tools.set(name, tool);
        this.factories.delete(name);
        this.inflight.delete(name);
        return this.isToolAvailable(name) ? tool : undefined;
      })
      .catch((err: unknown) => {
        this.inflight.delete(name);
        throw err;
      });

    this.inflight.set(name, load);
    return load;
  }

  /**
   * Loads all pending tool factories in parallel. Safe to call multiple times
   * (no-op when all factories have been resolved). Call this before any bulk
   * access such as {@link getAllTools} or {@link getFunctionDeclarations}.
   *
   * @param options.strict - When `true`, re-throws the first factory failure
   *   instead of swallowing it. Use this during startup (e.g. in
   *   `Config.initialize`) so a broken built-in tool surfaces immediately
   *   rather than leaving the session partially initialised.
   */
  async warmAll(options?: { strict?: boolean }): Promise<void> {
    const pending = Array.from(this.factories.keys());
    if (pending.length === 0) return;
    const results = await Promise.allSettled(
      pending.map((name) => this.ensureTool(name)),
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        if (options?.strict) throw result.reason as Error;
        debugLogger.warn('Failed to warm tool factory:', result.reason);
      }
    }
  }

  /**
   * Copies discovered (non-core) tools from another registry into this one.
   * Used to share MCP/command-discovered tools with per-agent registries
   * that were built with skipDiscovery.
   */
  copyDiscoveredToolsFrom(source: ToolRegistry): void {
    // The writes below bypass registerTool, so this refusal covers them all.
    if (this.refusesHostTools()) {
      debugLogger.info(
        'Discovered tools skipped: a Managed session has no host tools.',
      );
      return;
    }
    for (const [key, tool] of source.mcpAppTools) {
      if (
        !this.mcpAppTools.has(key) &&
        !this.isToolDisabled(tool.name, tool.disabledToolAliases)
      ) {
        this.mcpAppTools.set(key, tool);
      }
    }
    for (const tool of source.tools.values()) {
      if (
        (tool instanceof DiscoveredTool || tool instanceof DiscoveredMCPTool) &&
        !this.tools.has(tool.name)
      ) {
        if (tool instanceof DiscoveredMCPTool) this.mcpToolsVersion++;
        this.tools.set(tool.name, tool);
        if (source.isPermissionDeferred(tool.name)) {
          this.permissionDeferred.add(tool.name);
        }
      }
    }
  }

  private removeDiscoveredTools(): void {
    this.mcpAppTools.clear();
    let removedMcpTool = false;
    for (const tool of this.tools.values()) {
      if (tool instanceof DiscoveredTool || tool instanceof DiscoveredMCPTool) {
        removedMcpTool ||= tool instanceof DiscoveredMCPTool;
        this.tools.delete(tool.name);
        // Drop reveal state too — see `removeMcpToolsByServer`. Without
        // this a re-discovered tool of the same name would inherit
        // stale "revealed" state across the disconnect/reconnect.
        this.revealedDeferred.delete(tool.name);
      }
    }
    if (removedMcpTool) this.mcpToolsVersion++;
  }

  /**
   * Removes all tools from a specific MCP server.
   * @param serverName The name of the server to remove tools from.
   */
  removeMcpToolsByServer(serverName: string): void {
    for (const [key, tool] of this.mcpAppTools) {
      if (tool.serverName === serverName) this.mcpAppTools.delete(key);
    }
    let removedTool = false;
    for (const [name, tool] of this.tools.entries()) {
      if (tool instanceof DiscoveredMCPTool && tool.serverName === serverName) {
        removedTool = true;
        this.tools.delete(name);
        // Drop reveal state for the removed tool. Otherwise a server
        // disconnect → reconnect cycle that re-registers a tool of
        // the same name would inherit `revealed: true` from the prior
        // session — `getFunctionDeclarations` would emit it (since it
        // checks reveal state) before the model has any way to know
        // the tool exists this session. The reviewed-declaration record
        // is deliberately left alone: see `reviewedDeferredDeclarations`.
        this.revealedDeferred.delete(name);
      }
    }
    if (removedTool) this.mcpToolsVersion++;
  }

  /**
   * Replaces one MCP server's tools with a new listing of them, after the
   * server reported a change. Unlike removing the tools and registering the
   * listing, a tool that remains keeps its revealed state: the model has
   * already seen it in this session.
   */
  replaceMcpToolsByServer(
    serverName: string,
    tools: readonly DiscoveredMCPTool[],
  ): void {
    // Registered name → the server's own name for the tool.
    const revealed = new Map<string, string>();
    for (const [name, tool] of this.tools) {
      if (
        tool instanceof DiscoveredMCPTool &&
        tool.serverName === serverName &&
        this.revealedDeferred.has(name)
      ) {
        revealed.set(name, tool.serverToolName);
      }
    }
    this.removeMcpToolsByServer(serverName);
    for (const tool of tools) this.registerTool(tool);
    for (const [name, serverToolName] of revealed) {
      const tool = this.tools.get(name);
      if (
        tool instanceof DiscoveredMCPTool &&
        tool.serverName === serverName &&
        tool.serverToolName === serverToolName
      ) {
        this.revealedDeferred.add(name);
      }
    }
  }

  /**
   * Disconnects an MCP server by removing its tools, prompts, and disconnecting the client.
   * Unlike disableMcpServer, this does NOT add the server to the exclusion list.
   * @param serverName The name of the server to disconnect.
   */
  async disconnectServer(serverName: string): Promise<void> {
    // Remove tools from registry
    this.removeMcpToolsByServer(serverName);

    // Remove prompts
    this.config.getPromptRegistry().removePromptsByServer(serverName);

    // Remove resources
    this.config.getResourceRegistry().removeResourcesByServer(serverName);

    // Disconnect the MCP client
    await this.mcpClientManager.disconnectServer(serverName);
  }

  /**
   * Disables an MCP server by removing its tools, prompts, and disconnecting the client.
   * Also updates the config's exclusion list.
   * @param serverName The name of the server to disable.
   */
  async disableMcpServer(serverName: string): Promise<void> {
    // Remove tools from registry
    this.removeMcpToolsByServer(serverName);

    // Remove prompts
    this.config.getPromptRegistry().removePromptsByServer(serverName);

    // Remove resources
    this.config.getResourceRegistry().removeResourcesByServer(serverName);

    try {
      // The server is disabled from this call on, not from the moment its
      // client has closed: a discovery or an add that starts while it closes
      // must already see it disabled, or it would connect the server again
      // behind a configuration that says it is off. This also keeps the
      // exclusion ahead of the status entry dropped below, so doctorChecks
      // never sees a missing status for a server not yet marked disabled.
      const currentExcluded = this.config.getExcludedMcpServers() || [];
      const alreadyExcluded =
        !this.config.isSafeMode?.() &&
        this.config.isFirstPartyRuntimeMcpServer?.(serverName)
          ? isMcpServerExcluded(serverName, currentExcluded)
          : matchesAnyServerPattern(serverName, currentExcluded);
      if (!alreadyExcluded) {
        this.config.setExcludedMcpServers([...currentExcluded, serverName]);
      }
      // Disconnect the MCP client
      await this.mcpClientManager.disconnectServer(serverName);
    } finally {
      // Always drop the server from the global status registry — even
      // if disconnect or the exclusion-list update throws — so the
      // Footer's MCP health pill stops counting it as "offline". A
      // leftover entry would resurrect the bug.
      this.mcpClientManager.dropServerStatus(serverName);
    }
  }

  /**
   * Returns the manager that owns MCP client lifecycles. Exposed so
   * `Config.initialize()`'s background discovery path can call
   * `discoverAllMcpToolsIncremental` directly without going through
   * `discoverMcpTools` (which would wipe already-registered tools).
   */
  getMcpClientManager(): McpClientManager {
    return this.mcpClientManager;
  }

  /**
   * Discovers tools from project (if available and configured).
   * Can be called multiple times to update discovered tools.
   * This will discover tools from the command line and from MCP servers.
   */
  async discoverAllTools(): Promise<void> {
    // remove any previously discovered tools
    this.removeDiscoveredTools();

    this.config.getPromptRegistry().clear();
    this.config.getResourceRegistry().clear();

    await this.discoverAndRegisterToolsFromCommand();

    // discover tools using MCP servers, if configured
    await this.mcpClientManager.discoverAllMcpTools(this.config);
  }

  /**
   * Discovers tools from project (if available and configured).
   * Can be called multiple times to update discovered tools.
   * This will NOT discover tools from the command line, only from MCP servers.
   */
  async discoverMcpTools(): Promise<void> {
    // remove any previously discovered tools
    this.removeDiscoveredTools();

    this.config.getPromptRegistry().clear();
    this.config.getResourceRegistry().clear();

    // discover tools using MCP servers, if configured
    await this.mcpClientManager.discoverAllMcpTools(this.config);
  }

  /**
   * Restarts all MCP servers and re-discovers tools.
   */
  async restartMcpServers(): Promise<void> {
    await this.discoverMcpTools();
  }

  /**
   * Discover or re-discover tools for a single MCP server.
   * @param serverName - The name of the server to discover tools from.
   */
  async discoverToolsForServer(
    serverName: string,
    reconnect = false,
  ): Promise<void> {
    this.removeMcpToolsByServer(serverName);

    this.config.getPromptRegistry().removePromptsByServer(serverName);
    this.config.getResourceRegistry().removeResourcesByServer(serverName);

    await this.mcpClientManager.discoverMcpToolsForServer(
      serverName,
      this.config,
      reconnect,
    );
  }

  private async discoverAndRegisterToolsFromCommand(): Promise<void> {
    const discoveryCmd = this.config.getToolDiscoveryCommand();
    if (!discoveryCmd) {
      return;
    }

    try {
      const cmdParts = parse(discoveryCmd);
      if (cmdParts.length === 0) {
        throw new Error(
          'Tool discovery command is empty or contains only whitespace.',
        );
      }
      // Same as the tool-call command above: the discovery command is
      // agent-launched, must not inherit Qwen-internal daemon secrets, and
      // needs the Windows PATH normalization that comes with an explicit env.
      const launch = executionLaunch(
        cmdParts[0] as string,
        cmdParts.slice(1) as string[],
      );
      const proc = spawn(launch.command, launch.args, {
        env: normalizePathEnvForWindows(sanitizeChildEnv(process.env)),
      });
      let stdout = '';
      const stdoutDecoder = new StringDecoder('utf8');
      let stderr = '';
      const stderrDecoder = new StringDecoder('utf8');
      let sizeLimitExceeded = false;
      const MAX_STDOUT_SIZE = 10 * 1024 * 1024; // 10MB limit
      const MAX_STDERR_SIZE = 10 * 1024 * 1024; // 10MB limit

      let stdoutByteLength = 0;
      let stderrByteLength = 0;

      proc.stdout.on('data', (data) => {
        if (sizeLimitExceeded) return;
        if (stdoutByteLength + data.length > MAX_STDOUT_SIZE) {
          sizeLimitExceeded = true;
          proc.kill();
          return;
        }
        stdoutByteLength += data.length;
        stdout += stdoutDecoder.write(data);
      });

      proc.stderr.on('data', (data) => {
        if (sizeLimitExceeded) return;
        if (stderrByteLength + data.length > MAX_STDERR_SIZE) {
          sizeLimitExceeded = true;
          proc.kill();
          return;
        }
        stderrByteLength += data.length;
        stderr += stderrDecoder.write(data);
      });

      await new Promise<void>((resolve, reject) => {
        proc.on('error', reject);
        proc.on('close', (code) => {
          stdout += stdoutDecoder.end();
          stderr += stderrDecoder.end();

          if (sizeLimitExceeded) {
            return reject(
              new Error(
                `Tool discovery command output exceeded size limit of ${MAX_STDOUT_SIZE} bytes.`,
              ),
            );
          }

          if (code !== 0) {
            debugLogger.error(
              `Tool discovery command failed with code ${code}`,
            );
            debugLogger.error(stderr);
            return reject(
              new Error(`Tool discovery command failed with exit code ${code}`),
            );
          }
          resolve();
        });
      });

      // execute discovery command and extract function declarations (w/ or w/o "tool" wrappers)
      const functions: FunctionDeclaration[] = [];
      const discoveredItems = JSON.parse(stdout.trim());

      if (!discoveredItems || !Array.isArray(discoveredItems)) {
        throw new Error(
          'Tool discovery command did not return a JSON array of tools.',
        );
      }

      for (const tool of discoveredItems) {
        if (tool && typeof tool === 'object') {
          if (Array.isArray(tool['function_declarations'])) {
            functions.push(...tool['function_declarations']);
          } else if (Array.isArray(tool['functionDeclarations'])) {
            functions.push(...tool['functionDeclarations']);
          } else if (tool['name']) {
            functions.push(tool as FunctionDeclaration);
          }
        }
      }
      // register each function as a tool
      //
      // The same PermissionManager gate that createToolRegistry applies to
      // built-ins (via registerLazy) applies here too, with the same
      // three-state outcome. A discovered tool the `tools.eager` allowlist
      // omits is DEFERRED, not dropped: its schema stays out of the eager
      // model request (the #9827 guarantee) while the tool remains listed
      // in `/tools` and reachable on demand through the stable ToolSearch +
      // ToolCall bridge. Dropping it instead would recreate exactly the
      // silent-disappearance bug that #10075 reported for built-ins, just
      // under a different knob. Whole-tool deny rules still remove the tool
      // outright ("a whole-tool deny rule also removes the tool from the
      // registry", settings.md), and deny rules still apply at runtime
      // regardless.
      const permissionManager = this.config.getPermissionManager?.();
      for (const func of functions) {
        if (!func.name) {
          debugLogger.warn('Discovered a tool with no name. Skipping.');
          continue;
        }
        let deferred = false;
        if (permissionManager) {
          const status = await permissionManager.getToolRegistrationStatus(
            func.name,
          );
          if (status === 'disabled') {
            debugLogger.info(
              `Discovered tool "${func.name}" skipped: removed by a whole-tool deny rule or the legacy coreTools allowlist.`,
            );
            continue;
          }
          deferred = status === 'deferred';
        }
        const parameters =
          func.parametersJsonSchema &&
          typeof func.parametersJsonSchema === 'object' &&
          !Array.isArray(func.parametersJsonSchema)
            ? func.parametersJsonSchema
            : {};
        this.registerTool(
          new DiscoveredTool(
            this.config,
            func.name,
            func.description ?? '',
            parameters as Record<string, unknown>,
          ),
        );
        // Mark AFTER registerTool so every deferred-hiding decision
        // (getFunctionDeclarations / isDeferredAndHidden /
        // getDeferredToolSummary) treats it like a `shouldDefer` tool.
        if (deferred) {
          this.permissionDeferred.add(func.name);
        }
      }
    } catch (e) {
      debugLogger.error(`Tool discovery command "${discoveryCmd}" failed:`, e);
      throw e;
    }
  }

  /**
   * Retrieves the list of tool schemas (FunctionDeclaration array).
   * Extracts the declarations from the ToolListUnion structure.
   * Includes discovered (vs registered) tools if configured.
   *
   * By default, tools marked `shouldDefer=true` are excluded (they are
   * discovered and invoked by the model through the stable bridge). Pass
   * `{ includeDeferred: true }` to include them, e.g. for diagnostics.
   *
   * Tools marked `alwaysLoad=true` are always included regardless of
   * `shouldDefer`.
   *
   * @returns An array of FunctionDeclarations.
   */
  getFunctionDeclarations(options?: {
    includeDeferred?: boolean;
  }): FunctionDeclaration[] {
    if (this.config.getToolMode?.() === ToolMode.CodeModeOnly) {
      return this.getCodeModeFunctionDeclarations();
    }
    const includeDeferred = options?.includeDeferred === true;
    return Array.from(this.tools.values())
      .filter((tool) => this.isToolAvailable(tool.name))
      .filter((tool) => this.canAdvertiseTool(tool.name))
      .filter((tool) => this.isMemoryRecallToolDeclared(tool.name))
      .filter(
        (tool) =>
          includeDeferred ||
          !this.isEffectivelyDeferred(tool) ||
          tool.alwaysLoad ||
          !this.isDeferredAndHidden(tool.name),
      )
      .sort(ToolRegistry.compareToolsByDeclarationName)
      .map((tool) => tool.schema);
  }

  /**
   * `search_memory` / `manage_memory` only work under the structured recall
   * protocol; under the legacy protocol both deny every call. Advertising them
   * anyway hands the model tools that can only fail, so they are withheld.
   * Shared by both declaration paths — the direct one and the code-mode exec
   * bindings — because a code-mode session reaches them through the binding
   * plan rather than through `getFunctionDeclarations`.
   */
  private isMemoryRecallToolDeclared(name: string): boolean {
    if (name !== ToolNames.SEARCH_MEMORY && name !== ToolNames.MANAGE_MEMORY) {
      return true;
    }
    return (this.config.getMemoryRecallMode?.() ?? 'legacy') === 'structured';
  }

  private getCodeModeFunctionDeclarations(
    allowedNames?: ReadonlySet<string>,
  ): FunctionDeclaration[] {
    const plan = this.buildCodeModeBindingPlan(allowedNames, true);
    return Array.from(this.tools.values())
      .filter((tool) => {
        const exposure = getToolExposure(tool.name);
        if (exposure === 'exec') return true;
        return (
          exposure === 'direct-only' &&
          this.canAdvertiseTool(tool.name) &&
          (!allowedNames || allowedNames.has(tool.name))
        );
      })
      .sort(ToolRegistry.compareCodeModeTools)
      .map((tool) =>
        tool.name === ToolNames.EXEC
          ? buildExecDeclaration(
              tool,
              plan,
              !allowedNames && !!this.config.getCodeModeSession?.(),
            )
          : tool.schema,
      );
  }

  getCodeModeBindingPlan(
    allowedNames?: ReadonlySet<string>,
  ): CodeModeBindingPlan {
    return this.buildCodeModeBindingPlan(allowedNames, false);
  }

  private buildCodeModeBindingPlan(
    allowedNames: ReadonlySet<string> | undefined,
    forDeclaration: boolean,
  ): CodeModeBindingPlan {
    const plan = planCodeModeBindings(
      Array.from(this.tools.values()).filter(
        (tool) =>
          this.isToolAvailable(tool.name) &&
          (forDeclaration
            ? this.canAdvertiseTool(tool.name)
            : this.isToolDeclared(tool.name)) &&
          this.isMemoryRecallToolDeclared(tool.name),
      ),
      (name) => this.isDeferredAndHidden(name),
      allowedNames,
    );
    this.warnCodeModeCollisions(plan);
    return plan;
  }

  private warnCodeModeCollisions(plan: CodeModeBindingPlan): void {
    for (const collision of plan.collisions) {
      const key = `${collision.jsName}:${collision.kept}:${collision.omitted}`;
      if (this.codeModeCollisionWarnings.has(key)) continue;
      this.codeModeCollisionWarnings.add(key);
      debugLogger.warn(
        `Code mode tool "${collision.omitted}" is unavailable because its JavaScript name ` +
          `tools.${collision.jsName} collides with "${collision.kept}".`,
      );
    }
  }

  /**
   * Marks a deferred tool as revealed. Revealed tools are included in
   * {@link getFunctionDeclarations} output for the rest of the session, even
   * though they are normally hidden. Used by startup preload, plan lifecycle
   * setup, and compatibility replay for histories with direct deferred calls.
   */
  revealDeferredTool(name: string): void {
    this.revealedDeferred.add(name);
  }

  /**
   * Removes a single tool from the revealed-deferred set. Used to roll back an
   * explicit reveal when the corresponding declaration refresh fails.
   */
  unrevealDeferredTool(name: string): void {
    this.revealedDeferred.delete(name);
  }

  private getReviewedChat(): LlmChat | undefined {
    const chat = getCurrentAgentChat();
    if (chat) return chat;
    const client = this.config.getLlmClient?.();
    return client?.isInitialized?.() ? client.getChat?.() : undefined;
  }

  /** Records the declaration tool_search just returned. */
  recordReviewedDeclaration(tool: AnyDeclarativeTool): void {
    const chat = this.getReviewedChat();
    const reviewed = chat
      ? (this.reviewedDeclarationsByChat.get(chat) ?? new Map<string, string>())
      : this.reviewedDeferredDeclarations;
    reviewed.set(tool.name, deferredDeclarationFingerprint(tool));
    if (chat) this.reviewedDeclarationsByChat.set(chat, reviewed);
    // Unscoped callers must not mutate a chat's review map through an alias.
    this.reviewedDeferredDeclarations = chat ? new Map(reviewed) : reviewed;
  }

  /** Forgets every review when starting a different session. */
  clearReviewedDeclarations(): void {
    this.reviewedDeferredDeclarations.clear();
    this.reviewedDeclarationsByChat = new WeakMap();
  }

  /**
   * Rebuilds reviews from schemas actually retained in the primary history.
   *
   * Replacement is the contract for history-replacement events: when a
   * compaction or truncation removes the tool_search block entirely, the
   * model can no longer see the schema, so the review must be forgotten.
   * The one exception is a block that is still present but unreadable —
   * model-facing truncation can cut a tool_search response mid-JSON, which
   * fails the parse without meaning the review never happened: the model
   * did receive the full schema when the response arrived. Such a name is
   * recovered from the block's intact head and its in-memory review carries
   * over only for that same chat; another chat cannot supply it. A name
   * absent from every tool_search block in history is still
   * forgotten.
   */
  syncReviewedDeclarations(
    history: readonly Content[],
    chat = this.getReviewedChat(),
  ): void {
    const previousReviews = chat
      ? this.reviewedDeclarationsByChat.get(chat)
      : this.reviewedDeferredDeclarations;
    const derived = new Map<string, string>();
    // Names mentioned by a tool_search block, recoverable from the block's
    // head even when truncation cut the JSON tail.
    const mentioned = new Set<string>();
    for (const entry of history) {
      for (const part of entry.parts ?? []) {
        const response = part.functionResponse;
        if (response?.name !== ToolNames.TOOL_SEARCH) continue;
        const output = response.response?.['output'];
        if (typeof output !== 'string') continue;
        for (const mention of output.matchAll(
          /<function>\s*\{\s*"name"\s*:\s*"([^"]+)"/gs,
        )) {
          mentioned.add(mention[1]!);
        }
        for (const match of output.matchAll(/<function>(.*?)<\/function>/gs)) {
          try {
            const { name, parametersJsonSchema, serverName } = JSON.parse(
              match[1]!,
            ) as Record<string, unknown>;
            if (typeof name !== 'string') continue;
            const suffix = `\u0000${name}\u0000${JSON.stringify(parametersJsonSchema)}`;
            const previous = previousReviews?.get(name);
            if (typeof serverName === 'string') {
              derived.set(name, `${serverName}${suffix}`);
            } else if (previous?.endsWith(suffix)) {
              // Old transcripts did not serialize the MCP server identity.
              derived.set(name, previous);
            } else {
              // Legacy block without server provenance, and no in-memory
              // review to re-adopt (fresh process, or a cleared map).
              const live = this.getTool(name);
              if (live === undefined) {
                // Progressive MCP discovery may not have registered the tool
                // yet: recording the bare suffix now would refuse the call as
                // "changed since tool_search" once the real server-prefixed
                // fingerprint exists. Leave it unreviewed — one fresh
                // `select:` re-arms it honestly.
                continue;
              }
              if (live instanceof DiscoveredMCPTool) {
                // Re-arm from the live tool's server identity, but only when
                // the legacy schema is still byte-identical; a genuinely
                // changed schema must keep refusing.
                const liveFingerprint = deferredDeclarationFingerprint(live);
                if (liveFingerprint === `${live.serverName}${suffix}`) {
                  derived.set(name, liveFingerprint);
                }
              } else {
                derived.set(name, suffix);
              }
            }
          } catch {
            // Truncated or malformed results do not establish a reviewed schema.
          }
        }
      }
    }
    for (const name of mentioned) {
      if (derived.has(name)) continue;
      // Present but unreadable (truncated mid-block): keep the review the
      // model genuinely received rather than disarming the tool.
      const existing = previousReviews?.get(name);
      if (existing !== undefined) {
        derived.set(name, existing);
      }
    }
    if (chat) this.reviewedDeclarationsByChat.set(chat, derived);
    this.reviewedDeferredDeclarations = chat ? new Map(derived) : derived;
  }

  /**
   * The fingerprint recorded by {@link recordReviewedDeclaration}, or
   * `undefined` when tool_search has not returned this tool into the current
   * history.
   */
  getReviewedDeclaration(name: string): string | undefined {
    const chat = this.getReviewedChat();
    const client = chat ? undefined : this.config.getLlmClient?.();
    const history =
      chat?.getHistoryShallow(true) ??
      (client?.isInitialized?.() ? client.getHistoryShallow(true) : undefined);
    if (history !== undefined) this.syncReviewedDeclarations(history, chat);
    return (
      chat
        ? this.reviewedDeclarationsByChat.get(chat)
        : this.reviewedDeferredDeclarations
    )?.get(name);
  }

  /** Whether a given tool has been revealed via {@link revealDeferredTool}. */
  isDeferredToolRevealed(name: string): boolean {
    return this.revealedDeferred.has(name);
  }

  /**
   * Whether a deferred tool is currently hidden from the model's
   * function-declaration list. Returns `true` when the tool:
   * - is deferred (`shouldDefer=true`, or demoted by an active
   *   `settings.tools.eager` allowlist, #10075),
   * - is not always-loaded,
   * - has not been revealed this session, AND
   * - is not in the visibleTools config list.
   */
  isDeferredAndHidden(name: string): boolean {
    const tool = this.tools.get(name);
    if (!tool) return false;
    return (
      this.isEffectivelyDeferred(tool) &&
      !tool.alwaysLoad &&
      !this.revealedDeferred.has(name) &&
      !this.config.getVisibleTools().has(name)
    );
  }

  /**
   * Clears the set of revealed deferred tools. Called by {@link LlmClient}
   * when a chat session is reset (e.g. `/clear`) so the new session starts
   * with no transient deferred reveals — the same state as any fresh
   * session.
   */
  clearRevealedDeferredTools(): void {
    this.revealedDeferred.clear();
  }

  /**
   * Returns a lightweight summary of tools that are
   * deferred from the initial function-declaration list. Used to describe the
   * set of on-demand tools in the startup reminder so the model knows what is
   * reachable via ToolSearch + ToolCall. `alwaysLoad` tools and tools listed in
   * {@link Config.getVisibleTools} are excluded.
   *
   * Empty in CodeModeOnly: exec describes on-demand discovery without a full
   * startup catalog or the Direct-mode reminders' tool_call instructions.
   * The empty result also keeps the client's incomplete-bridge fallback, which
   * reveals ordinary deferred tools, from rewriting the exec declaration and
   * breaking the prompt cache when a deny rule removes tool_call.
   */
  getDeferredToolSummary(): DeferredToolSummary[] {
    if (this.config.getToolMode?.() === ToolMode.CodeModeOnly) {
      return [];
    }
    const summary: DeferredToolSummary[] = [];
    this.tools.forEach((tool) => {
      if (
        this.isToolAvailable(tool.name) &&
        this.isEffectivelyDeferred(tool) &&
        !tool.alwaysLoad &&
        this.canAdvertiseTool(tool.name) &&
        !this.config.getVisibleTools().has(tool.name)
      ) {
        summary.push({
          name: tool.name,
          description: tool.description,
          ...(tool.alwaysListsWhenToUse ? { alwaysListsWhenToUse: true } : {}),
          ...(tool instanceof DiscoveredMCPTool
            ? { serverName: tool.serverName }
            : {}),
        });
      }
    });
    // Stable order so the startup reminder text is deterministic across runs.
    summary.sort((a, b) => a.name.localeCompare(b.name));
    return summary;
  }

  /**
   * Reveals every deferred tool — bundled built-ins and MCP alike — when
   * the combined estimated token footprint of their schemas fits within
   * `budgetTokens`. A small deferred set can be cheaper to declare upfront
   * than to pay for bridge round trips. All-or-nothing on purpose — a partial
   * reveal would leave an arbitrary subset behind the bridge.
   *
   * Already-revealed tools count toward the total (reveal is
   * idempotent), so repeated calls cannot ratchet past the budget as MCP
   * servers come and go. Returns the number of newly revealed tools.
   */
  preloadDeferredToolsWithinBudget(budgetTokens: number): number {
    const candidates: string[] = [];
    let totalChars = 0;
    for (const tool of this.tools.values()) {
      if (!this.isToolAvailable(tool.name)) continue;
      if (!this.isEffectivelyDeferred(tool) || tool.alwaysLoad) continue;
      // Permission-deferred tools (#10075) are deliberately excluded: the
      // budget preload exists to stabilise the prompt cache for ordinary
      // deferred tools, but auto-revealing a demoted tool would re-add
      // exactly the schema the `settings.tools.eager` allowlist keeps out
      // of the eager request (#9827). Such tools stay reachable on demand
      // via ToolSearch + ToolCall.
      if (this.permissionDeferred.has(tool.name)) continue;
      if (this.config.getVisibleTools().has(tool.name)) continue;
      // Daemon sub-session schemas stay on demand even after /clear. One
      // already revealed this session still counts toward the budget (it is
      // declared, just never a new candidate), so repeated calls cannot
      // ratchet past it.
      if (
        tool.name === ToolNames.CREATE_SUB_SESSION ||
        tool.name === ToolNames.LIST_SUB_SESSIONS ||
        tool.name === ToolNames.WAIT_SUB_SESSIONS
      ) {
        if (this.revealedDeferred.has(tool.name)) {
          totalChars += JSON.stringify(tool.schema).length;
        }
        continue;
      }
      candidates.push(tool.name);
      totalChars += JSON.stringify(tool.schema).length;
    }
    const estimatedTokens = Math.ceil(totalChars / CHARS_PER_TOKEN);
    if (candidates.length === 0) {
      debugLogger.debug(
        `preloadDeferredToolsWithinBudget: no deferrable tools to preload (budget=${budgetTokens} tokens).`,
      );
      return 0;
    }
    if (estimatedTokens > budgetTokens) {
      debugLogger.debug(
        `preloadDeferredToolsWithinBudget: keeping ${candidates.length} deferred tool(s) behind ToolSearch + ToolCall ` +
          `(estimated ${estimatedTokens} tokens > budget ${budgetTokens} tokens).`,
      );
      return 0;
    }
    let revealed = 0;
    for (const name of candidates) {
      if (!this.revealedDeferred.has(name)) {
        this.revealDeferredTool(name);
        revealed++;
      }
    }
    debugLogger.debug(
      `preloadDeferredToolsWithinBudget: preloading ${candidates.length} deferred tool(s) ` +
        `(estimated ${estimatedTokens} tokens <= budget ${budgetTokens} tokens); ${revealed} newly revealed.`,
    );
    return revealed;
  }

  getMcpServerInstructions(): Map<string, string> {
    return this.mcpClientManager.getServerInstructions();
  }

  /**
   * Retrieves a filtered list of tool schemas based on a list of tool names.
   * @param toolNames - An array of tool names to include.
   * @returns An array of FunctionDeclarations for the specified tools.
   * @remarks Requires all tool factories to be resolved first. Call
   * {@link warmAll} before invoking this method, otherwise factory-registered
   * tools that have not yet been loaded will be silently omitted.
   */
  getFunctionDeclarationsFiltered(toolNames: string[]): FunctionDeclaration[] {
    if (toolNames.length === 0) return [];
    if (this.factories.size > 0) {
      debugLogger.warn(
        `getFunctionDeclarationsFiltered() called with ${this.factories.size} unloaded ` +
          `tool factories. Call warmAll() first to avoid incomplete results.`,
      );
    }
    if (this.config.getToolMode?.() === ToolMode.CodeModeOnly) {
      return this.getCodeModeFunctionDeclarations(new Set(toolNames));
    }
    const declarations: FunctionDeclaration[] = [];
    for (const name of toolNames) {
      const tool = this.getTool(name);
      if (tool && this.canAdvertiseTool(tool.name)) {
        declarations.push(tool.schema);
      }
    }
    return declarations;
  }

  // Prompt schemas describe the host. Discovery and execution (including
  // tool_call and exec) still require a responder on the current turn.
  private canAdvertiseTool(name: string): boolean {
    if (
      name === ToolNames.ASK_USER_QUESTION_ASYNC ||
      name === ToolNames.WAIT_FOR_USER_INPUT
    ) {
      return canDeclareAsyncQuestions(this.config);
    }
    return (
      (name === ToolNames.PROPOSE_GOAL &&
        this.config.getGoalProposalHostSupported?.()) ||
      this.isToolDeclared(name)
    );
  }

  isToolDeclared(name: string): boolean {
    if (
      name === ToolNames.ASK_USER_QUESTION_ASYNC ||
      name === ToolNames.WAIT_FOR_USER_INPUT
    ) {
      return this.config.getAsyncUserQuestionWaiter() !== undefined;
    }
    const tool = this.tools.get(name);
    if (tool && isMediaPolicyToolHiddenFromModel(this.config, tool)) {
      return false;
    }
    return (
      name !== ToolNames.PROPOSE_GOAL || this.config.isGoalProposalAvailable()
    );
  }

  /** True under `ToolMode.CodeModeOnly`, where `tool_call` is hidden and refused. */
  isCodeModeOnly(): boolean {
    return this.config.getToolMode?.() === ToolMode.CodeModeOnly;
  }

  /**
   * Returns an array of all registered and discovered tool names,
   * including tools that are registered via factory but not yet loaded.
   */
  getAllToolNames(): string[] {
    const names = new Set([...this.tools.keys(), ...this.factories.keys()]);
    return Array.from(names).filter((name) => this.isToolAvailable(name));
  }

  /**
   * Of `names`, the built-in tools this session turned off; see
   * {@link findTurnedOffTools}.
   */
  findTurnedOffTools(
    names: readonly string[],
  ): Promise<TurnedOffTools | undefined> {
    return findTurnedOffTools(this.config, this.getAllToolNames(), names);
  }

  /**
   * Returns an array of all registered and discovered tool instances.
   * @remarks Requires all tool factories to be resolved first. Call
   * {@link warmAll} before invoking this method, otherwise factory-registered
   * tools that have not yet been loaded will be absent from the result.
   */
  getAllTools(): AnyDeclarativeTool[] {
    if (this.factories.size > 0) {
      debugLogger.warn(
        `getAllTools() called with ${this.factories.size} unloaded tool factories. ` +
          `Call warmAll() first to avoid incomplete results.`,
      );
    }
    return Array.from(this.tools.values())
      .filter((tool) => this.isToolAvailable(tool.name))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
  }

  /**
   * Returns an array of tools registered from a specific MCP server.
   */
  getToolsByServer(serverName: string): AnyDeclarativeTool[] {
    const serverTools: AnyDeclarativeTool[] = [];
    for (const tool of this.tools.values()) {
      if ((tool as DiscoveredMCPTool)?.serverName === serverName) {
        serverTools.push(tool);
      }
    }
    return serverTools.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Get the definition of a specific tool.
   */
  getTool(name: string): AnyDeclarativeTool | undefined {
    return this.isToolAvailable(name) ? this.tools.get(name) : undefined;
  }

  getMcpAppTool(
    serverName: string,
    rawName: string,
  ): DiscoveredMCPTool | undefined {
    const tool = this.mcpAppTools.get(JSON.stringify([serverName, rawName]));
    return tool && !this.isToolDisabled(tool.name, tool.disabledToolAliases)
      ? tool
      : undefined;
  }

  hasMcpAppResource(serverName: string, uri: string): boolean {
    return [...this.tools.values(), ...this.mcpAppTools.values()].some(
      (tool) =>
        tool instanceof DiscoveredMCPTool &&
        tool.serverName === serverName &&
        tool.appResourceUri === uri &&
        !this.isToolDisabled(tool.name, tool.disabledToolAliases),
    );
  }

  async readMcpResource(
    serverName: string,
    uri: string,
    options?: { signal?: AbortSignal },
  ): Promise<ReadResourceResult> {
    if (!this.config.isTrustedFolder()) {
      throw new Error('MCP resources are unavailable in untrusted folders.');
    }

    return this.mcpClientManager.readResource(serverName, uri, options);
  }

  /**
   * Stops all MCP clients, disposes tools, and cleans up resources.
   * This method is idempotent and safe to call multiple times.
   */
  async stop(): Promise<void> {
    this.mcpAppTools.clear();
    // Wait for any in-flight factory promises to settle before disposing, so
    // that tools which finish loading after stop() is called are still cleaned
    // up rather than leaking their listeners and resources.
    if (this.inflight.size > 0) {
      await Promise.allSettled(this.inflight.values());
    }

    for (const tool of this.tools.values()) {
      if ('dispose' in tool && typeof tool.dispose === 'function') {
        try {
          tool.dispose();
        } catch (error) {
          debugLogger.error(`Error disposing tool ${tool.name}:`, error);
        }
      }
    }

    try {
      await this.mcpClientManager.stop();
    } catch (error) {
      // Log but don't throw - cleanup should be best-effort
      debugLogger.error('Error stopping MCP clients:', error);
    }
  }
}
