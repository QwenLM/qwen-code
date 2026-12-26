/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CallableTool } from '@google/genai';
import * as cfgMod from '../config/config.js';
import { BUNDLED_GENERATED_UI_SERVER as BUNDLED } from '../config/generated-ui.js';
import type { WorkspaceSessionCache } from '../config/workspace-session-cache.js';
import { raceWithAbort } from '../utils/race-with-abort.js';
import * as mcp from './mcp-client.js';
import * as mt from './mcp-tool.js';
import type { ToolRegistry } from './tool-registry.js';

type PoolRes =
  | { status: 'connected'; connection: { client: mcp.McpClient } }
  | { status: 'failed'; error: unknown }
  | { status: 'superseded' };
export interface DeferredStaticHost {
  readonly cliConfig: cfgMod.Config;
  readonly toolRegistry: ToolRegistry;
  getServers(): Record<string, cfgMod.MCPServerConfig>;
  getServerConfig(n: string): cfgMod.MCPServerConfig | undefined;
  getLiveClient(n: string): mcp.McpClient | undefined;
  bindPooled?(n: string, c: cfgMod.MCPServerConfig): Promise<PoolRes>;
  discoverDirect(n: string): Promise<void>;
  purgeServer(n: string): void;
}
const STUB = {
  tool: async () => ({ functionDeclarations: [] }),
  callTool: async () => Promise.reject(new Error('Static MCP stub.')),
} as CallableTool;
const rec = (v: unknown) =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : void 0;
const allow = (c: cfgMod.Config, n: string, cfg?: cfgMod.MCPServerConfig) =>
  !!cfg &&
  c.isTrustedFolder?.() !== false &&
  !c.isMcpServerDisabled?.(n) &&
  !c.isMcpServerPendingApproval?.(n);

export class DeferredStaticMcpState {
  private readonly servers = new Set<string>();
  private readonly inFlight = new Map<string, Promise<mcp.McpClient>>();
  private epoch = 0;
  has = (n: string): boolean => this.servers.has(n);
  delete = (n: string): boolean => (
    this.inFlight.delete(n),
    this.servers.delete(n)
  );
  clear(): void {
    this.epoch += 1;
    this.servers.clear();
    this.inFlight.clear();
  }
  reconcile(h: DeferredStaticHost): void {
    const { CONNECTED, DISCONNECTED } = mcp.MCPServerStatus;
    for (const n of [...this.servers]) {
      if (this.inFlight.has(n)) continue;
      this.servers.delete(n);
      if (h.getLiveClient(n)?.getStatus() === CONNECTED) continue;
      h.purgeServer(n);
      if (!h.toolRegistry.mcpStatusIsolated)
        mcp.updateMCPServerStatus(n, DISCONNECTED);
    }
  }
  register(h: DeferredStaticHost, cache?: WorkspaceSessionCache): string[] {
    const { cliConfig: c, toolRegistry: reg } = h;
    if (!c.isDeferMcpDiscoveryEnabled?.()) return [];
    if (c.getShellExecutionSandbox?.() || c.isProvisionalWorkspace?.())
      return [];
    const out: string[] = [];
    for (const [n, cfg] of Object.entries(h.getServers())) {
      if (n === BUNDLED || !cfg.extensionName || !allow(c, n, cfg)) continue;
      if (cfgMod.isSdkMcpServerConfig(cfg)) continue;
      const list = cache?.getCompiledStaticMcpToolSchemas?.(
        cfg.extensionName,
        n,
      );
      if (!list?.length) continue;
      const call = (sig?: AbortSignal) => this.connect(h, n, sig);
      const dc: mt.McpDirectClient = {
        callTool: (p, o) =>
          call(o?.signal).then((cl) => cl.getDirectClient().callTool(p, o)),
        readResource: (p, o) =>
          call(o?.signal).then(
            (cl) =>
              cl.getDirectClient().readResource?.(p, o) ??
              cl.readResource(p.uri, { signal: o?.signal }),
          ),
      };
      const tools: mt.DiscoveredMCPTool[] = [];
      for (const raw of list) {
        const row = rec(raw);
        const name = row && typeof row['name'] === 'string' ? row['name'] : '';
        if (!row || !name || !mcp.isEnabled({ name }, n, cfg)) continue;
        const meta = rec(row['_meta']);
        const rv = rec(meta?.['ui'])?.['visibility'];
        const vis = Array.isArray(rv)
          ? rv.filter((x): x is string => typeof x === 'string')
          : void 0;
        if (vis && !vis.includes('model') && !vis.includes('app')) continue;
        const sc = row['inputSchema'] ??
          row['parametersJsonSchema'] ?? { type: 'object', properties: {} };
        const desc =
          typeof row['description'] === 'string' ? row['description'] : '';
        tools.push(
          new mt.DiscoveredMCPTool(
            STUB,
            n,
            name,
            desc,
            sc,
            cfg.trust,
            void 0,
            c,
            dc,
            cfg.timeout ?? mcp.MCP_DEFAULT_TIMEOUT_MSEC,
            c.getMcpToolIdleTimeoutMs?.(),
            rec(row['annotations']) as mt.McpToolAnnotations | undefined,
            cfg.alwaysLoadTools === true,
            Boolean(cfg.command),
            meta ? mcp.getMcpAppResourceUri({ _meta: meta }) : void 0,
            void 0,
            cfg,
            vis,
            row['outputSchema'],
          ),
        );
      }
      if (!tools.length) continue;
      reg.removeMcpToolsByServer(n);
      tools.forEach((t) => reg.registerTool(t));
      this.servers.add(n);
      out.push(n);
      if (!reg.mcpStatusIsolated)
        mcp.updateMCPServerStatus(n, mcp.MCPServerStatus.CONNECTED);
    }
    return out;
  }
  private connect(h: DeferredStaticHost, n: string, sig?: AbortSignal) {
    return raceWithAbort(sig, () => {
      const ON = mcp.MCPServerStatus.CONNECTED;
      const live = h.getLiveClient(n);
      if (live?.getStatus() === ON) return Promise.resolve(live);
      const cur = this.inFlight.get(n);
      if (cur) return cur;
      const ep = this.epoch;
      const fail = () => new Error(`MCP server '${n}' unavailable.`);
      const p = (async () => {
        const cfg = h.getServerConfig(n);
        if (!cfg || !allow(h.cliConfig, n, cfg)) throw fail();
        const cl = h.bindPooled
          ? await h.bindPooled(n, cfg).then((r) => {
              if (r.status === 'connected') return r.connection.client;
              throw r.status === 'failed' ? r.error : fail();
            })
          : (await h.discoverDirect(n), h.getLiveClient(n));
        if (ep !== this.epoch || cl?.getStatus() !== ON) throw fail();
        this.servers.delete(n);
        return cl;
      })().finally(() => {
        if (this.inFlight.get(n) === p) this.inFlight.delete(n);
      });
      p.catch(() => {});
      this.inFlight.set(n, p);
      return p;
    });
  }
}
