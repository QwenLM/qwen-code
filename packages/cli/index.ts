#!/usr/bin/env node

/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// --- Global Entry Point ---

// The private worker roles bypass the normal CLI module graph.
const startup = import('@qwen-code/serve/worker-roles.js').then(
  async ({ resolveWorkerRole }) => {
    const role = resolveWorkerRole(process.argv.slice(2));
    if (role?.skipsStartup) {
      const { installCliServeHost } = await import('./src/serve-host.js');
      installCliServeHost();
      await role.run();
      return;
    }
    const { runCliEntryPoint } = await import('./src/cli.js');
    await runCliEntryPoint();
  },
);

void startup.catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : 'CLI startup failed.'}\n`,
    () => process.exit(1),
  );
});
