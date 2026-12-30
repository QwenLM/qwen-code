/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { getOperatorSettingsPaths } from '@qwen-code/settings/config/execution-sandbox-settings.js';
import {
  parseJsoncObject,
  updateSettingsFilePreservingFormat,
} from '@qwen-code/settings/utils/jsonc-editor.js';
import { repositoryKey } from './github-pr-ingress.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { readPrOperator } from './github-pr-daemon.js';

const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[\w.:@()/+-]+$/);
const input = z
  .object({
    revision: z.string(),
    enabled: z.boolean(),
    modelServiceId: z.string().max(256),
    maxConcurrentTasks: z.number().int().min(1).max(16),
    repositories: z.record(
      z
        .string()
        .refine(
          (repo) =>
            /^github\.com\//i.test(repo) &&
            repositoryKey.safeParse(repo).success,
        ),
      z.string().regex(/^[\w.-]{1,160}$/),
    ),
  })
  .strict();
function read(path: string) {
  let text: string;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.mode & 0o022)
      throw new Error('Unsafe settings file');
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  const action = z.looseObject({
    enabled: z.boolean().optional(),
    modelServiceId: z.string().optional(),
  });
  const tasks = z.looseObject({
    enabled: z.boolean().optional(),
    actions: z
      .looseObject({
        review: action.optional(),
        'verify-pr': action.optional(),
      })
      .optional(),
  });
  const eventInbox = z.object({ githubPrTasks: tasks.optional() });
  const serve = z.object({ eventInbox: eventInbox.optional() });
  return z.object({ serve: serve.optional() }).parse(parseJsoncObject(text))
    .serve?.eventInbox?.githubPrTasks;
}
export async function prSettings(
  registry: Pick<WorkspaceRegistry, 'getByWorkspaceId'>,
  body?: unknown,
  paths = getOperatorSettingsPaths(),
  authorized = () => true,
) {
  const [defaults, user, system] = paths;
  const models: string[] = await readPrOperator(dirname(user!))
    .then((op) =>
      Object.keys(op.flashCatalog).filter(
        (key) =>
          id.safeParse(key).success &&
          key === `${op.flashCatalog[key]!.model}(openai)`,
      ),
    )
    .catch(() => []);
  if (
    !authorized() ||
    read(defaults!) !== undefined ||
    read(system!) !== undefined
  )
    throw new Error('Managed settings');
  const current = read(user!) ?? {};
  const revision = createHash('sha256')
    .update(JSON.stringify(current))
    .digest('hex');
  if (current.actions?.['verify-pr']?.enabled)
    throw new Error('Verification unavailable');
  const config = input.parse({
    revision,
    enabled:
      current.enabled === true && current.actions?.review?.enabled === true,
    modelServiceId:
      models.find((id) => id === current.actions?.review?.modelServiceId) ?? '',
    maxConcurrentTasks: current['maxConcurrentTasks'] ?? 1,
    repositories: current['repositories'] ?? {},
  });
  if (body === undefined) return { ...config, models };
  const next = input.parse(body);
  if (next.revision !== revision) throw new Error('Settings changed');
  const entries = Object.entries(next.repositories);
  const repos = Object.fromEntries(
    entries.map(([repo, workspace]) => [repo.toLowerCase(), workspace]),
  );
  if (
    Object.keys(repos).length !== entries.length ||
    (next.modelServiceId && !models.includes(next.modelServiceId)) ||
    (next.enabled && (!entries.length || !next.modelServiceId))
  )
    throw new Error('Invalid mapping');
  for (const workspace of Object.values(repos)) {
    const runtime = registry.getByWorkspaceId(workspace);
    if (
      !runtime?.trusted ||
      runtime.workspaceId !== workspace ||
      runtime.generationGuard?.closed !== false ||
      (runtime.provenance && runtime.provenance !== 'existing')
    )
      throw new Error('Workspace unavailable');
  }
  const storedReviewModelId = current.actions?.review?.modelServiceId;
  const preserveStoredModel =
    storedReviewModelId !== undefined && !models.includes(storedReviewModelId);
  const reviewModelId =
    next.modelServiceId ||
    (preserveStoredModel ? storedReviewModelId : undefined);
  const githubPrTasks = {
    ...current,
    enabled: next.enabled,
    maxConcurrentTasks: next.maxConcurrentTasks,
    queuePolicy: 'latest-head-wins',
    actions: {
      ...current.actions,
      review: {
        enabled: next.enabled,
        ...(reviewModelId ? { modelServiceId: reviewModelId } : {}),
      },
    },
    repositories: repos,
  };
  if (
    !updateSettingsFilePreservingFormat(
      user!,
      { serve: { eventInbox: { githubPrTasks } } },
      false,
      ['serve', 'eventInbox', 'githubPrTasks'],
    )
  )
    throw new Error('Write rejected');
  return {
    ...next,
    repositories: repos,
    models,
    revision: createHash('sha256')
      .update(JSON.stringify(read(user!)))
      .digest('hex'),
  };
}
