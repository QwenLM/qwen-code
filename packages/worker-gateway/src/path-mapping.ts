/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { GatewayError } from './errors.js';

const JAVA_IDENTIFIER_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const JAVA_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;
const ABSOLUTE_HOST_PATH_PATTERN = /^(?:\/|[A-Za-z]:[\\/])/;
const MAXIMUM_MOUNT_ROOT_BYTES = 4096;

export function isValidJavaIdentifier(value: string): boolean {
  return JAVA_IDENTIFIER_PATTERN.test(value);
}

/**
 * Matches Java `ExternalStorageRegistration.path`: strictly `/segment(/segment)*`
 * where every segment matches `[A-Za-z0-9._-]+` and is neither `.` nor `..`.
 */
export function isValidJavaRegisteredPath(value: string): boolean {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 2048 ||
    !value.startsWith('/') ||
    value === '/'
  ) {
    return false;
  }
  const parts = value.slice(1).split('/');
  for (const part of parts) {
    if (!JAVA_SEGMENT_PATTERN.test(part) || part === '.' || part === '..') {
      return false;
    }
  }
  return true;
}

export function buildVirtualMountRoot(workspaceId: string): string {
  if (!isValidJavaIdentifier(workspaceId)) {
    throw new GatewayError(
      400,
      'invalid_workspace_id',
      'Workspace identifier is not valid for external storage registration.',
    );
  }
  const virtualRoot = `/personal/${workspaceId}`;
  if (!isValidJavaRegisteredPath(virtualRoot)) {
    throw new GatewayError(
      400,
      'invalid_virtual_mount_root',
      'Generated virtual mountRoot is invalid.',
    );
  }
  return virtualRoot;
}

export function hasControlChars(value: string): boolean {
  for (const ch of value) {
    const codePoint = ch.codePointAt(0) ?? 0;
    if (
      codePoint <= 0x1f ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
      return true;
    }
  }
  return false;
}

export function isValidCanonicalHostPath(value: string): boolean {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.startsWith('//') ||
    value.startsWith('/\\') ||
    !ABSOLUTE_HOST_PATH_PATTERN.test(value)
  ) {
    return false;
  }
  if (Buffer.byteLength(value, 'utf8') > MAXIMUM_MOUNT_ROOT_BYTES) {
    return false;
  }
  if (hasControlChars(value)) {
    return false;
  }
  const winDrive = /^[A-Za-z]:[\\/]/.test(value);
  const body = winDrive ? value.slice(3) : value.slice(1);
  if (body.length > 0) {
    for (const seg of body.split(/[\\/]/)) {
      if (seg === '.' || seg === '..') {
        return false;
      }
      if (winDrive && seg.length > 0) {
        const stripped = seg.replace(/[. ]+$/, '');
        if (stripped.length === 0 || stripped === '.' || stripped === '..') {
          return false;
        }
      }
    }
  }
  return true;
}

function isWindowsStylePath(hostPath: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(hostPath) || hostPath.startsWith('\\\\');
}

function stripTrailingSeparators(value: string): string {
  if (value === '/' || /^[A-Za-z]:[\\/]$/.test(value)) {
    return value;
  }
  return value.replace(/[\\/]+$/, '');
}

/**
 * Translates a virtual path rooted at `virtualMountRoot` (e.g.
 * `/personal/pw_123/sub/dir`) to the real canonical host path (e.g.
 * `/Users/alice/My Project/sub/dir` or `C:\Users\alice\repo\sub\dir`).
 * Rejects path traversal (`..` / `.`) and paths outside `virtualMountRoot`.
 */
