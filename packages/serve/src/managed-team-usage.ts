/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';
import { openTeamJson } from './managed-team-json.js';

const id = z.string().refine((value) => value !== '' && value === value.trim());
const scope = id.nullable();
const period = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const count = z.int().nonnegative();
const limit = z.int().positive().nullable();
const dimensions = z.object({ actorId: id, workspaceId: id, modelId: id });
const usage = z.object({
  rows: z.array(
    dimensions.extend({
      month: period,
      tokens: count,
      unknown: count,
      requests: count,
    }),
  ),
  budgets: z.array(z.object({ actorId: scope, tokens: z.int().positive() })),
});

function currentMonth() {
  return new Date().toISOString().slice(0, 7);
}

export function openTeamUsage(directory: string) {
  // Usage storage must not prevent the team gateway from starting.
  let persisted:
    | ReturnType<typeof openTeamJson<z.infer<typeof usage>>>
    | undefined;
  function getStore() {
    return (persisted ??= openTeamJson(directory, 'team-usage.json', usage, {
      rows: [],
      budgets: [],
    }));
  }

  return {
    record(
      actorId: string,
      workspaceId: string,
      modelId: string,
      tokens: number | null,
    ): void {
      if (
        !dimensions.safeParse({ actorId, workspaceId, modelId }).success ||
        !count.nullable().safeParse(tokens).success
      ) {
        throw new Error('invalid_input');
      }
      const month = currentMonth();
      const store = getStore();
      const state = store.read();
      const rows = state.rows.slice();
      const index = rows.findIndex(
        (row) =>
          row.month === month &&
          row.actorId === actorId &&
          row.workspaceId === workspaceId &&
          row.modelId === modelId,
      );
      const previous = rows[index];
      const next = {
        month,
        actorId,
        workspaceId,
        modelId,
        tokens: (previous?.tokens ?? 0) + (tokens ?? 0),
        unknown: (previous?.unknown ?? 0) + (tokens === null ? 1 : 0),
        requests: (previous?.requests ?? 0) + 1,
      };
      if (
        !Number.isSafeInteger(next.tokens) ||
        !Number.isSafeInteger(next.unknown) ||
        !Number.isSafeInteger(next.requests)
      ) {
        throw new Error('invalid_input');
      }
      if (index === -1) rows.push(next);
      else rows[index] = next;
      store.write({ ...state, rows });
    },

    setBudget(actorId: string | null, tokens: number | null): void {
      if (
        !scope.safeParse(actorId).success ||
        !limit.safeParse(tokens).success
      ) {
        throw new Error('invalid_input');
      }
      const store = getStore();
      const state = store.read();
      const budgets = state.budgets.filter((item) => item.actorId !== actorId);
      if (tokens !== null) budgets.push({ actorId, tokens });
      store.write({ ...state, budgets });
    },

    summary(actorId: string | null, month = currentMonth()) {
      if (
        !scope.safeParse(actorId).success ||
        !period.safeParse(month).success
      ) {
        throw new Error('invalid_input');
      }
      const state = getStore().read();
      const visible = (item: { actorId: string | null }) =>
        actorId === null || item.actorId === actorId;
      return {
        month,
        rows: state.rows
          .filter((row) => row.month === month && visible(row))
          .map(({ month: _, ...row }) => row),
        budgets: state.budgets.filter(visible).map((item) => ({ ...item })),
      };
    },
  };
}
