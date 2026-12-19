/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The MQ3 multi-node gates span the SDK Java workflow job, the
// event-transport-multi-node-gates Maven profile, the broker script and the
// gate class. A name, a path or a budget that drifts in one of them fails the
// gate only on CI, after a broker boot and four process starts, or not at all.

import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const workflow = parse(readFileSync('.github/workflows/sdk-java.yml', 'utf8'));
const job = workflow.jobs['event-transport-multi-node'];
const step = (name) => {
  const found = job.steps.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`Missing workflow step: ${name}`);
  return found;
};
const verify = () => step('Verify the EventTransport multi-node gates');
const pom = readFileSync(
  'packages/managed-agent-server/verification/pom.xml',
  'utf8',
);
const profile = pom
  .split('<id>event-transport-multi-node-gates</id>')[1]
  .split('</profile>')[0];
const server = 'packages/managed-agent-server';
const gcGateInclude = 'src/test/event-transport-multi-node-includes.txt';
const properties = readFileSync(
  `${server}/server/src/main/java/com/alibaba/qwen/code/managedagent/config/ManagedAgentProperties.java`,
  'utf8',
);
const gate = readFileSync(
  `${server}/verification/src/test/java/com/alibaba/qwen/code/managedagent/EventTransportMultiNodeGate.java`,
  'utf8',
);
const script = readFileSync('scripts/rocketmq-lite-broker.sh', 'utf8');

const gateConstant = (name) =>
  new RegExp(`static final String ${name} = "([^"]+)";`).exec(gate)?.[1];
const scriptDefault = (name) =>
  new RegExp(`^${name}="\\$\\{${name}:-([^}]*)\\}"$`, 'm').exec(script)?.[1];