export function mapVirtualPathToHost(
  virtualPath: string,
  virtualMountRoot: string,
  canonicalRoot: string,
): string {
  const normVirtualRoot = stripTrailingSeparators(virtualMountRoot);
  const normVirtualPath = stripTrailingSeparators(virtualPath);
  if (normVirtualPath === normVirtualRoot) {
    return canonicalRoot;
  }
  const prefix = `${normVirtualRoot}/`;
  if (!normVirtualPath.startsWith(prefix)) {
    throw new GatewayError(
      400,
      'mount_root_out_of_scope',
      'Requested path is outside the registered virtual mountRoot.',
    );
  }
  const relative = normVirtualPath.slice(prefix.length);
  const segments = relative.split('/');
  const winTarget = isWindowsStylePath(canonicalRoot);
  for (const seg of segments) {
    const winStripped = winTarget ? seg.replace(/[. ]+$/, '') : seg;
    if (
      seg.length === 0 ||
      seg === '.' ||
      seg === '..' ||
      seg.includes('\\') ||
      hasControlChars(seg) ||
      (winTarget &&
        (winStripped.length === 0 ||
          winStripped === '.' ||
          winStripped === '..'))
    ) {
      throw new GatewayError(
        400,
        'invalid_relative_path',
        'Relative path contains illegal traversal or control characters.',
      );
    }
  }
  const sep = winTarget ? '\\' : '/';
  const base = stripTrailingSeparators(canonicalRoot);
  const joinedSuffix = segments.join(sep);
  return base.endsWith(sep)
    ? `${base}${joinedSuffix}`
    : `${base}${sep}${joinedSuffix}`;
}

/**
 * Translates a real host path at or under `canonicalRoot` back to the synthetic
 * virtual path under `virtualMountRoot`. Returns `null` if `hostPath` is not
 * within `canonicalRoot`.
 */
export function mapHostPathToVirtual(
  hostPath: string,
  virtualMountRoot: string,
  canonicalRoot: string,
): string | null {
  const win = isWindowsStylePath(canonicalRoot);
  const normRoot = stripTrailingSeparators(
    win ? canonicalRoot.replaceAll('/', '\\') : canonicalRoot,
  );
  const normHost = stripTrailingSeparators(
    win ? hostPath.replaceAll('/', '\\') : hostPath,
  );
  const compareRoot = win ? normRoot.toLowerCase() : normRoot;
  const compareHost = win ? normHost.toLowerCase() : normHost;

  const normVirtualRoot = stripTrailingSeparators(virtualMountRoot);
  if (compareHost === compareRoot) {
    return normVirtualRoot;
  }
  const sep = win ? '\\' : '/';
  const prefix = compareRoot.endsWith(sep)
    ? compareRoot
    : `${compareRoot}${sep}`;
  if (!compareHost.startsWith(prefix)) {
    return null;
  }
  const relative = normHost.slice(prefix.length);
  const segments = relative.split(sep);
  if (
    segments.some((seg) => {
      if (
        seg.length === 0 ||
        seg === '.' ||
        seg === '..' ||
        seg.includes('/') ||
        hasControlChars(seg)
      ) {
        return true;
      }
      if (win) {
        const stripped = seg.replace(/[. ]+$/, '');
        if (stripped.length === 0 || stripped === '.' || stripped === '..') {
          return true;
        }
      }
      return false;
    })
  ) {
    return null;
  }
  return `${normVirtualRoot}/${segments.join('/')}`;
}

export interface TranslatedBootResult {
  /** Closed `managed-context/1` boot object ready for PersonalWorkerAgent. */
  readonly workerBoot: Record<string, unknown>;
  /** Extracted metadata from the boot envelope. */
  readonly runtimeInstanceId: string;
  readonly runtimeIncarnation: string;
  readonly leaseId: string;
  readonly leaseToken: string;
  readonly leaseEpoch: number;
  readonly provisionRequestId: string;
  readonly tenantId: string;
  readonly workspaceId: string;
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function requireNonEmptyString(
  obj: Record<string, unknown>,
  key: string,
): string {
  const val = obj[key];
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new GatewayError(
      400,
      'invalid_boot_document',
      `Boot document is missing required string field "${key}".`,
    );
  }
  return val;
}

function requireSafePositiveInt(
  obj: Record<string, unknown>,
  key: string,
): number {
  const val = obj[key];
  if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 1) {
    throw new GatewayError(
      400,
      'invalid_boot_document',
      `Boot document field "${key}" must be a positive safe integer.`,
    );
  }
  return val;
}

