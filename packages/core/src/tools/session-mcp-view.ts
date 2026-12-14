/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MCPServerConfig } from '../config/config.js';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { ResourceRegistry } from '../resources/resource-registry.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import type {
  DiscoveredMCPPrompt,
  DiscoveredMCPResource,
} from './mcp-client.js';
import type { DiscoveredMCPTool } from './mcp-tool.js';
import {
  coerceMcpFilterEntries,
  mcpSessionMetadataKey,
  normalizeMcpIncludeEntry,
} from './mcp-session-config.js';
import type { ToolRegistry } from './tool-registry.js';

const debugLogger = createDebugLogger('McpPool:View');

/**
 * Precompute lookup `Set`s once per `applyTools` / `applyPrompts`
 * pass so the per-tool predicate is O(1) instead of repeating an
 * array scan for every snapshot entry. Same semantics: `excludeTools`
 * is direct-equality match (parens form not stripped — intentional
 * previous behavior preserved); `includeTools` strips the first
 * `(...)` suffix so `toolName(args)` matches `toolName`.
 *
 * PR-A-R2 #2: `passesSessionFilter` / `passesSessionPromptFilter`
 * (exported below for unit-testability) now route THROUGH
 * `compiledFilterAccepts(compileNameFilter(...))` so there is a
 * single source of truth for the predicate. Pre-fix the exports
 * called a separate `passesNameFilter` array-based implementation
 * with the same semantics, creating a drift risk where a future
 * change to one impl wouldn't be caught by tests of the other.
 * The Set construction is per-call for these exports (cheap for
 * tests / one-off probes); the bulk paths in
 * `applyTools`/`applyPrompts` still construct ONE filter per pass.
 */
interface CompiledNameFilter {
  excludeSet?: ReadonlySet<string>;
  includeSet?: ReadonlySet<string>;
}

function compileNameFilter(
  includeTools?: readonly string[],
  excludeTools?: readonly string[],
): CompiledNameFilter {
  // Coerce malformed settings shapes exactly as `mcpSessionMetadataKey`
  // does: the key commits before this filter runs, so a throw here would
  // remove registrations and then block every retry with an equal key.
  return {
    excludeSet: excludeTools
      ? new Set(coerceMcpFilterEntries(excludeTools))
      : undefined,
    includeSet:
      includeTools != null
        ? new Set(
            coerceMcpFilterEntries(includeTools).map(normalizeMcpIncludeEntry),
          )
        : undefined,
  };
}

function compiledFilterAccepts(
  filter: CompiledNameFilter,
  name: string,
): boolean {
  if (filter.excludeSet?.has(name)) return false;
  if (!filter.includeSet) return true;
  return filter.includeSet.has(name);
}

/**
 * Decide whether a tool from a snapshot passes a session's
 * include/exclude filter. Exported for unit-testability and so the
 * future pool/F3 audit path can replay the same predicate.
 *
 * Matches the existing `isEnabled` semantics in `mcp-client.ts` but
 * works against `DiscoveredMCPTool` instead of `FunctionDeclaration`.
 * `excludeTools` wins over `includeTools` when both list the same
 * tool (previous behavior preserved).
 *
 * `serverToolName` is the bare name as advertised by the MCP server.
 * `includeTools` entries may use either the bare name or a
 * `<name>(<args>)` parenthesized form — the parens form is stripped
 * before comparing (matches `mcp-client.ts:isEnabled` history).
 * `excludeTools` is checked via direct equality — no parens-form
 * support, intentionally matching the existing previous behavior so
 * operators don't see semantic divergence between the two filter
 * lists when migrating sessions through pool mode.
 *
 * PR-A-R2 #2: routes through `compiledFilterAccepts(compileNameFilter(...))`
 * so the bulk-path predicate and the exported per-name predicate
 * share one implementation. Set construction is paid per call here
 * (negligible for unit tests / one-off audit-path probes).
 */
export function passesSessionFilter(
  tool: DiscoveredMCPTool,
  includeTools?: readonly string[],
  excludeTools?: readonly string[],
): boolean {
  return compiledFilterAccepts(
    compileNameFilter(includeTools, excludeTools),
    tool.serverToolName,
  );
}

