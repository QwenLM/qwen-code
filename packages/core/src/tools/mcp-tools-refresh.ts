/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DiscoveredMCPTool } from './mcp-tool.js';

/**
 * Re-lists one MCP connection's tools after `notifications/tools/list_changed`.
 *
 * One listing runs at a time. A notification that arrives while one runs, or
 * before the owner has applied the connection's initial discovery, costs one
 * more listing afterwards, so the last listing applied always started after
 * the last notification. A listing that ends after {@link close} is dropped.
 */
export class McpToolsRefresh {
  private apply?: (tools: DiscoveredMCPTool[]) => void;
  private listing = false;
  private pending = false;
  private closed = false;

  constructor(
    private readonly listTools: () => Promise<DiscoveredMCPTool[]>,
    private readonly onError: (error: unknown) => void,
  ) {}

  /** The server reported a change. Never throws. */
  notify(): void {
    this.pending = true;
    this.startIfDue();
  }

  /** A listing the owner applies itself, such as the initial discovery, starts now. */
  listingStarted(): void {
    this.pending = false;
  }

  /**
   * Called by the owner once it has applied a discovery result: later
   * listings go to `apply`, starting with one for any change already pending.
   */
  install(apply: (tools: DiscoveredMCPTool[]) => void): void {
    this.apply = apply;
    this.startIfDue();
  }

  close(): void {
    this.closed = true;
  }

  private startIfDue(): void {
    if (this.closed || !this.apply || this.listing || !this.pending) return;
    this.listing = true;
    this.pending = false;
    void this.run();
  }

  private async run(): Promise<void> {
    try {
      const tools = await this.listTools();
      if (!this.closed) this.apply?.(tools);
    } catch (error) {
      if (!this.closed) this.onError(error);
    } finally {
      this.listing = false;
    }
    this.startIfDue();
  }
}
