/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomInt } from 'node:crypto';
import { z } from 'zod';
import {
  inboxAgentSettingsSchema,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import {
  readUserInboxAgentSettings,
  replaceUserInboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-store.js';

const updateSchema = z.strictObject({
  revision: z.int().nonnegative(),
  settings: inboxAgentSettingsSchema,
});

export interface InboxAgentSettingsScope {
  workspaceIds: readonly string[];
  modelServiceIds: readonly string[];
}

export interface SettingsView extends InboxAgentSettingsScope {
  revision: number;
  settings: InboxAgentSettings;
  unavailableModels?: Pick<
    InboxAgentSettings,
    'mode' | 'modelServiceId' | 'executionModelServiceId'
  >;
}

export function configuredInboxAgentSettings(view: SettingsView) {
  return view.unavailableModels
    ? { ...view.settings, ...view.unavailableModels }
    : view.settings;
}

export class InboxAgentSettingsError extends Error {
  constructor(
    readonly status: 400 | 403 | 409 | 503,
    message: string,
    readonly revision?: number,
  ) {
    super(message);
  }
}

export function resolveInboxAgentSettings(
  settings: InboxAgentSettings,
  modelServiceIds: readonly string[],
): Pick<SettingsView, 'settings' | 'unavailableModels'> {
  const available = new Set(modelServiceIds);
  let unavailableModels: SettingsView['unavailableModels'];
  const effective = { ...settings };
  for (const key of ['modelServiceId', 'executionModelServiceId'] as const) {
    const id = settings[key];
    if (id === undefined || available.has(id)) continue;
    unavailableModels ??= { mode: settings.mode };
    unavailableModels[key] = id;
    delete effective[key];
    effective.mode = 'off';
  }
  return unavailableModels
    ? { settings: effective, unavailableModels }
    : { settings };
}

export function createInboxAgentSettingsService(
  getScope: () => InboxAgentSettingsScope & { authorizationKey?: string },
  initialSettings?: InboxAgentSettings,
) {
  let bootSettings = initialSettings;
  if (bootSettings !== undefined) {
    queueMicrotask(() => {
      bootSettings = undefined;
    });
  }
  // A fresh epoch also invalidates proposals persisted by an earlier daemon.
  let revision = randomInt(2 ** 47);
  let last: string | undefined;
  function observe(settings: InboxAgentSettings, replaced = false) {
    const key = JSON.stringify(settings);
    if (replaced || (last !== undefined && key !== last)) revision++;
    last = key;
  }

  let previousAuthorization: string | undefined;
  function scopeFor(settings: InboxAgentSettings, writing: boolean) {
    const { workspaceIds, modelServiceIds, authorizationKey } = getScope();
    if (
      previousAuthorization !== undefined &&
      previousAuthorization !== authorizationKey
    )
      revision++;
    previousAuthorization = authorizationKey;
    const workspaces = new Set(workspaceIds);
    if (settings.workspaceIds.some((id) => !workspaces.has(id))) {
      throw new InboxAgentSettingsError(
        403,
        'Workspace not authorized',
        writing ? undefined : revision,
      );
    }
    const models = new Set(modelServiceIds);
    if (writing && settings.mode !== 'off') {
      const checkModel = (id: string | undefined) => {
        if (id !== undefined && !models.has(id)) {
          throw new InboxAgentSettingsError(400, 'Model service unavailable');
        }
      };
      checkModel(settings.modelServiceId);
      checkModel(settings.executionModelServiceId);
      for (const pool of settings.modelPools ?? []) {
        for (const member of pool.members) checkModel(member.modelServiceId);
      }
    }
    return {
      workspaceIds: [...workspaces],
      modelServiceIds: [...models],
    };
  }

  return {
    current(): SettingsView {
      const settings = bootSettings ?? readUserInboxAgentSettings();
      observe(settings);
      const scope = scopeFor(settings, false);
      return {
        revision,
        ...resolveInboxAgentSettings(settings, scope.modelServiceIds),
        ...scope,
      };
    },
    update(input: unknown): SettingsView {
      bootSettings = undefined;
      const result = updateSchema.safeParse(input);
      if (!result.success)
        throw new InboxAgentSettingsError(400, 'Invalid Inbox Agent settings');
      const { settings } = result.data;
      const scope = scopeFor(settings, true);
      replaceUserInboxAgentSettings(settings, (current) => {
        observe(current);
        if (revision !== result.data.revision) {
          throw new InboxAgentSettingsError(
            409,
            'Inbox Agent settings changed',
          );
        }
      });
      observe(settings, true);
      return {
        revision,
        ...resolveInboxAgentSettings(settings, scope.modelServiceIds),
        ...scope,
      };
    },
  };
}

export type InboxAgentSettingsService = ReturnType<
  typeof createInboxAgentSettingsService
>;
