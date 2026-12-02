/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Regenerates the session fixtures under sessions/ by running Qwen Code
// 0.29.2 against the e2e fake model:
//
//   cd packages/qwen && npx tsx e2e/fixtures/generate.ts

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  reply,
  startFakeModel,
  toolCall,
  type Step,
} from '../helpers/fake-model.js';
import {
  createSandbox,
  LEGACY_SESSIONS,
  legacyChatsDir,
  type LegacyScenario,
  type Sandbox,
} from '../helpers/sandbox.js';

const VERSION = '0.29.2';
const OUT = fileURLToPath(new URL('sessions/', import.meta.url));

interface Run {
  args: string[];
  model: Step[];
}

const RUNS: Record<LegacyScenario, Run[]> = {
  text: [{ args: ['-p', 'FIRST-PROMPT'], model: [reply('FIRST-REPLY')] }],
  'tool-call': [
    {
      args: ['-p', 'FIRST-PROMPT', '--approval-mode', 'yolo'],
      model: [
        toolCall('run_shell_command', {
          command: 'echo TOOL-OUTPUT',
          description: 'echo',
        }),
        reply('FIRST-REPLY'),
      ],
    },
  ],
  'multi-turn': [
    { args: ['-p', 'FIRST-PROMPT'], model: [reply('FIRST-REPLY')] },
    { args: ['-p', 'SECOND-PROMPT'], model: [reply('SECOND-REPLY')] },
  ],
  compressed: [
    // A large reported prompt, or 0.29.2 finds the summary not worth it.
    { args: ['-p', 'FIRST-PROMPT'], model: [reply('FIRST-REPLY', 50_000)] },
    {
      args: ['-p', '/compress'],
      model: [reply('<state_snapshot>COMPRESSED-SUMMARY</state_snapshot>')],
    },
  ],
};

async function main(): Promise<void> {
  const prefix = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-0.29-'));
  try {
    const cli = installCli(prefix);
    await fs.rm(OUT, { recursive: true, force: true });
    await fs.mkdir(OUT, { recursive: true });
    for (const scenario of Object.keys(RUNS) as LegacyScenario[]) {
      const sandbox = await createSandbox();
      try {
        await record(cli, sandbox, scenario);
      } finally {
        await sandbox.cleanup();
      }
    }
  } finally {
    await fs.rm(prefix, { recursive: true, force: true });
  }
}

function installCli(prefix: string): string {
  execFileSync(
    'npm',
    [
      'install',
      '--prefix',
      prefix,
      '--no-audit',
      '--no-fund',
      '--registry=https://registry.npmjs.org',
      `@qwen-code/qwen-code@${VERSION}`,
    ],
    { stdio: 'inherit' },
  );
  return path.join(prefix, 'node_modules/@qwen-code/qwen-code/cli-entry.js');
}

async function record(
  cli: string,
  sandbox: Sandbox,
  scenario: LegacyScenario,
): Promise<void> {
  const sessionId = LEGACY_SESSIONS[scenario];
  for (const [index, run] of RUNS[scenario].entries()) {
    const fake = await startFakeModel(run.model);
    try {
      // Background memory extraction would also call the fake model.
      await sandbox.writeUserSettings({
        memory: { enableManagedAutoMemory: false },
      });
      const resume =
        index === 0 ? ['--session-id', sessionId] : ['--resume', sessionId];
      const result = await runCli(
        [cli, '--auth-type', 'openai', ...resume, ...run.args],
        sandbox,
        {
          OPENAI_API_KEY: 'sk-e2e',
          OPENAI_BASE_URL: fake.baseUrl,
          OPENAI_MODEL: 'fake-model',
        },
      );
      if (result.status !== 0 || fake.unexpected > 0) {
        throw new Error(
          `${scenario} run ${index + 1}: exit ${result.status}, ` +
            `${fake.unexpected} unexpected requests\n${result.stdout}\n${result.stderr}`,
        );
      }
    } finally {
      await fake.close();
    }
  }

  const transcript = await fs.readFile(
    path.join(legacyChatsDir(sandbox), `${sessionId}.jsonl`),
    'utf8',
  );
  await fs.writeFile(
    path.join(OUT, `${scenario}.jsonl`),
    transcript
      .replaceAll(sandbox.project, '{{PROJECT}}')
      .replaceAll(sandbox.home, '{{HOME}}')
      .replaceAll(sandbox.root, '{{ROOT}}'),
  );
}

// Asynchronous: the fake model answers from this process's event loop.
function runCli(
  args: string[],
  sandbox: Sandbox,
  env: Record<string, string>,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: sandbox.project,
      env: { ...sandbox.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

await main();
