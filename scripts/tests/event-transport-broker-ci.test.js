/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The MQ2d EventTransport broker gates span four files that must agree: the
// SDK Java workflow job, scripts/rocketmq-lite-broker.sh that provisions the
// broker, the event-transport-broker-gates Maven profile, and the gate class
// with the server's property defaults. A name or budget that drifts in one of
// them fails the gate only on CI, after a broker boot, or not at all.

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const workflow = parse(readFileSync('.github/workflows/sdk-java.yml', 'utf8'));
const job = workflow.jobs['event-transport-broker'];
const step = (name) => {
  const found = job.steps.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`Missing workflow step: ${name}`);
  return found;
};
const script = readFileSync('scripts/rocketmq-lite-broker.sh', 'utf8');
const pom = readFileSync(
  'packages/managed-agent-server/verification/pom.xml',
  'utf8',
);
const profile = pom
  .split('<id>event-transport-broker-gates</id>')[1]
  .split('</profile>')[0];
const server = 'packages/managed-agent-server';
const properties = readFileSync(
  `${server}/server/src/main/java/com/alibaba/qwen/code/managedagent/config/ManagedAgentProperties.java`,
  'utf8',
);
const gate = readFileSync(
  `${server}/verification/src/test/java/com/alibaba/qwen/code/managedagent/EventTransportBrokerGate.java`,
  'utf8',
);

const scriptDefault = (name) =>
  new RegExp(`^${name}="\\$\\{${name}:-([^}]*)\\}"$`, 'm').exec(script)?.[1];
const propertyDefault = (field) =>
  new RegExp(`private String ${field} =\\s*"([^"]+)";`).exec(properties)?.[1];
const gateConstant = (name) =>
  new RegExp(`static final String ${name} = "([^"]+)";`).exec(gate)?.[1];

// The chooser parks every port behind a holder process and, on Linux, draws
// its candidates outside the kernel's ephemeral range (#20029). The preload
// replaces the child's network with a scripted table. `candidates` is what a
// kernel pick (port 0) hands out in order. `portRange` is what the kernel's
// range file reads and `randoms` scripts the preferred-range draw that
// follows; `null` hides the file, which is how a platform without it reaches
// the kernel-pick fallback.
const writeChooserPreload = (
  dir,
  { candidates = [], portRange = null, randoms = [] },
) => {
  const preload = join(dir, 'chooser-preload.mjs');
  const observed = join(dir, 'observed');
  writeFileSync(
    preload,
    `import net from 'node:net';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const createServer = net.createServer;
const candidates = ${JSON.stringify(candidates)};
const allocated = [];
const held = new Set();
const holders = new Map();
const attempts = [];
const rangePath = '/proc/sys/net/ipv4/ip_local_port_range';
const portRange = ${JSON.stringify(portRange)};
const randoms = ${JSON.stringify(randoms)};
if (portRange === null) {
  const existsSync = fs.existsSync;
  fs.existsSync = (target) =>
    target === rangePath ? false : existsSync(target);
} else {
  Object.defineProperty(process, 'platform', { value: 'linux' });
  const existsSync = fs.existsSync;
  fs.existsSync = (target) => (target === rangePath ? true : existsSync(target));
  const readFileSync = fs.readFileSync;
  fs.readFileSync = (target, ...rest) => {
    if (target !== rangePath) return readFileSync(target, ...rest);
    Math.random = () => {
      if (randoms.length === 0) throw new Error('Random sequence exhausted');
      return randoms.shift();
    };
    return portRange;
  };
}
let nextPid = 1_000_000;
childProcess.spawn = (executable, args) => {
  const port = Number(args[2]);
  const pid = ++nextPid;
  attempts.push(port);
  if (port >= 1 && port <= 65535 && !held.has(port)) {
    held.add(port);
    holders.set(pid, port);
    writeFileSync(args[3], String(pid) + '\\n');
  }
  return { pid, unref() {} };
};
process.kill = (pid) => {
  if (!holders.has(pid)) throw new Error('Unknown fixture holder');
  held.delete(holders.get(pid));
  holders.delete(pid);
  return true;
};
syncBuiltinESMExports();
net.createServer = (...args) => {
  const server = createServer(...args);
  const listen = server.listen;
  let selected;
  server.listen = function (port, host, callback) {
    if (port < 0 || port > 65535) return listen.call(this, port, host, callback);
    selected = port === 0 ? candidates.shift() : port;
    if (selected === undefined) throw new Error('Candidate sequence exhausted');
    if (port === 0) allocated.push(selected);
    if (held.has(selected)) {
      queueMicrotask(() => server.emit('error', new Error('Port in use')));
    } else {
      held.add(selected);
      queueMicrotask(callback);
    }
    return server;
  };
  server.address = () => ({ port: selected });
  server.close = () => {
    held.delete(selected);
    return server;
  };
  return server;
};
process.on('exit', () => writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ allocated, attempts, held: [...held] })));
`,
  );
  return { preload, observed };
};

