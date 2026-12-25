/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import {
  ALL_HOSTED_SHARDS,
  managedAgentCoverage,
  managedAgentFullScope,
} from './managed-agent-gate-scope.mjs';

const SCRIPT = '.github/scripts/managed-agent-gate-scope.mjs';

test('default CLI output stays strictly backward-compatible for coverage', () => {
  const run = (input) =>
    spawnSync(process.execPath, [SCRIPT], {
      input,
      encoding: 'utf8',
    }).stdout;
  assert.equal(run('docs/a.md\0packages/sdk-java/x\0'), 'java\n');
  assert.equal(
    run('packages/sdk-java/x\0packages/serve/src/server.ts\0'),
    'both\n',
  );
  assert.equal(run('docs/a.md\0'), 'none\n');
  assert.equal(run(''), 'none\n');
  assert.equal(
    managedAgentCoverage([
      '.github/scripts/managed-agent-gate-unit-shards.mjs',
    ]),
    'both',
  );
});

test('CLI-only SDK, client, example, and starter changes skip EventTransport, Hosted shards, and failover', () => {
  for (const file of [
    'packages/sdk-java/qwencode/src/main/java/com/alibaba/qwen/code/cli/QwenCodeCli.java',
    'packages/sdk-java/qwencode/src/test/java/com/alibaba/qwen/code/daemon/DaemonSessionClientTest.java',
    'packages/sdk-java/client/src/main/java/com/alibaba/qwen/client/Client.java',
    'packages/sdk-java/managed-kubernetes-archive/README.yaml',
    'packages/managed-agent-server/example/src/main/java/App.java',
    'packages/managed-agent-server/qwen-managed-agent-spring-boot-starter/src/main/java/Auto.java',
  ]) {
    assert.deepEqual(
      managedAgentFullScope([file, 'README.md', '']),
      {
        eventTransport: 'skip',
        hostedShards: [],
        hostedFailover: 'skip',
      },
      file,
    );
  }
});

test('isolated runtime and control-plane sub-modules select exact minimal safe lanes', () => {
  assert.deepEqual(
    managedAgentFullScope([
      'packages/managed-agent-server/runtime-ssh/src/main/java/Ssh.java',
    ]),
    {
      eventTransport: 'skip',
      hostedShards: ['runtime-relay'],
      hostedFailover: 'full',
    },
  );
  assert.deepEqual(
    managedAgentFullScope([
      'packages/managed-agent-server/runtime-external/src/main/java/Ext.java',
    ]),
    {
      eventTransport: 'skip',
      hostedShards: ['runtime-relay', 'workflow-extensions'],
      hostedFailover: 'full',
    },
  );
  assert.deepEqual(
    managedAgentFullScope([
      'packages/managed-agent-server/runtime-broker/src/main/java/Broker.java',
    ]),
    {
      eventTransport: 'skip',
      hostedShards: ALL_HOSTED_SHARDS,
      hostedFailover: 'full',
    },
  );
  assert.deepEqual(
    managedAgentFullScope([
      'packages/managed-agent-server/control-plane/src/main/java/com/alibaba/qwen/code/managedagent/channel/Channel.java',
      'packages/web-shell/client/App.tsx',
    ]),
    {
      eventTransport: 'skip',
      hostedShards: ['workflow-extensions', 'public-workspace'],
      hostedFailover: 'full',
    },
  );
  assert.deepEqual(
    managedAgentFullScope([
      'packages/managed-agent-server/control-plane/src/main/java/com/alibaba/qwen/code/managedagent/automation/Auto.java',
    ]),
    {
      eventTransport: 'skip',
      hostedShards: ['workspace', 'runtime-relay', 'workflow-extensions'],
      hostedFailover: 'full',
    },
  );
  assert.deepEqual(
    managedAgentFullScope([
      'packages/managed-agent-server/control-plane/src/main/java/com/alibaba/qwen/code/managedagent/workspace/Ws.java',
    ]),
    {
      eventTransport: 'skip',
      hostedShards: ALL_HOSTED_SHARDS,
      hostedFailover: 'full',
    },
  );
});

