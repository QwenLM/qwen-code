/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import { vi } from 'vitest';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  DEFAULT_INBOX_AGENT_SETTINGS,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { replaceUserInboxAgentSettings } from '@qwen-code/settings/config/serve-inbox-agent-store.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { createInboxAgentSettingsService } from './agent-settings.js';
import {
  createDaemonInboxLearning,
  type DaemonInboxLearningDeps,
} from './daemon-agent-learning.js';

export const LEARNING_TEST_NOW = 1_800_000_000_000;

export const observationFixture = {
  workspaceId: 'ws-a',
  caseId: '40ad9f80-f74e-49e6-96b4-323860792837',
  caseRevision: 2,
  action: 'dispatch_playbook',
  playbookId: 'maintain_pr',
  prSignals: ['failingCi'],
} as const;

export function makeLearningSettings(
  overrides: Partial<InboxAgentSettings> = {},
) {
  return {
    ...DEFAULT_INBOX_AGENT_SETTINGS,
    mode: 'assist',
    workspaceIds: ['ws-a'],
    modelServiceId: 'm',
    policies: [
      {
        id: 'p-ci',
        name: 'CI policy',
        enabled: true,
        workspaceIds: ['ws-a'],
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        instructions: '',
        mode: 'assist',
        allowedActions: ['dispatch_playbook', 'complete_case'],
        allowedPlaybooks: ['diagnose_pr_readonly'],
      },
    ],
    learning: { ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true },
    ...overrides,
  } satisfies InboxAgentSettings;
}

function makeLearningRuntime(
  home: string,
  workspaceId = 'ws-a',
  sshWorkspace = false,
) {
  const workspaceCwd = join(home, workspaceId);
  mkdirSync(workspaceCwd, { recursive: true });
  return {
    workspaceId,
    workspaceCwd,
    bridge: { getSessionSummary: vi.fn() },
    sessionRuntimeBaseDir: join(home, `rt-${workspaceId}`),
    trusted: true,
    routeFileSystemFactory: sshWorkspace ? { sshWorkspace: true } : {},
    generationGuard: { closed: false },
    env: { mode: 'parent-process', overlayKeys: [] },
  };
}

export function makeLearningHarness(input: {
  home: string;
  auditFilePath: string;
  settings: InboxAgentSettings;
  caseStore?: DaemonInboxLearningDeps['caseStore'];
  readEffectiveSettings?: () => InboxAgentSettings;
  now?: () => number;
}) {
  const { home, auditFilePath, settings } = input;
  const feedback: Array<{ decisionId: string; feedback: string }> = [];
  replaceUserInboxAgentSettings(settings, () => {});
  const app = express();
  app.use(express.json());
  const runtimeB = makeLearningRuntime(home, 'ws-b');
  const runtime = makeLearningRuntime(home);
  const runtimes = [
    runtime,
    runtimeB,
    makeLearningRuntime(home, 'ws-ssh', true),
  ];
  const registry = {
    getByWorkspaceId: (id: string) =>
      runtimes.find((runtime) => runtime.workspaceId === id),
    listAllEntries: () => [],
  } as unknown as WorkspaceRegistry;
  const service = createInboxAgentSettingsService(() => ({
    workspaceIds: runtimes
      .filter((rt) => rt.trusted)
      .map((rt) => rt.workspaceId),
    modelServiceIds: ['m'],
  }));
  const handle = createDaemonInboxLearning({
    app,
    runtimeToken: 'primary-token',
    strictGate: (_req, _res, next) => next(),
    auditFilePath,
    caseFilePath: `${auditFilePath}.cases`,
    registry,
    service,
    caseStore:
      input.caseStore ??
      ({
        list: () => ({ items: [] }),
        journal: () => ({ proposedMode: 'assist', intents: [], feedback }),
      } as unknown as DaemonInboxLearningDeps['caseStore']),
    inbox: { current: () => [] },
    gate: (_req, _res, next) => next(),
    models: () => [],
    ...(input.readEffectiveSettings
      ? { readEffectiveSettings: input.readEffectiveSettings }
      : {}),
    resolveDefaultModelId: () => undefined,
    now: input.now ?? (() => LEARNING_TEST_NOW),
  });
  return { app, handle, runtime, runtimeB, feedback, service };
}
