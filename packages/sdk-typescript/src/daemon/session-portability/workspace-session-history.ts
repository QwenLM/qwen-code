/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonClient } from '../DaemonClient.js';
import { DaemonHttpError } from '../DaemonHttpError.js';
import { readSessionBundle } from './session-bundle.js';
import type {
  DaemonSessionBundleDownload,
  DaemonSessionBundleOptions,
  DaemonSessionImportItem,
  DaemonSessionImportOptions,
  DaemonSessionImportResult,
  DaemonSessionTransferOptions,
  DaemonSessionTransferResult,
  DaemonSessionTransferTarget,
} from './types.js';
import {
  DaemonCapabilityMissingError,
  type DaemonSessionExportFormat,
  type DaemonSessionExportResult,
} from '../types.js';

function isOperationId(id: string) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

function isLinkName(name: string) {
  return (
    typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)
  );
}

function nonempty(value: string) {
  return typeof value === 'string' && value.length > 0;
}

function importFailure(
  operationId: string,
  error: DaemonHttpError,
): DaemonSessionImportResult {
  const body = error.body as
    | { code?: string; error?: string; retryable?: boolean }
    | undefined;
  return {
    operationId,
    status: 'failed',
    error: {
      code: body?.code ?? 'session_import_failed',
      message: typeof body?.error === 'string' ? body.error : error.message,
      retryable: body?.retryable,
    },
  };
}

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
    filesCapability?: string,
  ) {
    options.signal?.throwIfAborted();
    if (typeof options.includeArtifacts !== 'boolean')
      throw new Error('Set includeArtifacts to true or false.');
    const { features, workspaces } =
      await this.client.sessionHistoryCapabilities(options.signal);
    options.signal?.throwIfAborted();
    if (
      options.includeArtifacts &&
      filesCapability &&
      !features.includes(filesCapability)
    ) {
      throw new DaemonCapabilityMissingError(
        filesCapability,
        'unsupported session file transfer',
      );
    }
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
    await this.requireCapability(
      'workspace_session_bundle_export_v1',
      options,
      'workspace_session_bundle_export_files_v1',
    );
    const { workspaceGeneration, signal } = options;
    const query = new URLSearchParams({
      workspaceGeneration,
      includeArtifacts: String(options.includeArtifacts),
    });
    return this.client.workspaceSessionRequest(
      this.workspaceSelector,
      `/session/${encodeURIComponent(sessionId)}/bundle?${query}`,
      { headers: { Accept: 'application/zip' }, signal },
      (response) =>
        readSessionBundle(response, sessionId, options.includeArtifacts),
    );
  }

  /** Upload one file at a time and keep results in input order. */
  async importSessions(
    items: readonly DaemonSessionImportItem[],
    options: DaemonSessionImportOptions,
  ): Promise<DaemonSessionImportResult[]> {
    await this.requireCapability(
      'workspace_session_import_v1',
      options,
      'workspace_session_import_files_v1',
    );
    const results: DaemonSessionImportResult[] = [];
    for (const item of items) {
      options.signal?.throwIfAborted();
      results.push(await this.importSession(item, options));
    }
    return results;
  }

  private async importSession(
    { file, operationId }: DaemonSessionImportItem,
    {
      workspaceGeneration,
      idPolicy,
      includeArtifacts,
      signal,
    }: DaemonSessionImportOptions,
  ): Promise<DaemonSessionImportResult> {
    if (!isOperationId(operationId)) {
      return {
        operationId,
        status: 'failed',
        error: {
          code: 'invalid_operation_id',
          message: 'Expected a session operation ID',
        },
      };
    }
    const body = new FormData();
    body.set(
      'options',
      JSON.stringify({
        workspaceGeneration,
        idPolicy,
        includeArtifacts,
      }),
    );
    body.set('file', file, file.name);
    try {
      const result = await this.client.workspaceSessionRequest(
        this.workspaceSelector,
        '/session-imports',
        { headers: { 'Idempotency-Key': operationId }, body, signal },
        async (response) =>
          (await response.json()) as DaemonSessionImportResult,
      );
      if (result.status && result.status !== 'pending') {
        return this.checkImport(operationId, result);
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (
        error instanceof DaemonHttpError &&
        (error.status < 500 || error.status === 507) &&
        error.status !== 408
      ) {
        return importFailure(operationId, error);
      }
      // A request can commit before its response is lost. Only query its ID.
    }
    try {
      for (;;) {
        const result = await this.getSessionImport(operationId, signal);
        if (result.status !== 'pending' || result.error) return result;
        await new Promise((resolve) => setTimeout(resolve, 500));
        signal?.throwIfAborted();
      }
    } catch {
      signal?.throwIfAborted();
      return {
        operationId,
        status: 'pending',
        error: {
          code: 'session_import_unconfirmed',
          message:
            'Could not confirm import. Check this operation before retrying.',
          retryable: true,
        },
      };
    }
  }

  private checkImport(operationId: string, result: DaemonSessionImportResult) {
    if (
      result.operationId !== operationId ||
      !['succeeded', 'pending', 'failed'].includes(result.status) ||
      (result.status === 'succeeded' &&
        (!result.sessionId ||
          !result.workspaceCwd ||
          typeof result.sessionId !== 'string' ||
          typeof result.workspaceCwd !== 'string' ||
          result.workspaceId !== decodeURIComponent(this.workspaceSelector)))
    ) {
      throw new Error('Invalid session import receipt');
    }
    return result;
  }

  async getSessionImport(
    operationId: string,
    signal?: AbortSignal,
  ): Promise<DaemonSessionImportResult> {
    if (!isOperationId(operationId))
      throw new Error('Expected a session operation ID');
    const result =
      await this.client.workspaceJsonRequest<DaemonSessionImportResult>(
        this.workspaceSelector,
        `/session-imports/${operationId}`,
        'GET /workspaces/:workspace/session-imports/:operationId',
        { mode: 'rest', signal },
      );
    return this.checkImport(operationId, result);
  }

  private readTransfer<T>(path: string, label: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (['', '.', '..'].includes(this.workspaceSelector))
      throw new Error('Expected a workspace ID');
    return this.client.workspaceJsonRequest<T>(
      this.workspaceSelector,
      path,
      'GET /workspaces/:workspace' + label,
      { mode: 'rest', signal },
    );
  }

  async listSessionTransferLinks(signal?: AbortSignal): Promise<string[]> {
    const result = await this.readTransfer<{ links: string[] }>(
      '/session-transfer-targets',
      '/session-transfer-targets',
      signal,
    );
    if (!Array.isArray(result?.links) || !result.links.every(isLinkName))
      throw new Error('Invalid session transfer links');
    return result.links;
  }

  async discoverSessionTransferTarget(
    linkName: string,
    signal?: AbortSignal,
  ): Promise<DaemonSessionTransferTarget> {
    if (!isLinkName(linkName)) throw new Error('Expected a transfer link name');
    const result = await this.readTransfer<DaemonSessionTransferTarget>(
      '/session-transfer-targets/' + linkName,
      '/session-transfer-targets/:link',
      signal,
    );
    if (
      !nonempty(result?.receiverId) ||
      !Array.isArray(result.workspaces) ||
      !result.workspaces.every(
        (w) =>
          nonempty(w?.workspaceId) &&
          nonempty(w.workspaceCwd) &&
          nonempty(w.workspaceGeneration),
      )
    ) {
      throw new Error('Invalid session transfer target');
    }
    return result;
  }

  /** On connection loss query the operation first. Repeat the same move to resume pending cleanup. */
  async moveSessionToDaemon(
    sessionId: string,
    {
      operationId,
      signal,
      workspaceGeneration,
      linkName,
      receiverId,
      targetWorkspaceId,
      targetWorkspaceGeneration,
      includeArtifacts,
    }: DaemonSessionTransferOptions,
  ): Promise<DaemonSessionTransferResult> {
    if (!isOperationId(operationId))
      throw new Error('Expected a session operation ID');
    if (
      !nonempty(sessionId) ||
      !isLinkName(linkName) ||
      !nonempty(receiverId) ||
      !nonempty(targetWorkspaceId) ||
      !nonempty(targetWorkspaceGeneration)
    ) {
      throw new Error('Expected a session and transfer destination');
    }
    await this.requireCapability('workspace_session_transfer_v1', {
      workspaceGeneration,
      includeArtifacts,
      signal,
    });
    const result = await this.client.workspaceSessionRequest(
      this.workspaceSelector,
      '/session-transfers',
      {
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': operationId,
        },
        body: JSON.stringify({
          sessionId,
          workspaceGeneration,
          linkName,
          receiverId,
          targetWorkspaceId,
          targetWorkspaceGeneration,
          includeArtifacts,
        }),
        signal,
      },
      async (response) =>
        (await response.json()) as DaemonSessionTransferResult,
    );
    if (
      result?.sessionId !== sessionId ||
      result.linkName !== linkName ||
      result.receiverId !== receiverId ||
      result.workspaceId !== targetWorkspaceId ||
      result.includeArtifacts !== includeArtifacts
    ) {
      throw new Error('Invalid session transfer destination');
    }
    return this.checkTransfer(operationId, result);
  }

  /** Read the receipt without retrying the upload or removing source data. */
  async getSessionTransferStatus(
    operationId: string,
    signal?: AbortSignal,
  ): Promise<DaemonSessionTransferResult> {
    if (!isOperationId(operationId))
      throw new Error('Expected a session operation ID');
    const result = await this.readTransfer<DaemonSessionTransferResult>(
      '/session-transfers/' + operationId,
      '/session-transfers/:operationId',
      signal,
    );
    return this.checkTransfer(operationId, result);
  }

  private checkTransfer(
    operationId: string,
    result: DaemonSessionTransferResult,
  ) {
    if (
      result?.operationId !== operationId ||
      result.sourceWorkspaceId !== decodeURIComponent(this.workspaceSelector) ||
      !nonempty(result.sessionId) ||
      !nonempty(result.workspaceId) ||
      !isLinkName(result.linkName) ||
      !nonempty(result.receiverId) ||
      typeof result.includeArtifacts !== 'boolean' ||
      ![
        'awaiting_confirmation',
        'cleanup_pending',
        'completed',
        'source_changed',
        'target_changed',
        'failed',
      ].includes(result.status) ||
      !Array.isArray(result.artifacts) ||
      !result.artifacts.every(
        (a) =>
          nonempty(a?.artifactId) &&
          nonempty(a.status) &&
          ['retained', 'released', 'pending'].includes(a.source) &&
          (a.source !== 'released' ||
            (result.includeArtifacts && a.status === 'restored')) &&
          (a.source !== 'pending' || result.status !== 'completed') &&
          (a.reason === undefined || typeof a.reason === 'string'),
      )
    ) {
      throw new Error('Invalid session transfer receipt');
    }
    return result;
  }
}
