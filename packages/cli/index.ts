#!/usr/bin/env node

/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// --- Global Entry Point ---

// Java's private stdio worker bypasses the normal CLI module graph.
const startup =
  process.argv.length === 3 && process.argv[2] === 'managed-runtime-bootstrap'
    ? Promise.all([
        import('./src/serve-host.js'),
        import('./src/serve/managed-runtime-bootstrap.js'),
      ]).then(([{ installCliServeHost }, { runManagedRuntimeBootstrap }]) => {
        installCliServeHost();
        return runManagedRuntimeBootstrap();
      })
    : process.argv.length === 4 &&
        process.argv[2] === 'managed-runtime-bootstrap-worker'
      ? Promise.all([
          import('./src/serve-host.js'),
          import('./src/serve/managed-runtime-ssh-worker.js'),
        ]).then(
          ([{ installCliServeHost }, { runManagedRuntimeBootstrapWorker }]) => {
            installCliServeHost();
            return runManagedRuntimeBootstrapWorker(process.argv[3]!);
          },
        )
      : process.argv.length === 3 &&
          process.argv[2] === '--workspace-recovery-worker'
        ? import('./src/serve/workspace-recovery-worker.js').then(
            ({ runWorkspaceRecoveryWorker }) => runWorkspaceRecoveryWorker(),
          )
        : process.argv.length === 3 &&
            process.argv[2] === '--skydive-picture-worker'
          ? import('./src/skydive/picture-worker.js').then(
              ({ runSkydivePictureWorker }) => runSkydivePictureWorker(),
            )
          : process.argv.length === 3 &&
              process.argv[2] === '--skydive-realtime-worker'
            ? import('./src/skydive/realtime-worker.js').then(
                ({ runSkydiveRealtimeWorker }) => runSkydiveRealtimeWorker(),
              )
            : import('./src/cli.js').then(({ runCliEntryPoint }) =>
                runCliEntryPoint(),
              );

void startup.catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : 'CLI startup failed.'}\n`,
    () => process.exit(1),
  );
});
