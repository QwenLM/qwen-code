/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { fork } from 'node:child_process';
import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { ClientSideConnection, ndJsonStream } from '@agentclientprotocol/sdk';
import { z } from 'zod';
import {
  MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD,
  parseModelRouteHealthNotification,
} from '@qwen-code/acp-bridge/status';
import type { ModelRouteHealthListener } from '@qwen-code/qwen-code-core/telemetry/model-route-health.js';
import {
  isPromptLedgerTerminalRecord,
  isUndeliveredInboxPrompt,
  readPromptLedgerRecordsAsync,
} from '@qwen-code/acp-bridge/promptLedger';
import { readWorktreeSessionStrict } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import type { RequestedSessionIdAdmission } from '../session-id-admission.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import { createInboxRestrictedAdmission } from './restricted-admission.js';
import {
  isRestrictedNotDeliveredError,
  RestrictedNotDeliveredError,
} from './restricted-delivery.js';
import { createInboxRestrictedTurns } from './restricted-turn.js';
import {
  matchesInboxIsolation,
  resolveInboxSession,
  type InboxLifecycleRequest,
} from './session-lifecycle.js';
import { parsePullRequestViewUrlParts } from '@qwen-code/qwen-code-core/utils/github-prs.js';
import type { InboxCaseStore } from './case-store.js';

export interface RestrictedInheritedModel {
  model: string;
  contextWindowSize: number;
  apiKey: string;
  baseUrl: string;
}

export interface RestrictedThreadConnectOptions {
  registry: WorkspaceRegistry;
  ids: RequestedSessionIdAdmission;
  stateDir: string;
  bundle: string;
  inheritedModel: (runtime: WorkspaceRuntime) => RestrictedInheritedModel;
}

export interface RestrictedThreadConnection {
  close: () => Promise<void>;
  exited: Promise<void>;
  isBusy: () => boolean;
  isClosed: () => boolean;
  run: <T>(
    operation: (client: ClientSideConnection) => Promise<T>,
    onModelRouteHealth?: ModelRouteHealthListener,
  ) => Promise<T>;
}

interface Options extends RestrictedThreadConnectOptions {
  assertCurrent: () => void;
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Restricted thread unavailable');
}

export function assertRestrictedThreadPaths(
  cwd: string,
  runtimeBaseDir: string,
  stateDir: string,
  bundle: string,
) {
  check(
    runtimeBaseDir &&
      isAbsolute(bundle) &&
      realpathSync(cwd) === cwd &&
      realpathSync(bundle) === bundle &&
      lstatSync(bundle).isFile() &&
      !bundle.startsWith(cwd + sep),
  );
  for (const path of [stateDir, runtimeBaseDir]) {
    check(
      realpathSync(path) === path &&
        path !== cwd &&
        !path.startsWith(cwd + sep),
    );
  }
  const st = lstatSync(stateDir);
  check(st.isDirectory() && !(st.mode & 0o077));
}

export async function connectRestrictedThread(
  options: RestrictedThreadConnectOptions,
  runtime: WorkspaceRuntime,
  sessionId: string,
  sourceId: string,
  restore: boolean,
  guard: () => void,
  signal?: AbortSignal,
): Promise<RestrictedThreadConnection> {
  let spawned = false;
  try {
    return await connectRestrictedThreadImpl(
      options,
      runtime,
      sessionId,
      sourceId,
      restore,
      guard,
      () => {
        spawned = true;
      },
      signal,
    );
  } catch (error) {
    throw spawned || isRestrictedNotDeliveredError(error)
      ? error
      : new RestrictedNotDeliveredError(error);
  }
}