/**
 * Translates a Java external-provider `boot` document from synthetic virtual
 * `mountRoot` (`/personal/<workspaceId>`) into the real canonical host path
 * expected by `PersonalWorkerAgent` (`parseManagedContextBoot` requires a
 * closed key set with no extraneous `storage` wrapper property).
 *
 * Supports both:
 * 1. Java's flat `ExternalWorkspaceProvisioner` boot shape (`boot.mountRoot` +
 *    sibling `boot.storage.mountRoot`), and
 * 2. Wrapped `{ context: { ...boot, mountRoot }, storage: { mountRoot } }` shapes.
 */
export function translateBootForWorker(
  rawBoot: unknown,
  virtualMountRoot: string,
  canonicalRoot: string,
): TranslatedBootResult {
  const bootObj = asObject(rawBoot);
  if (!bootObj) {
    throw new GatewayError(
      400,
      'invalid_boot_document',
      'Provision request must include a boot JSON object.',
    );
  }

  const nestedContext =
    bootObj['type'] !== 'boot' ? asObject(bootObj['context']) : null;
  const sourceBoot = nestedContext ?? bootObj;

  // Validate boot.storage.mountRoot if present so mismatched storage mounts fail closed.
  const bootStorage = asObject(bootObj['storage']);
  if (bootStorage && typeof bootStorage['mountRoot'] === 'string') {
    const storageRoot = bootStorage['mountRoot'];
    if (storageRoot !== virtualMountRoot && storageRoot !== canonicalRoot) {
      throw new GatewayError(
        409,
        'mount_root_mismatch',
        'Boot storage mountRoot does not match the registered workspace virtual mountRoot.',
      );
    }
  }

  const workerBoot: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(sourceBoot)) {
    // Strip the external-storage wrapper property because `parseManagedContextBoot`
    // enforces a closed key set on the boot v2 document.
    if (key === 'storage') {
      continue;
    }
    workerBoot[key] = value;
  }

  const incomingMountRoot = requireNonEmptyString(workerBoot, 'mountRoot');
  if (
    incomingMountRoot !== virtualMountRoot &&
    incomingMountRoot !== canonicalRoot
  ) {
    throw new GatewayError(
      409,
      'mount_root_mismatch',
      'Boot mountRoot does not match the registered workspace virtual mountRoot.',
    );
  }
  workerBoot['mountRoot'] = canonicalRoot;

  return {
    workerBoot,
    runtimeInstanceId: requireNonEmptyString(workerBoot, 'runtimeInstanceId'),
    runtimeIncarnation: requireNonEmptyString(workerBoot, 'runtimeIncarnation'),
    leaseId: requireNonEmptyString(workerBoot, 'leaseId'),
    leaseToken: requireNonEmptyString(workerBoot, 'token'),
    leaseEpoch: requireSafePositiveInt(workerBoot, 'epoch'),
    provisionRequestId: requireNonEmptyString(workerBoot, 'provisionRequestId'),
    tenantId: requireNonEmptyString(workerBoot, 'tenantId'),
    workspaceId: requireNonEmptyString(workerBoot, 'workspaceId'),
  };
}

export function normalizeRuntimeRoutePath(pathname: string): string {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // Keep the raw path when percent-encoding is malformed.
  }
  const unified = decoded.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  const resolved: string[] = [];
  for (const seg of unified.split('/')) {
    if (seg === '' || seg === '.') {
      continue;
    }
    if (seg === '..') {
      resolved.pop();
      continue;
    }
    resolved.push(seg);
  }
  return `/${resolved.join('/')}`;
}

export function isAttestPath(pathname: string): boolean {
  const normalized = normalizeRuntimeRoutePath(pathname);
  return (
    normalized === '/internal/managed-runtime/v3/attest' ||
    normalized === '/internal/managed-runtime/v2/attest'
  );
}

/**
 * Translates Java's synthetic `mountRoot` / `workspaceCwd` to the real
 * `canonicalRoot` on inbound `/attest` requests before forwarding to the worker.
 */
export function translateAttestRequestBody(
  rawBody: string | undefined,
  virtualMountRoot: string,
  canonicalRoot: string,
): string | undefined {
  if (!rawBody) {
    return rawBody;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return rawBody;
  }
  const obj = asObject(parsed);
  if (!obj) {
    return rawBody;
  }
  let changed = false;
  if (obj['mountRoot'] === virtualMountRoot) {
    obj['mountRoot'] = canonicalRoot;
    changed = true;
  }
  if (obj['workspaceCwd'] === virtualMountRoot) {
    obj['workspaceCwd'] = canonicalRoot;
    changed = true;
  }
  return changed ? JSON.stringify(obj) : rawBody;
}

