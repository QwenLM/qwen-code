/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { timingSafeEqual } from 'node:crypto';
import type { RequestListener } from 'node:http';
import type { Application, ErrorRequestHandler, RequestHandler } from 'express';
import {
  createManagedRuntimeJsonBodyMiddleware,
  type ManagedRuntimeJsonBodyOptions,
} from './managed-runtime-http.js';

export const MANAGED_RUNTIME_ATTESTATION_BODY_LIMIT_BYTES = 16 * 1024;
export const MANAGED_RUNTIME_TOOL_REQUEST_BODY_LIMIT_BYTES = 256 * 1024;
export const MANAGED_RUNTIME_TOOL_RESULT_BODY_LIMIT_BYTES = 1024 * 1024;

export const OWNED_MANAGED_RUNTIME_ROUTES = Object.freeze([
  Object.freeze({
    key: 'attest',
    method: 'POST',
    path: '/internal/managed-runtime/v2/attest',
    protocolVersion: 2,
    requestBodyLimitBytes: MANAGED_RUNTIME_ATTESTATION_BODY_LIMIT_BYTES,
    responseBodyLimitBytes: MANAGED_RUNTIME_ATTESTATION_BODY_LIMIT_BYTES,
    cacheControl: 'no-store',
  }),
  Object.freeze({
    key: 'execute',
    method: 'POST',
    path: '/internal/managed-runtime/v2/execute',
    protocolVersion: 2,
    requestBodyLimitBytes: MANAGED_RUNTIME_TOOL_REQUEST_BODY_LIMIT_BYTES,
    responseBodyLimitBytes: MANAGED_RUNTIME_TOOL_RESULT_BODY_LIMIT_BYTES,
    cacheControl: 'no-store',
  }),
  Object.freeze({
    key: 'status',
    method: 'POST',
    path: '/internal/managed-runtime/v2/status',
    protocolVersion: 2,
    requestBodyLimitBytes: MANAGED_RUNTIME_ATTESTATION_BODY_LIMIT_BYTES,
    responseBodyLimitBytes: MANAGED_RUNTIME_TOOL_RESULT_BODY_LIMIT_BYTES,
    cacheControl: 'no-store',
  }),
  Object.freeze({
    key: 'cancel',
    method: 'POST',
    path: '/internal/managed-runtime/v2/cancel',
    protocolVersion: 2,
    requestBodyLimitBytes: MANAGED_RUNTIME_ATTESTATION_BODY_LIMIT_BYTES,
    responseBodyLimitBytes: MANAGED_RUNTIME_TOOL_RESULT_BODY_LIMIT_BYTES,
    cacheControl: 'no-store',
  }),
  Object.freeze({
    key: 'acknowledge',
    method: 'POST',
    path: '/internal/managed-runtime/v2/acknowledge',
    protocolVersion: 2,
    requestBodyLimitBytes: MANAGED_RUNTIME_ATTESTATION_BODY_LIMIT_BYTES,
    responseBodyLimitBytes: MANAGED_RUNTIME_TOOL_RESULT_BODY_LIMIT_BYTES,
    cacheControl: 'no-store',
  }),
] as const);

export type OwnedManagedRuntimeRoute =
  (typeof OWNED_MANAGED_RUNTIME_ROUTES)[number];

const ATTEST_ROUTE = OWNED_MANAGED_RUNTIME_ROUTES[0];
const CAPABILITY_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const REQUEST_KEYS = Object.freeze([
  'capabilityDigest',
  'isolationClass',
  'protocolVersion',
  'provisionRequestId',
  'tenantId',
  'workspaceCwd',
  'workspaceGeneration',
  'workspaceId',
] as const);

export interface ManagedRuntimeAttestationIdentity {
  readonly token: string;
  readonly runtimeInstanceId: string;
  readonly runtimeIncarnation: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly provisionRequestId: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly workspaceGeneration: string;
  readonly workspaceCwd: string;
  readonly capabilityDigest: string;
  readonly isolationClass: 'session' | 'workspace';
}

/** The boot values that the request headers of every owned route carry. */
export type ManagedRuntimeRequestIdentity = Pick<
  ManagedRuntimeAttestationIdentity,
  'token' | 'leaseId' | 'epoch'
>;

type ManagedRuntimeAttestationResponse = Omit<
  ManagedRuntimeAttestationIdentity,
  'token'
