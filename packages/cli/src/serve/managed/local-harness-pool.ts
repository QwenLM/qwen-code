/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
  HOSTED_HARNESS_HEALTH_FILENAME,
  HOSTED_HARNESS_HEALTH_FORMAT,
} from '../hosted-harness-health.js';
import { parseManagedLocalHarnessWorkers } from '../managed-local-frontdoor-options.js';

export const HARNESS_RESTART_WINDOW_MS = 60_000;
export const HARNESS_MAX_RESTARTS_IN_WINDOW = 3;
export const HARNESS_RESTART_BACKOFF_MS = [1_000, 2_000, 4_000] as const;

export interface ManagedLocalHarnessWorkerSpec {
  readonly index: number;
  readonly instanceId: string;
  readonly logName: string;
  readonly harnessDir: string;
  readonly healthFile: string;
  readonly args: string[];
  readonly env: NodeJS.ProcessEnv;
}

export interface BuildHarnessWorkerSpecsParams {
  directory: string;
  cliEntry: string;
  javaUrl: string;
  harnessToken: string;
  brokerToken: string;
  capabilityDigest: string;
  workerCount: number;
  baseEnv?: NodeJS.ProcessEnv;
  gitCeilingDirectories?: string;
  extraEnv?: NodeJS.ProcessEnv;
}

export function buildManagedLocalHarnessWorkerSpecs(
  params: BuildHarnessWorkerSpecsParams,
): ManagedLocalHarnessWorkerSpec[] {
  const count = parseManagedLocalHarnessWorkers(params.workerCount);
  const baseEnv = params.baseEnv ?? process.env;
  const otelServiceName =
    baseEnv['QWEN_HOSTED_HARNESS_OTEL_SERVICE_NAME'] ??
    (baseEnv['OTEL_SERVICE_NAME']
      ? `${baseEnv['OTEL_SERVICE_NAME']}-harness`
      : 'qwen-hosted-harness');
  const specs: ManagedLocalHarnessWorkerSpec[] = [];
  for (let index = 0; index < count; index += 1) {
    const suffix = index === 0 ? '' : `-${index + 1}`;
    const instanceId = `managed-local${suffix}`;
    const logName = `harness${suffix}`;
    const harnessDir = path.join(params.directory, `harness${suffix}`);
    const healthFile = path.join(harnessDir, HOSTED_HARNESS_HEALTH_FILENAME);
    const args = [
      params.cliEntry,
      'serve',
      '--profile',
      'hosted-harness',
      '--require-auth',
      '--no-web',
      '--workspace',
      harnessDir,
    ];
    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      ...(params.extraEnv ?? {}),
      ...(params.gitCeilingDirectories
        ? { GIT_CEILING_DIRECTORIES: params.gitCeilingDirectories }
        : {}),
      OTEL_SERVICE_NAME: otelServiceName,
      QWEN_SERVER_TOKEN: params.harnessToken,
      QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST: params.capabilityDigest,
      QWEN_HOSTED_HARNESS_INSTANCE_ID: instanceId,
      QWEN_MANAGED_HARNESS_WORK_URL: params.javaUrl,
      QWEN_MANAGED_RUNTIME_BROKER_URL: params.javaUrl,
      QWEN_MANAGED_RUNTIME_BROKER_TOKEN: params.brokerToken,
      QWEN_RUNTIME_DIR: harnessDir,
    };
    specs.push({
      index,
      instanceId,
      logName,
      harnessDir,
      healthFile,
      args,
      env,
    });
  }
  return specs;
}

export function isManagedLocalHarnessWorkerReady(
  spec: Pick<ManagedLocalHarnessWorkerSpec, 'healthFile' | 'instanceId'>,
  expectedPid: number | undefined,
): boolean {
  if (!expectedPid) return false;
  let body: unknown;
  try {
    body = JSON.parse(readFileSync(spec.healthFile, 'utf8'));
  } catch {
    return false;
  }
  return Boolean(
    body &&
      typeof body === 'object' &&
      'format' in body &&
      body.format === HOSTED_HARNESS_HEALTH_FORMAT &&
      'pid' in body &&
      body.pid === expectedPid &&
      'instanceId' in body &&
      body.instanceId === spec.instanceId &&
      'state' in body &&
      body.state === 'ACCEPTING' &&
      'pollStatus' in body &&
      body.pollStatus === 'ok',
  );
}

export interface HarnessChildEntry {
  process: ChildProcess;
  group: boolean;
}

export interface ManagedLocalHarnessPoolCallbacks {
  specs: readonly ManagedLocalHarnessWorkerSpec[];
  spawnLoggedChild: (
    name: string,
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
  ) => { child: ChildProcess; logPath: string };
  registerChild: (entry: HarnessChildEntry) => void;
  appendLifecycleLog: (logPath: string, message: string) => void;
  writeStderr: (message: string) => void;
  reapGroup: (pid: number | undefined) => void;
  waitForBackoff: (ms: number, signal: AbortSignal) => Promise<boolean>;
  shutdownSignal: AbortSignal;
  isClosing: () => boolean;
  isReady: () => boolean;
  onStartupFailure: (error: Error) => void;
  onFatal: (error: Error) => void;
  now?: () => number;
  backoffMs?: readonly number[];
  maxRestartsInWindow?: number;
  restartWindowMs?: number;
}

