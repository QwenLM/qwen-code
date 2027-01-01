/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { GatewayError } from './errors.js';
import { clampWorkerErrorStatus } from './http-utils.js';
import type {
  JavaWorkspaceApiConfig,
  WorkspaceIsolationClass,
} from './types.js';

export interface RegisterExternalStorageInput {
  readonly tenantId: string;
  readonly providerId: string;
  readonly physicalKey: string;
  readonly registrationRevision: number;
  readonly tenantWorkspaceId: string;
  readonly aliasPath: string;
  readonly mountRoot: string;
  readonly isolationClass: WorkspaceIsolationClass;
  readonly privateOwnerActorId: string;
  readonly ownerSelfRecovery: boolean;
  readonly idempotencyKey: string;
  readonly requestId: string;
}

export interface MaterializeExternalWorkspaceInput {
  readonly tenantId: string;
  readonly registeredAliasId: string;
  readonly displayName: string;
  readonly ownerActorId: string;
  readonly idempotencyKey: string;
  readonly requestId: string;
}

export interface UpdateExternalStorageCapabilitiesInput {
  readonly tenantId: string;
  readonly providerId: string;
  readonly tenantWorkspaceId: string;
  readonly foregroundShellSupported: boolean;
  readonly requestId: string;
}

export interface ManageExternalWorkspaceInput {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly ownerActorId: string;
  readonly operation: 'remove' | 'rename';
  readonly displayName?: string;
  readonly requestId: string;
}

