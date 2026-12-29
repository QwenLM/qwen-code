/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { Application, Request, RequestHandler, Response } from 'express';
import { z } from 'zod';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import type {
  DaemonAutofixCiConfig,
  DaemonAutofixCiProbeResponse,
  DaemonAutofixCiStatus,
} from '@qwen-code/sdk/daemon';
import {
  runProbe,
  type ProbeOptions,
} from '@qwen-code/serve/support/commands/autofix-ci/probe.js';
import { runStatus } from '@qwen-code/serve/support/commands/autofix-ci/lifecycle.js';
import { AutofixCiRefusal } from '@qwen-code/serve/support/commands/autofix-ci/refusal.js';
import { isSafeCustomRegex } from '@qwen-code/serve/support/commands/autofix-ci/signature.js';
import { updateJsoncContent } from '@qwen-code/settings/utils/jsonc-editor.js';
import {
  isOperatorCiGuardEnabledLockedOff,
  isValidGitRefName,
  isValidRemoteName,
  loadCiGuardConfig,
  parseSettingsJsonObject,
  resolveWorkspaceRoot,
} from '@qwen-code/serve/support/commands/autofix-ci/state.js';
import { CI_GUARD_LIMITS } from '@qwen-code/serve/support/commands/autofix-ci/types.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
  sendUntrustedWorkspaceResponse,
} from '../workspace-route-runtime.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

const NO_FOLLOW =
  typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;

const gitBranchStringSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(isValidGitRefName, 'Invalid git branch name');

const probeRequestSchema = z
  .object({
    branch: gitBranchStringSchema.optional(),
    applyRerun: z.boolean().optional(),
    force: z.boolean().optional(),
  })
  .strict();

const configPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    branch: z
      .string()
      .trim()
      .max(200)
      .refine(
        (v) => v.length === 0 || isValidGitRefName(v),
        'Invalid git branch name',
      )
      .optional(),
    workflows: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
    ignoreWorkflows: z
      .array(z.string().trim().min(1).max(200))
      .max(50)
      .optional(),
    pollIntervalMinutes: z
      .number()
      .int()
      .min(CI_GUARD_LIMITS.minPollIntervalMinutes)
      .max(CI_GUARD_LIMITS.maxPollIntervalMinutes)
      .optional(),
    mode: z.enum(['triage_only', 'draft_pr', 'draft_pr_and_watch']).optional(),
    fixStrategy: z
      .enum(['fix_or_revert', 'fix_only', 'revert_only'])
      .optional(),
    maxOpenFixPrs: z
      .number()
      .int()
      .min(CI_GUARD_LIMITS.minMaxOpenFixPrs)
      .max(CI_GUARD_LIMITS.maxMaxOpenFixPrs)
      .optional(),
    maxChangedFiles: z
      .number()
      .int()
      .min(CI_GUARD_LIMITS.minMaxChangedFiles)
      .max(CI_GUARD_LIMITS.maxMaxChangedFiles)
      .optional(),
    maxNetLines: z
      .number()
      .int()
      .min(CI_GUARD_LIMITS.minMaxNetLines)
      .max(CI_GUARD_LIMITS.maxMaxNetLines)
      .optional(),
    autoRerunInfra: z.boolean().optional(),
    infraFailurePatterns: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(200)
          .refine(isSafeCustomRegex, 'Unsafe or invalid regex pattern'),
      )
      .max(20)
      .optional(),
    pushRemote: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .refine(isValidRemoteName, 'Invalid git remote name')
      .optional(),
    closeStaleDraftOnGreen: z.boolean().optional(),
  })
  .strict();

export interface AutofixCiRouteDeps {
  boundWorkspace: string;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  isWorkspaceTrusted?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
  runProbeImpl?: (options: ProbeOptions) => ReturnType<typeof runProbe>;
  effectiveEnv?: Readonly<NodeJS.ProcessEnv>;
}

export interface WorkspaceQualifiedAutofixCiRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  runProbeImpl?: (options: ProbeOptions) => ReturnType<typeof runProbe>;
}

function mapRefusalStatus(code: AutofixCiRefusal['code']): number {
  switch (code) {
    case 'invalid_config':
      return 400;
    case 'busy':
    case 'already_green':
    case 'duplicate_remote_pr':
    case 'max_open_prs_reached':
    case 'superseded':
    case 'verification_failed':
    case 'invalid_revert':
    case 'no_failed_job':
    case 'worktree_dirty':
    case 'worktree_untrusted':
      return 409;
    case 'not_git_repo':
    case 'settings_unreadable':
      return 422;
    default:
      return 500;
  }
}

