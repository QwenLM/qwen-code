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
import { access, readFile, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import semver from 'semver';
import {
  compareAotPreviewTags,
  parseAotPreviewTag,
  type ParsedAotPreviewTag,
} from '../support/utils/aot-preview-release.js';

const CHECK_CACHE_MS = 15 * 60_000;
const ERROR_CACHE_MS = 60_000;
const SETTINGS_CACHE_MS = CHECK_CACHE_MS;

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
  activate(): Promise<unknown>;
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
    if ((await readFile(wrapper, 'utf8')).includes(standaloneDir)) {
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
  restartForUpdate?: (launcher: string) => Promise<void>;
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
  let prepare: (() => Promise<PreparedUpdate>) | undefined;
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
      message: error instanceof Error ? error.message : String(error),
    };
    return status;
  };
  // Resolves how a given release can be staged. Shared by the periodic check
  // and the pre-activation re-resolve so both agree on what one-click covers.
  const resolveInstallTarget = async (
    latestVersion: string,
    releaseTag?: string,
  ): Promise<{
    prepare?: () => Promise<PreparedUpdate>;
    instructions?: string[];
  }> => {
    const selfUpdate = getServeHost().selfUpdate;
    if (!selfUpdate) return {};
    if (deps.manualOnlyInstructions) {
      return { instructions: [...deps.manualOnlyInstructions(latestVersion)] };
    }
    const installation = await selfUpdate.getInstallationInfo(
      startupDirectory,
      false,
    );
    let prepare: (() => Promise<PreparedUpdate>) | undefined;
    if (installation.isStandalone && installation.standaloneDir) {
      const standaloneDir = installation.standaloneDir;
      const launcher = await standaloneUpdateLauncher(standaloneDir);
      if (launcher) {
        prepare = async () => ({
          ...(await (releaseTag
            ? selfUpdate.prepareStandaloneUpdate(standaloneDir, latestVersion, {
                releaseTag,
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
          ...(await selfUpdate.stageManagedNpmUpdate(latestVersion, launcher)),
          launcher,
        });
      }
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
          canInstall: prepare !== undefined,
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
    async prepare(): Promise<DaemonUpdateStatus> {
      const current = await check(false, false);
      if (current.state !== 'available' || !prepare) return current;
      try {
        const allowed = await enabled(true);
        const locked = stagingStatus();
        if (locked) return locked;
        if (!allowed) return await disable();
      } catch (error) {
        const locked = stagingStatus();
        if (locked) return locked;
        return fail(error);
      }
      if (status?.state !== 'available' || !prepare) return status ?? current;
      const installer = prepare;
      status = { ...status, state: 'installing', canInstall: false };
      const installing = status;
      void installer()
        .then(async (result) => {
          if (closed) {
            await result.cleanup();
            return;
          }
          prepared = result;
          status = { ...installing, state: 'ready' };
        })
        .catch(fail);
      return installing;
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
            await target.cleanup();
            prepared = undefined;
            await restart(target.launcher);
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
    emptyBody,
    async (_req, res) => {
      const status = await update.prepare();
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