test('test-only Hosted*IT, EventTransport*Gate, and runtimebroker*Test edits scope tightly', () => {
  assert.deepEqual(
    managedAgentFullScope([
      'packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/HostedHookFaultGatesIT.java',
    ]),
    {
      eventTransport: 'skip',
      hostedShards: ['workflow-extensions'],
      hostedFailover: 'skip',
    },
  );
  assert.deepEqual(
    managedAgentFullScope([
      'packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/HostedPublicWorkspaceIT.java',
      'packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/HostedAcpIT.java',
    ]),
    {
      eventTransport: 'skip',
      hostedShards: ['workspace', 'public-workspace'],
      hostedFailover: 'skip',
    },
  );
  assert.deepEqual(
    managedAgentFullScope([
      'packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/EventTransportBrokerGate.java',
    ]),
    {
      eventTransport: 'full',
      hostedShards: [],
      hostedFailover: 'skip',
    },
  );
  assert.deepEqual(
    managedAgentFullScope([
      'packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/runtimebroker/ManagedRuntimeCapacityTest.java',
    ]),
    {
      eventTransport: 'skip',
      hostedShards: ['runtime-relay'],
      hostedFailover: 'skip',
    },
  );
});

test('shared core, POMs, migrations, EventTransport prod, workflows, and unknown paths fail closed to full', () => {
  const full = {
    eventTransport: 'full',
    hostedShards: ALL_HOSTED_SHARDS,
    hostedFailover: 'full',
  };
  for (const file of [
    'packages/managed-agent-server/pom.xml',
    'packages/managed-agent-server/runtime-broker/pom.xml',
    'packages/sdk-java/qwencode/pom.xml',
    'packages/sdk-java/client/pom.xml',
    'packages/sdk-java/managed-kubernetes-archive/runtime-kubernetes/pom.xml',
    'packages/managed-agent-server/example/pom.xml',
    'packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V99__next.sql',
    'packages/managed-agent-server/persistence/src/main/java/com/alibaba/qwen/code/managedagent/persistence/Store.java',
    'packages/managed-agent-server/contracts/src/main/java/com/alibaba/qwen/code/managedagent/contracts/event/EventTransport.java',
    'packages/managed-agent-server/control-plane/src/main/java/com/alibaba/qwen/code/managedagent/event/EventTransportConsumer.java',
    'packages/managed-agent-server/control-plane/src/main/java/com/alibaba/qwen/code/managedagent/session/SessionService.java',
    'packages/managed-agent-server/adapters/src/main/java/com/alibaba/qwen/code/managedagent/adapters/event/LiteTopicEventTransport.java',
    'packages/managed-agent-server/adapters/src/main/java/com/alibaba/qwen/code/managedagent/harness/QwenHostedHarnessConnector.java',
    'packages/managed-agent-server/server/src/main/resources/application.yml',
    'packages/managed-agent-server/server/src/main/java/com/alibaba/qwen/code/managedagent/config/ManagedAgentProperties.java',
    'packages/sdk-java/qwencode/src/main/java/com/alibaba/qwen/code/daemon/DaemonSessionClient.java',
    'packages/serve/src/server.ts',
    'packages/sdk-typescript/src/daemon/DaemonClient.ts',
    'packages/core/src/managed-runtime/runtime.ts',
    '.github/workflows/sdk-java.yml',
    '.github/workflows/managed-agent-gate.yml',
    '.github/scripts/managed-agent-gate-scope.mjs',
    'scripts/hosted-failsafe-shards.json',
    'packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/HostedBrandNewUnlistedIT.java',
    'packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/persistence/SessionResourceCollectionMySqlIT.java',
  ]) {
    assert.deepEqual(managedAgentFullScope([file]), full, file);
    // Mixing any fail-closed file with an isolated file still fails closed.
    assert.deepEqual(
      managedAgentFullScope([
        'packages/sdk-java/qwencode/src/main/java/com/alibaba/qwen/code/cli/A.java',
        file,
      ]),
      full,
      `mixed with ${file}`,
    );
  }
  // Empty, markdown-only, ignored-only, or missing roster fail closed.
  assert.deepEqual(managedAgentFullScope([]), full);
  assert.deepEqual(managedAgentFullScope(['README.md']), full);
  assert.deepEqual(
    managedAgentFullScope(['packages/web-shell/client/App.tsx']),
    full,
  );
  assert.deepEqual(
    managedAgentFullScope(
      [
        'packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/HostedHookFaultGatesIT.java',
      ],
      { rosterPath: '/nonexistent/hosted-failsafe-shards.json' },
    ),
    full,
  );
});

test('--full-scope CLI prints GitHub output lines', () => {
  const res = spawnSync(process.execPath, [SCRIPT, '--full-scope'], {
    input:
      'packages/managed-agent-server/runtime-ssh/src/main/java/Ssh.java\0README.md\0',
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(
    res.stdout,
    'event_transport=skip\nhosted_shards=["runtime-relay"]\nhosted_failover=full\n',
  );
});