/**
 * prompt-side analog
 * of `passesSessionFilter`. Same `excludeTools` / `includeTools`
 * semantics applied to the prompt's `name` field. Reuses the
 * `excludeTools` / `includeTools` config keys rather than inventing
 * separate `excludePrompts` / `includePrompts` keys — most operators
 * intuitively want a single filter knob per server, and prompt names
 * rarely collide with tool names. If a future server advertises
 * a prompt + tool with the SAME name and the operator wants to
 * exclude only the tool (not the prompt), they can switch to the
 * parens form `excludeTools: ['toolName(args)']` which only matches
 * tools (the parens-stripping in `passesSessionFilter` matches
 * `toolName` in the include list, not the exclude list).
 *
 * PR-A-R2 #2: same delegation to the compiled path as
 * `passesSessionFilter`.
 */
export function passesSessionPromptFilter(
  promptName: string,
  includeTools?: readonly string[],
  excludeTools?: readonly string[],
): boolean {
  return compiledFilterAccepts(
    compileNameFilter(includeTools, excludeTools),
    promptName,
  );
}

/**
 * Per-session, per-server projection of a pool entry's tool, prompt, and
 * resource snapshots into the session-owned registries.
 *
 * commit 2: one shared `McpClient` in the pool produces
 * canonical `toolsSnapshot` / `promptsSnapshot`; N `SessionMcpView`
 * instances each subscribe and call `applyTools` / `applyPrompts`
 * on `toolsChanged` / `promptsChanged` events.
 *
 * Each view:
 *   - Filters by per-session `includeTools` / `excludeTools` (cfg)
 *   - Decorates tools with per-session `trust` and `alwaysLoadTools` via
 *     `tool.withSessionConfig(...)` so two sessions on the same pool entry
 *     can have different metadata without cross-contamination
 *   - Registers into the session's own registries (does NOT touch
 *     the pool's snapshot)
 *   - `teardown()` removes all this view's registrations, used on
 *     `/mcp disable`, session close, or `disconnected` event from pool
 */
export class SessionMcpView {
  private static readonly registryOwners = new WeakMap<
    ToolRegistry,
    Map<string, SessionMcpView>
  >();
  private metadataKey: string;
  private readonly abortRepairToken?: object;

  private claimRegistrations(): void {
    let owners = SessionMcpView.registryOwners.get(this.sessionToolRegistry);
    if (!owners) {
      owners = new Map();
      SessionMcpView.registryOwners.set(this.sessionToolRegistry, owners);
    }
    owners.set(this.serverName, this);
  }

  /**
   * @param sessionToolRegistry The session-owned ToolRegistry; receives
   *   filtered + trust-decorated `DiscoveredMCPTool` instances.
   * @param sessionPromptRegistry The session-owned PromptRegistry; receives
   *   prompts selected by the same name filter as tools.
   * @param sessionResourceRegistry The session-owned ResourceRegistry;
   *   receives the full resource snapshot because tool-name filters do not
   *   apply to resource URIs.
   * @param sessionId Stamped onto debug logs for cross-session
   *   correlation; not used for routing (pool's reverse index handles that).
   * @param serverName Server name as advertised in the per-session
   *   merged mcpServers map; used as the key into the registries'
   *   `removeMcpToolsByServer` / `removePromptsByServer` cleanup paths.
   * @param cfg The session's view of this server's config, source of
   *   `includeTools` / `excludeTools` / `trust` / `alwaysLoadTools`.
   */
  constructor(
    private readonly sessionToolRegistry: ToolRegistry,
    private readonly sessionPromptRegistry: PromptRegistry,
    private readonly sessionResourceRegistry: ResourceRegistry,
    readonly sessionId: string,
    readonly serverName: string,
    private cfg: MCPServerConfig,
  ) {
    // Capture the key independently of the caller-owned config object. Runtime
    // settings reconciliation may mutate that object in place.
    this.metadataKey = mcpSessionMetadataKey(cfg);
    this.abortRepairToken = sessionToolRegistry
      .getMcpClientManager?.()
      ?.captureAbortRepairToken?.(serverName);
  }