describe('EventTransport multi-node gates CI', () => {
  it('runs the gate profile with every coordinate the gate requires', () => {
    const run = verify().run;
    expect(run).toContain('-Pevent-transport-multi-node-gates');
    const required = /for \(String name : List\.of\(([^)]*)\)\)/
      .exec(gate)[1]
      .match(/"[^"]+"/g)
      .map((quoted) => quoted.slice(1, -1));
    expect(required.length).toBeGreaterThan(0);
    for (const property of required) {
      expect(run).toContain(`-D${property}=`);
    }
    for (const property of [
      'qwen.gate.rocketmq.work-dir',
      'qwen.gate.faketime.library',
      'node.executable',
      'mysql.password',
    ]) {
      expect(run).toContain(`-D${property}=`);
    }
    expect(run).toContain(
      'node scripts/check-failsafe-reports.js event-transport-multi-node packages/managed-agent-server',
    );
  });

  it('runs the multi-node gate and the GC MQ method, and fails on no tests', () => {
    expect(profile).toContain(
      `<includesFile>\${project.basedir}/${gcGateInclude}</includesFile>`,
    );
    expect(
      readFileSync(`${server}/verification/${gcGateInclude}`, 'utf8')
        .trim()
        .split('\n'),
    ).toEqual([
      'com.alibaba.qwen.code.managedagent.EventTransportMultiNodeGate',
      'com.alibaba.qwen.code.managedagent.persistence.SessionResourceCollectionMySqlIT#rocketMqWakeupsAndPolling',
    ]);
    expect(profile).not.toContain('<includes>');
    expect(profile).toContain('<gc.mq.required>true</gc.mq.required>');
    expect(profile).toContain('<failIfNoTests>true</failIfNoTests>');
    expect(profile).toContain('<reuseForks>false</reuseForks>');
    expect(profile).toMatch(
      /<artifactId>maven-surefire-plugin<\/artifactId>\s*<configuration>\s*<skipTests>true<\/skipTests>/,
    );
  });

  it('lets the gate step outlive its failsafe fork, and the job its steps', () => {
    const fork = Number(
      /<forkedProcessTimeoutInSeconds>(\d+)</.exec(profile)[1],
    );
    expect(verify()['timeout-minutes'] * 60).toBeGreaterThan(fork);
    const capped = job.steps
      .map((candidate) => candidate['timeout-minutes'] ?? 0)
      .reduce((sum, minutes) => sum + minutes, 0);
    expect(job['timeout-minutes']).toBeGreaterThan(capped);
  });

  // Awaitility ignores the interrupt a row's @Timeout sends, so the gate's
  // waits fail fast on it; the rows' ceilings must then fit the fork, or a
  // stalled class ends as a fork timeout with no per-row result (#13503).
  it("keeps the rows' timeouts within the failsafe fork", () => {
    const fork = Number(
      /<forkedProcessTimeoutInSeconds>(\d+)</.exec(profile)[1],
    );
    const rows = [...gate.matchAll(/@Timeout\((\d+)\)/g)].map((match) =>
      Number(match[1]),
    );
    expect(rows.length).toBe((gate.match(/@Test\b/g) ?? []).length);
    expect(rows.reduce((sum, seconds) => sum + seconds, 0)).toBeLessThan(fork);
    expect(gate).toContain('failFast(');
  });

  it('always stops the broker it started and keeps its evidence', () => {
    for (const name of [
      'Upload multi-node gate reports',
      'Stop the RocketMQ cluster',
    ]) {
      expect(step(name).if).toContain('always()');
      expect(step(name).if).toContain("steps.broker.outcome != 'skipped'");
    }
    expect(step('Stop the RocketMQ cluster').run).toBe(
      'scripts/rocketmq-lite-broker.sh stop',
    );
    const workDir = step('Start the RocketMQ LiteTopic cluster').env
      .RMQ_WORK_DIR;
    expect(step('Stop the RocketMQ cluster').env.RMQ_WORK_DIR).toBe(workDir);
    // The gate freezes the proxy whose pid file lives in that directory.
    expect(workDir).toBe('${{ runner.temp }}/rocketmq');
    expect(verify().run).toContain(
      '-Dqwen.gate.rocketmq.work-dir="${RUNNER_TEMP}/rocketmq"',
    );
    expect(step('Upload multi-node gate reports').with.path).toContain(
      'packages/managed-agent-server/verification/target/mq3-multi-node/',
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

  it('boots the cluster on per-job ports, as the broker lane does', () => {
    // The broker lane's test runs the chooser; the bodies stay one recipe.
    const broker = workflow.jobs['event-transport-broker'].steps.find(
      (candidate) => candidate.name === 'Choose RocketMQ ports',
    );
    expect(step('Choose RocketMQ ports').run).toBe(broker.run);
    const order = job.steps.map((candidate) => candidate.name);
    expect(order.indexOf('Choose RocketMQ ports')).toBeLessThan(
      order.indexOf('Start the RocketMQ LiteTopic cluster'),
    );
  });

  it('keeps setup-node and Corepack shims off the pool', () => {
    // nodejs.org may be unreachable from the pool. `corepack pnpm` needs no
    // `corepack enable` (the non-Hosted MySQL lane installs that way on both legs),
    // which would write global shims beside a shared host's Node.
    expect(step('Set up Node.js (hosted)').if).toBe(
      "${{ runner.environment == 'github-hosted' }}",
    );
    expect(step('Use pre-installed Node.js (self-hosted)').uses).toBe(
      './.github/actions/self-hosted-node',
    );
    expect(JSON.stringify(job)).not.toContain('corepack enable');
  });

  it('provisions the oracle group and points the gate at the bootstrap lane', () => {
    expect(
      step('Start the RocketMQ LiteTopic cluster').env.RMQ_EXTRA_GROUPS,
    ).toBe(gateConstant('ORACLE_GROUP'));
    expect(gateConstant('BOOTSTRAP_LITE_TOPIC')).toBe(
      /private String wakeBootstrapLiteTopic =\s*"([^"]+)";/.exec(
        properties,
      )[1],
    );
    const run = verify().run;
    expect(run).toContain(
      `-Dqwen.gate.rocketmq.topic=${scriptDefault('RMQ_TOPIC')}`,
    );
    expect(run).toContain(
      '-Dqwen.gate.rocketmq.endpoints=127.0.0.1:${RMQ_PROXY_GRPC_PORT}',
    );
    expect(run).not.toContain(scriptDefault('RMQ_PROXY_GRPC_PORT'));
  });

  it('uses a separate delay topic and ordinary group for Session resource GC', () => {
    expect(job.env.RMQ_DELAY_TOPIC).toBe('qwen-session-resource-gc');
    expect(job.env.RMQ_DELAY_TOPIC).not.toBe(scriptDefault('RMQ_TOPIC'));
    expect(job.env.RMQ_DELAY_GROUP).toBe('qwen-session-resource-gc-workers');
    expect(step('Start the RocketMQ LiteTopic cluster').run).toBe(
      'RMQ_JAVA_HOME="$JAVA_HOME" scripts/rocketmq-lite-broker.sh start',
    );
    expect(script).toContain(
      'updateTopic -c "${CLUSTER}" -t "${RMQ_DELAY_TOPIC}" -a +message.type=DELAY',
    );
    expect(script).toContain(
      'updateSubGroup -c "${CLUSTER}" -g "${RMQ_DELAY_GROUP}" -o false',
    );
    expect(verify().run).toContain(
      '-Dgc.mq.endpoints="127.0.0.1:${RMQ_PROXY_GRPC_PORT}"',
    );
    expect(verify().run).toContain('-Dgc.mq.topic="${RMQ_DELAY_TOPIC}"');
    expect(verify().run).toContain('-Dgc.mq.group="${RMQ_DELAY_GROUP}"');
  });

  it('installs the libfaketime the clock-skew row preloads', () => {
    // The pool mixes x64 and aarch64 hosts, so the multiarch directory is
    // resolved at run time rather than pinned to one of them.
    expect(verify().run).toContain(
      '-Dqwen.gate.faketime.library="${FAKETIME_LIB}"',
    );
    const install = step('Install libfaketime').run;
    expect(install).toContain('-name libfaketimeMT.so.1');
    expect(install).toContain('echo "FAKETIME_LIB=${lib}"');
  });

  it('points the gate at the database its MySQL container creates', () => {
    const start = step('Start MySQL without native AIO').run;
    const database = /--env MYSQL_DATABASE='([^']+)'/.exec(start)[1];
    const password = /--env MYSQL_ROOT_PASSWORD='([^']+)'/.exec(start)[1];
    expect(verify().run).toContain(
      `-Dmysql.url="jdbc:mysql://127.0.0.1:\${MYSQL_PORT}/${database}?`,
    );
    expect(verify().run).toContain(`-Dmysql.password=${password}`);
    expect(start).toContain(
      'echo "MYSQL_PORT=${MYSQL_PORT}" >> "${GITHUB_ENV}"',
    );
  });

  it('runs a job-owned MySQL a shared pool host can hold', () => {
    // #14416: a service container cannot take a command, and its native AIO
    // contexts can exhaust the pool host's fs.aio-nr before any step runs.
    expect(job.services).toBeUndefined();
    const start = step('Start MySQL without native AIO').run;
    expect(start).toContain("--publish '127.0.0.1::3306'");
    expect(start).toContain('--mount type=tmpfs,destination=/var/lib/mysql');
    expect(start).toMatch(
      /mysql:8\.4\.6 --innodb-use-native-aio=0 --transaction-isolation=READ-COMMITTED\n/,
    );
    // qwen-code-* is the host reaper's name filter for anything leaked.
    expect(job.env.MYSQL_CONTAINER).toBe(
      'qwen-code-mq3-mysql-${{ github.run_id }}-${{ github.run_attempt }}',
    );
    const order = job.steps.map((candidate) => candidate.name);
    expect(order.at(-1)).toBe('Remove the MySQL container');
    expect(step('Remove the MySQL container').if).toBe('${{ always() }}');
    expect(step('Remove the MySQL container').run).toContain(
      'docker rm --force "${MYSQL_CONTAINER}"',
    );
  });
});
