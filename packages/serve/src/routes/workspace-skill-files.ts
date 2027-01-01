/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Daemon routes for inspecting/editing Skill files, creating new Skills from a
 * template, and refreshing GitHub-installed Skills from their recorded source.
 *
 * Route ownership classification:
 * - Legacy-primary / singular global owner (`registerWorkspaceSkillFilesRoutes`):
 *   - `GET /workspace/config/skills/:name/files`            — legacy-primary
 *   - `GET /workspace/config/skills/:name/file`             — legacy-primary
 *   - `POST /workspace/config/skills/create`                — legacy-primary (singular global owner; `scope: 'global'` only)
 *   - `PUT /workspace/config/skills/:name/file`             — legacy-primary (singular global owner; `scope: 'global'` only)
 *   - `DELETE /workspace/config/skills/:name/file`          — legacy-primary (singular global owner; `scope: 'global'` only)
 *   - `POST /workspace/config/skills/:name/refresh-source`  — legacy-primary (singular global owner; `scope: 'global'` only)
 * - Selected-runtime / workspace-qualified (`registerWorkspaceQualifiedSkillFilesRoutes`):
 *   - `GET /workspaces/:workspace/config/skills/:name/files`            — selected-runtime
 *   - `GET /workspaces/:workspace/config/skills/:name/file`             — selected-runtime
 *   - `POST /workspaces/:workspace/config/skills/create`                — selected-runtime (`scope: 'workspace'` only)
 *   - `PUT /workspaces/:workspace/config/skills/:name/file`             — selected-runtime (`scope: 'workspace'` only)
 *   - `DELETE /workspaces/:workspace/config/skills/:name/file`          — selected-runtime (`scope: 'workspace'` only)
 *   - `POST /workspaces/:workspace/config/skills/:name/refresh-source`  — selected-runtime (`scope: 'workspace'` only)
 *
 * Workspace-qualified routes always resolve via `resolveWorkspaceRuntimeFromParam`
 * and never fall back to the primary runtime when a workspace is unknown,
 * untrusted, bootstrapping, draining, or removed.
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import type {
  ServeSkillLevel,
  ServeWorkspaceSkillStatus,
  ServeWorkspaceSkillsStatus,
} from '@qwen-code/acp-bridge/status';
import type { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import type { SendBridgeError } from '../server/error-response.js';
import { createBuildWorkspaceCtx } from '../server/request-helpers.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
  sendUntrustedWorkspaceResponse,
} from '../workspace-route-runtime.js';
import type {
  WorkspaceEntry,
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import type { WorkspaceRuntimeCoordinator } from '../workspace-runtime-coordinator.js';
import {
  MAX_WORKSPACE_SKILL_NAME_LENGTH,
  WorkspaceSkillManagementError,
  validateWorkspaceSkillName,
  type WorkspaceSkillInstallOptions,
  type WorkspaceSkillInstallRequest,
  type WorkspaceSkillMutationResult,
  type WorkspaceSkillScope,
} from '../workspace-skill-management.js';
import {
  createWorkspaceSkill,
  deleteWorkspaceSkillFile,
  findManagedWorkspaceSkillByLevel,
  listWorkspaceSkillFiles,
  readWorkspaceSkillFile,
  refreshWorkspaceSkillFromSource,
  writeWorkspaceSkillFile,
  type WorkspaceSkillCreateRequest,
} from '../workspace-skill-files.js';

const VALID_SKILL_LEVELS = new Set<ServeSkillLevel>([
  'project',
  'user',
  'extension',
  'bundled',
]);

export interface SharedSkillFilesRouteHelpers {
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  sendBridgeError: SendBridgeError;
  getSkillsConfigStatus: (
    workspaceCwd: string,
    trusted: boolean,
  ) => Promise<ServeWorkspaceSkillsStatus>;
  locks: PathMutexRegistry;
  lockKey: (
    workspace: string,
    scope: WorkspaceSkillScope,
    name: string,
  ) => string;
  bindGeneration: (
    registry: WorkspaceRegistry | undefined,
    entry: WorkspaceEntry | undefined,
    runtime: WorkspaceRuntime,
  ) => () => void;
  sendSkillManagementError: (res: Response, error: unknown) => boolean;
  reconcileSkills: (
    runtimes: readonly WorkspaceRuntime[],
  ) => 'deferred' | 'reconciling';
}

export interface RegisterSingularSkillFilesRoutesDeps
  extends SharedSkillFilesRouteHelpers {
  workspaceRuntime: WorkspaceRuntime;
  workspaceRegistry?: WorkspaceRegistry;
  globalConfigOwner: () => { workspaceCwd: string; trusted: boolean };
  invalidateGlobalConfigStatus: (workspaceCwd: string) => void;
  installSkillConfig: (
    workspaceCwd: string,
    request: WorkspaceSkillInstallRequest,
    options?: WorkspaceSkillInstallOptions,
  ) => Promise<WorkspaceSkillMutationResult>;
  rejectSingularWorkspaceScope: (
    scope: WorkspaceSkillScope,
    res: Response,
  ) => boolean;
}

export interface RegisterQualifiedSkillFilesRoutesDeps
  extends SharedSkillFilesRouteHelpers {
  workspaceRegistry: WorkspaceRegistry;
  invalidateSkillsConfigStatus: (workspaceCwd: string) => void;
  rejectQualifiedGlobalScope: (
    scope: WorkspaceSkillScope,
    res: Response,
  ) => boolean;
  requireRuntimeCoordinator: (
    runtime: WorkspaceRuntime,
    res: Response,
  ) => WorkspaceRuntimeCoordinator | null;
}

function parseSkillNameParam(req: Request, res: Response): string | undefined {
  const raw = req.params['name'];
  if (typeof raw !== 'string' || !raw.trim()) {
    res.status(400).json({
      error: 'Skill name path parameter is required',
      code: 'invalid_skill_name',
    });
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length > MAX_WORKSPACE_SKILL_NAME_LENGTH) {
    res.status(400).json({
      error: `Skill name exceeds ${MAX_WORKSPACE_SKILL_NAME_LENGTH}-character limit`,
      code: 'invalid_skill_name',
    });
    return undefined;
  }
  return trimmed;
}

function parseOptionalLevelQuery(
  req: Request,
  res: Response,
): { ok: true; level?: ServeSkillLevel } | { ok: false } {
  const raw = req.query['level'];
  if (raw === undefined) return { ok: true };
  if (
    typeof raw === 'string' &&
    VALID_SKILL_LEVELS.has(raw as ServeSkillLevel)
  ) {
    return { ok: true, level: raw as ServeSkillLevel };
  }
  res.status(400).json({
    error: '`level` must be one of project, user, extension, bundled',
    code: 'invalid_skill_level',
  });
  return { ok: false };
}

function abortableMutationGuard(
  res: Response,
  assertOpen: () => void,
): { signal: AbortSignal; assertOpen: () => void } {
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  return {
    signal: controller.signal,
    assertOpen: () => {
      controller.signal.throwIfAborted();
      assertOpen();
    },
  };
}

function parseRequiredScope(
  value: unknown,
  res: Response,
): WorkspaceSkillScope | undefined {
  if (value === 'workspace' || value === 'global') return value;
  res.status(400).json({
    error: '`scope` must be "workspace" or "global"',
    code: 'invalid_skill_scope',
  });
  return undefined;
}

function parseFilePathQuery(req: Request, res: Response): string | undefined {
  const raw = req.query['path'];
  if (typeof raw !== 'string' || !raw.trim()) {
    res.status(400).json({
      error: '`path` query parameter is required',
      code: 'invalid_skill_file_path',
    });
    return undefined;
  }
  return raw;
}

function parseCreateRequest(
  body: Record<string, unknown>,
  res: Response,
): WorkspaceSkillCreateRequest | undefined {
  const name = body['name'];
  if (typeof name !== 'string' || !name.trim()) {
    res.status(400).json({
      error: '`name` is required and must be a string',
      code: 'invalid_skill_name',
    });
    return undefined;
  }
  if (name.trim().length > MAX_WORKSPACE_SKILL_NAME_LENGTH) {
    res.status(400).json({
      error: `Skill name exceeds ${MAX_WORKSPACE_SKILL_NAME_LENGTH}-character limit`,
      code: 'invalid_skill_name',
    });
    return undefined;
  }
  const scope = parseRequiredScope(body['scope'], res);
  if (!scope) return undefined;
  const description = body['description'];
  if (typeof description !== 'string' || !description.trim()) {
    res.status(400).json({
      error: '`description` is required and must be a non-empty string',
      code: 'invalid_skill_description',
    });
    return undefined;
  }
  const skillBody = body['body'];
  if (skillBody !== undefined && typeof skillBody !== 'string') {
    res.status(400).json({
      error: '`body` must be a string when provided',
      code: 'invalid_skill_file_content',
    });
    return undefined;
  }
  return {
    name: name.trim(),
    description,
    scope,
    ...(skillBody !== undefined ? { body: skillBody } : {}),
  };
}

function parseFileWriteBody(
  body: Record<string, unknown>,
  res: Response,
):
  | {
      scope: WorkspaceSkillScope;
      path: string;
      content: string;
      createOnly?: boolean;
    }
  | undefined {
  const scope = parseRequiredScope(body['scope'], res);
  if (!scope) return undefined;
  const filePath = body['path'];
  if (typeof filePath !== 'string' || !filePath.trim()) {
    res.status(400).json({
      error: '`path` is required and must be a string',
      code: 'invalid_skill_file_path',
    });
    return undefined;
  }
  const content = body['content'];
  if (typeof content !== 'string') {
    res.status(400).json({
      error: '`content` is required and must be a string',
      code: 'invalid_skill_file_content',
    });
    return undefined;
  }
  const createOnly = body['createOnly'];
  if (createOnly !== undefined && typeof createOnly !== 'boolean') {
    res.status(400).json({
      error: '`createOnly` must be a boolean when provided',
      code: 'invalid_skill_file_content',
    });
    return undefined;
  }
  return {
    scope,
    path: filePath,
    content,
    ...(createOnly === true ? { createOnly: true } : {}),
  };
}

async function resolveConfiguredSkill(
  getSkillsConfigStatus: (
    workspaceCwd: string,
    trusted: boolean,
  ) => Promise<ServeWorkspaceSkillsStatus>,
  workspaceCwd: string,
  trusted: boolean,
  skillName: string,
  options: { level?: ServeSkillLevel; writeScope?: WorkspaceSkillScope } = {},
): Promise<ServeWorkspaceSkillStatus> {
  const status = await getSkillsConfigStatus(workspaceCwd, trusted);
  if (!status.initialized || status.errors?.length) {
    throw new WorkspaceSkillManagementError(
      'skills_config_unavailable',
      'Skills configuration could not be enumerated',
      503,
    );
  }
  const exact = skillName.trim();
  const normalized = exact.toLowerCase();
  let matches = status.skills.filter(
    (candidate) =>
      candidate.name.trim().toLowerCase() === normalized &&
      (trusted || candidate.level === 'bundled'),
  );
  const fallbackLevel: ServeSkillLevel | undefined = options.writeScope
    ? options.writeScope === 'workspace'
      ? 'project'
      : 'user'
    : options.level;
  if (
    trusted &&
    matches.length > 0 &&
    fallbackLevel === 'user' &&
    !matches.some((candidate) => candidate.level === 'user')
  ) {
    const fallback = await findManagedWorkspaceSkillByLevel(
      workspaceCwd,
      'user',
      exact,
    );
    if (fallback) {
      matches = [
        ...matches,
        {
          kind: 'skill',
          status: 'ok',
          name: fallback.name,
          description: '',
          level: fallback.level,
          modelInvocable: true,
          ...(fallback.installedPath
            ? { installedPath: fallback.installedPath }
            : {}),
        } as ServeWorkspaceSkillStatus,
      ];
    }
  }
  if (matches.length === 0) {
    throw new WorkspaceSkillManagementError(
      'skill_not_found',
      `Skill not found: ${skillName}`,
      404,
    );
  }

  if (options.writeScope !== undefined) {
    const expectedLevel: ServeSkillLevel =
      options.writeScope === 'workspace' ? 'project' : 'user';
    const scopedMatches = matches.filter(
      (candidate) => candidate.level === expectedLevel,
    );
    const chosen =
      scopedMatches.find((candidate) => candidate.name === exact) ??
      (scopedMatches.length === 1 ? scopedMatches[0] : undefined);
    if (chosen) return chosen;

    if (
      matches.every(
        (candidate) =>
          candidate.level === 'bundled' || candidate.level === 'extension',
      )
    ) {
      throw new WorkspaceSkillManagementError(
        'skill_read_only',
        'Built-in and extension skills are read-only',
        403,
      );
    }
    throw new WorkspaceSkillManagementError(
      'skill_not_managed',
      'Skill is not managed in the requested scope',
      409,
    );
  }

  const levelMatches = options.level
    ? matches.filter((candidate) => candidate.level === options.level)
    : matches;
  const chosen =
    levelMatches.find((candidate) => candidate.name === exact) ??
    levelMatches[0];
  if (!chosen) {
    throw new WorkspaceSkillManagementError(
      'skill_not_found',
      `Skill not found: ${skillName}`,
      404,
    );
  }
  return chosen;
}

export function registerWorkspaceSkillFilesRoutes(
  app: Application,
  deps: RegisterSingularSkillFilesRoutesDeps,
): void {
  const resolvePrimaryGenerationGuard = (): (() => void) => {
    const entry = deps.workspaceRegistry?.primaryEntry;
    const runtime = deps.workspaceRegistry
      ? entry?.current?.runtime
      : deps.workspaceRuntime;
    if (!runtime) {
      throw new WorkspaceSkillManagementError(
        'workspace_runtime_unavailable',
        'The global config owner is unavailable',
        503,
      );
    }
    return deps.bindGeneration(deps.workspaceRegistry, entry, runtime);
  };

  app.post(
    '/workspace/config/skills/create',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const owner = deps.globalConfigOwner();
      if (!owner.trusted) {
        sendUntrustedWorkspaceResponse(res);
        return;
      }
      const input = parseCreateRequest(deps.safeBody(req), res);
      if (!input || deps.rejectSingularWorkspaceScope(input.scope, res)) return;
      const route = 'POST /workspace/config/skills/create';
      try {
        const guard = abortableMutationGuard(
          res,
          resolvePrimaryGenerationGuard(),
        );
        const assertOpen = guard.assertOpen;
        const skillName = validateWorkspaceSkillName(input.name);
        const result = await deps.locks.runExclusive(
          deps.lockKey(owner.workspaceCwd, 'global', skillName),
          () => createWorkspaceSkill(owner.workspaceCwd, input, assertOpen),
          guard.signal,
        );
        deps.invalidateGlobalConfigStatus(owner.workspaceCwd);
        const runtimes = deps.workspaceRegistry?.listManaged() ?? [
          deps.workspaceRuntime,
        ];
        res.status(200).json({
          ...result,
          activation: deps.reconcileSkills(runtimes),
        });
      } catch (error) {
        deps.invalidateGlobalConfigStatus(owner.workspaceCwd);
        if (!deps.sendSkillManagementError(res, error)) {
          deps.sendBridgeError(res, error, { route });
        }
      }
    },
  );

  app.get('/workspace/config/skills/:name/files', async (req, res) => {
    const skillName = parseSkillNameParam(req, res);
    if (!skillName) return;
    const levelQuery = parseOptionalLevelQuery(req, res);
    if (!levelQuery.ok) return;
    const route = 'GET /workspace/config/skills/:name/files';
    try {
      const owner = deps.globalConfigOwner();
      const skill = await resolveConfiguredSkill(
        deps.getSkillsConfigStatus,
        owner.workspaceCwd,
        owner.trusted,
        skillName,
        { level: levelQuery.level },
      );
      const result = await listWorkspaceSkillFiles(owner.workspaceCwd, skill);
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(result);
    } catch (error) {
      if (!deps.sendSkillManagementError(res, error)) {
        deps.sendBridgeError(res, error, { route });
      }
    }
  });

  app.get('/workspace/config/skills/:name/file', async (req, res) => {
    const skillName = parseSkillNameParam(req, res);
    if (!skillName) return;
    const filePath = parseFilePathQuery(req, res);
    if (!filePath) return;
    const levelQuery = parseOptionalLevelQuery(req, res);
    if (!levelQuery.ok) return;
    const route = 'GET /workspace/config/skills/:name/file';
    try {
      const owner = deps.globalConfigOwner();
      const skill = await resolveConfiguredSkill(
        deps.getSkillsConfigStatus,
        owner.workspaceCwd,
        owner.trusted,
        skillName,
        { level: levelQuery.level },
      );
      const result = await readWorkspaceSkillFile(
        owner.workspaceCwd,
        skill,
        filePath,
      );
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(result);
    } catch (error) {
      if (!deps.sendSkillManagementError(res, error)) {
        deps.sendBridgeError(res, error, { route });
      }
    }
  });

  app.put(
    '/workspace/config/skills/:name/file',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const owner = deps.globalConfigOwner();
      if (!owner.trusted) {
        sendUntrustedWorkspaceResponse(res);
        return;
      }
      const skillName = parseSkillNameParam(req, res);
      if (!skillName) return;
      const input = parseFileWriteBody(deps.safeBody(req), res);
      if (!input || deps.rejectSingularWorkspaceScope(input.scope, res)) return;
      const route = 'PUT /workspace/config/skills/:name/file';
      try {
        const guard = abortableMutationGuard(
          res,
          resolvePrimaryGenerationGuard(),
        );
        const assertOpen = guard.assertOpen;
        const result = await deps.locks.runExclusive(
          deps.lockKey(owner.workspaceCwd, 'global', skillName),
          async () => {
            deps.invalidateGlobalConfigStatus(owner.workspaceCwd);
            const skill = await resolveConfiguredSkill(
              deps.getSkillsConfigStatus,
              owner.workspaceCwd,
              owner.trusted,
              skillName,
              { writeScope: 'global' },
            );
            return writeWorkspaceSkillFile(
              owner.workspaceCwd,
              skill,
              'global',
              input.path,
              input.content,
              assertOpen,
              { createOnly: input.createOnly === true },
            );
          },
          guard.signal,
        );
        deps.invalidateGlobalConfigStatus(owner.workspaceCwd);
        const runtimes = deps.workspaceRegistry?.listManaged() ?? [
          deps.workspaceRuntime,
        ];
        res.status(200).json({
          ...result,
          activation: deps.reconcileSkills(runtimes),
        });
      } catch (error) {
        deps.invalidateGlobalConfigStatus(owner.workspaceCwd);
        if (!deps.sendSkillManagementError(res, error)) {
          deps.sendBridgeError(res, error, { route });
        }
      }
    },
  );

  app.delete(
    '/workspace/config/skills/:name/file',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const owner = deps.globalConfigOwner();
      if (!owner.trusted) {
        sendUntrustedWorkspaceResponse(res);
        return;
      }
      const skillName = parseSkillNameParam(req, res);
      if (!skillName) return;
      const scope = parseRequiredScope(req.query['scope'], res);
      if (!scope || deps.rejectSingularWorkspaceScope(scope, res)) return;
      const filePath = parseFilePathQuery(req, res);
      if (!filePath) return;
      const route = 'DELETE /workspace/config/skills/:name/file';
      try {
        const guard = abortableMutationGuard(
          res,
          resolvePrimaryGenerationGuard(),
        );
        const assertOpen = guard.assertOpen;
        const result = await deps.locks.runExclusive(
          deps.lockKey(owner.workspaceCwd, 'global', skillName),
          async () => {
            deps.invalidateGlobalConfigStatus(owner.workspaceCwd);
            const skill = await resolveConfiguredSkill(
              deps.getSkillsConfigStatus,
              owner.workspaceCwd,
              owner.trusted,
              skillName,
              { writeScope: 'global' },
            );
            return deleteWorkspaceSkillFile(
              owner.workspaceCwd,
              skill,
              'global',
              filePath,
              assertOpen,
            );
          },
          guard.signal,
        );
        deps.invalidateGlobalConfigStatus(owner.workspaceCwd);
        const runtimes = deps.workspaceRegistry?.listManaged() ?? [
          deps.workspaceRuntime,
        ];
        res.status(200).json({
          ...result,
          activation: deps.reconcileSkills(runtimes),
        });
      } catch (error) {
        deps.invalidateGlobalConfigStatus(owner.workspaceCwd);
        if (!deps.sendSkillManagementError(res, error)) {
          deps.sendBridgeError(res, error, { route });
        }
      }
    },
  );

  app.post(
    '/workspace/config/skills/:name/refresh-source',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const owner = deps.globalConfigOwner();
      if (!owner.trusted) {
        sendUntrustedWorkspaceResponse(res);
        return;
      }
      const skillName = parseSkillNameParam(req, res);
      if (!skillName) return;
      const scope = parseRequiredScope(deps.safeBody(req)['scope'], res);
      if (!scope || deps.rejectSingularWorkspaceScope(scope, res)) return;
      const route = 'POST /workspace/config/skills/:name/refresh-source';
      try {
        const guard = abortableMutationGuard(
          res,
          resolvePrimaryGenerationGuard(),
        );
        const assertOpen = guard.assertOpen;
        const result = await deps.locks.runExclusive(
          deps.lockKey(owner.workspaceCwd, 'global', skillName),
          async () => {
            deps.invalidateGlobalConfigStatus(owner.workspaceCwd);
            const skill = await resolveConfiguredSkill(
              deps.getSkillsConfigStatus,
              owner.workspaceCwd,
              owner.trusted,
              skillName,
              { writeScope: 'global' },
            );
            return refreshWorkspaceSkillFromSource(
              owner.workspaceCwd,
              skill,
              'global',
              (request) =>
                deps.installSkillConfig(owner.workspaceCwd, request, {
                  beforePublish: assertOpen,
                }),
              assertOpen,
            );
          },
          guard.signal,
        );
        deps.invalidateGlobalConfigStatus(owner.workspaceCwd);
        const runtimes = deps.workspaceRegistry?.listManaged() ?? [
          deps.workspaceRuntime,
        ];
        res.status(200).json({
          ...result,
          activation: deps.reconcileSkills(runtimes),
        });
      } catch (error) {
        deps.invalidateGlobalConfigStatus(owner.workspaceCwd);
        if (!deps.sendSkillManagementError(res, error)) {
          deps.sendBridgeError(res, error, { route });
        }
      }
    },
  );
}

