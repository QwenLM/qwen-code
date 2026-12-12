/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import type { Config } from '../config/config.js';
import {
  isProcessRunning,
  readWorkflowCheckpointDetailed,
} from './workflow-checkpoint.js';

/**
 * Whether destructive cleanup of a run's journal/inline artifacts may proceed.
 * Settled runs remove their checkpoint on completion, so `missing` indicates
 * no live-writer claim exists. A checkpoint whose writer cannot be proven
 * exited blocks cleanup; a local pid is left to the registry/claim that owns
 * this process's runs.
 */
export async function canDeleteWorkflowRunArtifacts(
  config: Config,
  runId: string,
): Promise<boolean> {
  const read = await readWorkflowCheckpointDetailed(config, runId);
  if (read.kind === 'missing') return true;
  if (read.kind === 'unreadable') return false;
  const checkpoint = read.checkpoint;
  if (checkpoint.hostname !== os.hostname()) return false;
  if (checkpoint.pid === process.pid) return true;
  return !isProcessRunning(checkpoint.pid);
}
