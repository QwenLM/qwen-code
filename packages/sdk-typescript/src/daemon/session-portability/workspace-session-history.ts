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
} from './types.js';
import {
  DaemonCapabilityMissingError,
  type DaemonSessionExportFormat,
  type DaemonSessionExportResult,
} from '../types.js';

function isOperationId(id: string) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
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
    if (
      typeof options.includeArtifacts !== 'boolean' ||
      (options.includeArtifacts && !filesCapability)
    ) {
      throw new Error(
        'Only session history is supported. Set includeArtifacts to false.',
      );
    }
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
    await this.requireCapability('workspace_session_import_v1', options);
    const results: DaemonSessionImportResult[] = [];
    for (const item of items) {
      options.signal?.throwIfAborted();
      results.push(await this.importSession(item, options));
    }
    return results;
  }

  private async importSession(
    { file, operationId }: DaemonSessionImportItem,
    { workspaceGeneration, idPolicy, signal }: DaemonSessionImportOptions,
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
        includeArtifacts: false,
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
}
