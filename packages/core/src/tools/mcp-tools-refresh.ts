/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DiscoveredMCPTool } from './mcp-tool.js';

/**
 * Re-lists one MCP connection's tools after `notifications/tools/list_changed`.
 *
 * The client waits for one refresh at a time. Changes during that wait or
 * during initial discovery queue one follow-up. The client's discovery timeout
 * can end the wait while the SDK request is still in flight. Results that
 * arrive after a timeout or {@link close} are discarded.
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