  /**
   * Replace this session's registered tools for `serverName` with a
   * filtered+decorated copy of `snapshot`. Idempotent: re-apply on
   * `toolsChanged` first removes any prior registration then registers
   * the new set, so a server that hot-removes a tool propagates correctly.
   */
  applyTools(snapshot: readonly DiscoveredMCPTool[]): void {
    this.claimRegistrations();
    this.sessionToolRegistry.removeMcpToolsByServer(this.serverName);
    // Precompute filter Sets once per pass so the per-tool
    // predicate is O(1). Pre-fix `passesSessionFilter` re-scanned the
    // includeTools / excludeTools arrays inside every iteration
    // O(M tools × N filter entries) per pass. Same semantics applied.
    const filter = compileNameFilter(
      this.cfg.includeTools,
      this.cfg.excludeTools,
    );
    let registered = 0;
    for (const tool of snapshot) {
      if (!compiledFilterAccepts(filter, tool.serverToolName)) {
        continue;
      }
      // Per-session metadata and recovery must use the owner of this view,
      // rather than the bootstrap Config that built the shared snapshot.
      const sessionTool = tool.withSessionConfig(
        this.cfg.trust,
        this.cfg.alwaysLoadTools === true,
        this.sessionToolRegistry.getSessionConfig(),
      );
      try {
        this.sessionToolRegistry.registerTool(sessionTool);
        registered += 1;
      } catch (err) {
        debugLogger.error(
          `SessionMcpView[${this.sessionId}/${this.serverName}] failed to register tool ${tool.serverToolName}: ${String(
            err instanceof Error ? err.message : err,
          )}`,
        );
      }
    }
    // Pre-fix this string contained literal "N" instead
    // of an interpolation; operators saw a meaningless placeholder.
    debugLogger.debug(
      `SessionMcpView[${this.sessionId}/${this.serverName}] applied ${snapshot.length} tools (filtered to ${registered} registered)`,
    );
  }

  /**
   * Replace this session's registered prompts for `serverName` with
   * `snapshot`. Apply the same `excludeTools` / `includeTools`
   * filter the tool path uses. Pre-fix prompts were
   * registered unconditionally — a session restricting tools to a
   * subset still received every prompt the server advertised, AND
   * each prompt's bound `invoke` closure over the pool's shared
   * `Client` reached the same server state/credentials as the
   * more-trusted sibling. Now the filter rejects prompts the
   * session has explicitly excluded; un-listed prompts pass when
   * `includeTools` is unset (matching the tool path's lenient default).
   *
   * Note: prompts carry a bound `invoke` closure over the pool's
   * shared `Client`. When the pool reconnects (new client instance),
   * the snapshot is re-emitted via `promptsChanged`, and this method
   * re-registers with the new bound invokes — stale invokes from a
   * prior generation are dropped via `removePromptsByServer`.
   */
  applyPrompts(snapshot: readonly DiscoveredMCPPrompt[]): void {
    this.claimRegistrations();
    this.sessionPromptRegistry.removePromptsByServer(this.serverName);
    // Same Set precompute as applyTools.
    const filter = compileNameFilter(
      this.cfg.includeTools,
      this.cfg.excludeTools,
    );
    let registered = 0;
    for (const prompt of snapshot) {
      if (!compiledFilterAccepts(filter, prompt.name)) {
        continue;
      }
      try {
        this.sessionPromptRegistry.registerPrompt(prompt);
        registered += 1;
      } catch (err) {
        debugLogger.error(
          `SessionMcpView[${this.sessionId}/${this.serverName}] failed to register prompt ${prompt.name}: ${String(
            err instanceof Error ? err.message : err,
          )}`,
        );
      }
    }
    debugLogger.debug(
      `SessionMcpView[${this.sessionId}/${this.serverName}] applied ${snapshot.length} prompts (filtered to ${registered} registered)`,
    );
  }