> & {
  readonly protocolVersion: typeof ATTEST_ROUTE.protocolVersion;
};

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function snapshotAttestationIdentity(
  identity: ManagedRuntimeAttestationIdentity,
): ManagedRuntimeAttestationIdentity {
  if (
    !isNonEmptyString(identity.token) ||
    !isNonEmptyString(identity.runtimeInstanceId) ||
    !isNonEmptyString(identity.runtimeIncarnation) ||
    !isNonEmptyString(identity.leaseId) ||
    !Number.isSafeInteger(identity.epoch) ||
    identity.epoch < 1 ||
    !isNonEmptyString(identity.provisionRequestId) ||
    !isNonEmptyString(identity.tenantId) ||
    !isNonEmptyString(identity.workspaceId) ||
    !isNonEmptyString(identity.workspaceGeneration) ||
    !isNonEmptyString(identity.workspaceCwd) ||
    !CAPABILITY_DIGEST_PATTERN.test(identity.capabilityDigest) ||
    (identity.isolationClass !== 'session' &&
      identity.isolationClass !== 'workspace')
  ) {
    throw new Error('Managed Runtime attestation identity is invalid.');
  }
  return Object.freeze({ ...identity });
}

function createAttestationResponseJson(
  identity: ManagedRuntimeAttestationIdentity,
): string {
  const response = {
    protocolVersion: ATTEST_ROUTE.protocolVersion,
    runtimeInstanceId: identity.runtimeInstanceId,
    runtimeIncarnation: identity.runtimeIncarnation,
    leaseId: identity.leaseId,
    epoch: identity.epoch,
    provisionRequestId: identity.provisionRequestId,
    tenantId: identity.tenantId,
    workspaceId: identity.workspaceId,
    workspaceGeneration: identity.workspaceGeneration,
    workspaceCwd: identity.workspaceCwd,
    capabilityDigest: identity.capabilityDigest,
    isolationClass: identity.isolationClass,
  } satisfies ManagedRuntimeAttestationResponse;
  const responseJson = JSON.stringify(response);
  if (Buffer.byteLength(responseJson) > ATTEST_ROUTE.responseBodyLimitBytes) {
    throw new Error('Managed Runtime attestation response exceeds 16 KiB.');
  }
  return responseJson;
}

function equalSecret(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return (
    actualBytes.length === expectedBytes.length &&
    timingSafeEqual(actualBytes, expectedBytes)
  );
}

function isClosedAttestationRequest(
  value: unknown,
): value is Record<(typeof REQUEST_KEYS)[number], unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  return (
    keys.length === REQUEST_KEYS.length &&
    keys.every((key, index) => key === REQUEST_KEYS[index])
  );
}

/** The JSON body parser of every owned route, limited to `limit` bytes. */
export function managedRuntimeJsonBody(
  limit: number,
  options?: ManagedRuntimeJsonBodyOptions,
): RequestHandler {
  return createManagedRuntimeJsonBodyMiddleware(limit, options);
}

export const managedRuntimeNoStore: RequestHandler = (_req, res, next) => {
  res.setHeader('Cache-Control', ATTEST_ROUTE.cacheControl);
  next();
};

export function authorizeManagedRuntime(
  identity: ManagedRuntimeRequestIdentity,
): RequestHandler {
  return (req, res, next): void => {
    const authorization = req.get('Authorization');
    if (
      !authorization?.startsWith('Bearer ') ||
      !equalSecret(authorization.slice('Bearer '.length), identity.token)
    ) {
      res.status(401).json({
        code: 'managed_runtime_unauthorized',
        error: 'Managed Runtime credentials are invalid.',
      });
      return;
    }
    if (req.get('Cache-Control') !== 'no-store') {
      res.status(400).json({
        code: 'managed_runtime_attestation_invalid',
        error: 'Managed Runtime attestation request is invalid.',
      });
      return;
    }
    if (
      req.get('X-Qwen-Managed-Lease-Id') !== identity.leaseId ||
      req.get('X-Qwen-Managed-Lease-Epoch') !== String(identity.epoch)
    ) {
      res.status(409).json({
        code: 'managed_runtime_identity_conflict',
        error: 'Managed Runtime lease identity conflicts.',
      });
      return;
    }
    next();
  };
}

/**
 * The response header in which a v2 tool route names the worker's
 * incarnation. No request carries the incarnation, so a process that took
 * the port of a worker that exited cannot answer as that worker.
 */
export const MANAGED_RUNTIME_INCARNATION_HEADER =
  'X-Qwen-Managed-Runtime-Incarnation';

/**
 * The response header in which an external worker says that it can run
 * background commands and Monitors, hold their output for the Broker, and
 * prove after a restart that they are gone.
 */
export const MANAGED_BACKGROUND_WORK_HEADER = 'X-Qwen-Managed-Background-Work';

/** Names the worker's incarnation on every answer to an authorized request. */
export function nameManagedRuntimeIncarnation(
  identity: Pick<ManagedRuntimeAttestationIdentity, 'runtimeIncarnation'>,
): RequestHandler {
  return (_req, res, next): void => {
    res.setHeader(
      MANAGED_RUNTIME_INCARNATION_HEADER,
      identity.runtimeIncarnation,
    );
    next();
  };
}

