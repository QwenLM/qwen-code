/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { components } from './generated/managed-agent-api';
import type {
  ManagedAgentCommandOptions,
  ManagedAgentRequestOptions,
} from './managed-agent-provider';

export type ManagedSessionImportCreateRequest =
  components['schemas']['WebShellSessionImportCreateRequest'];
export type ManagedSessionImportUploadUrlsRequest =
  components['schemas']['WebShellSessionImportUploadUrlsRequest'];
export type ManagedSessionImportStartPart =
  components['schemas']['WebShellSessionImportStartPart'];
export type ManagedSessionImportStartRequest =
  components['schemas']['WebShellSessionImportStartRequest'];
export type ManagedSessionImportRequest =
  components['schemas']['WebShellSessionImportRequest'];
export type ManagedSessionImportUploadUrl =
  components['schemas']['WebShellSessionImportUploadUrl'];
export type ManagedSessionImportUploadPlan =
  components['schemas']['WebShellSessionImportUploadPlan'];
export type ManagedSessionImportProgress =
  components['schemas']['WebShellSessionImportProgress'];
export type ManagedSessionImport =
  components['schemas']['WebShellSessionImport'];
export type ManagedSessionImportState = ManagedSessionImport['state'];
export type ManagedSessionImportPhase = ManagedSessionImport['phase'];

export interface ManagedSessionImportDiagnostic {
  readonly line?: number;
  readonly byteOffset?: number;
  readonly code?: string;
  readonly message?: string;
  readonly subtype?: string;
}

export interface ManagedSessionImportReportSummary {
  readonly totalTurns?: number;
  readonly importedTurns?: number;
  readonly hotTurns?: number;
  readonly coldTurns?: number;
  readonly hotStartTurnIndex?: number;
  readonly hotBoundaryKind?: string;
  readonly skippedRecords?: number;
  readonly truncatedDisplayItems?: number;
  readonly truncatedDisplayTurns?: number;
  readonly closedDanglingToolCalls?: number;
}

export type ManagedSessionImportInitiateInput = Omit<
  ManagedSessionImportCreateRequest,
  'idempotencyKey' | 'requestId'
>;

export type ManagedSessionImportUploadUrlsInput = Omit<
  ManagedSessionImportUploadUrlsRequest,
  'requestId'
>;

export type ManagedSessionImportStartInput = Omit<
  ManagedSessionImportStartRequest,
  'requestId'
>;

export interface ManagedSessionImportsProvider {
  create(
    request: ManagedSessionImportInitiateInput,
    options: ManagedAgentCommandOptions,
  ): Promise<ManagedSessionImport>;
  refreshUploadUrls(
    request: ManagedSessionImportUploadUrlsInput,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedSessionImportUploadPlan>;
  start(
    request: ManagedSessionImportStartInput,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedSessionImport>;
  get(
    importId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedSessionImport>;
  cancel(
    importId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedSessionImport>;
}

export function parseSessionImportReport(
  raw: Record<string, unknown> | undefined,
): ManagedSessionImportReportSummary | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const num = (key: string): number | undefined => {
    const value = raw[key];
    return typeof value === 'number' && Number.isFinite(value)
      ? value
      : undefined;
  };
  const str = (key: string): string | undefined => {
    const value = raw[key];
    return typeof value === 'string' && value.trim().length > 0
      ? value.trim()
      : undefined;
  };
  const summary: ManagedSessionImportReportSummary = {
    ...(num('totalTurns') !== undefined
      ? { totalTurns: num('totalTurns') }
      : {}),
    ...(num('importedTurns') !== undefined
      ? { importedTurns: num('importedTurns') }
      : {}),
    ...(num('hotTurns') !== undefined ? { hotTurns: num('hotTurns') } : {}),
    ...(num('coldTurns') !== undefined ? { coldTurns: num('coldTurns') } : {}),
    ...(num('hotStartTurnIndex') !== undefined
      ? { hotStartTurnIndex: num('hotStartTurnIndex') }
      : {}),
    ...(str('hotBoundaryKind') !== undefined
      ? { hotBoundaryKind: str('hotBoundaryKind') }
      : {}),
    ...(num('skippedRecords') !== undefined
      ? { skippedRecords: num('skippedRecords') }
      : {}),
    ...(num('truncatedDisplayItems') !== undefined
      ? { truncatedDisplayItems: num('truncatedDisplayItems') }
      : {}),
    ...(num('truncatedDisplayTurns') !== undefined
      ? { truncatedDisplayTurns: num('truncatedDisplayTurns') }
      : {}),
    ...(num('closedDanglingToolCalls') !== undefined
      ? { closedDanglingToolCalls: num('closedDanglingToolCalls') }
      : {}),
  };
  return Object.keys(summary).length > 0 ? summary : undefined;
}

export function parseSessionImportDiagnostics(
  raw: readonly Record<string, unknown>[] | undefined,
): ManagedSessionImportDiagnostic[] {
  if (!Array.isArray(raw)) return [];
  const items: ManagedSessionImportDiagnostic[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const line =
      typeof entry['line'] === 'number' && Number.isFinite(entry['line'])
        ? entry['line']
        : undefined;
    const byteOffset =
      typeof entry['byteOffset'] === 'number' &&
      Number.isFinite(entry['byteOffset'])
        ? entry['byteOffset']
        : undefined;
    const code =
      typeof entry['code'] === 'string' && entry['code'].trim()
        ? entry['code'].trim()
        : undefined;
    const message =
      typeof entry['message'] === 'string' && entry['message'].trim()
        ? entry['message'].trim()
        : undefined;
    const subtype =
      typeof entry['subtype'] === 'string' && entry['subtype'].trim()
        ? entry['subtype'].trim()
        : undefined;
    if (
      line !== undefined ||
      byteOffset !== undefined ||
      code !== undefined ||
      message !== undefined ||
      subtype !== undefined
    ) {
      items.push({ line, byteOffset, code, message, subtype });
    }
  }
  return items;
}
