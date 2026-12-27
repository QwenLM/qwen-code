/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parseOperationGrant } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import type { ManagedMcpControl } from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';

export class ManagedMcpError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

const identifier = /^[A-Za-z0-9._:-]{1,128}$/u;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ManagedMcpError('managed_mcp_invalid');
  return value as Record<string, unknown>;
}

function closed(
  value: Record<string, unknown>,
  fields: readonly string[],
): void {
  if (Object.keys(value).some((key) => !fields.includes(key)))
    throw new ManagedMcpError('managed_mcp_invalid');
}

function positive(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function strings(value: unknown): value is Record<string, string> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value).every((item) => typeof item === 'string')
  );
}

export function parseManagedMcpControl(value: unknown): ManagedMcpControl {
  const control = object(value);
  const key = object(control['sessionKey']);
  closed(key, ['tenantId', 'workspaceId', 'sessionId']);
  if (
    ['tenantId', 'workspaceId', 'sessionId'].some(
      (name) =>
        typeof key[name] !== 'string' || !identifier.test(key[name] as string),
    ) ||
    typeof control['operationId'] !== 'string' ||
    !identifier.test(control['operationId'])
  )
    throw new ManagedMcpError('managed_mcp_invalid');
  const base = ['kind', 'sessionKey', 'operationId'];
  if (control['kind'] === 'mcp-status' || control['kind'] === 'mcp-cancel') {
    closed(control, [...base, 'targetOperationId']);
    if (
      typeof control['targetOperationId'] !== 'string' ||
      !identifier.test(control['targetOperationId'])
    )
      throw new ManagedMcpError('managed_mcp_invalid');
    return structuredClone(control) as unknown as ManagedMcpControl;
  }
  if (
    !['mcp-configure', 'mcp-discover', 'mcp-invoke', 'mcp-release'].includes(
      String(control['kind']),
    ) ||
    typeof control['serverId'] !== 'string' ||
    !identifier.test(control['serverId']) ||
    !positive(control['serverRevision'])
  )
    throw new ManagedMcpError('managed_mcp_invalid');
  const server = [...base, 'serverId', 'serverRevision', 'grant'];
  if (control['kind'] === 'mcp-configure') {
    closed(control, [...server, 'configRevision', 'definitionDigest']);
    if (
      !positive(control['configRevision']) ||
      typeof control['definitionDigest'] !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(control['definitionDigest'])
    )
      throw new ManagedMcpError('managed_mcp_invalid');
  } else {
    if (!positive(control['connectionGeneration']))
      throw new ManagedMcpError('managed_mcp_invalid');
    if (control['kind'] === 'mcp-invoke') {
      closed(control, [
        ...server,
        'configRevision',
        'connectionGeneration',
        'catalogRevision',
        'request',
      ]);
      if (
        !positive(control['configRevision']) ||
        !positive(control['catalogRevision'])
      )
        throw new ManagedMcpError('managed_mcp_invalid');
      const request = object(control['request']);
      if (request['kind'] === 'resource_read') {
        closed(request, ['kind', 'uri']);
        if (typeof request['uri'] !== 'string' || request['uri'].length === 0)
          throw new ManagedMcpError('managed_mcp_invalid');
      } else if (
        request['kind'] === 'tool_call' ||
        request['kind'] === 'prompt_get'
      ) {
        closed(request, ['kind', 'name', 'arguments']);
        if (typeof request['name'] !== 'string' || request['name'].length === 0)
          throw new ManagedMcpError('managed_mcp_invalid');
        object(request['arguments']);
        if (request['kind'] === 'prompt_get' && !strings(request['arguments']))
          throw new ManagedMcpError('managed_mcp_invalid');
      } else throw new ManagedMcpError('managed_mcp_invalid');
    } else if (control['kind'] === 'mcp-discover') {
      closed(control, [...server, 'connectionGeneration', 'revalidate']);
      if (control['revalidate'] !== undefined && control['revalidate'] !== true)
        throw new ManagedMcpError('managed_mcp_invalid');
    } else closed(control, [...server, 'connectionGeneration']);
  }
  try {
    parseOperationGrant(control['grant']);
  } catch {
    throw new ManagedMcpError('managed_mcp_grant_invalid');
  }
  return structuredClone(control) as unknown as ManagedMcpControl;
}
