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
  readonly count?: number;
  readonly message?: string;
  readonly subtype?: string;
}

export interface ManagedSessionImportReportSummary {
  readonly totalTurns?: number;
  readonly importedTurns?: number;
  readonly hotTurns?: number;
  readonly coldTurns?: number;
  readonly hotBoundaryKind?: string;
  readonly skippedRecords?: number;
  readonly truncatedDisplayItems?: number;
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
  progress?: ManagedSessionImportProgress,
): ManagedSessionImportReportSummary | undefined {
  const record = raw && typeof raw === 'object' ? raw : undefined;
  const num = (key: string): number | undefined => {
    const value = record?.[key];
    return typeof value === 'number' && Number.isFinite(value)
      ? value
      : undefined;
  };
  const str = (key: string): string | undefined => {
    const value = record?.[key];
    return typeof value === 'string' && value.trim().length > 0
      ? value.trim()
      : undefined;
  };
  const hotTurns = num('hotTurns');
  const coldTurns = num('coldTurns');
  const derivedTurns =
    hotTurns !== undefined && coldTurns !== undefined
      ? hotTurns + coldTurns
      : undefined;
  const totalTurns =
    (typeof progress?.totalTurns === 'number' &&
    Number.isFinite(progress.totalTurns)
      ? progress.totalTurns
      : undefined) ??
    num('totalTurns') ??
    derivedTurns;
  const importedTurns =
    (typeof progress?.importedTurns === 'number' &&
    Number.isFinite(progress.importedTurns)
      ? progress.importedTurns
      : undefined) ??
    num('importedTurns') ??
    derivedTurns;
  const skippedMalformedLines = num('skippedMalformedLines');
  const skippedOversizedLines = num('skippedOversizedLines');
  const skippedUnsupportedRecords = num('skippedUnsupportedRecords');
  const skippedRecords =
    skippedMalformedLines !== undefined ||
    skippedOversizedLines !== undefined ||
    skippedUnsupportedRecords !== undefined
      ? (skippedMalformedLines ?? 0) +
        (skippedOversizedLines ?? 0) +
        (skippedUnsupportedRecords ?? 0)
      : num('skippedRecords');
  const hotBoundaryKind = str('hotBoundaryKind');
  const truncatedDisplayItems = num('truncatedDisplayItems');
  const closedDanglingToolCalls = num('closedDanglingToolCalls');
  const summary: ManagedSessionImportReportSummary = {
    ...(totalTurns !== undefined ? { totalTurns } : {}),
    ...(importedTurns !== undefined ? { importedTurns } : {}),
    ...(hotTurns !== undefined ? { hotTurns } : {}),
    ...(coldTurns !== undefined ? { coldTurns } : {}),
    ...(hotBoundaryKind !== undefined ? { hotBoundaryKind } : {}),
    ...(skippedRecords !== undefined ? { skippedRecords } : {}),
    ...(truncatedDisplayItems !== undefined ? { truncatedDisplayItems } : {}),
    ...(closedDanglingToolCalls !== undefined
      ? { closedDanglingToolCalls }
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
    const count =
      typeof entry['count'] === 'number' && Number.isFinite(entry['count'])
        ? entry['count']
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
      count !== undefined ||
      message !== undefined ||
      subtype !== undefined
    ) {
      items.push({
        ...(line !== undefined ? { line } : {}),
        ...(byteOffset !== undefined ? { byteOffset } : {}),
        ...(code !== undefined ? { code } : {}),
        ...(count !== undefined ? { count } : {}),
        ...(message !== undefined ? { message } : {}),
        ...(subtype !== undefined ? { subtype } : {}),
      });
    }
  }
  return items;
}