export interface ManagedLocalHarnessPool {
  readonly specs: readonly ManagedLocalHarnessWorkerSpec[];
  startAll(): void;
  waitAllReady(
    waitFor: (name: string, probe: () => Promise<boolean>) => Promise<void>,
  ): Promise<void>;
  primaryPid(): number | undefined;
  pids(): number[];
}

export function createManagedLocalHarnessPool(
  config: ManagedLocalHarnessPoolCallbacks,
): ManagedLocalHarnessPool {
  const nowFn = config.now ?? (() => Date.now());
  const backoffTable = config.backoffMs ?? HARNESS_RESTART_BACKOFF_MS;
  const maxRestarts =
    config.maxRestartsInWindow ?? HARNESS_MAX_RESTARTS_IN_WINDOW;
  const restartWindow = config.restartWindowMs ?? HARNESS_RESTART_WINDOW_MS;

  const states = config.specs.map((spec) => ({
    spec,
    entry: undefined as HarnessChildEntry | undefined,
    restartTimestamps: [] as number[],
  }));

  const startWorker = (
    workerState: (typeof states)[number],
    isRestart: boolean,
  ): ChildProcess => {
    const { spec } = workerState;
    mkdirSync(spec.harnessDir, { recursive: true, mode: 0o700 });
    rmSync(spec.healthFile, { force: true });
    const { child, logPath } = config.spawnLoggedChild(
      spec.logName,
      process.execPath,
      spec.args,
      spec.env,
    );
    if (workerState.entry) {
      workerState.entry.process = child;
    } else {
      workerState.entry = { process: child, group: true };
      config.registerChild(workerState.entry);
    }
    if (isRestart) {
      const restartedMsg = `${spec.logName} restarted (pid=${child.pid ?? 'unknown'})`;
      config.appendLifecycleLog(logPath, restartedMsg);
      config.writeStderr(`qwen serve --managed: ${restartedMsg}`);
    }
    let handled = false;
    const onExit = (reason: string, shouldReapGroup: boolean) => {
      if (handled) return;
      handled = true;
      if (config.isClosing()) return;
      if (!config.isReady()) {
        const detail = `${spec.logName} ${reason} (pid=${child.pid ?? 'unknown'}). See ${logPath}`;
        config.appendLifecycleLog(logPath, detail);
        config.onStartupFailure(
          new Error(`${spec.logName} ${reason}. See ${logPath}`),
        );
        return;
      }
      if (shouldReapGroup) {
        config.reapGroup(child.pid);
      }
      rmSync(spec.healthFile, { force: true });
      const now = nowFn();
      const timestamps = workerState.restartTimestamps;
      while (timestamps.length > 0 && now - timestamps[0]! > restartWindow) {
        timestamps.shift();
      }
      if (timestamps.length >= maxRestarts) {
        const exhaustedMsg =
          `${spec.logName} ${reason} (pid=${child.pid ?? 'unknown'}); ` +
          `restart limit reached (${maxRestarts} restarts in ${restartWindow / 1000}s), shutting down. See ${logPath}`;
        config.appendLifecycleLog(logPath, exhaustedMsg);
        config.writeStderr(`qwen serve --managed: ${exhaustedMsg}`);
        config.onFatal(new Error(exhaustedMsg));
        return;
      }
      const attemptIndex = timestamps.length;
      timestamps.push(now);
      const backoffMs =
        backoffTable[Math.min(attemptIndex, backoffTable.length - 1)]!;
      const restartMsg =
        `${spec.logName} ${reason} (pid=${child.pid ?? 'unknown'}); ` +
        `restarting in ${backoffMs}ms (attempt ${attemptIndex + 1}/${maxRestarts}).`;
      config.appendLifecycleLog(logPath, restartMsg);
      config.writeStderr(`qwen serve --managed: ${restartMsg}`);
      void config
        .waitForBackoff(backoffMs, config.shutdownSignal)
        .then((shouldRestart) => {
          if (!shouldRestart || config.isClosing()) return;
          try {
            startWorker(workerState, true);
          } catch (error) {
            const spawnErr = `${spec.logName} restart failed: ${
              error instanceof Error ? error.message : String(error)
            }. See ${logPath}`;
            config.appendLifecycleLog(logPath, spawnErr);
            config.writeStderr(`qwen serve --managed: ${spawnErr}`);
            config.onFatal(new Error(spawnErr));
          }
        });
    };
    child.once('error', (error) => onExit(error.message, false));
    child.once('exit', (code, signal) =>
      onExit(`exited (${signal ?? code})`, true),
    );
    return child;
  };

  return {
    specs: config.specs,
    startAll() {
      for (const state of states) {
        startWorker(state, false);
      }
    },
    async waitAllReady(waitFor) {
      await Promise.all(
        states.map((state) =>
          waitFor(
            state.spec.index === 0
              ? 'Hosted Harness'
              : `Hosted Harness (${state.spec.instanceId})`,
            async () =>
              isManagedLocalHarnessWorkerReady(
                state.spec,
                state.entry?.process.pid,
              ),
          ),
        ),
      );
    },
    primaryPid() {
      return states[0]?.entry?.process.pid;
    },
    pids() {
      return states
        .map((s) => s.entry?.process.pid)
        .filter((pid): pid is number => typeof pid === 'number');
    },
  };
}