export interface JavaWorkspaceRegistrationClient {
  registerExternalStorage(
    input: RegisterExternalStorageInput,
  ): Promise<Record<string, unknown>>;
  materializeExternalWorkspace(
    input: MaterializeExternalWorkspaceInput,
  ): Promise<Record<string, unknown>>;
  updateExternalStorageCapabilities?(
    input: UpdateExternalStorageCapabilitiesInput,
  ): Promise<Record<string, unknown>>;
  manageExternalWorkspace?(
    input: ManageExternalWorkspaceInput,
  ): Promise<Record<string, unknown>>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_JAVA_RESPONSE_BYTES = 1024 * 1024;

export class HttpJavaWorkspaceClient
  implements JavaWorkspaceRegistrationClient
{
  readonly #baseUrl: string;
  readonly #operatorToken: string;
  readonly #operatorHeaderName: string;
  readonly #timeoutMs: number;

  constructor(config: JavaWorkspaceApiConfig) {
    const trimmed = config.baseUrl.trim().replace(/\/+$/, '');
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error('javaWorkspaceApi.baseUrl must be a valid HTTP(S) URL.');
    }
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username.length > 0 ||
      parsed.password.length > 0 ||
      parsed.search.length > 0 ||
      parsed.hash.length > 0
    ) {
      throw new Error(
        'javaWorkspaceApi.baseUrl must be an HTTP(S) URL without credentials, query, or fragment.',
      );
    }
    if (!config.operatorAuth.token.trim()) {
      throw new Error(
        'javaWorkspaceApi.operatorAuth.token must be a non-empty secret.',
      );
    }
    this.#baseUrl = trimmed;
    this.#operatorToken = config.operatorAuth.token;
    this.#operatorHeaderName =
      config.operatorAuth.headerName?.trim() || 'Authorization';
    this.#timeoutMs = config.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async registerExternalStorage(
    input: RegisterExternalStorageInput,
  ): Promise<Record<string, unknown>> {
    const body = {
      identity: {
        providerId: input.providerId,
        physicalKey: input.physicalKey,
        registrationRevision: input.registrationRevision,
      },
      alias: {
        tenantWorkspaceId: input.tenantWorkspaceId,
        aliasPath: input.aliasPath,
        mountRoot: input.mountRoot,
        isolationClass: input.isolationClass,
        privateOwnerActorId: input.privateOwnerActorId,
        ownerSelfRecovery: input.ownerSelfRecovery,
      },
      idempotencyKey: input.idempotencyKey,
      requestId: input.requestId,
    };
    return this.#postJson(
      '/internal/managed-workspaces/v1/storage:register-external',
      input.tenantId,
      body,
      'java_storage_registration_failed',
    );
  }

  async materializeExternalWorkspace(
    input: MaterializeExternalWorkspaceInput,
  ): Promise<Record<string, unknown>> {
    const body = {
      registeredAliasId: input.registeredAliasId,
      displayName: input.displayName,
      ownerActorId: input.ownerActorId,
      idempotencyKey: input.idempotencyKey,
      requestId: input.requestId,
    };
    return this.#postJson(
      '/internal/managed-workspaces/v1/workspace:materialize-external',
      input.tenantId,
      body,
      'java_workspace_materialization_failed',
    );
  }

  async updateExternalStorageCapabilities(
    input: UpdateExternalStorageCapabilitiesInput,
  ): Promise<Record<string, unknown>> {
    const body = {
      providerId: input.providerId,
      tenantWorkspaceId: input.tenantWorkspaceId,
      foregroundShellSupported: input.foregroundShellSupported,
      requestId: input.requestId,
    };
    return this.#postJson(
      '/internal/managed-workspaces/v1/storage:update-capabilities',
      input.tenantId,
      body,
      'java_storage_capability_update_failed',
    );
  }

  async manageExternalWorkspace(
    input: ManageExternalWorkspaceInput,
  ): Promise<Record<string, unknown>> {
    const body =
      input.operation === 'rename'
        ? {
            workspaceId: input.workspaceId,
            ownerActorId: input.ownerActorId,
            operation: 'rename',
            displayName: input.displayName ?? '',
            requestId: input.requestId,
          }
        : {
            workspaceId: input.workspaceId,
            ownerActorId: input.ownerActorId,
            operation: 'remove',
            requestId: input.requestId,
          };
    return this.#postJson(
      '/internal/managed-workspaces/v1/workspace:manage-external',
      input.tenantId,
      body,
      'java_workspace_management_failed',
    );
  }

  async #postJson(
    routePath: string,
    tenantId: string,
    payload: unknown,
    errorCode: string,
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Cache-Control': 'no-store',
      'X-Qwen-Tenant-Id': tenantId,
    };
    if (this.#operatorHeaderName.toLowerCase() === 'authorization') {
      headers['Authorization'] = `Bearer ${this.#operatorToken}`;
    } else {
      headers[this.#operatorHeaderName] = this.#operatorToken;
    }

    let response: Response;
    try {
      response = await fetch(`${this.#baseUrl}${routePath}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        redirect: 'manual',
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      throw new GatewayError(
        503,
        errorCode,
        `Failed to reach Managed Agent Server at ${routePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (response.status >= 300 && response.status < 400) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancellation failures on rejected redirects.
      }
      throw new GatewayError(
        502,
        'java_redirect_refused',
        `Managed Agent Server attempted an HTTP ${response.status} redirect for ${routePath}.`,
      );
    }

    const rawText = await readBoundedFetchText(
      response,
      MAX_JAVA_RESPONSE_BYTES,
      errorCode,
      routePath,
    );

    let parsed: Record<string, unknown> = {};
    if (rawText.trim().length > 0) {
      try {
        const value: unknown = JSON.parse(rawText);
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          parsed = value as Record<string, unknown>;
        }
      } catch {
        // Leave parsed empty; status check below will handle non-2xx or invalid body.
      }
    }

    if (!response.ok) {
      const upstreamError =
        parsed['error'] &&
        typeof parsed['error'] === 'object' &&
        !Array.isArray(parsed['error'])
          ? (parsed['error'] as Record<string, unknown>)
          : null;
      const upstreamMessage =
        typeof upstreamError?.['message'] === 'string'
          ? upstreamError['message']
          : `Managed Agent Server returned HTTP ${response.status} for ${routePath}.`;
      const upstreamCode =
        typeof upstreamError?.['code'] === 'string'
          ? upstreamError['code']
          : errorCode;
      throw new GatewayError(
        clampWorkerErrorStatus(response.status, 502),
        upstreamCode,
        upstreamMessage,
      );
    }

    return parsed;
  }
}

async function readBoundedFetchText(
  response: Response,
  maxBytes: number,
  errorCode: string,
  routePath: string,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    return '';
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new GatewayError(
          502,
          errorCode,
          `Managed Agent Server response for ${routePath} exceeded size limit.`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}
