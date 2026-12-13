/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HttpAcpBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import { translateAndCheckAbsoluteWorkspacePath } from '@qwen-code/acp-bridge/workspacePaths';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { MAX_WORKSPACE_PATH_LENGTH } from '../fs/paths.js';
import { isObject } from './json-rpc.js';

export type PermissionResponse = Parameters<
  HttpAcpBridge['respondToSessionPermission']
>[2];
export type AddSessionArtifactInput = Parameters<
  HttpAcpBridge['addSessionArtifact']
>[1];

export const INVALID_PERMISSION_OUTCOME_ERROR =
  '`outcome` must be `{ outcome: "cancelled" }` or `{ outcome: "selected", optionId: string }`';

export class AcpParamError extends Error {}

export function parseOptionalPositiveInteger(
  value: unknown,
  fallback: number,
  max: number,
): number | null {
  if (value === undefined) return fallback;
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > max
  ) {
    return null;
  }
  return value;
}

export function parseOptionalSafeIntegerInRange(
  value: unknown,
  min: number,
  max: number,
): number | null | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    return null;
  }
  return value;
}

/**
 * Validate an optional `cwd` param the same way the REST `POST /session`
 * route does: when present it must be a string, ≤ PATH_MAX, and absolute.
 * Closes the body-amplification DoS the REST code documents. Returns the
 * bound workspace when omitted.
 */
// Exported for the sandbox-translation wiring test — this is the entry
// point for every ACP JSON-RPC `cwd` (#7139).
export function parseOptionalWorkspaceCwd(
  params: Record<string, unknown>,
  boundWorkspace: string,
): string {
  if (!('cwd' in params) || params['cwd'] === undefined) return boundWorkspace;
  const cwd = params['cwd'];
  if (typeof cwd !== 'string') {
    throw new AcpParamError(
      '`cwd` must be a string absolute path when provided',
    );
  }
  if (cwd.length > MAX_WORKSPACE_PATH_LENGTH) {
    throw new AcpParamError(
      `\`cwd\` exceeds the ${MAX_WORKSPACE_PATH_LENGTH}-character limit`,
    );
  }
  // #7139: the shared helper maps a Windows-shaped cwd to its container
  // bind mount before the (platform-aware) absolute-path check — same as
  // the REST route.
  const sandboxCwd = translateAndCheckAbsoluteWorkspacePath(cwd);
  if (sandboxCwd === null) {
    throw new AcpParamError('`cwd` must be an absolute path when provided');
  }
  return sandboxCwd;
}

/** Validate a `session/prompt` body before it reaches the bridge/agent. */
export function validatePrompt(params: Record<string, unknown>): void {
  const prompt = params['prompt'];
  if (!Array.isArray(prompt) || prompt.length === 0) {
    throw new AcpParamError(
      '`prompt` is required and must be a non-empty array of content blocks',
    );
  }
  if (
    !prompt.every(
      (b) => typeof b === 'object' && b !== null && !Array.isArray(b),
    )
  ) {
    throw new AcpParamError('each `prompt` element must be an object');
  }
}

export function parsePermissionResponse(
  params: Record<string, unknown>,
): PermissionResponse {
  const outcome = params['outcome'];
  if (!isObject(outcome)) {
    throw new AcpParamError(INVALID_PERMISSION_OUTCOME_ERROR);
  }
  if (outcome['outcome'] !== 'cancelled') {
    if (
      outcome['outcome'] !== 'selected' ||
      typeof outcome['optionId'] !== 'string' ||
      outcome['optionId'].length === 0
    ) {
      throw new AcpParamError(INVALID_PERMISSION_OUTCOME_ERROR);
    }
  }

  // Whitelist only the fields the bridge contract defines — a rebuilt `outcome`
  // carrying just its validated keys, plus the ACP-reserved `_meta` passthrough
  // — rather than forwarding client-supplied keys. The previous copy-all let a
  // client inject arbitrary top-level args AND extra `outcome` sub-fields (e.g.
  // `{ outcome: { outcome: 'selected', optionId: 'allow', force: true } }`) into
  // the server-side bridge call; harmless today since the bridge reads only the
  // discriminant + optionId, but a needless client-controlled surface.
  const cleanOutcome =
    outcome['outcome'] === 'cancelled'
      ? { outcome: 'cancelled' as const }
      : { outcome: 'selected' as const, optionId: outcome['optionId'] };
  const response: Record<string, unknown> = { outcome: cleanOutcome };
  // `answers` is the one non-ACP permission-response field the bridge honours
  // (AskUserQuestion). Forward it under the same shape the bridge validates —
  // string-valued map; drop malformed values rather than forwarding junk.
  const answers = params['answers'];
  if (answers !== undefined) {
    if (
      isObject(answers) &&
      Object.values(answers).every((value) => typeof value === 'string')
    ) {
      response['answers'] = answers;
    } else {
      writeStderrLine(
        'qwen serve: /acp session/permission dropping invalid `answers` (expected an object map of string values)',
      );
    }
  }
  if (isObject(params['_meta'])) {
    response['_meta'] = params['_meta'];
  }
  return response as PermissionResponse;
}

export function pickSessionArtifactInput(
  params: Record<string, unknown>,
): AddSessionArtifactInput {
  const {
    title,
    kind,
    storage,
    description,
    workspacePath,
    managedId,
    url,
    mimeType,
    sizeBytes,
    metadata,
    retention,
    clientRetained,
    turnId,
  } = params;

  return {
    title,
    kind,
    storage,
    description,
    workspacePath,
    managedId,
    url,
    mimeType,
    sizeBytes,
    metadata,
    retention,
    clientRetained,
    turnId,
  } as AddSessionArtifactInput;
}
