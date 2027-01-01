/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionArtifact,
  DaemonSessionTaskWithWorkflowStatus,
} from '@qwen-code/sdk/daemon';
import { publishedPreviewUrl } from '../artifacts/artifactUtils';
import { parseWebPreviewUrl } from './web-preview';

export interface PreviewSources {
  tasks: readonly DaemonSessionTaskWithWorkflowStatus[];
  artifacts: readonly DaemonSessionArtifact[];
}

const startupLine =
  /^\s*(?:[-➜*┃]\s*)?(?:Local:?|Loopback:|Listening on|Listening at:|Running on|Server running at|Starting development server at|Available on:)\s+(https?:\/\/(?:localhost|127\.0\.0\.1):\d{1,5}\/?)[ \t]*$/i;

export function webPreviewServices(
  { tasks, artifacts }: PreviewSources,
  shellUrl: string,
  daemonUrl: string,
) {
  const services = new Map<
    string,
    { url: URL; source: 'monitor' | 'published' }
  >();
  function add(input: string, source: 'monitor' | 'published') {
    if (/[?#]/.test(input)) return;
    const url = parseWebPreviewUrl(input, shellUrl, daemonUrl);
    if (url && !services.has(url.href)) services.set(url.href, { url, source });
  }
  for (const task of tasks) {
    if (
      task.kind !== 'monitor' ||
      task.status !== 'running' ||
      task.source ||
      task.ownerAgentId
    )
      continue;
    for (const { line } of task.recentEvents ?? []) {
      const address = startupLine.exec(line)?.[1];
      if (address) add(address, 'monitor');
      if (services.size === 5) return [...services.values()];
    }
  }
  for (const artifact of artifacts) {
    const url = publishedPreviewUrl(artifact);
    if (url) {
      add(url, 'published');
      if (services.size === 5) break;
    }
  }
  return [...services.values()];
}
