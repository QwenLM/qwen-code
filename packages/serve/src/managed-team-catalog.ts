/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';
import { openTeamJson } from './managed-team-json.js';
import { createTeamTextModel } from './managed-team-text-model.js';

const endpoint = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u),
  model: z.string(),
  port: z.int(),
});

function validEndpoints(models: Array<z.infer<typeof endpoint>>) {
  for (const { port, model } of models)
    createTeamTextModel(String(port), model);
  return new Set(models.map(({ id }) => id)).size === models.length;
}

const actor = z.string().regex(/^\S+$/u);
const grants = z.strictObject({
  schemaVersion: z.literal(1),
  models: z
    .array(
      endpoint.extend({
        actorIds: z
          .array(actor)
          .refine((ids) => new Set(ids).size === ids.length),
      }),
    )
    .refine(validEndpoints),
});

export function parseTeamModels(
  raw: string | undefined,
  port: string | undefined,
  model: string | undefined,
) {
  try {
    if (raw === undefined) {
      if (!createTeamTextModel(port, model) || model === undefined) return [];
      return [{ id: 'default', model, port: Number(port), legacy: true }];
    }
    if (port !== undefined || model !== undefined) throw new Error();
    return z
      .array(endpoint)
      .refine(validEndpoints)
      .parse(JSON.parse(raw))
      .map((entry) => ({ ...entry, legacy: false }));
  } catch {
    throw new Error('invalid_input');
  }
}

export function openTeamCatalog(
  directory: string,
  models: ReturnType<typeof parseTeamModels>,
) {
  const store = openTeamJson(directory, 'team-catalog.json', grants, {
    schemaVersion: 1,
    models: [],
  });

  function list() {
    const saved = store.read().models;
    return models.map(({ id, model, port, legacy }) => {
      const match = saved.find(
        (entry) =>
          entry.id === id && entry.port === port && entry.model === model,
      );
      return {
        id,
        model,
        legacy,
        actorIds: legacy ? [] : (match?.actorIds ?? []),
      };
    });
  }

  return {
    list,
    allowed(actorId: string): string[] {
      if (!actor.safeParse(actorId).success) throw new Error('invalid_input');
      return list()
        .filter(({ legacy, actorIds }) => legacy || actorIds.includes(actorId))
        .map(({ id }) => id);
    },
    set(actorId: string, modelIds: string[]): void {
      if (
        !actor.safeParse(actorId).success ||
        !z.array(endpoint.shape.id).safeParse(modelIds).success ||
        models.some(({ legacy }) => legacy) ||
        new Set(modelIds).size !== modelIds.length ||
        modelIds.some((id) => !models.some((entry) => entry.id === id))
      )
        throw new Error('invalid_input');
      const current = list();
      store.write({
        schemaVersion: 1,
        models: models.map(({ id, model, port }, index) => {
          const actorIds = current[index].actorIds.filter(
            (item) => item !== actorId,
          );
          if (modelIds.includes(id)) actorIds.push(actorId);
          return { id, model, port, actorIds };
        }),
      });
    },
  };
}