export function registerWorkspaceQualifiedSkillFilesRoutes(
  app: Application,
  deps: RegisterQualifiedSkillFilesRoutesDeps,
): void {
  app.post(
    '/workspaces/:workspace/config/skills/create',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const input = parseCreateRequest(deps.safeBody(req), res);
      if (!input || deps.rejectQualifiedGlobalScope(input.scope, res)) return;
      const coordinator = deps.requireRuntimeCoordinator(runtime, res);
      if (!coordinator) return;
      const entry = deps.workspaceRegistry.getEntryByWorkspaceId(
        runtime.workspaceId,
      );
      const guard = abortableMutationGuard(
        res,
        deps.bindGeneration(deps.workspaceRegistry, entry, runtime),
      );
      const assertOpen = guard.assertOpen;
      const route = 'POST /workspaces/:workspace/config/skills/create';
      try {
        const skillName = validateWorkspaceSkillName(input.name);
        const result = await deps.locks.runExclusive(
          deps.lockKey(runtime.workspaceCwd, 'workspace', skillName),
          () =>
            coordinator.runManagementOperation(() =>
              createWorkspaceSkill(runtime.workspaceCwd, input, assertOpen),
            ),
          guard.signal,
        );
        deps.invalidateSkillsConfigStatus(runtime.workspaceCwd);
        res.status(200).json({
          ...result,
          activation: deps.reconcileSkills([runtime]),
        });
      } catch (error) {
        deps.invalidateSkillsConfigStatus(runtime.workspaceCwd);
        if (!deps.sendSkillManagementError(res, error)) {
          deps.sendBridgeError(res, error, { route });
        }
      }
    },
  );

  app.get(
    '/workspaces/:workspace/config/skills/:name/files',
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return;
      const skillName = parseSkillNameParam(req, res);
      if (!skillName) return;
      const levelQuery = parseOptionalLevelQuery(req, res);
      if (!levelQuery.ok) return;
      const route = 'GET /workspaces/:workspace/config/skills/:name/files';
      try {
        const skill = await resolveConfiguredSkill(
          deps.getSkillsConfigStatus,
          runtime.workspaceCwd,
          runtime.trusted === true,
          skillName,
          { level: levelQuery.level },
        );
        const result = await listWorkspaceSkillFiles(
          runtime.workspaceCwd,
          skill,
        );
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).json(result);
      } catch (error) {
        if (!deps.sendSkillManagementError(res, error)) {
          deps.sendBridgeError(res, error, { route });
        }
      }
    },
  );

  app.get(
    '/workspaces/:workspace/config/skills/:name/file',
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return;
      const skillName = parseSkillNameParam(req, res);
      if (!skillName) return;
      const filePath = parseFilePathQuery(req, res);
      if (!filePath) return;
      const levelQuery = parseOptionalLevelQuery(req, res);
      if (!levelQuery.ok) return;
      const route = 'GET /workspaces/:workspace/config/skills/:name/file';
      try {
        const skill = await resolveConfiguredSkill(
          deps.getSkillsConfigStatus,
          runtime.workspaceCwd,
          runtime.trusted === true,
          skillName,
          { level: levelQuery.level },
        );
        const result = await readWorkspaceSkillFile(
          runtime.workspaceCwd,
          skill,
          filePath,
        );
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).json(result);
      } catch (error) {
        if (!deps.sendSkillManagementError(res, error)) {
          deps.sendBridgeError(res, error, { route });
        }
      }
    },
  );

  app.put(
    '/workspaces/:workspace/config/skills/:name/file',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const skillName = parseSkillNameParam(req, res);
      if (!skillName) return;
      const input = parseFileWriteBody(deps.safeBody(req), res);
      if (!input || deps.rejectQualifiedGlobalScope(input.scope, res)) return;
      const coordinator = deps.requireRuntimeCoordinator(runtime, res);
      if (!coordinator) return;
      const entry = deps.workspaceRegistry.getEntryByWorkspaceId(
        runtime.workspaceId,
      );
      const guard = abortableMutationGuard(
        res,
        deps.bindGeneration(deps.workspaceRegistry, entry, runtime),
      );
      const assertOpen = guard.assertOpen;
      const route = 'PUT /workspaces/:workspace/config/skills/:name/file';
      try {
        const result = await deps.locks.runExclusive(
          deps.lockKey(runtime.workspaceCwd, 'workspace', skillName),
          () =>
            coordinator.runManagementOperation(async () => {
              deps.invalidateSkillsConfigStatus(runtime.workspaceCwd);
              const skill = await resolveConfiguredSkill(
                deps.getSkillsConfigStatus,
                runtime.workspaceCwd,
                true,
                skillName,
                { writeScope: 'workspace' },
              );
              return writeWorkspaceSkillFile(
                runtime.workspaceCwd,
                skill,
                'workspace',
                input.path,
                input.content,
                assertOpen,
                { createOnly: input.createOnly === true },
              );
            }),
          guard.signal,
        );
        deps.invalidateSkillsConfigStatus(runtime.workspaceCwd);
        res.status(200).json({
          ...result,
          activation: deps.reconcileSkills([runtime]),
        });
      } catch (error) {
        deps.invalidateSkillsConfigStatus(runtime.workspaceCwd);
        if (!deps.sendSkillManagementError(res, error)) {
          deps.sendBridgeError(res, error, { route });
        }
      }
    },
  );

  app.delete(
    '/workspaces/:workspace/config/skills/:name/file',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const skillName = parseSkillNameParam(req, res);
      if (!skillName) return;
      const scope = parseRequiredScope(req.query['scope'], res);
      if (!scope || deps.rejectQualifiedGlobalScope(scope, res)) return;
      const filePath = parseFilePathQuery(req, res);
      if (!filePath) return;
      const coordinator = deps.requireRuntimeCoordinator(runtime, res);
      if (!coordinator) return;
      const entry = deps.workspaceRegistry.getEntryByWorkspaceId(
        runtime.workspaceId,
      );
      const guard = abortableMutationGuard(
        res,
        deps.bindGeneration(deps.workspaceRegistry, entry, runtime),
      );
      const assertOpen = guard.assertOpen;
      const route = 'DELETE /workspaces/:workspace/config/skills/:name/file';
      try {
        const result = await deps.locks.runExclusive(
          deps.lockKey(runtime.workspaceCwd, 'workspace', skillName),
          () =>
            coordinator.runManagementOperation(async () => {
              deps.invalidateSkillsConfigStatus(runtime.workspaceCwd);
              const skill = await resolveConfiguredSkill(
                deps.getSkillsConfigStatus,
                runtime.workspaceCwd,
                true,
                skillName,
                { writeScope: 'workspace' },
              );
              return deleteWorkspaceSkillFile(
                runtime.workspaceCwd,
                skill,
                'workspace',
                filePath,
                assertOpen,
              );
            }),
          guard.signal,
        );
        deps.invalidateSkillsConfigStatus(runtime.workspaceCwd);
        res.status(200).json({
          ...result,
          activation: deps.reconcileSkills([runtime]),
        });
      } catch (error) {
        deps.invalidateSkillsConfigStatus(runtime.workspaceCwd);
        if (!deps.sendSkillManagementError(res, error)) {
          deps.sendBridgeError(res, error, { route });
        }
      }
    },
  );

  app.post(
    '/workspaces/:workspace/config/skills/:name/refresh-source',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const skillName = parseSkillNameParam(req, res);
      if (!skillName) return;
      const scope = parseRequiredScope(deps.safeBody(req)['scope'], res);
      if (!scope || deps.rejectQualifiedGlobalScope(scope, res)) return;
      const coordinator = deps.requireRuntimeCoordinator(runtime, res);
      if (!coordinator) return;
      const entry = deps.workspaceRegistry.getEntryByWorkspaceId(
        runtime.workspaceId,
      );
      const guard = abortableMutationGuard(
        res,
        deps.bindGeneration(deps.workspaceRegistry, entry, runtime),
      );
      const assertOpen = guard.assertOpen;
      const route =
        'POST /workspaces/:workspace/config/skills/:name/refresh-source';
      try {
        const result = await deps.locks.runExclusive(
          deps.lockKey(runtime.workspaceCwd, 'workspace', skillName),
          () =>
            coordinator.runManagementOperation(async () => {
              deps.invalidateSkillsConfigStatus(runtime.workspaceCwd);
              const skill = await resolveConfiguredSkill(
                deps.getSkillsConfigStatus,
                runtime.workspaceCwd,
                true,
                skillName,
                { writeScope: 'workspace' },
              );
              return refreshWorkspaceSkillFromSource(
                runtime.workspaceCwd,
                skill,
                'workspace',
                (request) =>
                  runtime.workspaceService.installWorkspaceSkill(
                    createBuildWorkspaceCtx(runtime.workspaceCwd)(route),
                    request,
                    { refreshRuntime: false, beforePublish: assertOpen },
                  ),
                assertOpen,
              );
            }),
          guard.signal,
        );
        deps.invalidateSkillsConfigStatus(runtime.workspaceCwd);
        res.status(200).json({
          ...result,
          activation: deps.reconcileSkills([runtime]),
        });
      } catch (error) {
        deps.invalidateSkillsConfigStatus(runtime.workspaceCwd);
        if (!deps.sendSkillManagementError(res, error)) {
          deps.sendBridgeError(res, error, { route });
        }
      }
    },
  );
}
