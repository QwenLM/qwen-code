/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface DaemonSessionBundleOptions {
  workspaceGeneration: string;
  /** Request registered files as well as the conversation history. */
  includeArtifacts: boolean;
  signal?: AbortSignal;
}

/** A display-only preview. The receiving daemon validates the complete bundle. */
export interface DaemonSessionBundleSummary {
  title: string;
  sourceSessionId: string;
  artifactMode: 'excluded' | 'complete' | 'partial';
  artifacts: Array<{
    artifactId: string;
    title: string;
    status:
      | 'excluded'
      | 'reference'
      | 'changed'
      | 'included'
      | 'missing'
      | 'denied'
      | 'unsupported'
      | 'too_large';
    relativePath?: string;
  }>;
}

export interface DaemonSessionBundleDownload {
  filename: string;
  body: ReadableStream<Uint8Array>;
  summary: DaemonSessionBundleSummary;
}

export interface DaemonSessionImportItem {
  /** Persist before sending and reuse after connection loss. */
  operationId: string;
  file: File;
}

export interface DaemonSessionImportOptions extends DaemonSessionBundleOptions {
  idPolicy: 'preserve' | 'regenerate';
}

export interface DaemonSessionOperationArtifact {
  artifactId: string;
  title: string;
  status: string;
  relativePath?: string;
  reason?: string;
}

export interface DaemonSessionOperationError {
  code: string;
  message: string;
  retryable?: boolean;
}

export interface DaemonSessionImportResult {
  operationId: string;
  status: 'pending' | 'succeeded' | 'failed';
  workspaceId?: string;
  workspaceCwd?: string;
  sessionId?: string;
  artifacts?: DaemonSessionOperationArtifact[];
  error?: DaemonSessionOperationError;
}

export interface DaemonSessionTransferTarget {
  receiverId: string;
  workspaces: Array<{
    workspaceId: string;
    workspaceCwd: string;
    workspaceGeneration: string;
  }>;
}

export interface DaemonSessionTransferOptions
  extends DaemonSessionBundleOptions {
  /** Persist this ID before submitting. Reuse it for the same move after connection loss. */
  operationId: string;
  linkName: string;
  receiverId: string;
  targetWorkspaceId: string;
  targetWorkspaceGeneration: string;
}

export interface DaemonSessionTransferResult {
  status:
    | 'awaiting_confirmation'
    | 'cleanup_pending'
    | 'completed'
    | 'source_changed'
    | 'target_changed'
    | 'failed';
  operationId: string;
  sessionId: string;
  sourceWorkspaceId: string;
  /** Resolved workspace on the receiving daemon. */
  workspaceId: string;
  linkName: string;
  receiverId: string;
  includeArtifacts: boolean;
  artifacts: Array<{
    artifactId: string;
    status: string;
    source: 'retained' | 'released' | 'pending';
    reason?: string;
  }>;
}
