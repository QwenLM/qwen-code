/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { sessionRecencyPath } from './session-recency.js';
import {
  moveSessionTitleSidecar,
  sessionTitleSidecarPath,
} from './session-title-sidecar.js';
import {
  moveSessionBranchSidecar,
  sessionBranchSidecarPath,
} from './session-branch-sidecar.js';
import {
  moveSessionArtifactSummarySidecar,
  sessionArtifactSummarySidecarPath,
} from './session-artifact-summary-sidecar.js';
import {
  moveSessionPromptTimeSidecar,
  sessionPromptTimeSidecarPath,
} from './session-prompt-time-sidecar.js';
import {
  moveSessionAttributionSidecar,
  sessionAttributionSidecarPath,
} from './session-attribution-sidecar.js';
import {
  moveSessionTelemetrySidecar,
  sessionTelemetrySidecarPath,
} from './session-telemetry-sidecar.js';
import {
  moveSessionCwdSidecar,
  sessionCwdSidecarPath,
} from './session-cwd-sidecar.js';
import {
  moveSessionFollowupSidecar,
  sessionFollowupSidecarPath,
} from './session-followup-sidecar.js';
import {
  moveSessionBookmarksSidecar,
  sessionBookmarksSidecarPath,
} from './session-bookmarks-sidecar.js';

export function moveOptionalSessionSidecars(options: {
  sessionId: string;
  sourceDir: string;
  targetDir: string;
  sourcePath: (file: string) => string;
  rewriteCwd?: string;
  assertCleanupOwned?: () => void;
  onError: (label: string, error: unknown) => void;
}): void {
  const { sessionId, sourceDir, targetDir, assertCleanupOwned } = options;
  function move(
    label: string,
    pathFor: (dir: string, id: string) => string,
    moveFile: (from: string, to: string) => void,
  ): void {
    try {
      assertCleanupOwned?.();
      moveFile(
        options.sourcePath(pathFor(sourceDir, sessionId)),
        pathFor(targetDir, sessionId),
      );
    } catch (error) {
      assertCleanupOwned?.();
      options.onError(label, error);
    }
  }

  move('title sidecar', sessionTitleSidecarPath, moveSessionTitleSidecar);
  move('recency', sessionRecencyPath, moveSessionBranchSidecar);
  move('branch sidecar', sessionBranchSidecarPath, moveSessionBranchSidecar);
  move(
    'artifact summary sidecar',
    sessionArtifactSummarySidecarPath,
    moveSessionArtifactSummarySidecar,
  );
  move(
    'prompt-time sidecar',
    sessionPromptTimeSidecarPath,
    moveSessionPromptTimeSidecar,
  );
  move(
    'attribution sidecar',
    sessionAttributionSidecarPath,
    moveSessionAttributionSidecar,
  );
  move(
    'telemetry sidecar',
    sessionTelemetrySidecarPath,
    moveSessionTelemetrySidecar,
  );
  move('cwd sidecar', sessionCwdSidecarPath, (from, to) =>
    moveSessionCwdSidecar(from, to, options.rewriteCwd),
  );
  move(
    'followup sidecar',
    sessionFollowupSidecarPath,
    moveSessionFollowupSidecar,
  );
  move(
    'bookmarks sidecar',
    sessionBookmarksSidecarPath,
    moveSessionBookmarksSidecar,
  );
}