  /**
   * Replace this session's registered resources for `serverName` with
   * `snapshot`. Idempotent (removes prior registration first), mirroring
   * `applyPrompts` / `applyTools` so a hot-changed or reconnected server
   * propagates correctly.
   *
   * Unlike `applyTools` / `applyPrompts`, resources are NOT run through the
   * `includeTools` / `excludeTools` filter: those knobs match tool (and
   * prompt) NAMES, whereas a resource's identity is its URI. Filtering URIs
   * by a tool-name allow/deny list is semantically meaningless and would
   * only ever drop a resource whose URI coincidentally equalled a filtered
   * tool name. The full set is fanned out to every session.
   *
   * An EMPTY snapshot is a no-op (does not clear): `discoverAndReturn` /
   * `listMcpResources` swallow a transient `resources/list` failure to `[]`,
   * so on a pool restart the snapshot may be empty because the list call
   * failed, not because the server has no resources. Wiping the session's
   * resources on every failed re-read would be silent data loss. This mirrors
   * the `resources.length > 0` guard in the non-pool `McpClient.discover()`.
   * (`applyTools` / `applyPrompts` keep their pre-existing clear-on-empty
   * behavior — the transient-failure exposure there is out of scope for the
   * resource feature this PR adds.) Trade-off: a server that legitimately
   * drops to zero resources keeps the prior set until a non-empty snapshot.
   */
  applyResources(snapshot: readonly DiscoveredMCPResource[]): void {
    if (snapshot.length === 0) {
      return;
    }
    this.claimRegistrations();
    this.sessionResourceRegistry.removeResourcesByServer(this.serverName);
    for (const resource of snapshot) {
      try {
        this.sessionResourceRegistry.registerResource(resource);
      } catch (err) {
        debugLogger.error(
          `SessionMcpView[${this.sessionId}/${this.serverName}] failed to register resource ${resource.uri}: ${String(
            err instanceof Error ? err.message : err,
          )}`,
        );
      }
    }
    debugLogger.debug(
      `SessionMcpView[${this.sessionId}/${this.serverName}] applied ${snapshot.length} resources`,
    );
  }

  /**
   * Update the session's view of this server's config (e.g. when
   * `/mcp` tweaks `includeTools` at runtime). Re-apply uses the new
   * filter against the most recent snapshot.
   *
   * The caller is responsible for invoking `applyTools` / `applyPrompts` /
   * `applyResources` with the current snapshots when this method returns true.
   * The captured key also detects callers that mutate and resubmit the same
   * config object.
   */
  updateConfig(cfg: MCPServerConfig): boolean {
    const nextKey = mcpSessionMetadataKey(cfg);
    const changed = this.metadataKey !== nextKey;
    this.cfg = cfg;
    this.metadataKey = nextKey;
    return changed;
  }

  /** Capture a weak, session-scoped recovery for a failed shared transport. */
  captureAbortRecovery(): () => Promise<void> {
    const registryRef = new WeakRef(this.sessionToolRegistry);
    const token = this.abortRepairToken;
    const serverName = this.serverName;
    return async () => {
      const registry = registryRef.deref();
      const manager = registry?.getMcpClientManager?.();
      if (
        !registry ||
        !token ||
        !manager?.isAbortRepairTokenCurrent?.(serverName, token)
      ) {
        return;
      }
      // Repair only this server: a full discovery could reconnect another
      // server that the session explicitly disconnected.
      await manager.recoverPooledServerAfterAbort(
        serverName,
        registry.getSessionConfig(),
        token,
      );
    };
  }

  /**
   * Tear down this view's registrations. Called on:
   *   - Session close (full teardown via pool's `releaseSession`)
   *   - `/mcp disable <serverName>` for this session
   *   - Permanent pool entry failure (subscribers should drop the
   *     server from their UI rather than show stale tools)
   *
   * Safe to call multiple times (delegates to idempotent
   * `removeMcpToolsByServer` / `removePromptsByServer`).
   */
  teardown(options?: { preserveAbortRepair?: boolean }): void {
    const manager = this.sessionToolRegistry.getMcpClientManager?.();
    const owners = SessionMcpView.registryOwners.get(this.sessionToolRegistry);
    // A late teardown from an older view must not remove a successor's tools.
    const currentOwner = owners?.get(this.serverName);
    if (currentOwner && currentOwner !== this) return;
    owners?.delete(this.serverName);
    // A user/session release must retire that owner's pending repair even if
    // another session keeps the shared connection alive. A transport failure
    // is different: it drops the view before that repair can reattach it.
    if (!options?.preserveAbortRepair && this.abortRepairToken) {
      manager?.invalidateAbortRepairToken?.(
        this.serverName,
        this.abortRepairToken,
      );
    }
    this.sessionToolRegistry.removeMcpToolsByServer(this.serverName);
    this.sessionPromptRegistry.removePromptsByServer(this.serverName);
    this.sessionResourceRegistry.removeResourcesByServer(this.serverName);
    debugLogger.debug(
      `SessionMcpView[${this.sessionId}/${this.serverName}] torn down`,
    );
  }
}
