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
    if (writing) {
      const models = new Set(modelServiceIds);
      for (const id of [
        settings.modelServiceId,
        settings.executionModelServiceId,
      ]) {
        if (id !== undefined && !models.has(id)) {
          throw new InboxAgentSettingsError(400, 'Model service unavailable');
        }
      }
    }
    return {
      workspaceIds: [...workspaces],
      modelServiceIds: [...new Set(modelServiceIds)],
    };
  }

  return {
    current(): SettingsView {
      const settings = bootSettings ?? readUserInboxAgentSettings();
      observe(settings);
      const scope = scopeFor(settings, false);
      const available = new Set(scope.modelServiceIds);
      if (
        [settings.modelServiceId, settings.executionModelServiceId].every(
          (id) => id === undefined || available.has(id),
        )
      ) {
        return { revision, settings, ...scope };
      }
      const next = { ...settings };
      if (
        next.modelServiceId !== undefined &&
        !available.has(next.modelServiceId)
      ) {
        delete next.modelServiceId;
      }
      if (
        next.executionModelServiceId !== undefined &&
        !available.has(next.executionModelServiceId)
      ) {
        delete next.executionModelServiceId;
      }
      return { revision, settings: next, ...scope };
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
      return { revision, settings, ...scope };
    },
  };
}

export type InboxAgentSettingsService = ReturnType<
  typeof createInboxAgentSettingsService
>;
