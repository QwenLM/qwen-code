/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type Config,
  type SlashCommand as SDKSlashCommand,
  isAbortError,
  raceWithAbortSignal,
  runLogger,
  getSkillListingConfig,
  formatSkillListing,
} from '@qwen-code/core';
import stringWidth from 'string-width';
import type { ThreadSkillManagementRow } from './thread-manager/thread-session/contract/threadSessionTypes.js';
import {
  createBestEffortNonInteractiveCommandService,
  createNonInteractiveCommandService,
} from './nonInteractiveCliCommands.js';

const COMMAND_CATALOG_STARTUP_WAIT_MS = 5000;
const SKILL_CATALOG_TIMEOUT_MS = 15_000;
const SKILL_CATALOG_MAX_ATTEMPTS = 4;

class SkillCatalogBusyError extends Error {
  readonly code = 'SKILL_CATALOG_BUSY';

  constructor() {
    super('Skill catalog is still updating. Retry the request.');
  }
}

export async function withSkillCatalogDeadline<T>(
  parentSignal: AbortSignal | undefined,
  read: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const timeout = new AbortController();
  const signal = parentSignal
    ? AbortSignal.any([parentSignal, timeout.signal])
    : timeout.signal;
  signal.throwIfAborted();
  const timer = setTimeout(
    () => timeout.abort(new SkillCatalogBusyError()),
    SKILL_CATALOG_TIMEOUT_MS,
  );
  try {
    return await raceWithAbortSignal(read(signal), signal);
  } finally {
    clearTimeout(timer);
  }
}

export async function readStableSkillCatalog<T>(
  signal: AbortSignal,
  read: () => Promise<T | undefined>,
): Promise<T> {
  // Bound immediate retries as well as waits that yield to the deadline timer.
  for (let attempt = 0; attempt < SKILL_CATALOG_MAX_ATTEMPTS; attempt++) {
    signal.throwIfAborted();
    const result = await read();
    signal.throwIfAborted();
    if (result !== undefined) return result;
  }
  throw new SkillCatalogBusyError();
}