export const RESERVED_TERMINAL_CALL_ID_PREFIX = 'terminal-attach:';

const SAFE_RUNTIME_IDENTIFIER_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const ORDINARY_TOOL_EXECUTION_PATHS = new Set([
  '/internal/managed-runtime/v2/execute',
  '/internal/managed-runtime/v3/execute',
  '/internal/managed-runtime/v3/executions',
  '/internal/managed-runtime/v3/shells',
  '/internal/managed-runtime/v3/user-shell',
  '/internal/managed-runtime/v3/monitors',
]);

const CALL_ID_FIELD_NAMES = new Set([
  'executionCallId',
  'callId',
  'operationId',
  'executionId',
  'processOf',
]);

export function isSafeRuntimeIdentifier(value: string): boolean {
  return SAFE_RUNTIME_IDENTIFIER_RE.test(value);
}

export function isOrdinaryToolExecutionPath(pathname: string): boolean {
  return ORDINARY_TOOL_EXECUTION_PATHS.has(normalizeRuntimeRoutePath(pathname));
}

/**
 * Enforces the #21807 reserved `terminal-attach:` namespace constraint:
 * ordinary tool execution routes must never carry a `terminal-attach:` call ID
 * (those identifiers are reserved exclusively for interactive terminal holds).
 */
export function assertNoReservedTerminalCallId(
  pathname: string,
  rawBody: string | undefined,
): void {
  if (!rawBody || !isOrdinaryToolExecutionPath(pathname)) {
    return;
  }
  const normalizedBody =
    rawBody.charCodeAt(0) === 0xfeff ? rawBody.slice(1) : rawBody;
  let parsed: unknown;
  try {
    parsed = JSON.parse(normalizedBody);
  } catch {
    if (normalizedBody.includes(RESERVED_TERMINAL_CALL_ID_PREFIX)) {
      throw new GatewayError(
        400,
        'reserved_execution_call_id',
        'Execution call IDs with the reserved "terminal-attach:" prefix cannot be used on ordinary tool execution paths.',
      );
    }
    return;
  }
  if (containsReservedTerminalCallId(parsed)) {
    throw new GatewayError(
      400,
      'reserved_execution_call_id',
      'Execution call IDs with the reserved "terminal-attach:" prefix cannot be used on ordinary tool execution paths.',
    );
  }
}

function containsReservedTerminalCallId(value: unknown): boolean {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== 'object') {
      continue;
    }
    if (Array.isArray(current)) {
      for (const item of current) {
        stack.push(item);
      }
      continue;
    }
    for (const [key, entry] of Object.entries(
      current as Record<string, unknown>,
    )) {
      if (
        CALL_ID_FIELD_NAMES.has(key) &&
        typeof entry === 'string' &&
        entry.trim().startsWith(RESERVED_TERMINAL_CALL_ID_PREFIX)
      ) {
        return true;
      }
      if (entry && typeof entry === 'object') {
        stack.push(entry);
      }
    }
  }
  return false;
}

/**
 * Translates the worker's real `canonicalRoot` back to Java's synthetic
 * `virtualMountRoot` on `/attest` responses before returning to Java.
 */
export function translateAttestResponseBody(
  rawBody: string | undefined,
  virtualMountRoot: string,
  canonicalRoot: string,
): string | undefined {
  if (!rawBody) {
    return rawBody;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return rawBody;
  }
  const obj = asObject(parsed);
  if (!obj) {
    return rawBody;
  }
  let changed = false;
  for (const field of ['mountRoot', 'workspaceCwd'] as const) {
    const current = obj[field];
    if (typeof current === 'string') {
      const mapped = mapHostPathToVirtual(
        current,
        virtualMountRoot,
        canonicalRoot,
      );
      if (mapped !== null && mapped !== current) {
        obj[field] = mapped;
        changed = true;
      }
    }
  }
  return changed ? JSON.stringify(obj) : rawBody;
}
