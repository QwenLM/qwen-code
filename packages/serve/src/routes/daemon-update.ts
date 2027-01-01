/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonUpdateStatus } from '@qwen-code/sdk/daemon';
import { getServeHost } from '../host.js';
import type { Application, RequestHandler } from 'express';
import { createPrimaryRuntimeCredentialGate } from '../auth.js';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';
import { encodeManagedRecoveryHandoff } from '../managed-local-recovery.js';
import type { ManagedAdoptionCommit } from '../managed-local-update.js';
import { access, readFile, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import semver from 'semver';
import {
  compareAotPreviewTags,
  parseAotPreviewTag,
  type ParsedAotPreviewTag,
} from '../support/utils/aot-preview-release.js';

const CHECK_CACHE_MS = 15 * 60_000;
const ERROR_CACHE_MS = 60_000;
const SETTINGS_CACHE_MS = CHECK_CACHE_MS;

function shellQuotePath(p: string): string {
  return `'${p.replace(/'/g, "'\\''")}'`;
}

function wrapperTargetsStandalone(content: string, dir: string): boolean {
  const q = shellQuotePath;
  const entry = join(dir, 'lib', 'cli-entry.js');
  const expectedExecLines = [
    `exec ${q(join(dir, 'bin', 'qwen'))} "$@"`,
    `exec ${q(join(dir, 'node', 'bin', 'node'))} ${q(entry)} "$@"`,
    `exec ${q(join(dir, 'bun', 'bin', 'bun'))} ${q(entry)} "$@"`,
  ];
  const expectedLauncherlessExecs = expectedExecLines.slice(1);
  const expectedWindowsLines = [
    `call "${join(dir, 'bin', 'qwen.cmd')}" %*`,
    ...['node', 'bun'].map(
      (runtime) => `"${join(dir, runtime, `${runtime}.exe`)}" "${entry}" %*`,
    ),
  ];
  return content.split(/\r?\n/u).some((line) => {
    const trimmed = line.trim();
    if (
      expectedExecLines.includes(trimmed) ||
      expectedWindowsLines.includes(trimmed)
    ) {
      return true;
    }
    return (
      trimmed.startsWith('QWEN_CODE_LAUNCHER_PATH=') &&
      expectedLauncherlessExecs.some((expected) => trimmed.endsWith(expected))
    );
  });
}

function pathContains(parent: string, child: string): boolean {
  const folds = process.platform === 'win32' || process.platform === 'darwin';
  const rel = relative(
    folds ? parent.toLowerCase() : parent,
    folds ? child.toLowerCase() : child,
  );
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

function formatUpdateError(error: unknown): string {
  if (error instanceof AggregateError) {
    const details = error.errors
      .map(formatUpdateError)
      .filter((message) => message.length > 0);
    if (details.length > 0) return details.join('; ');
  }
  return error instanceof Error ? error.message : String(error);
}

async function managedNpmLauncher(
  bootstrap: string | undefined,
  stamp: string | undefined,
): Promise<string | undefined> {
  if (!bootstrap || !stamp) return undefined;
  try {
    const pin: unknown = JSON.parse(stamp);
    if (
      typeof pin !== 'object' ||
      pin === null ||
      !('bootstrap' in pin) ||
      typeof pin.bootstrap !== 'string'
    ) {
      return undefined;
    }
    const resolved = await realpath(bootstrap);
    if (
      basename(resolved) !== 'cli-entry.js' ||
      resolved !== (await realpath(pin.bootstrap))
    ) {
      return undefined;
    }
    const manifest = JSON.parse(
      await readFile(join(dirname(resolved), 'package.json'), 'utf8'),
    ) as { name?: unknown; private?: unknown };
    return manifest.name === '@qwen-code/qwen-code' && manifest.private !== true
      ? resolved
      : undefined;
  } catch {
    return undefined;
  }
}

interface PreparedUpdate {
  preview?: ParsedAotPreviewTag | null;
  launcher: string;
  installedIdentity?: { dev: number; ino: number; birthtimeMs: number };
  rollbackActivation?(): void;
  recoveryStamp?: string;
  npmPin?: string;
  managedRuntimeTarget?: import('../managed-local-update.js').ManagedRuntimeTarget;
  activate(
    beforeActivate?: () => Promise<{ rollback?(): void } | undefined>,
  ): Promise<unknown>;
  cleanup(): void | Promise<void>;
}

async function standaloneUpdateLauncher(
  standaloneDir: string,
): Promise<string | undefined> {
  // Prefer the PATH wrapper: it lives outside the install and is refreshed
  // when an archive ships no launcher, so it survives either swap. Only a
  // wrapper that names this install may restart it.
  const wrapper = join(dirname(standaloneDir), '..', 'bin', 'qwen');
  try {
    await access(wrapper, constants.X_OK);
    if (
      wrapperTargetsStandalone(await readFile(wrapper, 'utf8'), standaloneDir)
    ) {
      return wrapper;
    }
  } catch {
    // No wrapper; fall back to the archive's own launcher.
  }
  const launcher = join(standaloneDir, 'bin', 'qwen');
  try {
    await access(launcher, constants.X_OK);
    return launcher;
  } catch {
    return undefined;
  }
}

interface UpdateRouteDeps {
  currentVersion?: string;
  runtimeToken?: string;
  restartForUpdate?: (
    launcher: string,
    recoveryStamp?: string,
  ) => Promise<void>;
  managedUpdate?: import('../managed-local-update.js').ManagedUpdate;
  manualOnlyInstructions?: (latestVersion: string) => readonly string[];
  isolated?: boolean;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
}

function createUpdateController(deps: UpdateRouteDeps) {
  const startupDirectory = process.cwd();
  const bootstrap = process.env['QWEN_CODE_CLI'];
  const launcherStamp = process.env['QWEN_CODE_MANAGED_NPM_PIN'];
  let currentVersion = deps.currentVersion;
  let status: DaemonUpdateStatus | undefined;
  let checkedAt = Number.NEGATIVE_INFINITY;
  let checking: Promise<DaemonUpdateStatus> | undefined;
  let checkingEpoch = 0;
  let prepare: ((consent?: boolean) => Promise<PreparedUpdate>) | undefined;
  let prepared: PreparedUpdate | undefined;
  let autoUpdateEnabled: boolean | undefined;
  let autoUpdateCheckedAt = 0;
  let settingsEpoch = 0;
  let loadSettingsFn:
    | typeof import('@qwen-code/settings/config/settings.js').loadSettings
    | undefined;
  let closed = false;
  let restartStarted = false;

  const enabled = async (force = false): Promise<boolean> => {
    if (!deps.restartForUpdate || !getServeHost().selfUpdate || closed)
      return false;
    const age = Date.now() - autoUpdateCheckedAt;
    if (
      !force &&
      autoUpdateEnabled !== undefined &&
      age >= 0 &&
      age < SETTINGS_CACHE_MS
    ) {
      return autoUpdateEnabled;
    }
    try {
      const loadSettings =
        loadSettingsFn ??
        (loadSettingsFn = (
          await import('@qwen-code/settings/config/settings.js')
        ).loadSettings);
      if (closed) return false;
      const allowed =
        loadSettings(startupDirectory, {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: true,
        }).merged.general?.enableAutoUpdate !== false;
      autoUpdateEnabled = allowed;
      autoUpdateCheckedAt = Date.now();
      return allowed;
    } catch (error) {
      autoUpdateEnabled = undefined;
      autoUpdateCheckedAt = 0;
      throw error;
    }
  };
  const unavailable = (): DaemonUpdateStatus => ({
    state: 'unavailable',
    currentVersion,
    canInstall: false,
  });
  const disable = async (): Promise<DaemonUpdateStatus> => {
    const candidate = prepared;
    prepared = undefined;
    checkedAt = Date.now();
    const next = (status = unavailable());
    await candidate?.cleanup();
    return next;
  };
  const fail = (error: unknown): DaemonUpdateStatus => {
    checkedAt = Date.now();
    status = {
      ...status,
      state: 'error',
      currentVersion,
      canInstall: false,
      message: formatUpdateError(error),
    };
    delete status.canAdoptRuntime;
    return status;
  };
  // Resolves how a given release can be staged. Shared by the periodic check
  // and the pre-activation re-resolve so both agree on what one-click covers.
  const resolveInstallTarget = async (
    latestVersion: string,
    releaseTag?: string,
  ): Promise<{
    prepare?: (consent?: boolean) => Promise<PreparedUpdate>;
    instructions?: string[];
  }> => {
    const selfUpdate = getServeHost().selfUpdate;
    if (!selfUpdate) return {};
    const managed = deps.managedUpdate;
    const installation = await selfUpdate.getInstallationInfo(
      startupDirectory,
      false,
    );
    let managedBundleInstallation = false;
    if (installation.isStandalone && installation.standaloneDir) {
      try {
        const manifest: unknown = JSON.parse(
          await readFile(
            join(installation.standaloneDir, 'manifest.json'),
            'utf8',
          ),
        );
        managedBundleInstallation =
          !!manifest &&
          typeof manifest === 'object' &&
          !Array.isArray(manifest) &&
          (manifest as Record<string, unknown>)['managedLocal'] === true;
      } catch {
        managedBundleInstallation = false;
      }
    }
    const includeGenericInstructions =
      !managed?.bundle && !managedBundleInstallation;
    if (deps.manualOnlyInstructions && !managed) {
      return {
        instructions: [
          ...deps.manualOnlyInstructions(latestVersion),
          ...(includeGenericInstructions
            ? ((await selfUpdate.formatUpdateInstructions(
                installation,
                latestVersion,
              )) ?? [])
            : []),
        ],
      };
    }
    let prepare: ((consent?: boolean) => Promise<PreparedUpdate>) | undefined;
    let resolveLauncher: (() => Promise<string | undefined>) | undefined;
    if (installation.isStandalone && installation.standaloneDir) {
      const standaloneDir = installation.standaloneDir;
      resolveLauncher = () => standaloneUpdateLauncher(standaloneDir);
      const launcher = await standaloneUpdateLauncher(standaloneDir);
      if (launcher) {
        prepare = async () => ({
          ...(await (releaseTag || managed
            ? selfUpdate.prepareStandaloneUpdate(standaloneDir, latestVersion, {
                ...(releaseTag
                  ? { releaseTag }
                  : {
                      managedRuntime: managed?.explicitPath
                        ? 'explicit'
                        : 'installed',
                    }),
              })
            : selfUpdate.prepareStandaloneUpdate(
                standaloneDir,
                latestVersion,
              ))),
          preview: releaseTag ? parseAotPreviewTag(releaseTag) : null,
          launcher,
        });
      }
    } else if (
      installation.isGlobal &&
      (installation.packageManager === 'npm' ||
        installation.packageManager === 'pnpm' ||
        installation.packageManager === 'yarn' ||
        installation.packageManager === 'bun')
    ) {
      // Staging installs into a user-scoped isolated prefix and the
      // shared cli-entry.js launcher resolves the pointer, so neither
      // the installing package manager nor a root-owned global prefix
      // bars one-click; the launcher identity check below is the gate.
      const launcher = await managedNpmLauncher(bootstrap, launcherStamp);
      if (launcher) {
        prepare = async () => ({
          ...(await (managed
            ? selfUpdate.stageManagedNpmUpdate(
                latestVersion,
                launcher,
                managed.explicitPath ? 'explicit' : 'installed',
              )
            : selfUpdate.stageManagedNpmUpdate(latestVersion, launcher))),
          launcher,
        });
      }
    }
    if (managed && prepare) {
      const overlapsPath = (dir: string | undefined, root: string) =>
        dir !== undefined &&
        (pathContains(root, dir) || pathContains(dir, root));
      const roots = installation.standaloneDir
        ? [
            installation.standaloneDir,
            `${installation.standaloneDir}.old`,
            `${installation.standaloneDir}.failed`,
          ]
        : [];
      const overlapping = roots.some((root) =>
        [managed.dataDir, managed.explicitPath].some((dir) =>
          overlapsPath(dir, root),
        ),
      );
      let parentWritable = true;
      if (installation.standaloneDir) {
        try {
          await access(
            dirname(installation.standaloneDir),
            constants.W_OK | constants.X_OK,
          );
        } catch {
          parentWritable = false;
        }
      }
      if (
        releaseTag ||
        (managed.bundle && installation.standaloneDir !== managed.bundle) ||
        overlapping ||
        !parentWritable
      ) {
        return {
          instructions: [
            ...(overlapping
              ? [
                  'Move --managed-data-dir and QWEN_MANAGED_LOCAL_RUNTIME_DIR outside the standalone installation and its .old/.failed backups, then retry the update.',
                ]
              : []),
            ...(!parentWritable
              ? [
                  'The standalone installation parent directory is not writable; use a user-writable installation or update it manually.',
                ]
              : []),
            ...(deps.manualOnlyInstructions?.(latestVersion) ?? []),
            ...(includeGenericInstructions
              ? ((await selfUpdate.formatUpdateInstructions(
                  installation,
                  latestVersion,
                )) ?? [])
              : []),
          ],
        };
      }
      const stage = prepare;
      return {
        prepare: async (consent = false) => {
          const candidate = await stage();
          const runtimeTarget = candidate.managedRuntimeTarget ?? {
            runtimeVersion: latestVersion,
          };
          try {
            if (consent) {
              await managed.prepare(runtimeTarget, { consent: true });
            } else {
              await managed.prepare(runtimeTarget);
            }
          } catch (error) {
            try {
              await candidate.cleanup();
            } catch {
              // Keep the runtime preparation failure that blocked activation.
            }
            throw error;
          }
          const wrapped: PreparedUpdate = {
            ...candidate,
            async activate() {
              let adoption: ManagedAdoptionCommit | undefined;
              let activationResult: unknown;
              if (installation.standaloneDir && candidate.installedIdentity) {
                activationResult = await candidate.activate(async () => {
                  await managed.recheck?.(runtimeTarget);
                  const committed = await managed.commit?.(runtimeTarget);
                  adoption = committed;
                  return committed
                    ? { rollback: () => committed.rollback() }
                    : undefined;
                });
              } else {
                await managed.recheck?.(runtimeTarget);
                adoption = await managed.commit?.(runtimeTarget);
                try {
                  activationResult = await candidate.activate();
                } catch (error) {
                  try {
                    adoption?.rollback();
                  } catch (rollbackError) {
                    throw new AggregateError(
                      [error, rollbackError],
                      'Update activation and Managed runtime adoption rollback failed.',
                    );
                  }
                  throw error;
                }
              }
              if (adoption) {
                const committed = adoption;
                const baseRollback = candidate.rollbackActivation;
                if (baseRollback) {
                  wrapped.rollbackActivation = () => {
                    baseRollback();
                    committed.rollback();
                  };
                }
                if (candidate.recoveryStamp && committed.adoptionMarker) {
                  wrapped.recoveryStamp = encodeManagedRecoveryHandoff({
                    stamp: candidate.recoveryStamp,
                    adoptionMarker: committed.adoptionMarker,
                  });
                }
              }
              if (resolveLauncher) {
                const nextLauncher = await resolveLauncher();
                if (nextLauncher) wrapped.launcher = nextLauncher;
              }
              return activationResult;
            },
          };
          return wrapped;
        },
      };
    }
    if (managed && deps.manualOnlyInstructions) {
      return {
        instructions: [
          ...deps.manualOnlyInstructions(latestVersion),
          ...(includeGenericInstructions
            ? ((await selfUpdate.formatUpdateInstructions(
                installation,
                latestVersion,
              )) ?? [])
            : []),
        ],
      };
    }
    return prepare
      ? { prepare }
      : {
          instructions: await selfUpdate.formatUpdateInstructions(
            installation,
            latestVersion,
          ),
        };
  };
  // Shutdown can land while a check awaits the registry. A second prepare can
  // also arrive while the first one reads the operator setting, so the staging
  // decision re-reads the state it is about to replace.
  const closedStatus = (): DaemonUpdateStatus | undefined =>
    closed ? unavailable() : undefined;
  // A settings write can land while a check awaits the registry. That answer
  // was computed under the previous operator setting, so it must not be
  // committed over the state the write just invalidated.
  const abortedStatus = (epoch: number): DaemonUpdateStatus | undefined =>
    closedStatus() ??
    (settingsEpoch !== epoch ? (status ?? unavailable()) : undefined);
  const stagingStatus = (): DaemonUpdateStatus | undefined =>
    closedStatus() ??
    (status?.state === 'installing' ||
    status?.state === 'ready' ||
    status?.state === 'restarting'
      ? status
      : undefined);
  const isFresh = (current: DaemonUpdateStatus): boolean => {
    const age = Date.now() - checkedAt;
    return (
      age >= 0 &&
      age < (current.state === 'error' ? ERROR_CACHE_MS : CHECK_CACHE_MS)
    );
  };
  // A check started before a settings write is doomed to be discarded, so a
  // caller asking for a fresh answer must not join it.
  const activeCheck = (): Promise<DaemonUpdateStatus> | undefined =>
    checkingEpoch === settingsEpoch ? checking : undefined;
  const startCheck = (): Promise<DaemonUpdateStatus> => {
    const pending = activeCheck();
    if (pending) return pending;
    const epoch = settingsEpoch;
    const promise = (async (): Promise<DaemonUpdateStatus> => {
      try {
        const allowed = await enabled(true);
        const afterEnabled = abortedStatus(epoch);
        if (afterEnabled) return afterEnabled;
        if (!allowed) {
          prepare = undefined;
          checkedAt = Date.now();
          status = unavailable();
          return status;
        }
        const selfUpdate = getServeHost().selfUpdate;
        if (!selfUpdate) {
          prepare = undefined;
          checkedAt = Date.now();
          status = unavailable();
          return status;
        }
        const result = await selfUpdate.checkForUpdatesDetailed();
        const afterCheck = abortedStatus(epoch);
        if (afterCheck) return afterCheck;
        currentVersion ??=
          result.status === 'update'
            ? result.info.update.current
            : result.currentVersion;
        if (result.status !== 'update') {
          const message =
            result.status === 'skipped'
              ? result.reason
              : result.status === 'error'
                ? await selfUpdate.describeUpdateCheckFailure(result.error)
                : undefined;
          const afterDescribe = abortedStatus(epoch);
          if (afterDescribe) return afterDescribe;
          prepare = undefined;
          checkedAt = Date.now();
          status = {
            state: result.status === 'skipped' ? 'unavailable' : result.status,
            currentVersion,
            canInstall: false,
            ...(message !== undefined ? { message } : {}),
          };
          return status;
        }
        const latestVersion = result.info.update.latest;
        const target = await resolveInstallTarget(
          latestVersion,
          result.info.update.releaseTag,
        );
        const afterResolve = abortedStatus(epoch);
        if (afterResolve) return afterResolve;
        prepare = target.prepare;
        checkedAt = Date.now();
        status = {
          state: 'available',
          currentVersion,
          latestVersion,
          canInstall:
            prepare !== undefined && !deps.managedUpdate?.needsConsent,
          ...(prepare && deps.managedUpdate?.needsConsent
            ? { canAdoptRuntime: true }
            : {}),
          ...(target.instructions ? { instructions: target.instructions } : {}),
        };
        return status;
      } catch (error) {
        const locked = abortedStatus(epoch);
        if (locked) return locked;
        prepare = undefined;
        return fail(error);
      }
    })().finally(() => {
      if (checking === promise) checking = undefined;
    });
    checking = promise;
    checkingEpoch = epoch;
    return promise;
  };
  const check = async (
    refresh = false,
    allowStale = true,
  ): Promise<DaemonUpdateStatus> => {
    if (closed) return unavailable();
    const current = status;
    if (current?.state === 'ready') {
      try {
        const allowed = await enabled(refresh || !allowStale);
        if (status?.state === 'restarting') return status;
        return allowed ? (status ?? current) : await disable();
      } catch (error) {
        if (closed) return unavailable();
        if (status?.state === 'restarting') return status;
        await disable();
        return fail(error);
      }
    }
    if (current?.state === 'installing' || current?.state === 'restarting')
      return current;
    if (refresh) return startCheck();
    if (current) {
      if (isFresh(current)) {
        const pending = activeCheck();
        return allowStale || !pending ? current : pending;
      }
      const pending = startCheck();
      return allowStale ? current : pending;
    }
    return startCheck();
  };
  // `ready` pins the check so polling never re-downloads, which leaves a
  // long-lived daemon restarting into whatever was latest when it first
  // prepared. Re-resolve once at activation so a click lands on the current
  // latest, matching the CLI's install-at-startup. Runs after the 202 response
  // because staging can take minutes. Any failure keeps the prepared payload:
  // the user asked to update, and a registry hiccup must not strand them on
  // the running version.
  const restageIfNewer = async (
    candidate: PreparedUpdate,
    preparedVersion: string | undefined,
  ): Promise<PreparedUpdate> => {
    const selfUpdate = getServeHost().selfUpdate;
    if (!preparedVersion || !selfUpdate) return candidate;
    try {
      const result = await selfUpdate.checkForUpdatesDetailed();
      // A registry failure resolves as `error`; it does not throw. Without
      // this branch an unreachable registry and a routine "nothing newer"
      // would be indistinguishable afterwards, even though both apply the
      // older prepared release.
      if (result.status === 'error') {
        writeStderrLine(
          'qwen serve: update re-resolve failed, applying the prepared release: ' +
            (await selfUpdate.describeUpdateCheckFailure(result.error)),
        );
        return candidate;
      }
      if (result.status !== 'update') return candidate;
      const { latest: latestVersion, releaseTag } = result.info.update;
      const preview = releaseTag && parseAotPreviewTag(releaseTag);
      const newer =
        preview && candidate.preview
          ? compareAotPreviewTags(preview, candidate.preview) > 0
          : semver.gt(latestVersion, preparedVersion);
      if (!newer) return candidate;
      const target = await resolveInstallTarget(latestVersion, releaseTag);
      if (!target.prepare) return candidate;
      const staged = await target.prepare();
      prepared = staged;
      if (status) status = { ...status, latestVersion };
      // Commit to the newer payload before discarding the old one. A failed
      // discard leaks disk, but must not orphan the payload just staged and
      // fall back to one that may already be half removed.
      await Promise.resolve()
        .then(() => candidate.cleanup())
        .catch(() => undefined);
      return staged;
    } catch (error) {
      // What throws here is detection or staging, not the registry lookup,
      // which reports its own failures above.
      writeStderrLine(
        'qwen serve: update restage failed, applying the prepared release: ' +
          (error instanceof Error ? error.message : String(error)),
      );
      return candidate;
    }
  };

  return {
    check,
    invalidateSettings(): void {
      const wasEnabled = autoUpdateEnabled === true;
      const wasDisabled = autoUpdateEnabled === false;
      autoUpdateEnabled = undefined;
      autoUpdateCheckedAt = 0;
      settingsEpoch += 1;
      // Either direction of the switch has to reach the next poll: re-enabling
      // must clear a cached "unavailable", and disabling forces a revalidation
      // so the offer is withdrawn after one background refresh. That poll may
      // still serve the stale offer, so a browser can see one transitional 409.
      if (
        status &&
        ((wasDisabled && status.state === 'unavailable') ||
          (wasEnabled && status.state !== 'unavailable'))
      ) {
        checkedAt = Number.NEGATIVE_INFINITY;
      }
    },
    async prepare(
      adopt: boolean,
    ): Promise<{ status: DaemonUpdateStatus; rejected?: boolean }> {
      const current = await check(false, false);
      if (current.state !== 'available' || !prepare) {
        return {
          status: current,
          rejected: adopt && current.canAdoptRuntime !== true,
        };
      }
      try {
        const allowed = await enabled(true);
        const locked = stagingStatus();
        if (locked) {
          return {
            status: locked,
            rejected: adopt && locked.canAdoptRuntime !== true,
          };
        }
        if (!allowed) return { status: await disable() };
      } catch (error) {
        const locked = stagingStatus();
        if (locked) {
          return {
            status: locked,
            rejected: adopt && locked.canAdoptRuntime !== true,
          };
        }
        return { status: fail(error) };
      }
      if (status?.state !== 'available' || !prepare) {
        const currentStatus = status ?? current;
        return {
          status: currentStatus,
          rejected: adopt && currentStatus.canAdoptRuntime !== true,
        };
      }
      if (Boolean(status.canAdoptRuntime) !== adopt) {
        return { status, rejected: true };
      }
      const installer = prepare;
      status = { ...status, state: 'installing', canInstall: false };
      delete status.canAdoptRuntime;
      const installing = status;
      void installer(adopt)
        .then(async (result) => {
          if (closed) {
            await result.cleanup();
            return;
          }
          prepared = result;
          status = { ...installing, state: 'ready' };
        })
        .catch(fail);
      return { status: installing };
    },
    async reserveRestart() {
      const current = await check(false, false);
      if (
        current.state !== 'ready' ||
        status?.state !== 'ready' ||
        !prepared ||
        !deps.restartForUpdate
      )
        return { status: status?.state === 'restarting' ? status : current };
      const candidate = prepared;
      const restart = deps.restartForUpdate;
      status = { ...current, state: 'restarting' };
      return {
        status,
        cancel: () => {
          if (!restartStarted) status = current;
        },
        run: async () => {
          restartStarted = true;
          let target = candidate;
          try {
            target = await restageIfNewer(candidate, current.latestVersion);
            await target.activate();
            try {
              await target.cleanup();
              prepared = undefined;
              const handoff = target.npmPin ?? target.recoveryStamp;
              if (deps.managedUpdate && handoff) {
                await restart(target.launcher, handoff);
              } else {
                await restart(target.launcher);
              }
            } catch (error) {
              // A successful execve never returns. Only undo a failed handoff.
              if (deps.managedUpdate) {
                try {
                  target.rollbackActivation?.();
                } catch (rollbackError) {
                  throw new AggregateError(
                    [error, rollbackError],
                    'Update restart failed and rollback reported an error.',
                  );
                }
              }
              throw error;
            }
          } catch (error) {
            restartStarted = false;
            prepared = undefined;
            await Promise.resolve()
              .then(() => target.cleanup())
              .catch(() => undefined);
            fail(error);
            writeStderrLine(
              `qwen serve: update restart failed: ${status?.message}`,
            );
          }
        },
      };
    },
    async cleanup(): Promise<void> {
      if (restartStarted) return;
      closed = true;
      const candidate = prepared;
      prepared = undefined;
      await candidate?.cleanup();
    },
  };
}

// Runtime reloads rebuild the Express app without replacing the daemon process.
let processUpdate: ReturnType<typeof createUpdateController> | undefined;

export function invalidateDaemonUpdateSettingsCache(): void {
  processUpdate?.invalidateSettings();
}

export function registerDaemonUpdateRoutes(
  app: Application,
  deps: UpdateRouteDeps,
): void {
  const update = deps.isolated
    ? createUpdateController(deps)
    : (processUpdate ??= createUpdateController(deps));
  app.locals['cleanupDaemonUpdate'] = update.cleanup;
  const canReconnect = createPrimaryRuntimeCredentialGate(deps.runtimeToken);
  const reconnectableOnly: RequestHandler = (req, res, next) => {
    if (canReconnect(req)) {
      next();
      return;
    }
    res.status(403).json({
      error:
        'Updates require the primary daemon connection and runtime credential',
      code: 'update_connection_unsupported',
    });
  };
  const emptyBody: RequestHandler = (req, res, next) => {
    if (
      req.body !== undefined &&
      (req.body === null ||
        typeof req.body !== 'object' ||
        Array.isArray(req.body) ||
        Object.keys(req.body).length > 0)
    ) {
      res
        .status(400)
        .json({ error: 'Update does not accept request parameters' });
      return;
    }
    next();
  };
  app.get('/daemon/update', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!canReconnect(req)) {
      res.json({
        state: 'unavailable',
        currentVersion: deps.currentVersion,
        canInstall: false,
      });
      return;
    }
    const refresh = req.query['refresh'];
    if (refresh !== undefined && refresh !== 'true' && refresh !== 'false') {
      res.status(400).json({ error: 'refresh must be true or false' });
      return;
    }
    res.json(await update.check(refresh === 'true'));
  });
  app.post(
    '/daemon/update/prepare',
    deps.mutate({ strict: true }),
    reconnectableOnly,
    (req, res, next) => {
      if (
        req.body &&
        typeof req.body === 'object' &&
        !Array.isArray(req.body) &&
        Object.keys(req.body).length === 1 &&
        req.body.adoptRuntime === true
      )
        return next();
      return emptyBody(req, res, next);
    },
    async (req, res) => {
      const { status, rejected } = await update.prepare(
        req.body?.adoptRuntime === true,
      );
      if (rejected) {
        res.status(409).json({
          ...status,
          error:
            req.body?.adoptRuntime === true
              ? 'Adoption consent is not available for the current update.'
              : 'Managed runtime adoption requires explicit consent.',
          code: 'update_unavailable',
        });
        return;
      }
      if (
        status.state === 'installing' ||
        status.state === 'ready' ||
        status.state === 'restarting'
      ) {
        res.status(status.state === 'ready' ? 200 : 202).json(status);
        return;
      }
      res.status(409).json({
        ...status,
        error: status.message ?? 'No automatic update is available',
        code: 'update_unavailable',
      });
    },
  );
  app.post(
    '/daemon/update/restart',
    deps.mutate({ strict: true }),
    reconnectableOnly,
    emptyBody,
    async (_req, res) => {
      const reservation = await update.reserveRestart();
      if (reservation.status.state !== 'restarting') {
        res.status(409).json({
          ...reservation.status,
          error: 'No prepared update is available',
          code: 'update_not_ready',
        });
        return;
      }
      if (reservation.run) {
        res.once('finish', () => {
          void reservation.run?.();
        });
        res.once('close', () => {
          if (!res.writableFinished) reservation.cancel?.();
        });
      }
      res.status(202).json(reservation.status);
    },
  );
}