function commandCatalogStartupSignal(signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(COMMAND_CATALOG_STARTUP_WAIT_MS);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

async function createCommandServiceForProtocolMetadata(
  config: Config,
  signal?: AbortSignal,
) {
  try {
    return await createNonInteractiveCommandService(
      config,
      commandCatalogStartupSignal(signal),
    );
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    if (isAbortError(error)) {
      runLogger.warn(
        `[sdk-commands] Command catalog startup wait timed out after ${COMMAND_CATALOG_STARTUP_WAIT_MS}ms; using currently available commands.`,
      );
    } else {
      runLogger.warn(
        '[sdk-commands] Command catalog startup readiness failed; using currently available commands:',
        error,
      );
    }
    return createBestEffortNonInteractiveCommandService(
      config,
      signal ?? new AbortController().signal,
    );
  }
}

export function buildSdkCommandSnapshot(
  config: Config,
  signal?: AbortSignal,
): Promise<SDKSlashCommand[]> {
  return withSkillCatalogDeadline(signal, (deadline) =>
    readSdkCommandSnapshot(config, deadline),
  );
}

/** Command-catalog reads whose caller already owns the deadline. */
export function readSdkCommandSnapshot(
  config: Config,
  signal: AbortSignal,
): Promise<SDKSlashCommand[]> {
  return readStableSkillCatalog(signal, async () => {
    await config.waitForSkillState();
    signal.throwIfAborted();
    const revision = config.getSkillStateRevision();
    const service = await createCommandServiceForProtocolMetadata(
      config,
      signal,
    );
    signal.throwIfAborted();
    await config.waitForSkillState();
    if (config.getSkillStateRevision() !== revision) return undefined;
    config.assertSkillStateCurrent();
    return service
      .getCommands()
      .filter((command) => command.hidden !== true)
      .map((command) => ({
        name: command.name,
        description: command.description,
        argumentHint: command.argumentHint ?? '',
      }));
  });
}

export function buildSdkSkillSnapshot(config: Config): SDKSlashCommand[] {
  config.assertSkillStateCurrent();
  if (!config.isSkillsSupportEnabled()) return [];
  const manager = config.getSkillManager();
  if (!manager.isAdminEnabled()) return [];

  return manager
    .getDisplayableSkills()
    .filter(
      (skill) =>
        skill.kind !== 'plugin-command' &&
        manager.getSkillVisibilityOverride(skill.name) !== 'off' &&
        manager.isSkillAllowedForMainSession(skill.name),
    )
    .map((skill) => ({
      name: skill.name,
      description: skill.description || `Activate the ${skill.name} skill`,
      argumentHint: skill.argumentHint ?? '',
    }));
}

export function buildSystemInitSkillNames(config: Config): string[] {
  config.assertSkillStateCurrent();
  if (!config.isSkillsSupportEnabled()) return [];
  const manager = config.getSkillManager();
  if (!manager.isAdminEnabled()) return [];
  return manager.getSkills().map((skill) => skill.name);
}

/** Read-only management view. It deliberately includes off and shadowed definitions. */
export async function buildSkillManagementSnapshot(
  config: Config,
  signal?: AbortSignal,
): Promise<ThreadSkillManagementRow[]> {
  return withSkillCatalogDeadline(signal, (deadline) =>
    readStableSkillCatalog(deadline, async () => {
      await config.waitForSkillState();
      deadline.throwIfAborted();
      const revision = config.getSkillStateRevision();
      const model = config.getModel();
      const modelIdentity = config.getModelRequestIdentity();
      const listingConfig = await getSkillListingConfig(config);
      deadline.throwIfAborted();
      await config.waitForSkillState();
      deadline.throwIfAborted();
      if (
        config.getSkillStateRevision() !== revision ||
        config.getModel() !== model ||
        config.getModelRequestIdentity() !== modelIdentity
      )
        return undefined;
      return projectSkillManagementSnapshot(config, listingConfig);
    }),
  );
}

function projectSkillManagementSnapshot(
  config: Config,
  listingConfig: Awaited<ReturnType<typeof getSkillListingConfig>>,
): ThreadSkillManagementRow[] {
  const manager = config.getSkillManager();
  if (!config.isSkillsSupportEnabled() || !manager.isAdminEnabled()) return [];
  const locks = manager.getSkillManagementLocks();
  const advertised = new Map(
    manager.getDisplayableSkills().map((skill) => [skill.name, skill.location]),
  );
  return manager
    .getAllDiscoveredSkills()
    .filter((skill) => !skill.managed)
    .map((skill): ThreadSkillManagementRow => {
      const state = manager.getSkillState(skill);
      const lockedBy = locks.get(skill.name);
      return {
        name: skill.name,
        displayName: skill.displayName ?? skill.name,
        description: skill.description,
        source: skill.source ?? (skill.isBuiltin ? 'built-in' : 'project'),
        tokens: Math.ceil(
          stringWidth(
            formatSkillListing([skill], {
              ...listingConfig,
              getVisibilityOverride: () => state.state,
            }),
          ) / (listingConfig.columnsPerToken ?? 4),
        ),
        state: state.state,
        advertised: advertised.get(skill.name) === skill.location,
        handles: {
          name: skill.name,
          ...(skill.unqualifiedName
            ? { unqualifiedName: skill.unqualifiedName }
            : {}),
        },
        ...(lockedBy ? { lockedBy } : {}),
      };
    })
    .sort(
      (a, b) =>
        a.source.localeCompare(b.source) || a.name.localeCompare(b.name),
    );
}

export function fingerprintSdkCommands(
  commands: readonly SDKSlashCommand[],
): string {
  return JSON.stringify(commands);
}

export class SdkCommandCatalogPublisher {
  private started = false;
  private disposed = false;
  private lastFingerprint: string | null = null;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly load: (signal: AbortSignal) => Promise<SDKSlashCommand[]>,
    private readonly publish: (commands: SDKSlashCommand[]) => void,
  ) {}

  start(initialCommands: readonly SDKSlashCommand[]): void {
    this.lastFingerprint = fingerprintSdkCommands(initialCommands);
    this.started = true;
    // Reconcile once after the initialize response has seeded the snapshot.
    // This closes the race where a runtime change lands while initialization
    // is constructing its command catalog, without emitting when unchanged.
    this.notify();
  }

  notify(): void {
    if (!this.started || this.disposed) return;
    void this.enqueue();
  }

  async flush(signal: AbortSignal): Promise<void> {
    if (!this.started || this.disposed) return;
    signal.throwIfAborted();
    await this.enqueue(signal);
    await this.drain(signal);
  }

  private enqueue(signal?: AbortSignal): Promise<void> {
    const update = this.chain.then(async () => {
      if (this.disposed || signal?.aborted) return;
      // Cancellation has to release the publisher queue even if a load stalls.
      const commands = signal
        ? await raceWithAbortSignal(this.load(signal), signal)
        : await withSkillCatalogDeadline(undefined, this.load);
      if (this.disposed || signal?.aborted) return;
      const fingerprint = fingerprintSdkCommands(commands);
      if (fingerprint === this.lastFingerprint) return;
      this.publish(commands);
      this.lastFingerprint = fingerprint;
    });
    this.chain = update.catch((error: unknown) => {
      runLogger.warn(
        '[sdk-commands] command snapshot publication failed:',
        error,
      );
    });
    return update;
  }

  async drain(signal?: AbortSignal): Promise<void> {
    let current: Promise<void>;
    do {
      current = this.chain;
      await raceWithAbortSignal(current, signal);
    } while (current !== this.chain);
  }

  dispose(): void {
    this.disposed = true;
  }
}
