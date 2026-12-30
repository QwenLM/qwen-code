/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  resolveSessionExecutionPolicy,
  wrapCommandWithExecutionPolicy,
} from '@qwen-code/qwen-code-core/services/shell-execution-policy.js';
import { getShellConfiguration } from '@qwen-code/qwen-code-core/utils/shell-utils.js';

/** Commands supervised directly by the worker do not use ShellExecutionService. */
export function managedShellLaunch(
  command: string,
  cwd: string,
  childEnv: NodeJS.ProcessEnv,
  sessionRoot: string | undefined,
) {
  // Only the worker process supplies policy. The per-call environment is data
  // for the child and cwd can name a different directory in the workspace.
  const policy = resolveSessionExecutionPolicy(undefined, sessionRoot);
  if (policy && !policy.sessionRoot) {
    throw new Error('Managed Runtime Session has no execution policy root.');
  }
  const shell = getShellConfiguration();
  const { executable, args, env } = wrapCommandWithExecutionPolicy(
    {
      executable: shell.executable,
      args: [...shell.argsPrefix, command],
      cwd,
      env: childEnv,
    },
    policy,
  );
  return { executable, args, cwd, env };
}
