/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonClient } from '../DaemonClient.js';
import { readSessionBundle } from './session-bundle.js';
import type {
  DaemonSessionBundleDownload,
  DaemonSessionBundleOptions,
} from './types.js';
import {
  DaemonCapabilityMissingError,
  type DaemonSessionExportFormat,
  type DaemonSessionExportResult,
} from '../types.js';

export class WorkspaceSessionHistory {
  constructor(
    protected readonly client: DaemonClient,
    protected readonly workspaceSelector: string,
  ) {}

  /** Export an active persisted session from this registered workspace. */
  exportSession(
    sessionId: string,
    opts: {
      format?: DaemonSessionExportFormat;
      clientId?: string;
    } = {},
  ): Promise<DaemonSessionExportResult> {
    return this.client.sessionExportRequest(
      `/workspaces/${this.workspaceSelector}/session/${encodeURIComponent(sessionId)}/export`,
      'GET /workspaces/:workspace/session/:id/export',
      opts,
    );
  }

  /** Export an archived persisted session from this registered workspace. */
  exportArchivedSession(
    sessionId: string,
    opts: {
      format?: DaemonSessionExportFormat;
      clientId?: string;
    } = {},
  ): Promise<DaemonSessionExportResult> {
    return this.client.sessionExportRequest(
      `/workspaces/${this.workspaceSelector}/session/${encodeURIComponent(sessionId)}/archive/export`,
      'GET /workspaces/:workspace/session/:id/archive/export',
      opts,
    );
  }

  private async requireCapability(
    capability: string,
    options: DaemonSessionBundleOptions,
  ) {
    options.signal?.throwIfAborted();
    if (options.includeArtifacts !== false) {
      throw new Error(
        'Only session history is supported. Set includeArtifacts to false.',
      );
    }
    const { features, workspaces } =
      await this.client.sessionHistoryCapabilities(options.signal);
    options.signal?.throwIfAborted();
    if (!features.includes(capability)) {
      throw new DaemonCapabilityMissingError(
        capability,
        'unsupported session operation',
      );
    }
    const id = decodeURIComponent(this.workspaceSelector);
    const selected = workspaces?.find((workspace) => workspace.id === id);
    if (
      !options.workspaceGeneration ||
      selected?.workspaceGeneration !== options.workspaceGeneration
    ) {
      throw new Error('Select a currently registered workspace by ID');
    }
  }

  /** Read the preview before consuming or cancelling the original ZIP stream. */
  async exportSessionBundle(
    sessionId: string,
    options: DaemonSessionBundleOptions,
  ): Promise<DaemonSessionBundleDownload> {
    if (!sessionId || sessionId === '.' || sessionId === '..') {
      throw new Error('Expected a session ID');
    }
    await this.requireCapability('workspace_session_bundle_export_v1', options);
    const { workspaceGeneration, signal } = options;
    const query = new URLSearchParams({
      workspaceGeneration,
      includeArtifacts: 'false',
    });
    return this.client.workspaceSessionRequest(
      this.workspaceSelector,
      `/session/${encodeURIComponent(sessionId)}/bundle?${query}`,
      signal,
      (response) => readSessionBundle(response, sessionId),
    );
  }
}
