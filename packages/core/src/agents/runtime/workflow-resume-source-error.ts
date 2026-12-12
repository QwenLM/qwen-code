/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** A retry cannot establish the workflow's original source identity. */
export class WorkflowResumeSourceError extends Error {
  override readonly name = 'WorkflowResumeSourceError';
}
