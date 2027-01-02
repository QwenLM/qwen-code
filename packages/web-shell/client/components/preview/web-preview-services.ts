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
  /^\s*(?:[-➜*┃]\s*)?((?:[a-z][a-z0-9'’.-]*:?[ \t]+){0,3}[a-z][a-z0-9'’.-]*:?)[ \t]+(https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d{1,5}\/?)[ \t]*$/i;
const startupCue =
  /^(?:local|loopback|listen(?:ing)?|running|available|accepting|serving|start(?:ed|ing)?|ready)$/i;
const failureCue =
  /^(?:no|not|never|cannot|unable|fail(?:ed|ure)?|error|unavailable|stop(?:ped|ping)?|.*n['’]t)$/i;

function startupAddress(line: string): string | undefined {
  const match = startupLine.exec(line);
  if (!match) return undefined;
  const words = match[1]
    .trim()
    .split(/[ \t]+/)
    .map((word) => word.replace(/:$/, ''));
  if (words.some((word) => failureCue.test(word))) return undefined;
  if (!words.some((word) => startupCue.test(word))) return undefined;
  return match[2];
}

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
    if (!url) return;
    if (url.hostname === '0.0.0.0') url.hostname = 'localhost';
    if (!services.has(url.href)) services.set(url.href, { url, source });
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
      const address = startupAddress(line);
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
