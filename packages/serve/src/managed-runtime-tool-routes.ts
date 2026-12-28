/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type express from 'express';
import type { Application } from 'express';
import {
  authorizeManagedRuntime,
  handleManagedRuntimeJsonError,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
  nameManagedRuntimeIncarnation,
  OWNED_MANAGED_RUNTIME_ROUTES,
  type ManagedRuntimeAttestationIdentity,
  type ManagedRuntimeRequestIdentity,
} from './managed-runtime-attestation-contract.js';
import {
  ManagedToolConflictError,
  ManagedToolInvalidError,
  ManagedToolUnavailableError,
  type ManagedToolExecutor,
  ManagedMcpToolUnknownError,
  type ManagedToolReference,
} from './managed-runtime-tool-executor.js';
import {
  MANAGED_SHELL_ENVIRONMENT_FIELD,
  MANAGED_SHELL_ENVIRONMENT_HEADER,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-environment.js';
import { CONFINEMENT_DENIED } from './managed-private-root.js';
import { ManagedMcpError } from './managed-mcp-control.js';
import { MANAGED_RUNTIME_FENCE_ROUTE } from './managed-runtime-route-definitions.js';

const REFERENCE_KEYS = Object.freeze([
  'argsDigest',
  'callId',
  'promptId',
  'sessionId',
] as const);

const INVALID_MESSAGE = 'Managed Runtime tool request is invalid.';

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function parseReference(value: unknown): ManagedToolReference | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const keys = Object.keys(value).sort();
  if (
    keys.length !== REFERENCE_KEYS.length ||
    !keys.every((key, index) => key === REFERENCE_KEYS[index])
  ) {
    return null;
  }
  const reference = value as Record<string, unknown>;
  if (
    !isNonEmptyString(reference['sessionId']) ||
    !isNonEmptyString(reference['promptId']) ||
    !isNonEmptyString(reference['callId']) ||
    !isNonEmptyString(reference['argsDigest'])
  ) {
    return null;
  }
  return reference as unknown as ManagedToolReference;
}

function parseClosedBody(
  value: unknown,
  requiredKeys: readonly string[],
  optionalKeys: readonly string[] = [],
): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const body = value as Record<string, unknown>;
  if (body['protocolVersion'] !== 2) {
    return null;
  }
  const allowed = new Set([...requiredKeys, ...optionalKeys]);
  if (Object.keys(body).some((key) => !allowed.has(key))) {
    return null;
  }
  if (requiredKeys.some((key) => !(key in body))) {
    return null;
  }
  return body;
}

/**
 * The Broker marks a request whose input carries an environment. A Worker that
 * predates the field refuses the unknown marker instead of running the command
 * without its environment.
 */
export function admitsShellEnvironmentMarker(
  body: Readonly<Record<string, unknown>>,
): boolean {
  return (
    body['shellEnvironment'] ===
    (Object.hasOwn(body['input'] as object, MANAGED_SHELL_ENVIRONMENT_FIELD)
      ? true
      : undefined)
  );
}

/** Tells the Broker that a refusal by this Worker is not about the marker. */
export const advertiseShellEnvironment: express.RequestHandler = (
  _req,
  res,
  next,
) => {
  res.setHeader(MANAGED_SHELL_ENVIRONMENT_HEADER, '1');
  next();
};

function invalid(res: express.Response): void {
  res.status(400).json({
    code: 'managed_runtime_attestation_invalid',
    error: INVALID_MESSAGE,
  });
}

