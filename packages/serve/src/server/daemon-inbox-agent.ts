/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import type { Application } from 'express';
import {
  startDaemonInboxAgent,
  type InboxAgentAdapters,
} from '../inbox/daemon-agent.js';
import { inboxRoutes } from '../inbox/conversation-model.js';
import { InboxKnowledgePreferencesUnavailableError } from '../inbox/knowledge-preference-store.js';
import type { InboxKnowledgePreferenceList } from '../inbox/model-pool-runtime.js';
import {
  DEFAULT_INBOX_AGENT_SETTINGS,
  inboxAgentSettingsSchema,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';

type AgentDeps = Parameters<typeof startDaemonInboxAgent>[1];
type BootLayers = {
  merged: Omit<Parameters<typeof inboxRoutes>[0], 'env'> & {
    serve?: { inboxAgent?: unknown };
  };
  user: {
    settings?: {
      serve?: { inboxHttpModelBaseUrls?: string[] };
    };
    originalSettings?: {
      serve?: { inboxAgent?: unknown };
    };
  };
};

export function createInboxExecutorModelPoolBindings(args: {
  modelRouteHealthTracker: NonNullable<AgentDeps['modelRouteHealthTracker']>;
  getRoutesConfig: AgentDeps['config'];
  loadDaemonSettings: () => {
    user?: { originalSettings?: { serve?: { inboxAgent?: unknown } } };
  };
}) {
  let readConfirmedPreferences:
    | ((workspaceId: string) => InboxKnowledgePreferenceList)
    | undefined;
  return {
    executorDeps: {
      modelRouteHealthTracker: args.modelRouteHealthTracker,
      listModelRoutes: () => inboxRoutes(args.getRoutesConfig()),
      readInboxAgentSettings: () => {
        const { user } = args.loadDaemonSettings();
        return inboxAgentSettingsSchema.parse(
          user?.originalSettings?.serve?.inboxAgent ??
            DEFAULT_INBOX_AGENT_SETTINGS,
        );
      },
      readConfirmedPreferences: (workspaceId: string) => {
        if (!readConfirmedPreferences) {
          throw new InboxKnowledgePreferencesUnavailableError();
        }
        return readConfirmedPreferences(workspaceId);
      },
    },
    mountDeps: {
      modelRouteHealthTracker: args.modelRouteHealthTracker,
      onConfirmedPreferencesReady: (
        reader: (workspaceId: string) => InboxKnowledgePreferenceList,
      ) => {
        readConfirmedPreferences = reader;
      },
    },
  };
}

export function mountDaemonInboxAgent(args: {
  app: Application;
  lifecycle: {
    whenAdmitted(): Promise<void>;
    addAppDrain(drain: () => Promise<void>): void;
  };
  shared: Pick<
    AgentDeps,
    'runtimeToken' | 'strictGate' | 'registry' | 'config'
  >;
  inbox: AgentDeps['inbox'];
  auditFilePath: string;
  executor: AgentDeps['executor'];
  adapters?: InboxAgentAdapters;
  modelRouteHealthTracker?: AgentDeps['modelRouteHealthTracker'];
  onConfirmedPreferencesReady?: AgentDeps['onConfirmedPreferencesReady'];
  isClosing(): boolean;
  requestedSessionIdAdmission?: AgentDeps['requestedSessionIdAdmission'];
  userSettings?: AgentDeps['userSettings'];
  bootLayers?: BootLayers;
  env: NodeJS.ProcessEnv;
}): void {
  const {
    app,
    lifecycle,
    shared,
    inbox,
    auditFilePath,
    executor,
    adapters,
    modelRouteHealthTracker,
    onConfirmedPreferencesReady,
    isClosing,
    requestedSessionIdAdmission,
    userSettings,
    bootLayers,
    env,
  } = args;
  const boot = (() => {
    if (!bootLayers) return undefined;
    try {
      const settings = inboxAgentSettingsSchema.parse(
        bootLayers.user.originalSettings?.serve?.inboxAgent ??
          DEFAULT_INBOX_AGENT_SETTINGS,
      );
      if (settings.mode !== 'off') return undefined;
      return {
        settings,
        routes: inboxRoutes({
          inboxHttpModelBaseUrls:
            bootLayers.user.settings?.serve?.inboxHttpModelBaseUrls,
          modelProviders: bootLayers.merged.modelProviders,
          providerProtocol: bootLayers.merged.providerProtocol,
          ...(typeof bootLayers.merged.fastModel === 'string'
            ? { fastModel: bootLayers.merged.fastModel }
            : {}),
          env,
        }),
      };
    } catch {
      return undefined;
    }
  })();
  const routes = express.Router();
  app.use(routes);
  const agent = lifecycle.whenAdmitted().then(
    () =>
      startDaemonInboxAgent(routes, {
        ...shared,
        inbox,
        auditFilePath,
        executor,
        adapters,
        modelRouteHealthTracker,
        onConfirmedPreferencesReady,
        requestedSessionIdAdmission,
        userSettings,
        boot,
        isClosing,
      }),
    () => undefined,
  );
  lifecycle.addAppDrain(async () => (await agent)?.stop());
}
