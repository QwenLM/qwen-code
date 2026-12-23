/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { stableSessionArtifactId } from '@qwen-code/qwen-code-core/services/session-artifact-persistence.js';
import {
  fakeBridge,
  makeWorkspaceRuntimeForTest,
} from './server-test-fixture.js';
import { createWorkspaceFileSystemFactory } from '../fs/index.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import { createRequestedSessionIdAdmission } from '../session-id-admission.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { PortabilityDeps } from '../session-portability/routes.js';

export async function workspace(
  root: string,
  name: string,
  primary = true,
  sessionRuntimeBaseDir = path.join(root, 'runtime'),
) {
  const workspaceCwd = path.join(root, name);
  await mkdir(workspaceCwd);
  const generationGuard = createWorkspaceGenerationGuard();
  return {
    ...makeWorkspaceRuntimeForTest({
      workspaceId: randomUUID().replaceAll('-', '').slice(0, 16),
      workspaceCwd,
      primary,
      bridge: fakeBridge(),
      generationGuard,
      sessionRuntimeBaseDir,
    }),
    generationGuard,
    routeFileSystemFactory: createWorkspaceFileSystemFactory({
      boundWorkspaces: [workspaceCwd],
      trusted: true,
      emit: () => {},
    }),
  };
}

export function dependencies(...runtimes: WorkspaceRuntime[]): PortabilityDeps {
  const archiveCoordinator = new SessionArchiveCoordinator();
  return {
    workspaceRegistry: createWorkspaceRegistry(runtimes),
    archiveCoordinator,
    requestedSessionIdAdmission: createRequestedSessionIdAdmission({
      archiveCoordinator,
      getBridges: () => runtimes.map((runtime) => runtime.bridge),
      getPersistenceTargets: () =>
        runtimes.map((runtime) => ({
          workspaceCwd: runtime.workspaceCwd,
          runtimeBaseDir: runtime.sessionRuntimeBaseDir,
        })),
    }),
  };
}

export function history(
  sessionId: string,
  cwd: string,
  text: string,
  report?: string,
) {
  const timestamp = '2026-12-21T01:00:00.000Z';
  const turnId = sessionId + '########1';
  const records: Array<Record<string, unknown>> = [
    {
      type: 'user',
      uuid: 'user',
      parentUuid: null,
      promptId: turnId,
      message: { role: 'user', parts: [{ text }] },
    },
    {
      type: 'assistant',
      uuid: 'assistant',
      parentUuid: 'user',
      message: { role: 'model', parts: [{ text: 'Report created' }] },
    },
  ];
  if (report) {
    const artifact = {
      id: stableSessionArtifactId(sessionId, 'workspace:' + report),
      storage: 'workspace',
      kind: 'file',
      status: 'available',
      title: report,
      workspacePath: report,
      source: 'tool',
      revision: 1,
      retention: 'restorable',
      clientRetained: false,
      turnId,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    records.push({
      type: 'system',
      uuid: 'snapshot',
      parentUuid: 'assistant',
      subtype: 'session_artifact_snapshot',
      systemPayload: {
        v: 2,
        sequence: 1,
        sessionId,
        recordedAt: timestamp,
        artifacts: [artifact],
      },
    });
  }
  return records
    .map(
      (record) =>
        JSON.stringify({
          ...record,
          sessionId,
          cwd,
          timestamp,
          version: 'test',
        }) + '\n',
    )
    .join('');
}