/** Mounts the v2 execute/status/cancel routes with the shared discipline. */
export function registerManagedRuntimeToolRoutes(
  app: Application,
  identity: ManagedRuntimeRequestIdentity &
    Pick<ManagedRuntimeAttestationIdentity, 'runtimeIncarnation'>,
  executor: ManagedToolExecutor,
): void {
  const routes = new Map(
    OWNED_MANAGED_RUNTIME_ROUTES.filter((route) => route.key !== 'attest').map(
      (route) => [route.key, route],
    ),
  );

  app.post(
    routes.get('execute')!.path,
    managedRuntimeNoStore,
    advertiseShellEnvironment,
    authorizeManagedRuntime(identity),
    nameManagedRuntimeIncarnation(identity),
    managedRuntimeJsonBody(routes.get('execute')!.requestBodyLimitBytes),
    async (req: express.Request, res: express.Response) => {
      const body = parseClosedBody(
        req.body,
        ['protocolVersion', 'reference', 'toolName', 'input'],
        ['shellEnvironment'],
      );
      const reference = body && parseReference(body['reference']);
      const toolName = body?.['toolName'];
      const input = body?.['input'];
      if (
        !body ||
        !reference ||
        !isNonEmptyString(toolName) ||
        !input ||
        typeof input !== 'object' ||
        Array.isArray(input) ||
        !admitsShellEnvironmentMarker(body)
      ) {
        invalid(res);
        return;
      }
      if (!executor.hasTool(toolName)) {
        res.status(409).json({
          code: executor.isConfined
            ? CONFINEMENT_DENIED
            : 'managed_runtime_identity_conflict',
          error: 'Managed Runtime does not admit this tool.',
        });
        return;
      }
      try {
        const result = await executor.execute(
          reference,
          toolName,
          input as Record<string, unknown>,
        );
        res.status(200).json({ protocolVersion: 2, state: 'settled', result });
      } catch (error) {
        if (error instanceof ManagedMcpError) {
          res.status(400).json({ code: error.code });
          return;
        }
        if (error instanceof ManagedMcpToolUnknownError) {
          res.status(200).json({ protocolVersion: 2, state: 'unknown' });
          return;
        }
        if (error instanceof ManagedToolInvalidError) {
          invalid(res);
          return;
        }
        if (
          error instanceof ManagedToolConflictError ||
          error instanceof ManagedToolUnavailableError
        ) {
          res.status(409).json({ code: error.code, error: error.message });
          return;
        }
        throw error;
      }
    },
    handleManagedRuntimeJsonError,
  );

  app.post(
    routes.get('status')!.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    nameManagedRuntimeIncarnation(identity),
    managedRuntimeJsonBody(routes.get('status')!.requestBodyLimitBytes),
    (req: express.Request, res: express.Response) => {
      const body = parseClosedBody(
        req.body,
        ['protocolVersion', 'reference'],
        ['afterSequence'],
      );
      const reference = body && parseReference(body['reference']);
      const afterSequence = body?.['afterSequence'];
      if (
        !body ||
        !reference ||
        (afterSequence !== undefined &&
          (typeof afterSequence !== 'number' ||
            !Number.isSafeInteger(afterSequence) ||
            afterSequence < 0))
      ) {
        invalid(res);
        return;
      }
      try {
        const view = executor.status(reference);
        if (!view) {
          res.status(200).json({ protocolVersion: 2, state: 'unknown' });
          return;
        }
        res.status(200).json({
          protocolVersion: 2,
          state: view.state,
          ...(view.state === 'settled' ? { result: view.result } : {}),
          lastSequence: view.lastSequence,
        });
      } catch (error) {
        if (error instanceof ManagedToolConflictError) {
          res.status(409).json({ code: error.code, error: error.message });
          return;
        }
        throw error;
      }
    },
    handleManagedRuntimeJsonError,
  );

  app.post(
    routes.get('cancel')!.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    nameManagedRuntimeIncarnation(identity),
    managedRuntimeJsonBody(routes.get('cancel')!.requestBodyLimitBytes),
    (req: express.Request, res: express.Response) => {
      const body = parseClosedBody(req.body, ['protocolVersion', 'reference']);
      const reference = body && parseReference(body['reference']);
      if (!body || !reference) {
        invalid(res);
        return;
      }
      try {
        const view = executor.cancel(reference);
        if (!view) {
          res.status(200).json({ protocolVersion: 2, state: 'unknown' });
          return;
        }
        res.status(200).json({
          protocolVersion: 2,
          state: view.state,
          ...(view.state === 'settled' ? { result: view.result } : {}),
        });
      } catch (error) {
        if (error instanceof ManagedToolConflictError) {
          res.status(409).json({ code: error.code, error: error.message });
          return;
        }
        throw error;
      }
    },
    handleManagedRuntimeJsonError,
  );

  app.post(
    routes.get('acknowledge')!.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    nameManagedRuntimeIncarnation(identity),
    managedRuntimeJsonBody(routes.get('acknowledge')!.requestBodyLimitBytes),
    (req: express.Request, res: express.Response) => {
      const body = parseClosedBody(req.body, ['protocolVersion', 'reference']);
      const reference = body && parseReference(body['reference']);
      if (!body || !reference) {
        invalid(res);
        return;
      }
      try {
        const view = executor.acknowledge(reference);
        if (!view) {
          res.status(200).json({ protocolVersion: 2, state: 'unknown' });
          return;
        }
        res.status(200).json({
          protocolVersion: 2,
          state: view.state,
        });
      } catch (error) {
        if (error instanceof ManagedToolConflictError) {
          res.status(409).json({ code: error.code, error: error.message });
          return;
        }
        throw error;
      }
    },
    handleManagedRuntimeJsonError,
  );
}

/**
 * Mounts the Broker's request to give up a call of a previous process.
 * `evidence` resolves to an identity once nothing of the previous processes
 * can still run, and to undefined when that is not proven.
 */
export function registerManagedRuntimeFenceRoute(
  app: Application,
  identity: ManagedRuntimeRequestIdentity &
    Pick<ManagedRuntimeAttestationIdentity, 'runtimeIncarnation'>,
  executor: ManagedToolExecutor,
  evidence: Promise<string | undefined>,
): void {
  app.post(
    MANAGED_RUNTIME_FENCE_ROUTE.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    nameManagedRuntimeIncarnation(identity),
    managedRuntimeJsonBody(MANAGED_RUNTIME_FENCE_ROUTE.requestBodyLimitBytes),
    async (req: express.Request, res: express.Response) => {
      const body = parseClosedBody(req.body, ['protocolVersion', 'reference']);
      const reference = body && parseReference(body['reference']);
      if (!body || !reference) {
        invalid(res);
        return;
      }
      const evidenceId = await evidence;
      res
        .status(200)
        .json(
          evidenceId !== undefined && executor.fence(reference.callId)
            ? { protocolVersion: 2, state: 'lost', evidenceId }
            : { protocolVersion: 2, state: 'unknown' },
        );
    },
    handleManagedRuntimeJsonError,
  );
}
