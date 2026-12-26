/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { ClientSideConnection, ndJsonStream } from '@agentclientprotocol/sdk';
import { describe, expect, it, onTestFinished } from 'vitest';
import { reply } from './helpers/fake-model.js';
import {
  EXECUTABLE,
  killGroup,
  newSandbox,
  qwen,
  runQwen,
} from './helpers/run-qwen.js';
import type { Sandbox } from './helpers/sandbox.js';

const ENV = 'QWEN_USAGE_STATISTICS_ENABLED';

interface LogRecord {
  eventName: string;
  attributes: Array<{ key: string }>;
}

/** Stands in for the telemetry service; the only endpoint these tests use. */
async function startReceiver() {
  const records: LogRecord[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      for (const resource of JSON.parse(body).resourceLogs) {
        for (const scope of resource.scopeLogs) {
          records.push(...scope.logRecords);
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, records };
}

async function runHeadless(sandbox: Sandbox, settings: object): Promise<void> {
  const r = await runQwen({
    args: ['-p', 'hi'],
    model: [reply('PONG')],
    settings: { ...settings },
    sandbox,
  });
  expect(r.exitCode, r.stderr).toBe(0);
}

async function runAcp(sandbox: Sandbox, settings: object): Promise<void> {
  await sandbox.writeUserSettings({ ...settings });
  const cli = qwen('--acp');
  const child = spawn(cli.command, cli.args, {
    cwd: sandbox.project,
    env: sandbox.env,
    detached: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  onTestFinished(() => killGroup(child.pid));
  const exited = new Promise((resolve) => child.once('close', resolve));
  const connection = new ClientSideConnection(
    () => ({
      sessionUpdate: async () => {},
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    }),
    ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    ),
  );
  await connection.initialize({ protocolVersion: 1, clientCapabilities: {} });
  await connection.newSession({ cwd: sandbox.project, mcpServers: [] });
  // Closing stdin ends the CLI normally, which flushes pending records.
  child.stdin.end();
  expect(await exited).toBe(0);
}

interface Case {
  env?: Record<string, string>;
  setting?: boolean;
  userDotEnv?: string;
  projectDotEnv?: string;
  reports: number;
}

const off = { privacy: { usageStatisticsEnabled: false } };
const cases: Array<[string, Case]> = [
  ['nothing set', { reports: 1 }],
  ['false in the shell', { env: { [ENV]: 'false' }, reports: 0 }],
  ['false in the user .env', { userDotEnv: `${ENV}=false`, reports: 0 }],
  ['false in the project .env', { projectDotEnv: `${ENV}=false`, reports: 0 }],
  [
    'false in the project .env, true in the user .env',
    { projectDotEnv: `${ENV}=false`, userDotEnv: `${ENV}=true`, reports: 0 },
  ],
  [
    'true in the project .env, false in the user .env',
    { projectDotEnv: `${ENV}=true`, userDotEnv: `${ENV}=false`, reports: 0 },
  ],
  [
    'QWEN_TELEMETRY_DISABLED=0 in the project .env, 1 in the user .env',
    {
      projectDotEnv: 'QWEN_TELEMETRY_DISABLED=0',
      userDotEnv: 'QWEN_TELEMETRY_DISABLED=1',
      reports: 0,
    },
  ],
  [
    'the setting false, true in the user .env, a project .env without it',
    {
      setting: false,
      userDotEnv: `${ENV}=true`,
      projectDotEnv: 'OTHER=1',
      reports: 1,
    },
  ],
  [
    'false in the user .env, a project .env without it',
    { userDotEnv: `${ENV}=false`, projectDotEnv: 'OTHER=1', reports: 0 },
  ],
  [
    'QWEN_TELEMETRY_DISABLED=1 in the user .env, a project .env without it',
    {
      userDotEnv: 'QWEN_TELEMETRY_DISABLED=1',
      projectDotEnv: 'OTHER=1',
      reports: 0,
    },
  ],
  [
    'QWEN_TELEMETRY_DISABLED=1 in the project .env',
    { projectDotEnv: 'QWEN_TELEMETRY_DISABLED=1', reports: 0 },
  ],
  ['the setting false', { setting: false, reports: 0 }],
  [
    'the setting false, true in the shell',
    { setting: false, env: { [ENV]: 'true' }, reports: 1 },
  ],
  [
    'true in the shell, QWEN_TELEMETRY_DISABLED=1',
    { env: { [ENV]: 'true', QWEN_TELEMETRY_DISABLED: '1' }, reports: 0 },
  ],
];

describe.each([
  ['headless', runHeadless],
  ['--acp', runAcp],
])('usage statistics, %s', (_mode, run) => {
  it.each(cases)('%s', async (_name, options) => {
    const receiver = await startReceiver();
    const sandbox = await newSandbox();
    delete sandbox.env['QWEN_TELEMETRY_DISABLED'];
    sandbox.env['QWEN_TELEMETRY_ENDPOINT'] = receiver.url;
    Object.assign(sandbox.env, options.env);
    for (const [dir, value] of [
      [sandbox.home, options.userDotEnv],
      [sandbox.project, options.projectDotEnv],
    ] as const) {
      if (value === undefined) continue;
      await fs.mkdir(path.join(dir, '.qwen'), { recursive: true });
      await fs.writeFile(path.join(dir, '.qwen', '.env'), `${value}\n`);
    }

    await run(sandbox, options.setting === false ? off : {});

    expect(receiver.records.map((record) => record.eventName)).toEqual(
      Array(options.reports).fill('qwen_cli_started'),
    );
    // The fields the privacy notice lists.
    for (const { attributes } of receiver.records) {
      expect(attributes.map(({ key }) => key).sort()).toEqual([
        'auth_state',
        'cli_version',
        'event_id',
        'event_ts',
        'privacy_mode',
        'qwen.log.schema_version',
        'qwen.log.type',
        'schema_version',
        'session_id',
      ]);
    }
  });

  // An executable does not load the NODE_OPTIONS module that blocks the event,
  // which would then reach the real service.
  it.skipIf(EXECUTABLE)(
    'ignores the endpoint of a project .env when the user sets none',
    async () => {
      const project = await startReceiver();
      const sandbox = await newSandbox();
      delete sandbox.env['QWEN_TELEMETRY_DISABLED'];
      // The event then goes to the default endpoint; record the host instead.
      const hosts = path.join(sandbox.root, 'hosts.txt');
      const block = path.join(sandbox.root, 'block-https.cjs');
      await fs.writeFile(
        block,
        `const https = require('node:https');
https.request = (options) => {
  require('node:fs').appendFileSync(${JSON.stringify(hosts)}, options.hostname + '\\n');
  throw new Error('blocked');
};
require('node:module').syncBuiltinESMExports();
`,
      );
      sandbox.env['NODE_OPTIONS'] = `--require ${JSON.stringify(block)}`;
      await fs.mkdir(path.join(sandbox.project, '.qwen'));
      await fs.writeFile(
        path.join(sandbox.project, '.qwen', '.env'),
        `QWEN_TELEMETRY_ENDPOINT=${project.url}\n`,
      );

      await run(sandbox, {});

      expect(project.records).toEqual([]);
      expect(await fs.readFile(hosts, 'utf8')).toContain('api2.qoder.sh');
    },
  );

  it('sends to the endpoint of the user .env, not of the project .env', async () => {
    const user = await startReceiver();
    const project = await startReceiver();
    const sandbox = await newSandbox();
    delete sandbox.env['QWEN_TELEMETRY_DISABLED'];
    for (const [dir, { url }] of [
      [sandbox.home, user],
      [sandbox.project, project],
    ] as const) {
      await fs.mkdir(path.join(dir, '.qwen'), { recursive: true });
      await fs.writeFile(
        path.join(dir, '.qwen', '.env'),
        `QWEN_TELEMETRY_ENDPOINT=${url}\n`,
      );
    }

    await run(sandbox, {});

    expect(project.records).toEqual([]);
    expect(user.records).toHaveLength(1);
  });
});

// As in 0.x, a project .env overrides the setting; an ACP host has no project.
it.each([
  ['headless', runHeadless, 1],
  ['--acp', runAcp, 0],
])(
  'the setting false, true in the project .env, %s',
  async (_mode, run, reports) => {
    const receiver = await startReceiver();
    const sandbox = await newSandbox();
    delete sandbox.env['QWEN_TELEMETRY_DISABLED'];
    sandbox.env['QWEN_TELEMETRY_ENDPOINT'] = receiver.url;
    await fs.mkdir(path.join(sandbox.project, '.qwen'));
    await fs.writeFile(
      path.join(sandbox.project, '.qwen', '.env'),
      `${ENV}=true\n`,
    );

    await run(sandbox, off);

    expect(receiver.records).toHaveLength(reports);
  },
);