function resolveRepoRootWithinWorkspace(workspaceCwd: string): {
  kind: 'repo_root' | 'not_repo' | 'subdirectory' | 'missing';
  root: string;
} {
  let realWorkspace: string;
  try {
    realWorkspace = realpathSync.native(workspaceCwd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { kind: 'missing', root: workspaceCwd };
    }
    throw err;
  }
  try {
    const gitRoot = resolveWorkspaceRoot(realWorkspace);
    if (gitRoot !== realWorkspace) {
      return { kind: 'subdirectory', root: realWorkspace };
    }
    return { kind: 'repo_root', root: gitRoot };
  } catch (err) {
    if (err instanceof AutofixCiRefusal && err.code === 'not_git_repo') {
      return { kind: 'not_repo', root: realWorkspace };
    }
    throw err;
  }
}

export async function readAutofixCiStatus(
  workspaceCwd: string,
  branchOverride?: string,
  assertGenerationOpen?: () => void,
  effectiveEnv?: Readonly<NodeJS.ProcessEnv>,
): Promise<DaemonAutofixCiStatus> {
  assertGenerationOpen?.();
  const resolved = resolveRepoRootWithinWorkspace(workspaceCwd);
  if (resolved.kind !== 'repo_root') {
    return {
      v: 1,
      available: false,
      reason:
        resolved.kind === 'subdirectory'
          ? 'workspace-not-repo-root'
          : 'not-a-repository',
      health: 'unknown',
      config: loadCiGuardConfig(
        resolved.root,
        {},
        effectiveEnv,
      ) as DaemonAutofixCiConfig,
      lastProbe: null,
      openFixPrs: [],
      recentAttempts: [],
    };
  }
  const workspaceRoot = resolved.root;

  try {
    const result = await runStatus({
      cwd: workspaceRoot,
      branch: branchOverride,
      env: effectiveEnv,
    });
    assertGenerationOpen?.();
    return {
      v: 1,
      available: true,
      host: result.host,
      owner: result.owner,
      repo: result.repo,
      branch: result.branch,
      health: result.health,
      config: result.config as DaemonAutofixCiConfig,
      lastProbe: result.lastProbe
        ? {
            action: result.lastProbe.action,
            actionable: result.lastProbe.actionable,
            branch: result.lastProbe.branch,
            tipSha: result.lastProbe.tipSha,
            lastGreenSha: result.lastProbe.lastGreenSha,
            checkedAt: result.lastProbe.checkedAt,
            reason: result.lastProbe.reason,
            rerunApplied: result.lastProbe.rerunApplied,
            failure: result.lastProbe.failure
              ? {
                  runId: result.lastProbe.failure.runId,
                  runAttempt: result.lastProbe.failure.runAttempt,
                  runUrl: result.lastProbe.failure.runUrl,
                  workflowName: result.lastProbe.failure.workflowName,
                  headSha: result.lastProbe.failure.headSha,
                  signatureKey: result.lastProbe.failure.signatureKey,
                  sig12: result.lastProbe.failure.sig12,
                  allInfra: result.lastProbe.failure.allInfra,
                  failedJobs: result.lastProbe.failure.failedJobs.map((j) => ({
                    id: j.id,
                    name: j.name,
                    conclusion: j.conclusion,
                    failedStep: j.failedStep,
                    htmlUrl: j.htmlUrl,
                    infraMatched: j.infraMatched,
                    locus: j.locus,
                  })),
                }
              : undefined,
            existingPr: result.lastProbe.existingPr,
            staleDraftPrs: result.lastProbe.staleDraftPrs,
          }
        : null,
      openFixPrs: result.openFixPrs,
      recentAttempts: result.recentAttempts,
    };
  } catch (err) {
    if (
      err instanceof AutofixCiRefusal &&
      err.code === 'invalid_config' &&
      err.reason === 'unconfigured-remote'
    ) {
      return {
        v: 1,
        available: false,
        reason: 'unconfigured-remote',
        health: 'unknown',
        config: loadCiGuardConfig(
          workspaceRoot,
          {},
          effectiveEnv,
        ) as DaemonAutofixCiConfig,
        lastProbe: null,
        openFixPrs: [],
        recentAttempts: [],
      };
    }
    throw err;
  }
}

