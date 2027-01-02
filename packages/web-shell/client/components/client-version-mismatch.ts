/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const PLACEHOLDER_VERSIONS = new Set(['unknown', 'dev', 'test']);
const SEMVER_RE =
  /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const NUMERIC_ID_RE = /^\d+$/;

export function isPlaceholderVersion(version: string | undefined): boolean {
  if (!version) return true;
  const stripped = version.trim();
  return !stripped || PLACEHOLDER_VERSIONS.has(stripped.toLowerCase());
}

export interface ClientVersionMismatchInput {
  standaloneShell: boolean;
  desktopShell: boolean;
  managedMode: boolean;
  sameOriginDaemon: boolean;
  developmentMode?: boolean;
  daemonVersion: string | undefined;
  baselineDaemonVersion: string | undefined;
  clientVersion: string | undefined;
}

export interface ClientVersionMismatch {
  daemonVersion: string;
  pageVersion: string;
  reason: 'runtime_drift' | 'stale_bundle';
}

export function normalizeVersionString(
  version: string | undefined,
): string | undefined {
  if (!version) return undefined;
  const trimmed = version.trim();
  if (!trimmed) return undefined;
  const stripped = /^[vV]\d/.test(trimmed) ? trimmed.slice(1) : trimmed;
  if (PLACEHOLDER_VERSIONS.has(stripped.toLowerCase())) return undefined;
  return stripped;
}

export function formatVersionBadge(version: string): string {
  return /^\d/.test(version) ? `v${version}` : version;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(version: string): ParsedSemver | undefined {
  const normalized = normalizeVersionString(version);
  if (!normalized) return undefined;
  const match = SEMVER_RE.exec(normalized);
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

export function compareSemver(a: string, b: string): number | undefined {
  const parsedA = parseSemver(a);
  const parsedB = parseSemver(b);
  if (!parsedA || !parsedB) return undefined;
  if (parsedA.major !== parsedB.major) {
    return parsedA.major > parsedB.major ? 1 : -1;
  }
  if (parsedA.minor !== parsedB.minor) {
    return parsedA.minor > parsedB.minor ? 1 : -1;
  }
  if (parsedA.patch !== parsedB.patch) {
    return parsedA.patch > parsedB.patch ? 1 : -1;
  }
  const preA = parsedA.prerelease;
  const preB = parsedB.prerelease;
  if (preA.length === 0 && preB.length === 0) return 0;
  if (preA.length === 0) return 1;
  if (preB.length === 0) return -1;
  const len = Math.min(preA.length, preB.length);
  for (let i = 0; i < len; i++) {
    const segA = preA[i]!;
    const segB = preB[i]!;
    if (segA === segB) continue;
    const numA = NUMERIC_ID_RE.test(segA);
    const numB = NUMERIC_ID_RE.test(segB);
    if (numA && numB) {
      // Compare digit strings, not numbers: two long identifiers can collide
      // when coerced to a double, which would report them as equal.
      const digitsA = segA.replace(/^0+(?=\d)/, '');
      const digitsB = segB.replace(/^0+(?=\d)/, '');
      if (digitsA.length !== digitsB.length) {
        return digitsA.length > digitsB.length ? 1 : -1;
      }
      if (digitsA === digitsB) continue;
      return digitsA > digitsB ? 1 : -1;
    }
    if (numA !== numB) {
      return numA ? -1 : 1;
    }
    return segA > segB ? 1 : -1;
  }
  if (preA.length === preB.length) return 0;
  return preA.length > preB.length ? 1 : -1;
}

export function getBakedWebShellVersion(): string | undefined {
  if (import.meta.env?.MODE === 'development') return undefined;
  return typeof __WEB_SHELL_VERSION__ === 'string'
    ? normalizeVersionString(__WEB_SHELL_VERSION__)
    : undefined;
}

export function detectClientVersionMismatch(
  input: ClientVersionMismatchInput,
): ClientVersionMismatch | undefined {
  if (
    !input.standaloneShell ||
    input.desktopShell ||
    input.managedMode ||
    input.developmentMode ||
    !input.sameOriginDaemon
  ) {
    return undefined;
  }
  const daemon = normalizeVersionString(input.daemonVersion);
  if (!daemon) return undefined;
  const client = normalizeVersionString(input.clientVersion);
  const baseline = normalizeVersionString(input.baselineDaemonVersion);

  if (baseline && baseline !== daemon) {
    if (client && client === daemon) return undefined;
    return {
      daemonVersion: daemon,
      pageVersion: client ?? baseline,
      reason: 'runtime_drift',
    };
  }

  if (client) {
    const cmp = compareSemver(daemon, client);
    if (cmp !== undefined && cmp > 0) {
      return {
        daemonVersion: daemon,
        pageVersion: client,
        reason: 'stale_bundle',
      };
    }
  }

  return undefined;
}
