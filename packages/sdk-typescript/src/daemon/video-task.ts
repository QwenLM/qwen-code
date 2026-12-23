/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface DaemonVideoTaskSnapshot {
  taskId: string;
  toolCallId: string;
  sessionId: string;
  operation: string;
  createdAt: number;
  phase:
    | 'submitting'
    | 'submission_unknown'
    | 'partial'
    | 'queued'
    | 'running'
    | 'downloading'
    | 'download_failed'
    | 'publishing'
    | 'completed'
    | 'failed'
    | 'unavailable'
    | 'paused';
  error?: string;
  active: boolean;
  canRetry: boolean;
  outputs: Array<{
    role: 'video' | 'lastFrame';
    state:
      | 'pending'
      | 'saved'
      | 'registered'
      | 'download_failed'
      | 'unavailable';
    workspacePath?: string;
  }>;
}