function persistWorkspaceCiGuardPatch(
  workspaceCwd: string,
  patch: z.infer<typeof configPatchSchema>,
): void {
  const qwenDir = join(workspaceCwd, '.qwen');
  try {
    const dirStat = lstatSync(qwenDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new AutofixCiRefusal(
        'invalid_config',
        'Refusing to write inside a symlinked or non-directory .qwen path.',
      );
    }
  } catch (err) {
    if (err instanceof AutofixCiRefusal) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw new AutofixCiRefusal(
        'settings_unreadable',
        'Could not inspect workspace .qwen directory.',
      );
    }
  }
  const settingsPath = join(qwenDir, 'settings.json');
  let existingRaw: string | null = null;
  let statExists = false;
  try {
    const lst = lstatSync(settingsPath);
    statExists = true;
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new AutofixCiRefusal(
        'invalid_config',
        'Refusing to modify non-regular or symlinked .qwen/settings.json.',
      );
    }
  } catch (err) {
    if (err instanceof AutofixCiRefusal) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw new AutofixCiRefusal(
        'settings_unreadable',
        'Could not inspect existing .qwen/settings.json.',
      );
    }
  }

  if (statExists) {
    let fd: number;
    try {
      fd = openSync(
        settingsPath,
        constants.O_RDONLY |
          NO_FOLLOW |
          (typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0),
      );
    } catch {
      throw new AutofixCiRefusal(
        'settings_unreadable',
        'Could not open existing .qwen/settings.json without following symlinks.',
      );
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > 1024 * 1024) {
        throw new AutofixCiRefusal(
          'settings_unreadable',
          'Existing .qwen/settings.json is not a readable regular file.',
        );
      }
      const raw = readFileSync(fd, 'utf8');
      if (!parseSettingsJsonObject(raw)) {
        throw new AutofixCiRefusal(
          'settings_unreadable',
          'Existing .qwen/settings.json must be a JSON object; refusing to overwrite.',
        );
      }
      existingRaw = raw;
    } catch (err) {
      if (err instanceof AutofixCiRefusal) throw err;
      throw new AutofixCiRefusal(
        'settings_unreadable',
        'Existing .qwen/settings.json contains invalid JSON; refusing to overwrite existing settings.',
      );
    } finally {
      closeSync(fd);
    }
  }

  const existingObj = existingRaw ? parseSettingsJsonObject(existingRaw)! : {};
  const existingCiGuard =
    existingObj['ciGuard'] &&
    typeof existingObj['ciGuard'] === 'object' &&
    !Array.isArray(existingObj['ciGuard'])
      ? ({
          ...(existingObj['ciGuard'] as Record<string, unknown>),
        } as Record<string, unknown>)
      : {};

  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) {
      existingCiGuard[key] = value;
    }
  }
  mkdirSync(dirname(settingsPath), { recursive: true });
  const updated = existingRaw
    ? updateJsoncContent(existingRaw, { ciGuard: existingCiGuard })
    : `${JSON.stringify({ ciGuard: existingCiGuard }, null, 2)}\n`;
  atomicWriteFileSync(settingsPath, updated, { noFollow: true });
}

