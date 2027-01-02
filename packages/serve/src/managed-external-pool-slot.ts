/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import type { RequestListener } from 'node:http';
import path from 'node:path';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { atomicWriteJSON } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import type { WorkerOutboxBudget } from './managed-background-delivery.js';
import { parseManagedContextBoot } from './managed-context-envelope.js';
import {
  ManagedContextMount,
  managedExtensionOwnerDirectory,
  prepareManagedContextDependencies,
  registerManagedContextRoutes,
} from './managed-context-worker.js';
import {
  resolveManagedExtensionConfigurationDirectory,
  resolveManagedExtensionInstallationsDirectory,
} from './managed-extension-cache.js';
import {
  ManagedExternalPublication,
  type ManagedExternalDrained,
} from './managed-external-publication.js';
import {
  activateManagedExternalStorage,
  type ManagedExternalContextBoot,
} from './managed-external-storage.js';
import { ownedManagedRuntimeRouteGate } from './managed-runtime-attestation-contract.js';
import { createManagedRuntimeHttpApp } from './managed-runtime-http.js';
import { EXTERNAL_PUBLICATION_ROUTES } from './managed-runtime-route-definitions.js';
import { ManagedRuntimeTerminals } from './managed-runtime-terminal.js';
import type { ManagedToolExecutor } from './managed-runtime-tool-executor.js';
import { resolveManagedRuntimeWorkerRoutePlan } from './managed-runtime-worker-routes.js';
import { ManagedShellPublisherRegistry } from './managed-shell-publisher.js';
import { registerManagedTerminalRoutes } from './managed-terminal-routes.js';
import { registerManagedUserShellRoutes } from './managed-user-shell-routes.js';

const DRAINED_FILE = 'drained.json';

export interface ManagedExternalPoolSlotRuntime {
  readonly handler: RequestListener;
  readonly terminals?: ManagedRuntimeTerminals;
  readonly publication: ManagedExternalPublication;
  readonly close: () => Promise<void>;
}

/** The answer of a proven drain, which no later process may forget. */
export async function readManagedExternalDrained(
  directory: string,
): Promise<ManagedExternalDrained | undefined> {
  let text: string;
  try {
    text = await readFile(path.join(directory, DRAINED_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const drained = JSON.parse(text);
  if (drained?.state !== 'drained' || !Array.isArray(drained.receipts)) {
    throw new Error('The saved drain is invalid.');
  }
  assertManagedSessionDurableRef(drained.proof, 'drain proof');
  return drained;
}

/** A binding that an earlier process drained: it only repeats the proof. */
export function drainedManagedExternalPoolSlot(
  directory: string,
  boot: ManagedExternalContextBoot,
  drained: ManagedExternalDrained,
): ManagedExternalPoolSlotRuntime {
  const app = createManagedRuntimeHttpApp();
  app.disable('x-powered-by');
  const publication = new ManagedExternalPublication(directory, boot, {
    drained,
  });
  publication.register(app);
  return {
    handler: ownedManagedRuntimeRouteGate(app, EXTERNAL_PUBLICATION_ROUTES),
    publication,
    close: async () => {},
  };
}

/**
 * The cache outlives the bindings of a shared worker. On the first start of a
 * binding, what the Workspace has installed belongs to an earlier one, which
 * the Broker has seen stopped. Its Sessions install their packages again.
 */
async function forgetEarlierInstallations(
  boot: ManagedExternalContextBoot,
): Promise<void> {
  const cacheDirectory = boot.managedExtensions?.cacheDirectory;
  if (!cacheDirectory) return;
  const started = await stat(
    managedExtensionOwnerDirectory(cacheDirectory, boot),
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (started) return;
  await rm(
    resolveManagedExtensionInstallationsDirectory(
      resolveManagedExtensionConfigurationDirectory(cacheDirectory, boot),
    ),
    { recursive: true, force: true },
  );
}

/** Everything that one external binding owns inside a shared worker process. */
export async function buildManagedExternalPoolSlot(
  boot: ManagedExternalContextBoot,
  options: {
    readonly env: Readonly<NodeJS.ProcessEnv>;
    readonly backgroundWork: boolean;
    readonly outboxBudget: WorkerOutboxBudget;
    readonly passthroughEnv?: readonly string[];
  },
): Promise<ManagedExternalPoolSlotRuntime> {
  const { storage: _storage, ...rest } = boot;
  const context = parseManagedContextBoot(rest);
  const { directory, verify } = await activateManagedExternalStorage(boot);
  const mount = new ManagedContextMount(boot.mountRoot, verify);
  if ((await mount.resolve('')) === undefined)
    throw new Error('External slot mount is unavailable.');
  await forgetEarlierInstallations(boot);
  const preloaded = await prepareManagedContextDependencies(context, {
    capturePublisher: false,
    remotePublishers: true,
    transport: 'external',
  });
  const spool = await mkdtemp(path.join(directory, 'publication-'));
  let executor: ManagedToolExecutor | undefined;
  let terminals: ManagedRuntimeTerminals | undefined;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      terminals?.dispose();
      await executor?.close();
      await publication.close();
      await rm(spool, { recursive: true, force: true });
    })().catch((error: unknown) => {
      closing = undefined;
      throw error;
    });
    return closing;
  };
  const publication = new ManagedExternalPublication(spool, boot, {
    save: async (drained) => {
      await atomicWriteJSON(path.join(directory, DRAINED_FILE), drained, {
        mode: 0o600,
      });
      // The process goes on for other bindings, so what this one still holds,
      // such as its MCP servers, has to end now. An unregister retries this.
      void close().catch(() => {});
    },
  });
  try {
    const app = createManagedRuntimeHttpApp();
    app.disable('x-powered-by');
    executor = registerManagedContextRoutes(
      app,
      context,
      undefined,
      new ManagedShellPublisherRegistry(
        {
          enabled: options.backgroundWork,
          workspaceId: context.workspaceId,
        },
        options.outboxBudget,
      ),
      mount,
      undefined,
      'external',
      publication,
      false,
      preloaded,
      { passthroughEnv: options.passthroughEnv, executionEnvironment: 'local' },
    );
    publication.register(app, executor);
    terminals = new ManagedRuntimeTerminals(
      context,
      { mountRoot: context.mountRoot, executor },
      options.env,
    );
    publication.attachTerminals(terminals);
    registerManagedTerminalRoutes(app, context, terminals);
    registerManagedUserShellRoutes(app, context, terminals);
    const { routes } = resolveManagedRuntimeWorkerRoutePlan({
      bootVersion: 2,
      capabilityDigest: context.capabilityDigest,
      managedExtensions: true,
      csi: false,
      capturePublisher: false,
      remotePublishers: true,
      publication: true,
    });
    return {
      handler: ownedManagedRuntimeRouteGate(app, routes),
      terminals,
      publication,
      close,
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
