/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const workspace = z.string().regex(/^[\w.-]{1,160}$/);
const repository = z
  .string()
  .refine(
    (repo) =>
      /^github\.com\//i.test(repo) && repositoryKey.safeParse(repo).success,
  );
const input = z
  .object({
    revision: z.string(),
    enabled: z.boolean(),
    modelServiceId: z.string().max(256),
    maxConcurrentTasks: z.number().int().min(1).max(16),
    repositories: z.record(repository, workspace),
    models: z.array(z.string()).optional(),
  })
  .strict();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readText(path: string, user: boolean) {
  let text: string;
  try {
    const stat = lstatSync(path);
    const unsafe =
      process.platform !== 'win32' &&
      (user
        ? stat.uid !== process.getuid?.() || (stat.mode & 0o002) !== 0
        : (stat.mode & 0o022) !== 0);
    if (!stat.isFile() || unsafe) throw new Error('Unsafe settings file');
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  return text;
}

function read(path: string, user = false): Record<string, unknown> | undefined {
  const text = readText(path, user);
  if (text === undefined) return;
  const serve = parseJsoncObject(text)['serve'];
  const eventInbox = isRecord(serve) ? serve['eventInbox'] : undefined;
  const tasks = isRecord(eventInbox) ? eventInbox['githubPrTasks'] : undefined;
  return isRecord(tasks) ? tasks : undefined;
}

function managedScope(path: string) {
  const text = readText(path, false);
  if (text === undefined) return false;
  const serve = parseJsoncObject(text)['serve'];
  if (serve === undefined) return false;
  if (!isRecord(serve)) return true;
  const eventInbox = serve['eventInbox'];
  if (eventInbox === undefined) return false;
  return !isRecord(eventInbox) || eventInbox['githubPrTasks'] !== undefined;
}

function maxConcurrentTasks(value: unknown) {
  const tasks = z.number().int().min(1).max(16).safeParse(value);
  return tasks.success ? tasks.data : 1;
}

function readRepositories(value: unknown) {
  const repositories: Record<string, string> = {};
  if (!isRecord(value)) return repositories;
  for (const [name, workspaceId] of Object.entries(value)) {
    if (
      !repository.safeParse(name).success ||
      !workspace.safeParse(workspaceId).success
    )
      continue;
    const key = name.toLowerCase();
    if (!(key in repositories)) repositories[key] = workspaceId as string;
  }
  return repositories;
}

function createSettingsFile(path: string) {
  try {
    writeFileSync(path, '{}\n', { flag: 'wx', mode: 0o600 });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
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
  if (!authorized() || managedScope(defaults!) || managedScope(system!))
    throw new Error('Managed settings');
  const current = read(user!, true) ?? {};
  const revision = createHash('sha256')
    .update(JSON.stringify(current))
    .digest('hex');
  const actions = isRecord(current['actions']) ? current['actions'] : {};
  const review = isRecord(actions['review']) ? actions['review'] : {};
  const storedModel =
    typeof review['modelServiceId'] === 'string'
      ? review['modelServiceId']
      : '';
  const modelServiceId = models.find((model) => model === storedModel) ?? '';
  const storedRepositories = readRepositories(current['repositories']);
  const enabled =
    current['enabled'] === true &&
    review['enabled'] === true &&
    modelServiceId !== '' &&
    Object.keys(storedRepositories).length > 0;
  const config = input.parse({
    revision,
    enabled,
    modelServiceId,
    maxConcurrentTasks: maxConcurrentTasks(current['maxConcurrentTasks']),
    repositories: storedRepositories,
  });
  if (body === undefined) return { ...config, models };
  if (
    isRecord(actions['verify-pr']) &&
    actions['verify-pr']['enabled'] === true
  )
    throw new Error('Verification unavailable');
  const next = input.parse(body);
  if (next.revision !== revision) throw new Error('Settings changed');
  const entries = Object.entries(next.repositories);
  const repos = Object.fromEntries(
    entries.map(([name, workspaceId]) => [name.toLowerCase(), workspaceId]),
  );
  if (
    Object.keys(repos).length !== entries.length ||
    (next.modelServiceId && !models.includes(next.modelServiceId)) ||
    (next.enabled && (!entries.length || !next.modelServiceId))
  )
    throw new Error('Invalid mapping');
  if (next.enabled) {
    for (const [name, workspaceId] of entries) {
      if (enabled && storedRepositories[name.toLowerCase()] === workspaceId)
        continue;
      const runtime = registry.getByWorkspaceId(workspaceId);
      if (
        !runtime?.trusted ||
        runtime.workspaceId !== workspaceId ||
        runtime.generationGuard?.closed !== false ||
        runtime.routeFileSystemFactory?.sshWorkspace ||
        (runtime.provenance && runtime.provenance !== 'existing')
      )
        throw new Error('Workspace unavailable');
    }
  }
  const storedReviewModelId =
    typeof review['modelServiceId'] === 'string'
      ? review['modelServiceId']
      : undefined;
  const preserveStoredModel =
    storedReviewModelId !== undefined && !models.includes(storedReviewModelId);
  const reviewModelId =
    next.modelServiceId ||
    (preserveStoredModel ? storedReviewModelId : undefined);
  const nextReview: Record<string, unknown> = {
    ...review,
    enabled: next.enabled,
  };
  if (reviewModelId) nextReview['modelServiceId'] = reviewModelId;
  else delete nextReview['modelServiceId'];
  const githubPrTasks = {
    ...current,
    enabled: next.enabled,
    maxConcurrentTasks: next.maxConcurrentTasks,
    queuePolicy: 'latest-head-wins',
    actions: {
      ...actions,
      review: nextReview,
    },
    repositories: repos,
  };
  const created = createSettingsFile(user!);
  let saved: boolean;
  try {
    saved = updateSettingsFilePreservingFormat(
      user!,
      { serve: { eventInbox: { githubPrTasks } } },
      false,
      ['serve', 'eventInbox', 'githubPrTasks'],
    );
  } catch (error) {
    if (created) rmSync(user!, { force: true });
    throw error;
  }
  if (!saved) {
    if (created) rmSync(user!, { force: true });
    throw new Error('Write rejected');
  }
  return {
    ...next,
    repositories: repos,
    models,
    revision: createHash('sha256')
      .update(JSON.stringify(read(user!, true)))
      .digest('hex'),
  };
}
