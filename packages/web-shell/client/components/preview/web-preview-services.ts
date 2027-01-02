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

const loopbackUrl = /https?:\/\/[^\s<>"'`]+/gi;
const loopbackRoot =
  /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d{1,5}\/?$/i;
const httpMethodLine =
  /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE|CONNECT)\s+https?:\/\//i;
const startupCue =
  /^(?:local|loopback|listen(?:ing)?|running|available|accepting|serving|start(?:ed|ing)?|ready)$/i;
const failureCue =
  /^(?:no|not|never|cannot|unable|fail(?:ed|ure)?|error|unavailable|stop(?:ped|ping)?|request(?:s|ed|ing)?|test(?:s|ed|ing)?|.*n['’]t)$/i;

function scanMonitorLine(line: string) {
  if (httpMethodLine.test(line)) return [];
  const words = line.toLowerCase().match(/[a-z]+(?:['’]t)?/g) ?? [];
  if (words.some((word) => failureCue.test(word))) return [];
  const ordered = words.some((word) => startupCue.test(word));
  return (line.match(loopbackUrl) ?? [])
    .map((raw) => raw.replace(/[.,;:!)\]}>'"`]+$/g, ''))
    .filter((address) => loopbackRoot.test(address))
    .map((address) => ({ address, ordered }));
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
  const monitorCandidates: Array<{ address: string; ordered: boolean }> = [];
  for (const task of tasks) {
    if (
      task.kind !== 'monitor' ||
      task.status !== 'running' ||
      task.source ||
      task.ownerAgentId
    )
      continue;
    for (const { line } of task.recentEvents ?? []) {
      monitorCandidates.push(...scanMonitorLine(line));
    }
  }
  monitorCandidates.sort(
    (left, right) => Number(right.ordered) - Number(left.ordered),
  );
  for (const { address } of monitorCandidates) {
    add(address, 'monitor');
    if (services.size === 5) return [...services.values()];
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