// A host without /proc (macOS, Windows), modelled on every platform: the
// kernel's port-range file reads as absent unless the preload says otherwise.
// It loads first, so the preload's range stub has to answer for the file on a
// Linux runner too.
const NO_PROC_SHIM = `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const existsSync = fs.existsSync;
const rangePath = '/proc/sys/net/ipv4/ip_local_port_range';
fs.existsSync = (target) => (target === rangePath ? false : existsSync(target));
syncBuiltinESMExports();
`;

// Runs the real chooser under the scripted preload and hands its parsed output
// to `body`. The preload, the chooser's holder directory and whatever a child
// that dies early leaves behind all sit in one scratch directory, so a single
// removal cleans up every outcome.
const withChooser = (options, body) => {
  const dir = mkdtempSync(join(tmpdir(), 'rmq-chooser-'));
  try {
    const { preload, observed } = writeChooserPreload(dir, options);
    const shim = join(dir, 'no-proc.mjs');
    writeFileSync(shim, NO_PROC_SHIM);
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        pathToFileURL(shim).href,
        '--import',
        pathToFileURL(preload).href,
        '.github/scripts/choose-rocketmq-ports.mjs',
      ],
      {
        encoding: 'utf8',
        timeout: 10_000,
        env: { ...process.env, TMPDIR: dir, TEMP: dir, TMP: dir },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const chosen = Object.fromEntries(
      result.stdout
        .trim()
        .split('\n')
        .map((line) => line.split('=')),
    );
    // The chooser creates its holder directory at load. Pointing the child's
    // temp directory here is what lets the removal below reach it.
    expect(chosen.RMQ_HOLDER_DIR?.startsWith(dir)).toBe(true);
    body({
      chosen,
      reservation: JSON.parse(readFileSync(observed, 'utf8')),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe('EventTransport broker gates CI', () => {
  it('runs the gate profile and checks that the gate class ran', () => {
    const run = step('Verify the EventTransport broker gates').run;
    expect(run).toContain('-Pevent-transport-broker-gates');
    for (const property of ['endpoints', 'topic', 'normal-topic']) {
      expect(run).toContain(`-Dqwen.gate.rocketmq.${property}=`);
    }
    expect(run).toContain(
      'node scripts/check-failsafe-reports.js event-transport packages/managed-agent-server',
    );
  });

  it('runs only the gate class, never the unit suite, and fails on no tests', () => {
    expect(profile).toContain(
      '<include>**/EventTransportBrokerGate.java</include>',
    );
    expect(profile.match(/<include>/g)).toHaveLength(1);
    expect(profile).toContain('<failIfNoTests>true</failIfNoTests>');
    expect(profile).toMatch(
      /<artifactId>maven-surefire-plugin<\/artifactId>\s*<configuration>\s*<skipTests>true<\/skipTests>/,
    );
  });

  it('lets the gate step outlive its failsafe fork, and the job its steps', () => {
    const fork = Number(
      /<forkedProcessTimeoutInSeconds>(\d+)</.exec(profile)[1],
    );
    const verify = step('Verify the EventTransport broker gates');
    expect(verify['timeout-minutes'] * 60).toBeGreaterThan(fork);
    const capped = job.steps
      .map((candidate) => candidate['timeout-minutes'] ?? 0)
      .reduce((sum, minutes) => sum + minutes, 0);
    expect(job['timeout-minutes']).toBeGreaterThan(capped);
  });

  it('always stops the broker it started and keeps its evidence', () => {
    for (const name of [
      'Upload broker gate reports',
      'Stop the RocketMQ cluster',
    ]) {
      expect(step(name).if).toContain('always()');
      expect(step(name).if).toContain("steps.broker.outcome != 'skipped'");
    }
    expect(step('Stop the RocketMQ cluster').run).toBe(
      'scripts/rocketmq-lite-broker.sh stop',
    );
    expect(step('Stop the RocketMQ cluster').env.RMQ_WORK_DIR).toBe(
      step('Start the RocketMQ LiteTopic cluster').env.RMQ_WORK_DIR,
    );
  });

  it('routes like the non-Hosted MySQL lane, with JDK 21 for the broker', () => {
    // The evaluated routing matrix lives in ci-runner-routing.test.mjs.
    expect(job['runs-on']).toBe(workflow.jobs['mysql-integration']['runs-on']);
    const java = step('Set up Java').with['java-version'];
    expect(java).toBe('21');
    expect(step('Start the RocketMQ LiteTopic cluster').run).toBe(
      'RMQ_JAVA_HOME="$JAVA_HOME" scripts/rocketmq-lite-broker.sh start',
    );
  });

  it('boots the cluster on free ports chosen for this job', () => {
    // A pool host runs many jobs at once: the script's fixed defaults would
    // collide between them, so every port it binds comes from the job env.
    const names = [
      'RMQ_NAMESRV_PORT',
      'RMQ_BROKER_PORT',
      'RMQ_PROXY_GRPC_PORT',
      'RMQ_PROXY_REMOTING_PORT',
    ];
    for (const name of names) expect(scriptDefault(name)).toBeDefined();
    const choose = step('Choose RocketMQ ports');
    const order = job.steps.map((candidate) => candidate.name);
    expect(order.indexOf('Choose RocketMQ ports')).toBeLessThan(
      order.indexOf('Start the RocketMQ LiteTopic cluster'),
    );
    const dir = mkdtempSync(join(tmpdir(), 'rmq-ports-'));
    let holderDir;
    try {
      const envFile = join(dir, 'github_env');
      writeFileSync(envFile, '');
      const result = spawnSync('bash', ['-eo', 'pipefail', '-c', choose.run], {
        encoding: 'utf8',
        env: { ...process.env, GITHUB_ENV: envFile },
      });
      expect(result.status, result.stderr).toBe(0);
      const chosen = Object.fromEntries(
        readFileSync(envFile, 'utf8')
          .trim()
          .split('\n')
          .map((line) => line.split('=')),
      );
      expect(Object.keys(chosen).sort()).toEqual(
        [...names, 'RMQ_HOLDER_DIR'].sort(),
      );
      const ports = names.map((name) => Number(chosen[name]));
      expect(new Set(ports).size).toBe(names.length);
      // The broker also binds listenPort - 2 (fast channel) and + 1 (HA).
      const broker = Number(chosen.RMQ_BROKER_PORT);
      expect(ports).not.toContain(broker - 2);
      expect(ports).not.toContain(broker + 1);
      // Every chosen port (and the broker companions) stays parked behind a
      // live holder process until the broker script takes it over, so a
      // sibling job cannot steal the port in between.
      holderDir = chosen.RMQ_HOLDER_DIR;
      const held = readdirSync(holderDir).sort();
      expect(held).toHaveLength(6);
      for (const file of held) {
        const pid = Number(readFileSync(join(holderDir, file), 'utf8'));
        try {
          process.kill(pid, 0);
        } catch {
          throw new Error(
            `holder ${pid} for port ${file} is not alive (dir ${holderDir})`,
          );
        }
      }
    } finally {
      if (holderDir && existsSync(holderDir)) {
        for (const file of readdirSync(holderDir)) {
          try {
            process.kill(Number(readFileSync(join(holderDir, file), 'utf8')));
          } catch {
            // Holder already gone.
          }
        }
        rmSync(holderDir, { recursive: true, force: true });
      }
      rmSync(dir, { recursive: true, force: true });
    }
    const verify = step('Verify the EventTransport broker gates').run;
    expect(verify).toContain(
      '-Dqwen.gate.rocketmq.endpoints=127.0.0.1:${RMQ_PROXY_GRPC_PORT}',
    );
    const text = JSON.stringify(job);
    for (const name of names) {
      expect(text).not.toContain(scriptDefault(name));
    }
  });

  it('reselects a broker port when its HA companion exceeds the TCP range', () => {
    // Only the kernel-pick fallback can reach the top of the range: the
    // Linux preferred range stops short of it for the HA companion.
    withChooser(
      { candidates: [41000, 42000, 43000, 65535, 44000] },
      ({ chosen, reservation }) => {
        expect(reservation.allocated).toEqual([
          41000, 42000, 43000, 65535, 44000,
        ]);
        expect(reservation.attempts).not.toContain(65536);
        expect(reservation.held.sort((a, b) => a - b)).toEqual([
          41000, 42000, 43000, 43998, 44000, 44001,
        ]);
        expect(Object.keys(chosen).sort()).toEqual(
          [
            'RMQ_HOLDER_DIR',
            'RMQ_NAMESRV_PORT',
            'RMQ_BROKER_PORT',
            'RMQ_PROXY_GRPC_PORT',
            'RMQ_PROXY_REMOTING_PORT',
          ].sort(),
        );
        const ports = [
          'RMQ_NAMESRV_PORT',
          'RMQ_BROKER_PORT',
          'RMQ_PROXY_GRPC_PORT',
          'RMQ_PROXY_REMOTING_PORT',
        ].map((name) => Number(chosen[name]));
        expect(new Set(ports).size).toBe(4);
        for (const port of ports) {
          expect(Number.isInteger(port)).toBe(true);
          expect(port).toBeGreaterThanOrEqual(1);
          expect(port).toBeLessThanOrEqual(65535);
        }
        const broker = Number(chosen.RMQ_BROKER_PORT);
        expect(broker).toBe(44000);
        expect(broker - 2).toBeGreaterThanOrEqual(1);
        expect(broker + 1).toBeLessThanOrEqual(65535);
        expect(ports).not.toContain(broker - 2);
        expect(ports).not.toContain(broker + 1);
      },
    );
  });

  it('draws Linux ports from outside the kernel ephemeral range', () => {
    // 32768..60999 is the usual Linux range, written tab-separated with a
    // final newline as the kernel writes it. Below it the chooser prefers
    // 1026..32766, which leaves both broker companions outside the range.
    const min = 1026;
    const draw = (port) => (port - min + 0.5) / (32766 - min + 1);
    withChooser(
      {
        portRange: '32768\t60999\n',
        // The first broker candidate's fast channel repeats the namesrv
        // port, so the chooser releases it and draws again.
        randoms: [20000, 30000, 31000, 20002, 25000].map(draw),
      },
      ({ chosen, reservation }) => {
        // Every holder spawn sits inside the preferred range, so no port can
        // be claimed by an outbound connection between the holder's exit and
        // the JVM's bind.
        expect(
          reservation.attempts.every((port) => port >= min && port <= 32766),
        ).toBe(true);
        expect(reservation.attempts).toEqual([
          20000, 30000, 31000, 20002, 25000, 24998, 25001,
        ]);
        expect(reservation.held.sort((a, b) => a - b)).toEqual([
          20000, 24998, 25000, 25001, 30000, 31000,
        ]);
        expect(chosen).toMatchObject({
          RMQ_NAMESRV_PORT: '20000',
          RMQ_PROXY_GRPC_PORT: '30000',
          RMQ_PROXY_REMOTING_PORT: '31000',
          RMQ_BROKER_PORT: '25000',
        });
      },
    );
  });

  it('keeps the preferred range above a low ephemeral ceiling', () => {
    // A kernel range of 20000..40000 leaves more room above it than below,
    // so the chooser prefers 40003..65534. The broker's companions (port - 2
    // and + 1) have to stay above the ephemeral ceiling as well.
    const min = 40003;
    const draw = (port) => (port - min + 0.5) / (65534 - min + 1);
    withChooser(
      {
        portRange: '20000\t40000\n',
        randoms: [45109, 50216, 55322, 40003].map(draw),
      },
      ({ chosen, reservation }) => {
        expect(
          reservation.attempts.every((port) => port > 40000 && port <= 65534),
        ).toBe(true);
        expect(reservation.attempts).toEqual([
          45109, 50216, 55322, 40003, 40001, 40004,
        ]);
        expect(chosen.RMQ_BROKER_PORT).toBe('40003');
      },
    );
  });

  it('falls back to kernel picks when the preferred range is too small', () => {
    // A kernel range of 1032..65535 leaves five ports below it (1026..1030),
    // too few for four roles and the broker's two companions. Only the
    // chooser's size guard turns that into the kernel-pick fallback.
    const candidates = [41000, 42000, 43000, 44000];
    withChooser(
      { portRange: '1032\t65535\n', candidates },
      ({ reservation }) => {
        expect(reservation.allocated).toEqual(candidates);
      },
    );
  });

  it('draws from the smallest preferred range that fits', () => {
    // One port more below the kernel range (1033..65535 leaves 1026..1031)
    // is exactly enough for the four roles and both companions, so the
    // chooser draws inside it rather than falling back.
    const min = 1026;
    const draw = (port) => (port - min + 0.5) / (1031 - min + 1);
    withChooser(
      {
        portRange: '1033\t65535\n',
        randoms: [1026, 1027, 1028, 1031].map(draw),
      },
      ({ chosen, reservation }) => {
        expect(reservation.attempts).toEqual([
          1026, 1027, 1028, 1031, 1029, 1032,
        ]);
        expect(chosen).toMatchObject({
          RMQ_NAMESRV_PORT: '1026',
          RMQ_PROXY_GRPC_PORT: '1027',
          RMQ_PROXY_REMOTING_PORT: '1028',
          RMQ_BROKER_PORT: '1031',
        });
      },
    );
  });

  it('still runs the gate on its only live triggers', () => {
    // Keep both daily coverage and the release caller after leaving PR CI.
    expect(Object.keys(workflow.on).sort()).toEqual([
      'schedule',
      'workflow_call',
      'workflow_dispatch',
    ]);
    expect(workflow.on.schedule).toContainEqual({ cron: expect.any(String) });
  });

  it('provisions every group the server and the gate subscribe in', () => {
    const groups = scriptDefault('RMQ_GROUPS').split(' ');
    for (const field of [
      'capabilityProbeGroup',
      'wakeBootstrapGroup',
      'ownerGroup',
    ]) {
      expect(groups).toContain(propertyDefault(field));
    }
    const start = step('Start the RocketMQ LiteTopic cluster').env;
    expect(start.RMQ_EXTRA_GROUPS).toBe(gateConstant('ORACLE_GROUP'));
    expect(start.RMQ_NORMAL_GROUPS).toBe(gateConstant('NORMAL_PROBE_GROUP'));
    const run = step('Verify the EventTransport broker gates').run;
    expect(run).toContain(
      `-Dqwen.gate.rocketmq.topic=${scriptDefault('RMQ_TOPIC')}`,
    );
    expect(run).toContain(
      `-Dqwen.gate.rocketmq.normal-topic=${start.RMQ_NORMAL_TOPIC}`,
    );
    expect(run).toContain(
      '-Dqwen.gate.rocketmq.endpoints=127.0.0.1:${RMQ_PROXY_GRPC_PORT}',
    );
  });

  // The proxy refuses a lite topic name outside this pattern (code 40020);
  // Session ids are UUIDs and pass it, and so must the fixed names.
  it('keeps the fixed lite topic names within the proxy rule', () => {
    for (const name of [
      propertyDefault('wakeBootstrapLiteTopic'),
      /CAPABILITY_PROBE_LITE = "([^"]+)"/.exec(
        readFileSync(
          `${server}/server/src/main/java/com/alibaba/qwen/code/managedagent/config/EventTransportConfiguration.java`,
          'utf8',
        ),
      )[1],
    ]) {
      expect(name).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    }
  });
});