async function handleGetStatus(
  req: Request,
  res: Response,
  workspaceCwd: string,
  assertGenerationOpen?: () => void,
  effectiveEnv?: Readonly<NodeJS.ProcessEnv>,
): Promise<void> {
  const branch =
    typeof req.query['branch'] === 'string' && req.query['branch'].trim()
      ? req.query['branch'].trim()
      : undefined;
  if (branch !== undefined && !isValidGitRefName(branch)) {
    res.status(400).json({
      code: 'invalid_config',
      error: `Invalid git branch name "${branch}".`,
    });
    return;
  }
  try {
    const status = await readAutofixCiStatus(
      workspaceCwd,
      branch,
      assertGenerationOpen,
      effectiveEnv,
    );
    res.status(200).json(status);
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return;
    if (err instanceof AutofixCiRefusal) {
      res.status(mapRefusalStatus(err.code)).json({
        code: err.code,
        error: err.message,
      });
      return;
    }
    res.status(500).json({
      code: 'autofix_ci_status_failed',
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function handlePostProbe(
  req: Request,
  res: Response,
  workspaceCwd: string,
  runProbeImpl: (options: ProbeOptions) => ReturnType<typeof runProbe>,
  assertGenerationOpen?: () => void,
  effectiveEnv?: Readonly<NodeJS.ProcessEnv>,
): Promise<void> {
  const parsed = probeRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      code: 'invalid_autofix_ci_probe_request',
      error: 'Invalid autofix-ci probe request body.',
    });
    return;
  }
  try {
    assertGenerationOpen?.();
    const resolved = resolveRepoRootWithinWorkspace(workspaceCwd);
    if (resolved.kind === 'subdirectory' || resolved.kind === 'missing') {
      throw new AutofixCiRefusal(
        'not_git_repo',
        resolved.kind === 'missing'
          ? `Workspace directory does not exist: ${workspaceCwd}`
          : 'Workspace directory is a subdirectory of a Git repository; open the repository or worktree root to probe branch CI.',
      );
    }
    const probe = await runProbeImpl({
      cwd: workspaceCwd,
      branch: parsed.data.branch,
      applyRerun: parsed.data.applyRerun,
      force: parsed.data.force,
      env: effectiveEnv,
    });
    assertGenerationOpen?.();
    const status = await readAutofixCiStatus(
      workspaceCwd,
      probe.branch,
      assertGenerationOpen,
      effectiveEnv,
    );
    const payload: DaemonAutofixCiProbeResponse = {
      v: 1,
      probe: {
        action: probe.action,
        actionable: probe.actionable,
        branch: probe.branch,
        tipSha: probe.tipSha,
        lastGreenSha: probe.lastGreenSha,
        checkedAt: probe.checkedAt,
        reason: probe.reason,
        rerunApplied: probe.rerunApplied,
        failure: probe.failure
          ? {
              runId: probe.failure.runId,
              runAttempt: probe.failure.runAttempt,
              runUrl: probe.failure.runUrl,
              workflowName: probe.failure.workflowName,
              headSha: probe.failure.headSha,
              signatureKey: probe.failure.signatureKey,
              sig12: probe.failure.sig12,
              allInfra: probe.failure.allInfra,
              failedJobs: probe.failure.failedJobs.map((j) => ({
                id: j.id,
                name: j.name,
                conclusion: j.conclusion,
                failedStep: j.failedStep,
                htmlUrl: j.htmlUrl,
                infraMatched: j.infraMatched,
                locus: j.locus,
              })),
            }
          : undefined,
        existingPr: probe.existingPr,
        staleDraftPrs: probe.staleDraftPrs,
      },
      status,
    };
    res.status(200).json(payload);
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return;
    if (err instanceof AutofixCiRefusal) {
      res.status(mapRefusalStatus(err.code)).json({
        code: err.code,
        error: err.message,
      });
      return;
    }
    res.status(500).json({
      code: 'autofix_ci_probe_failed',
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function handlePutConfig(
  req: Request,
  res: Response,
  workspaceCwd: string,
  assertGenerationOpen?: () => void,
  effectiveEnv?: Readonly<NodeJS.ProcessEnv>,
): Promise<void> {
  const parsed = configPatchSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      code: 'invalid_autofix_ci_config',
      error: 'Invalid ciGuard configuration patch.',
    });
    return;
  }
  try {
    assertGenerationOpen?.();
    const resolved = resolveRepoRootWithinWorkspace(workspaceCwd);
    if (
      resolved.kind === 'subdirectory' ||
      resolved.kind === 'missing' ||
      resolved.kind === 'not_repo'
    ) {
      throw new AutofixCiRefusal(
        'not_git_repo',
        resolved.kind === 'missing'
          ? `Workspace directory does not exist: ${workspaceCwd}`
          : resolved.kind === 'not_repo'
            ? 'Workspace directory is not a Git repository root; refusing to save ciGuard settings.'
            : 'Workspace directory is a subdirectory of a Git repository; refusing to write settings outside the workspace root.',
      );
    }
    if (
      parsed.data.enabled === true &&
      isOperatorCiGuardEnabledLockedOff(effectiveEnv)
    ) {
      res.status(409).json({
        code: 'operator_policy_locked',
        error:
          'ciGuard.enabled is disabled in user or system settings and cannot be enabled at workspace scope.',
      });
      return;
    }
    persistWorkspaceCiGuardPatch(resolved.root, parsed.data);
    const status = await readAutofixCiStatus(
      workspaceCwd,
      undefined,
      assertGenerationOpen,
      effectiveEnv,
    );
    res.status(200).json(status);
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return;
    if (err instanceof AutofixCiRefusal) {
      res.status(mapRefusalStatus(err.code)).json({
        code: err.code,
        error: err.message,
      });
      return;
    }
    res.status(500).json({
      code: 'autofix_ci_config_failed',
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Legacy-primary workspace CI guard routes:
 * - `GET /autofix-ci/status`
 * - `POST /autofix-ci/probe`
 * - `PUT /autofix-ci/config`
 */
export function registerAutofixCiRoutes(
  app: Application,
  deps: AutofixCiRouteDeps,
): void {
  const probeFn = deps.runProbeImpl ?? runProbe;

  app.get('/autofix-ci/status', async (req, res) => {
    if (deps.isWorkspaceTrusted && !deps.isWorkspaceTrusted()) {
      sendUntrustedWorkspaceResponse(res);
      return;
    }
    await handleGetStatus(
      req,
      res,
      deps.boundWorkspace,
      deps.captureGenerationAssertion?.(),
      deps.effectiveEnv,
    );
  });

  app.post(
    '/autofix-ci/probe',
    deps.mutate({ strict: true }),
    async (req, res) => {
      if (deps.isWorkspaceTrusted && !deps.isWorkspaceTrusted()) {
        sendUntrustedWorkspaceResponse(res);
        return;
      }
      await handlePostProbe(
        req,
        res,
        deps.boundWorkspace,
        probeFn,
        deps.captureGenerationAssertion?.(),
        deps.effectiveEnv,
      );
    },
  );

  app.put(
    '/autofix-ci/config',
    deps.mutate({ strict: true }),
    async (req, res) => {
      if (deps.isWorkspaceTrusted && !deps.isWorkspaceTrusted()) {
        sendUntrustedWorkspaceResponse(res);
        return;
      }
      await handlePutConfig(
        req,
        res,
        deps.boundWorkspace,
        deps.captureGenerationAssertion?.(),
        deps.effectiveEnv,
      );
    },
  );
}

/**
 * Workspace-qualified CI guard routes (strictly isolated to the resolved
 * workspace runtime; never falls back to the primary runtime):
 * - `GET /workspaces/:workspace/autofix-ci/status`
 * - `POST /workspaces/:workspace/autofix-ci/probe`
 * - `PUT /workspaces/:workspace/autofix-ci/config`
 */
function runtimeOverlayEffectiveEnv(
  runtime: WorkspaceRuntime,
): { ok: true; env?: Readonly<NodeJS.ProcessEnv> } | { ok: false } {
  if (runtime.env?.effectiveEnv) {
    return { ok: true, env: runtime.env.effectiveEnv };
  }
  if (runtime.env?.mode === 'runtime-overlay') {
    return { ok: false };
  }
  return { ok: true };
}

function sendRuntimeEnvUnavailable(res: Response): void {
  res.status(422).json({
    code: 'workspace_runtime_env_unavailable',
    error: 'Workspace runtime environment overlay is unavailable.',
  });
}

export function registerWorkspaceQualifiedAutofixCiRoutes(
  app: Application,
  deps: WorkspaceQualifiedAutofixCiRouteDeps,
): void {
  const probeFn = deps.runProbeImpl ?? runProbe;

  app.get('/workspaces/:workspace/autofix-ci/status', async (req, res) => {
    const runtime = resolveWorkspaceRuntimeFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );
    if (!runtime) return;
    if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
    const envResult = runtimeOverlayEffectiveEnv(runtime);
    if (!envResult.ok) {
      sendRuntimeEnvUnavailable(res);
      return;
    }
    await handleGetStatus(
      req,
      res,
      runtime.workspaceCwd,
      () => runtime.generationGuard?.assertOpen(),
      envResult.env,
    );
  });

  app.post(
    '/workspaces/:workspace/autofix-ci/probe',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return;
      if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
      const envResult = runtimeOverlayEffectiveEnv(runtime);
      if (!envResult.ok) {
        sendRuntimeEnvUnavailable(res);
        return;
      }
      await handlePostProbe(
        req,
        res,
        runtime.workspaceCwd,
        probeFn,
        () => runtime.generationGuard?.assertOpen(),
        envResult.env,
      );
    },
  );

  app.put(
    '/workspaces/:workspace/autofix-ci/config',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return;
      if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
      const envResult = runtimeOverlayEffectiveEnv(runtime);
      if (!envResult.ok) {
        sendRuntimeEnvUnavailable(res);
        return;
      }
      await handlePutConfig(
        req,
        res,
        runtime.workspaceCwd,
        () => runtime.generationGuard?.assertOpen(),
        envResult.env,
      );
    },
  );
}
