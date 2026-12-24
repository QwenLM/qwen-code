/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionGroupCatalog,
  DaemonSessionListPage,
  DaemonSessionListPageOptions,
} from './types.js';

export interface DaemonSessionCatalogWorkspace {
  /** Registered workspace id or absolute cwd. */
  workspace: string;
  /** This workspace's opaque cursor from a previous catalog batch. */
  cursor?: string;
  /** Optional validator from this workspace and cursor's previous full page. */
  etag?: string;
}

export interface DaemonSessionCatalogRequest {
  /** 1–20 entries; `all` excludes internal workspaces. */
  workspaces: 'all' | DaemonSessionCatalogWorkspace[];
  /** Shared filters; pageSize is 1–100, default 20. `liveOnly` is not shared. */
  options?: Omit<DaemonSessionListPageOptions, 'cursor' | 'liveOnly'>;
  includeGroups?: boolean;
}

export interface DaemonSessionCatalogPage extends DaemonSessionListPage {
  workspace: string;
  workspaceId: string;
  cwd: string;
  groups?: DaemonSessionGroupCatalog;
  /** Reuse validator for this exact member representation. */
  etag?: string;
}

export interface DaemonSessionCatalogNotModified {
  workspace: string;
  workspaceId: string;
  cwd: string;
  ok: true;
  /** Member-level reuse instruction; the envelope is still HTTP 200. */
  status: 304;
  notModified: true;
  etag: string;
}

export interface DaemonSessionCatalogError {
  workspace: string;
  workspaceId?: string;
  cwd?: string;
  error: { code: string; message: string; status: number };
}

export interface DaemonSessionCatalogResult {
  /** One page, reuse instruction, or explicit error per selected workspace, in selection order. */
  workspaces: Array<
    | DaemonSessionCatalogPage
    | DaemonSessionCatalogNotModified
    | DaemonSessionCatalogError
  >;
}