function handleAttestation(
  identity: ManagedRuntimeAttestationIdentity,
  responseJson: string,
): RequestHandler {
  return (req, res): void => {
    const body: unknown = req.body;
    if (
      !isClosedAttestationRequest(body) ||
      body.protocolVersion !== ATTEST_ROUTE.protocolVersion ||
      !isNonEmptyString(body.provisionRequestId) ||
      !isNonEmptyString(body.tenantId) ||
      !isNonEmptyString(body.workspaceId) ||
      !isNonEmptyString(body.workspaceGeneration) ||
      !isNonEmptyString(body.workspaceCwd) ||
      typeof body.capabilityDigest !== 'string' ||
      !CAPABILITY_DIGEST_PATTERN.test(body.capabilityDigest) ||
      (body.isolationClass !== 'session' && body.isolationClass !== 'workspace')
    ) {
      res.status(400).json({
        code: 'managed_runtime_attestation_invalid',
        error: 'Managed Runtime attestation request is invalid.',
      });
      return;
    }
    if (
      body.provisionRequestId !== identity.provisionRequestId ||
      body.tenantId !== identity.tenantId ||
      body.workspaceId !== identity.workspaceId ||
      body.workspaceGeneration !== identity.workspaceGeneration ||
      body.workspaceCwd !== identity.workspaceCwd ||
      body.capabilityDigest !== identity.capabilityDigest ||
      body.isolationClass !== identity.isolationClass
    ) {
      res.status(409).json({
        code: 'managed_runtime_identity_conflict',
        error: 'Managed Runtime immutable identity conflicts.',
      });
      return;
    }
    res.status(200).type('application/json').send(responseJson);
  };
}

export const handleManagedRuntimeJsonError: ErrorRequestHandler = (
  error,
  _req,
  res,
  next,
) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  if (
    error &&
    typeof error === 'object' &&
    'type' in error &&
    error.type === 'entity.too.large'
  ) {
    res.status(413).json({
      code: 'managed_runtime_attestation_too_large',
      error: 'Managed Runtime request exceeds its body size limit.',
    });
    return;
  }
  if (
    error instanceof SyntaxError ||
    (error &&
      typeof error === 'object' &&
      'type' in error &&
      (error.type === 'charset.unsupported' ||
        error.type === 'encoding.unsupported' ||
        error.type === 'request.size.invalid' ||
        error.type === 'request.aborted'))
  ) {
    res.status(400).json({
      code: 'managed_runtime_attestation_invalid',
      error: 'Managed Runtime attestation request is invalid.',
    });
    return;
  }
  next(error);
};

export function registerManagedRuntimeAttestationRoute(
  app: Application,
  identity: ManagedRuntimeAttestationIdentity,
): void {
  const identitySnapshot = snapshotAttestationIdentity(identity);
  const responseJson = createAttestationResponseJson(identitySnapshot);
  const method = ATTEST_ROUTE.method.toLowerCase() as Lowercase<
    typeof ATTEST_ROUTE.method
  >;
  app[method](
    ATTEST_ROUTE.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identitySnapshot),
    managedRuntimeJsonBody(ATTEST_ROUTE.requestBodyLimitBytes),
    handleAttestation(identitySnapshot, responseJson),
    handleManagedRuntimeJsonError,
  );
}

interface DeclaredManagedRuntimeRoute {
  readonly method: string;
  readonly path: string;
}

export function isOwnedManagedRuntimeRoute(
  method: string | undefined,
  url: string | undefined,
  routes: readonly DeclaredManagedRuntimeRoute[],
): boolean {
  return routes.some((route) => {
    if (method !== route.method || !url) return false;
    const index = route.path.indexOf(':digest');
    if (index === -1) return url === route.path;
    return (
      url.startsWith(route.path.slice(0, index)) &&
      /^[0-9a-f]{64}$/u.test(url.slice(index, index + 64)) &&
      url.slice(index + 64) === route.path.slice(index + ':digest'.length)
    );
  });
}

/** Admits exactly the declared routes, by default those of boot v1. */
export function ownedManagedRuntimeRouteGate(
  next: RequestListener,
  routes: readonly DeclaredManagedRuntimeRoute[] = OWNED_MANAGED_RUNTIME_ROUTES,
): RequestListener {
  return (req, res): void => {
    res.setHeader('Cache-Control', ATTEST_ROUTE.cacheControl);
    if (!isOwnedManagedRuntimeRoute(req.method, req.url, routes)) {
      res.writeHead(404);
      res.end();
      return;
    }
    next(req, res);
  };
}
