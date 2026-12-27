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