async function connectRestrictedThreadImpl(
  options: RestrictedThreadConnectOptions,
  runtime: WorkspaceRuntime,
  sessionId: string,
  sourceId: string,
  restore: boolean,
  guard: () => void,
  onSpawn: () => void,
  signal?: AbortSignal,
): Promise<RestrictedThreadConnection> {
  const {
    workspaceCwd: cwd,
    sessionRuntimeBaseDir: runtimeBaseDir,
    bridge,
  } = runtime;
  const { ids, stateDir, bundle } = options;
  const reservePrivateSession = bridge.reservePrivateSession;
  check(reservePrivateSession);
  assertRestrictedThreadPaths(cwd, runtimeBaseDir, stateDir, bundle);
  const reservation = restore
    ? ids.reserveRestore(sessionId, runtime)
    : await ids.reserveCreate(sessionId, runtime);
  try {
    const service = createWorkspaceRuntimeSessionService(runtime);
    const [activeWorktree, archivedWorktree] = await Promise.all([
      readWorktreeSessionStrict(
        service.getWorktreeSessionPathForArchiveState(sessionId, 'active'),
      ),
      readWorktreeSessionStrict(
        service.getWorktreeSessionPathForArchiveState(sessionId, 'archived'),
      ),
    ]);
    check(
      activeWorktree.state === 'missing' &&
        archivedWorktree.state === 'missing',
    );
    if (restore) {
      const meta = await service.readCreationMetadataIfReadable(
        sessionId,
        'active',
      );
      check(
        meta?.sourceType === 'inbox-agent' &&
          meta.sourceId === sourceId &&
          !meta.parentSessionId &&
          (await service.readSessionHeadOwnership(sessionId, 'active')) ===
            true,
      );
    }
    guard();
    check(
      options.registry.resolveLiveSessionOwner(sessionId).kind === 'not_found',
    );
    let stop: () => Promise<void> = async () => {};
    let slot: ReturnType<typeof reservePrivateSession>;
    try {
      slot = reservePrivateSession(
        sessionId,
        cwd,
        restore ? 'resume' : 'spawn',
        () => stop(),
      );
    } catch (error) {
      throw new RestrictedNotDeliveredError(error);
    }
    let home: string | undefined;
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      slot.release();
      if (home) rmSync(home, { recursive: true, force: true });
    };
    try {
      const { model, apiKey, baseUrl, contextWindowSize } =
        options.inheritedModel(runtime);
      const homeDir = mkdtempSync(join(stateDir, 'worker-'));
      home = homeDir;
      const child = fork(bundle, ['--inbox-restricted-worker'], {
        execArgv: [],
        silent: true,
        cwd: homeDir,
        env: {
          HOME: homeDir,
          QWEN_HOME: homeDir,
          QWEN_DISABLE_AUTO_TITLE: '1',
          PATH: '/usr/bin:/bin',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'core.fsmonitor',
          GIT_CONFIG_VALUE_0: 'false',
        },
      });
      let closed = false;
      let active = false;
      let healthListener: ModelRouteHealthListener | undefined;
      let locked = false;
      let finished = false;
      let spawnError: Error | undefined;
      let resolveSpawn!: () => void;
      let rejectSpawn!: (error: Error) => void;
      const spawned = new Promise<void>((resolve, reject) => {
        resolveSpawn = resolve;
        rejectSpawn = reject;
      });
      const exited = new Promise<void>((resolve) => {
        const finish = (error?: Error) => {
          if (finished) return;
          finished = true;
          closed = true;
          cleanup();
          if (error) rejectSpawn(error);
          resolve();
        };
        child.on('error', (error) => {
          spawnError = error;
          child.kill('SIGKILL');
          finish(error);
        });
        child.once('spawn', () => {
          onSpawn();
          resolveSpawn();
        });
        child.once('close', () => {
          finish(
            spawnError ?? new Error('Restricted worker exited before spawn'),
          );
        });
      });
      stop = async () => {
        if (!closed) {
          closed = true;
          spawnError ??= new Error('Restricted worker closed before spawn');
          child.stdin?.end();
          const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
          timer.unref();
          await exited;
          clearTimeout(timer);
        }
        await exited;
      };
      const onAbort = () => {
        void stop();
      };
      if (signal?.aborted) {
        onAbort();
        throw new Error('Restricted thread aborted');
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      let client: ClientSideConnection | undefined;
      let reply: Record<string, unknown> | undefined;
      try {
        await spawned;
        const stdin = child.stdin;
        const stdout = child.stdout;
        const stderr = child.stderr;
        check(!closed && stdin && stdout && stderr);
        stderr.resume();
        client = new ClientSideConnection(
          () => ({
            async sessionUpdate() {},
            async extNotification(method, params) {
              if (
                !active ||
                closed ||
                !healthListener ||
                method !== MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD
              )
                return;
              const event = parseModelRouteHealthNotification(params);
              if (event?.sessionId === sessionId) healthListener(event);
            },
            async requestPermission() {
              throw new Error('Permission unavailable');
            },
            async extMethod(method, params) {
              check(
                !closed &&
                  method === 'inbox/authorize' &&
                  params['sessionId'] === sessionId,
              );
              guard();
              return {};
            },
          }),
          ndJsonStream(
            Writable.toWeb(stdin) as WritableStream<Uint8Array>,
            Readable.toWeb(stdout) as ReadableStream<Uint8Array>,
          ),
        );
        const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
        timer.unref();
        try {
          guard();
          reply = await client.extMethod('inbox/open', {
            cwd,
            runtimeBaseDir,
            sessionId,
            sourceId,
            restore,
            contextWindowSize,
            model,
            apiKey,
            baseUrl,
          });
        } finally {
          clearTimeout(timer);
        }
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
      const stat = lstatSync(service.getSessionTranscriptPath(sessionId));
      check(
        !closed &&
          reply?.['sessionId'] === sessionId &&
          stat.isFile() &&
          stat.size > 0,
      );
      guard();
      check(client);
      slot.publish(sourceId, stat.birthtime.toISOString(), () => active);
      return {
        close: stop,
        exited,
        isBusy: () => active,
        isClosed: () => closed,
        async run<T>(
          operation: (client: ClientSideConnection) => Promise<T>,
          onModelRouteHealth?: ModelRouteHealthListener,
        ) {
          check(!closed && !locked && !active && child.connected);
          locked = true;
          slot.markActivityChanged();
          const guardedClient = new Proxy(client, {
            get(target, prop, receiver) {
              if (prop === 'extMethod') {
                return (method: string, params: Record<string, unknown>) => {
                  // Only expose busy state once pre-flight assertCurrent() checks
                  // have passed and the worker RPC is actually dispatched.
                  active = true;
                  slot.markActivityChanged();
                  return target.extMethod(method, params);
                };
              }
              const value = Reflect.get(target, prop, receiver);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
          try {
            healthListener = onModelRouteHealth;
            return await operation(guardedClient);
          } finally {
            healthListener = undefined;
            active = false;
            locked = false;
            slot.markActivityChanged();
          }
        },
      };
    } catch (error) {
      await stop();
      cleanup();
      throw error;
    }
  } finally {
    reservation.release();
  }
}

export async function openRestrictedThread(
  options: Options,
  request: InboxLifecycleRequest,
  store: InboxCaseStore,
  action: { create: string } | { restore: string },
) {
  const { registry, stateDir } = options;
  const { workspaceId, caseId, binding, pr, decisionId } = request;
  const parsed = parsePullRequestViewUrlParts(pr.url);
  check(parsed && parsed.number === pr.number);
  const correlation = JSON.stringify([
    workspaceId,
    'pr',
    `${parsed.host}/${parsed.owner}/${parsed.repo}`.toLowerCase(),
    pr.number,
  ]);
  const initial = store.get(caseId).case;
  const runtime = registry.getByWorkspaceId(workspaceId);
  check(
    runtime &&
      !request.session.useWorktree &&
      request.executionModelServiceId === undefined &&
      z.uuidv4().safeParse(caseId).success,
  );
  const { workspaceCwd, sessionRuntimeBaseDir } = runtime;
  const guard = () => {
    options.assertCurrent();
    const current = store.get(caseId).case;
    check(
      current.workspaceId === workspaceId &&
        current.correlationKey === correlation &&
        current.state !== 'cancelled' &&
        current.state !== 'completed',
    );
    runtime.generationGuard?.assertOpen();
    check(
      runtime.trusted &&
        !isInternalWorkspaceRuntime(runtime) &&
        !runtime.routeFileSystemFactory.sshWorkspace &&
        runtime.workspaceCwd === workspaceCwd &&
        runtime.sessionRuntimeBaseDir === sessionRuntimeBaseDir &&
        runtime.workspaceId === workspaceId &&
        registry.getByWorkspaceId(workspaceId) === runtime &&
        request.workspaceIds.includes(workspaceId),
    );
  };
  guard();
  assertRestrictedThreadPaths(
    workspaceCwd,
    sessionRuntimeBaseDir,
    stateDir,
    options.bundle,
  );
  check(runtime.bridge.reservePrivateSession);
  let key = 'restore' in action ? z.uuidv4().parse(action.restore) : '';
  let worker: RestrictedThreadConnection | undefined;
  const admission = createInboxRestrictedAdmission({
    registry,
    stateDir,
    createThread: async (op) => {
      check(op.runtime === runtime);
      worker = await connectRestrictedThread(
        options,
        runtime,
        op.sessionId,
        op.sourceId,
        false,
        () => {
          guard();
          op.assertCurrent();
        },
      );
      return { sessionId: op.sessionId, attached: false };
    },
  });
  const turns = createInboxRestrictedTurns(registry, stateDir);
  const select = (id: string) =>
    resolveInboxSession(
      { registry },
      { ...request, binding: { sessionId: id, createdByAgent: true } },
      { action: 'select' },
    );
  try {
    let sessionId: string;
    const boundSource = () => {
      const receipt = store
        .journal(caseId)
        .intents.find(
          (i) =>
            i.key === key &&
            i.action === 'create_session' &&
            !i.worktree &&
            i.target === sessionId,
        )?.receipt;
      check(
        receipt?.sessionId === sessionId &&
          store.get(caseId).case.sessionId === sessionId &&
          receipt.id === admission.boundSource(runtime, key, caseId, sessionId),
      );
      return receipt.id;
    };
    if ('create' in action) {
      check(
        !binding &&
          !initial.sessionId &&
          initial.decision?.action === 'create_session' &&
          initial.decision.id === decisionId &&
          action.create.trim(),
      );
      const outcome = await resolveInboxSession(
        {
          registry,
          creationStore: {
            async reserve(intent) {
              guard();
              const claim = store.reserve(
                caseId,
                initial.revision,
                decisionId,
                intent.sessionId,
                false,
              );
              check(claim.fresh);
              key = claim.key;
              return 'fresh';
            },
            async bind(intent, id) {
              guard();
              check(
                admission.boundSource(
                  runtime,
                  key,
                  caseId,
                  intent.sessionId,
                ) === id,
              );
              store.acknowledge(caseId, key, {
                id,
                sessionId: intent.sessionId,
              });
              return true;
            },
          },
          admitRestricted: async (op) => {
            check(op.action === 'create_session' && op.runtime === runtime);
            const proof = await admission.admit({
              ...op,
              key,
              head: action.create,
              prNumber: pr.number,
            });
            return { sessionId: proof.sessionId, receiptId: proof.id };
          },
        },
        request,
        { action: 'create_session' },
      );
      check(outcome.kind === 'created');
      sessionId = outcome.sessionId;
    } else {
      check(binding?.createdByAgent);
      sessionId = z.uuidv4().parse(binding.sessionId);
      const sourceId = boundSource();
      check((await select(sessionId)).kind === 'resume_candidate');
      const service = createWorkspaceRuntimeSessionService(runtime);
      const ledger = await readPromptLedgerRecordsAsync(
        service.getPromptLedgerPath(sessionId),
        { maxBytes: 1024 * 1024, strict: true },
      );
      const completedTurns = new Map<string, string>();
      const terminalPrompts = new Set<string>();
      const notDeliveredPrompts = new Map<string, 'error' | 'cancelled'>();
      for (const entry of ledger) {
        if (!isPromptLedgerTerminalRecord(entry)) continue;
        check(!terminalPrompts.has(entry.promptId));
        terminalPrompts.add(entry.promptId);
        if (isUndeliveredInboxPrompt(entry)) {
          notDeliveredPrompts.set(entry.promptId, entry.terminal);
          continue;
        }
        if (
          entry.terminal === 'interrupted' &&
          entry.code === 'daemon_lost' &&
          entry.turnId === undefined
        ) {
          continue;
        }
        check(entry.terminal === 'completed');
        const { promptId, turnId } = entry;
        check(
          typeof promptId === 'string' &&
            promptId.length > 0 &&
            typeof turnId === 'string' &&
            turnId.length > 0,
        );
        check(!completedTurns.has(turnId));
        completedTurns.set(turnId, promptId);
      }
      turns.assertLedgerTurnIds(sessionId, completedTurns, notDeliveredPrompts);
      for (const intent of store.journal(caseId).intents) {
        const receipt = intent.receipt;
        if (receipt?.sessionId !== sessionId || !receipt.turnId) continue;
        const proof = turns.completedTurn(workspaceId, intent.key);
        check(
          proof &&
            proof.workspaceId === workspaceId &&
            proof.key === intent.key &&
            intent.target === sessionId &&
            proof.caseId === caseId &&
            proof.decisionId === intent.decisionId &&
            proof.action === intent.action &&
            proof.receiptId === receipt.id &&
            proof.sessionId === sessionId &&
            proof.turnId === receipt.turnId &&
            proof.terminal === 'completed' &&
            completedTurns.get(proof.turnId) === proof.promptId,
        );
      }
      worker = await connectRestrictedThread(
        options,
        runtime,
        sessionId,
        sourceId,
        true,
        guard,
      );
    }
    const channel = worker;
    check(channel);
    const verify = async () => {
      guard();
      check(
        (await select(sessionId)).kind === 'reuse' &&
          (await matchesInboxIsolation(runtime, sessionId)),
      );
      const sourceId = boundSource();
      check(runtime.bridge.getSessionSummary(sessionId).sourceId === sourceId);
      guard();
    };
    await verify();
    const runTurn = async (
      input: Pick<
        Parameters<typeof turns.run>[0],
        'key' | 'decisionId' | 'action' | 'ceiling'
      >,
      text: string,
      assertCurrent: () => void,
    ) => {
      await verify();
      return channel.run((client) =>
        turns.run(
          { ...input, caseId, sessionId, workspaceId },
          text,
          runtime,
          client,
          () => {
            guard();
            assertCurrent();
          },
        ),
      );
    };
    return {
      sessionId,
      close: channel.close,
      run: runTurn,
      runReadOnly(
        input: Pick<
          Parameters<typeof turns.run>[0],
          'key' | 'decisionId' | 'action'
        >,
        text: string,
        assertCurrent: () => void,
      ) {
        const supplied = (input as { ceiling?: unknown }).ceiling;
        check(supplied === undefined || supplied === 'read-only-workspace');
        return runTurn(
          { ...input, ceiling: 'read-only-workspace' },
          text,
          assertCurrent,
        );
      },
    };
  } catch (error) {
    await worker?.close();
    if ('create' in action && key) {
      if (isRestrictedNotDeliveredError(error)) {
        store.notDeliveredInternal(caseId, key);
      } else if (
        store.get(caseId).case.state === 'dispatching' &&
        store.journal(caseId).intents.some((i) => i.key === key && !i.receipt)
      ) {
        store.uncertain(caseId, key);
      }
    }
    throw error;
  }
}
