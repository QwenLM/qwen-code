/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { parse } from 'yaml';
import {
  chart,
  env,
  execute,
  find,
  helm,
  inputs,
  render,
} from './chart-test-helpers.mjs';

const applicationYmlPath = fileURLToPath(
  new URL(
    '../../packages/managed-agent-server/server/src/main/resources/application.yml',
    import.meta.url,
  ),
);

const startMockKubeApi = async (t, extraRoutes = () => ({})) => {
  const peer = createServer((request, response) => {
    const routes = {
      '/version': { major: '1', minor: '32', gitVersion: 'v1.32.0' },
      '/api': { kind: 'APIVersions', versions: ['v1'] },
      '/apis': {
        kind: 'APIGroupList',
        groups: [
          {
            name: 'apps',
            versions: [{ groupVersion: 'apps/v1', version: 'v1' }],
            preferredVersion: { groupVersion: 'apps/v1', version: 'v1' },
          },
        ],
      },
      '/api/v1': {
        kind: 'APIResourceList',
        groupVersion: 'v1',
        resources: [
          {
            name: 'configmaps',
            kind: 'ConfigMap',
            namespaced: true,
            verbs: ['get', 'list'],
          },
          {
            name: 'namespaces',
            kind: 'Namespace',
            namespaced: false,
            verbs: ['get', 'list'],
          },
          {
            name: 'services',
            kind: 'Service',
            namespaced: true,
            verbs: ['get', 'list'],
          },
          {
            name: 'secrets',
            kind: 'Secret',
            namespaced: true,
            verbs: ['get', 'list'],
          },
          {
            name: 'persistentvolumeclaims',
            kind: 'PersistentVolumeClaim',
            namespaced: true,
            verbs: ['get', 'list'],
          },
        ],
      },
      '/apis/apps/v1': {
        kind: 'APIResourceList',
        groupVersion: 'apps/v1',
        resources: [
          {
            name: 'deployments',
            kind: 'Deployment',
            namespaced: true,
            verbs: ['get', 'list'],
          },
          {
            name: 'statefulsets',
            kind: 'StatefulSet',
            namespaced: true,
            verbs: ['get', 'list'],
          },
        ],
      },
      '/api/v1/namespaces/test-space': {
        apiVersion: 'v1',
        kind: 'Namespace',
        metadata: { name: 'test-space' },
      },
      '/api/v1/namespaces/test-space/secrets': {
        apiVersion: 'v1',
        kind: 'SecretList',
        items: [],
      },
      '/api/v1/namespaces/test-space/configmaps': {
        apiVersion: 'v1',
        kind: 'ConfigMapList',
        items: [],
      },
      ...extraRoutes(),
    };
    const value = routes[request.url?.split('?')[0]];
    response.writeHead(value ? 200 : 404, {
      'Content-Type': 'application/json',
    });
    response.end(
      JSON.stringify(
        value ?? {
          kind: 'Status',
          status: 'Failure',
          reason: 'NotFound',
          code: 404,
        },
      ),
    );
  });
  await new Promise((ready) => peer.listen(0, '127.0.0.1', ready));
  const temporary = await mkdtemp(join(tmpdir(), 'qwen-helm-rmq-api-'));
  t.after(async () => {
    peer.closeAllConnections();
    await new Promise((done) => peer.close(done));
    await rm(temporary, { recursive: true, force: true });
  });
  const kubeconfig = join(temporary, 'config');
  await writeFile(
    kubeconfig,
    JSON.stringify({
      apiVersion: 'v1',
      kind: 'Config',
      'current-context': 'fixture',
      clusters: [
        {
          name: 'fixture',
          cluster: { server: `http://127.0.0.1:${peer.address().port}` },
        },
      ],
      contexts: [
        { name: 'fixture', context: { cluster: 'fixture', user: 'fixture' } },
      ],
      users: [{ name: 'fixture', user: {} }],
    }),
    { mode: 0o600 },
  );
  return kubeconfig;
};

const renderNotes = async (t, args = [], baseInputs = inputs) => {
  // Helm 3.x still contacts the configured API server during `helm install --dry-run=client`,
  // so route through an in-process mock API server to stay offline across Helm 3.18+ and 4.x.
  const kubeconfig = await startMockKubeApi(t);
  const { stdout } = await execute(helm, [
    'install',
    'fixture',
    chart,
    '--dry-run=client',
    '--disable-openapi-validation',
    '--kubeconfig',
    kubeconfig,
    ...baseInputs,
    ...args,
  ]);
  const marker = '\nNOTES:\n';
  const index = stdout.indexOf(marker);
  assert(
    index >= 0,
    'Expected NOTES section in helm install --dry-run=client output',
  );
  return stdout.slice(index + marker.length);
};

test('default render omits EventTransport env vars on server, harness, and web', async () => {
  const objects = await render([
    '--set',
    'web.enabled=true',
    '--set',
    'web.tenantId=tenant-a',
    '--set',
    'web.actorId=actor-a',
  ]);
  const serverDeployment = find(objects, 'Deployment', 'fixture');
  const harnessDeployment = find(objects, 'Deployment', 'fixture-harness');
  const containers = [
    ...serverDeployment.spec.template.spec.containers,
    ...harnessDeployment.spec.template.spec.containers,
  ];
  for (const container of containers) {
    const keys = Object.keys(env(container)).filter((key) =>
      key.startsWith('QWEN_MANAGED_AGENT_EVENT_TRANSPORT_'),
    );
    assert.deepEqual(keys, [], container.name);
  }
});

test('multi-replica render with optional EventTransport injects server-only env vars and keeps readiness isolated', async (t) => {
  const args = [
    '--set',
    'server.replicas=2',
    '--set',
    'harness.replicas=3',
    '--set',
    'web.enabled=true',
    '--set',
    'web.tenantId=tenant-a',
    '--set',
    'web.actorId=actor-a',
    '--set',
    'eventTransport.enabled=true',
    '--set',
    'eventTransport.endpoints=rmq-proxy.rmq.svc.cluster.local:8081',
    '--set',
    'eventTransport.topic=qwen-events-prod',
    '--set',
    'eventTransport.namespace=rmq-inst-1',
    '--set',
    'eventTransport.sslEnabled=false',
    '--set',
    'eventTransport.capabilityProbeGroup=probe-prod',
    '--set',
    'eventTransport.wakeBootstrapLiteTopic=wake-prod',
    '--set',
    'eventTransport.wakeBootstrapShards=32',
    '--set',
    'eventTransport.wakeBootstrapGroup=wake-group-prod',
    '--set',
    'eventTransport.ownerGroup=owner-group-prod',
    '--set',
    'eventTransport.ownerReconcileInterval=2s',
    '--set',
    'eventTransport.producerRetryBufferCapacity=2048',
    '--set',
    'eventTransport.existingSecret=rmq-acl-secret',
  ];
  const objects = await render(args);
  const serverDeployment = find(objects, 'Deployment', 'fixture');
  const harnessDeployment = find(objects, 'Deployment', 'fixture-harness');
  assert.equal(serverDeployment.spec.replicas, 2);
  assert.equal(harnessDeployment.spec.replicas, 3);

  const server = serverDeployment.spec.template.spec.containers.find(
    (container) => container.name === 'server',
  );
  const web = serverDeployment.spec.template.spec.containers.find(
    (container) => container.name === 'web',
  );
  const [harness] = harnessDeployment.spec.template.spec.containers;
  const serverEnv = env(server);

  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_EVENT_TRANSPORT_ENABLED.value,
    'true',
  );
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_EVENT_TRANSPORT_ENDPOINTS.value,
    'rmq-proxy.rmq.svc.cluster.local:8081',
  );
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_EVENT_TRANSPORT_TOPIC.value,
    'qwen-events-prod',
  );
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_EVENT_TRANSPORT_NAMESPACE.value,
    'rmq-inst-1',
  );
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_EVENT_TRANSPORT_SSL_ENABLED.value,
    'false',
  );
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_EVENT_TRANSPORT_CAPABILITY_PROBE_GROUP.value,
    'probe-prod',
  );
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_EVENT_TRANSPORT_WAKE_BOOTSTRAP_LITE_TOPIC
      .value,
    'wake-prod',
  );
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_EVENT_TRANSPORT_WAKE_BOOTSTRAP_SHARDS.value,
    '32',
  );
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_EVENT_TRANSPORT_WAKE_BOOTSTRAP_GROUP.value,
    'wake-group-prod',
  );
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_EVENT_TRANSPORT_OWNER_GROUP.value,
    'owner-group-prod',
  );
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_EVENT_TRANSPORT_OWNER_RECONCILE_INTERVAL.value,
    '2s',
  );
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_EVENT_TRANSPORT_PRODUCER_RETRY_BUFFER_CAPACITY
      .value,
    '2048',
  );
  assert.deepEqual(
    serverEnv.QWEN_MANAGED_AGENT_EVENT_TRANSPORT_ACCESS_KEY.valueFrom,
    { secretKeyRef: { name: 'rmq-acl-secret', key: 'access-key' } },
  );
  assert.deepEqual(
    serverEnv.QWEN_MANAGED_AGENT_EVENT_TRANSPORT_SECRET_KEY.valueFrom,
    { secretKeyRef: { name: 'rmq-acl-secret', key: 'secret-key' } },
  );
  // Readiness group must never include eventTransport (#14249).
  assert.equal(
    serverEnv.MANAGEMENT_ENDPOINT_HEALTH_GROUP_READINESS_INCLUDE.value,
    'readinessState,db,harnessContract',
  );

  // Least-privilege isolation: harness and web never receive RocketMQ config or ACL refs.
  for (const container of [harness, web]) {
    const keys = Object.keys(env(container)).filter((key) =>
      key.startsWith('QWEN_MANAGED_AGENT_EVENT_TRANSPORT_'),
    );
    assert.deepEqual(keys, [], container.name);
  }

  // NOTES output documents EventTransport endpoints, topic, TLS mode, ACL rotation rollout, and uninspected external Secret.
  const notes = await renderNotes(t, args);
  assert(notes.includes('rmq-proxy.rmq.svc.cluster.local:8081'));
  assert(notes.includes('qwen-events-prod'));
  assert(notes.includes('TLS: disabled'));
  assert(notes.includes('rmq-acl-secret'));
  assert(
    notes.includes(
      'could not inspect external EventTransport Secret rmq-acl-secret',
    ),
  );
  assert(notes.includes('excluded from Kubernetes readiness probes'));
  assert(
    notes.includes('kubectl -n test-space rollout restart deployment/fixture'),
  );
});

test('Helm EventTransport env vars match application.yml placeholders one-for-one', async () => {
  const appConfig = parse(await readFile(applicationYmlPath, 'utf8'));
  const eventTransportBlock =
    appConfig?.qwen?.['managed-agent']?.['event-transport'];
  assert(eventTransportBlock && typeof eventTransportBlock === 'object');
  const expectedEnvVars = Object.values(eventTransportBlock)
    .map((value) => {
      const match = String(value).match(/^\$\{([A-Z0-9_]+):/);
      assert(
        match,
        `Expected placeholder env var in application.yml, got: ${value}`,
      );
      return match[1];
    })
    .sort();

  const objects = await render([
    '--set',
    'eventTransport.enabled=true',
    '--set',
    'eventTransport.endpoints=rmq-proxy:8081',
    '--set',
    'eventTransport.namespace=rmq-ns-1',
    '--set',
    'eventTransport.existingSecret=rmq-acl',
  ]);
  const [server] = find(objects, 'Deployment', 'fixture').spec.template.spec
    .containers;
  const renderedEnvVars = Object.keys(env(server))
    .filter((key) => key.startsWith('QWEN_MANAGED_AGENT_EVENT_TRANSPORT_'))
    .sort();

  assert.deepEqual(renderedEnvVars, expectedEnvVars);
});

test('EventTransport without namespace or existingSecret omits those env vars (including null overrides)', async (t) => {
  for (const extraArgs of [
    [],
    [
      '--set',
      'eventTransport.namespace=null',
      '--set',
      'eventTransport.existingSecret=null',
    ],
  ]) {
    const args = [
      '--set',
      'eventTransport.enabled=true',
      '--set',
      'eventTransport.endpoints=rmq-proxy:8081',
      ...extraArgs,
    ];
    const objects = await render(args);
    const [server] = find(objects, 'Deployment', 'fixture').spec.template.spec
      .containers;
    const serverEnv = env(server);
    assert.equal(
      serverEnv.QWEN_MANAGED_AGENT_EVENT_TRANSPORT_ENABLED.value,
      'true',
    );
    assert.equal(
      serverEnv.QWEN_MANAGED_AGENT_EVENT_TRANSPORT_SSL_ENABLED.value,
      'true',
    );
    assert.equal(
      serverEnv.QWEN_MANAGED_AGENT_EVENT_TRANSPORT_NAMESPACE,
      undefined,
    );
    assert.equal(
      serverEnv.QWEN_MANAGED_AGENT_EVENT_TRANSPORT_ACCESS_KEY,
      undefined,
    );
    assert.equal(
      serverEnv.QWEN_MANAGED_AGENT_EVENT_TRANSPORT_SECRET_KEY,
      undefined,
    );
    const notes = await renderNotes(t, args);
    assert(!notes.includes('<nil>'));
    assert(!notes.includes('could not inspect external EventTransport Secret'));
    assert(!notes.includes('rollout restart deployment/fixture'));
  }

  // Disabled with null existingSecret still renders cleanly.
  const disabledWithNull = await render([
    '--set',
    'eventTransport.existingSecret=null',
  ]);
  assert(find(disabledWithNull, 'Deployment', 'fixture'));
});

test('fails closed on invalid EventTransport values', async () => {
  const invalidCases = [
    [
      ['--set-string', 'eventTransport.enabled=yes'],
      /Set eventTransport\.enabled to a boolean/,
    ],
    [
      ['--set', 'eventTransport.existingSecret=rmq-acl'],
      /eventTransport\.existingSecret cannot be set when eventTransport\.enabled is false/,
    ],
    [
      ['--set', 'eventTransport.enabled=true'],
      /Set eventTransport\.endpoints when eventTransport\.enabled is true/,
    ],
    [
      [
        '--set',
        'eventTransport.enabled=true',
        '--set',
        'eventTransport.endpoints=rmq-proxy:8081',
        '--set',
        'eventTransport.topic=   ',
      ],
      /Set eventTransport\.topic when eventTransport\.enabled is true/,
    ],
    [
      [
        '--set',
        'eventTransport.enabled=true',
        '--set',
        'eventTransport.endpoints=rmq-proxy:8081',
        '--set',
        'eventTransport.topic=null',
      ],
      /Set eventTransport\.topic when eventTransport\.enabled is true/,
    ],
    [
      [
        '--set',
        'eventTransport.enabled=true',
        '--set',
        'eventTransport.endpoints=rmq-proxy:8081',
        '--set-string',
        'eventTransport.sslEnabled=no',
      ],
      /Set eventTransport\.sslEnabled to a boolean/,
    ],
    [
      [
        '--set',
        'eventTransport.enabled=true',
        '--set',
        'eventTransport.endpoints=rmq-proxy:8081',
        '--set',
        'eventTransport.ownerGroup=',
      ],
      /Set eventTransport\.ownerGroup when eventTransport\.enabled is true/,
    ],
    [
      [
        '--set',
        'eventTransport.enabled=true',
        '--set',
        'eventTransport.endpoints=rmq-proxy:8081',
        '--set',
        'eventTransport.wakeBootstrapShards=0',
      ],
      /Set eventTransport\.wakeBootstrapShards to an integer between 1 and 256/,
    ],
    [
      [
        '--set',
        'eventTransport.enabled=true',
        '--set',
        'eventTransport.endpoints=rmq-proxy:8081',
        '--set',
        'eventTransport.wakeBootstrapShards=257',
      ],
      /Set eventTransport\.wakeBootstrapShards to an integer between 1 and 256/,
    ],
    [
      [
        '--set',
        'eventTransport.enabled=true',
        '--set',
        'eventTransport.endpoints=rmq-proxy:8081',
        '--set',
        'eventTransport.wakeBootstrapShards=1.5',
      ],
      /Set eventTransport\.wakeBootstrapShards to an integer between 1 and 256/,
    ],
    [
      [
        '--set',
        'eventTransport.enabled=true',
        '--set',
        'eventTransport.endpoints=rmq-proxy:8081',
        '--set-string',
        'eventTransport.wakeBootstrapShards=16',
      ],
      /Set eventTransport\.wakeBootstrapShards to an integer between 1 and 256/,
    ],
    [
      [
        '--set',
        'eventTransport.enabled=true',
        '--set',
        'eventTransport.endpoints=rmq-proxy:8081',
        '--set',
        'eventTransport.wakeBootstrapShards=null',
      ],
      /Set eventTransport\.wakeBootstrapShards to an integer between 1 and 256/,
    ],
    [
      [
        '--set',
        'eventTransport.enabled=true',
        '--set',
        'eventTransport.endpoints=rmq-proxy:8081',
        '--set',
        'eventTransport.producerRetryBufferCapacity=-1',
      ],
      /Set eventTransport\.producerRetryBufferCapacity to an integer between 0 and 65536/,
    ],
    [
      [
        '--set',
        'eventTransport.enabled=true',
        '--set',
        'eventTransport.endpoints=rmq-proxy:8081',
        '--set',
        'eventTransport.producerRetryBufferCapacity=65537',
      ],
      /Set eventTransport\.producerRetryBufferCapacity to an integer between 0 and 65536/,
    ],
    [
      [
        '--set',
        'eventTransport.enabled=true',
        '--set',
        'eventTransport.endpoints=rmq-proxy:8081',
        '--set',
        'eventTransport.producerRetryBufferCapacity=1.5',
      ],
      /Set eventTransport\.producerRetryBufferCapacity to an integer between 0 and 65536/,
    ],
    [
      [
        '--set',
        'eventTransport.enabled=true',
        '--set',
        'eventTransport.endpoints=rmq-proxy:8081',
        '--set-string',
        'eventTransport.producerRetryBufferCapacity=1024',
      ],
      /Set eventTransport\.producerRetryBufferCapacity to an integer between 0 and 65536/,
    ],
    [
      [
        '--set',
        'eventTransport.enabled=true',
        '--set',
        'eventTransport.endpoints=rmq-proxy:8081',
        '--set',
        'eventTransport.producerRetryBufferCapacity=null',
      ],
      /Set eventTransport\.producerRetryBufferCapacity to an integer between 0 and 65536/,
    ],
    [
      [
        '--set',
        'eventTransport.enabled=true',
        '--set',
        'eventTransport.endpoints=rmq-proxy:8081',
        '--set',
        `eventTransport.wakeBootstrapLiteTopic=${'a'.repeat(62)}`,
        '--set',
        'eventTransport.wakeBootstrapShards=16',
      ],
      /exceeds the 64-character limit; shorten eventTransport\.wakeBootstrapLiteTopic or reduce eventTransport\.wakeBootstrapShards/,
    ],
    [
      [
        '--set',
        'eventTransport.enabled=true',
        '--set',
        'eventTransport.endpoints=rmq-proxy:8081',
        '--set',
        `eventTransport.wakeBootstrapLiteTopic=${'a'.repeat(65)}`,
        '--set',
        'eventTransport.wakeBootstrapShards=1',
      ],
      /exceeds the 64-character limit; shorten eventTransport\.wakeBootstrapLiteTopic or reduce eventTransport\.wakeBootstrapShards/,
    ],
  ];
  for (const [args, pattern] of invalidCases) {
    await assert.rejects(render(args), pattern);
  }
});

test('EventTransport integer bounds render exact string values including capacity 0 and shard limits', async () => {
  const cases = [
    [
      [
        '--set',
        'eventTransport.enabled=true',
        '--set',
        'eventTransport.endpoints=rmq-proxy:8081',
        '--set',
        'eventTransport.producerRetryBufferCapacity=0',
        '--set',
        'eventTransport.wakeBootstrapShards=1',
      ],
      {
        QWEN_MANAGED_AGENT_EVENT_TRANSPORT_PRODUCER_RETRY_BUFFER_CAPACITY: '0',
        QWEN_MANAGED_AGENT_EVENT_TRANSPORT_WAKE_BOOTSTRAP_SHARDS: '1',
      },
    ],
    [
      [
        '--set',
        'eventTransport.enabled=true',
        '--set',
        'eventTransport.endpoints=rmq-proxy:8081',
        '--set',
        'eventTransport.producerRetryBufferCapacity=65536',
        '--set',
        'eventTransport.wakeBootstrapShards=256',
      ],
      {
        QWEN_MANAGED_AGENT_EVENT_TRANSPORT_PRODUCER_RETRY_BUFFER_CAPACITY:
          '65536',
        QWEN_MANAGED_AGENT_EVENT_TRANSPORT_WAKE_BOOTSTRAP_SHARDS: '256',
      },
    ],
    [
      [
        '--set',
        'eventTransport.enabled=true',
        '--set',
        'eventTransport.endpoints=rmq-proxy:8081',
        '--set',
        `eventTransport.wakeBootstrapLiteTopic=${'a'.repeat(61)}`,
        '--set',
        'eventTransport.wakeBootstrapShards=16',
      ],
      {
        QWEN_MANAGED_AGENT_EVENT_TRANSPORT_WAKE_BOOTSTRAP_LITE_TOPIC:
          'a'.repeat(61),
        QWEN_MANAGED_AGENT_EVENT_TRANSPORT_WAKE_BOOTSTRAP_SHARDS: '16',
      },
    ],
    [
      [
        '--set',
        'eventTransport.enabled=true',
        '--set',
        'eventTransport.endpoints=rmq-proxy:8081',
        '--set',
        `eventTransport.wakeBootstrapLiteTopic=${'a'.repeat(64)}`,
        '--set',
        'eventTransport.wakeBootstrapShards=1',
      ],
      {
        QWEN_MANAGED_AGENT_EVENT_TRANSPORT_WAKE_BOOTSTRAP_LITE_TOPIC:
          'a'.repeat(64),
        QWEN_MANAGED_AGENT_EVENT_TRANSPORT_WAKE_BOOTSTRAP_SHARDS: '1',
      },
    ],
  ];
  for (const [args, expected] of cases) {
    const objects = await render(args);
    const [server] = find(objects, 'Deployment', 'fixture').spec.template.spec
      .containers;
    const serverEnv = env(server);
    for (const [key, value] of Object.entries(expected)) {
      assert.equal(serverEnv[key].value, value, key);
    }
  }
});

test('server-side Helm lookup validates eventTransport.existingSecret keys', async (t) => {
  const aclSecret = {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: { name: 'rmq-acl' },
    data: {
      'access-key': Buffer.from('ak-test').toString('base64'),
      'secret-key': Buffer.from('sk-test').toString('base64'),
    },
  };
  const kubeconfig = await startMockKubeApi(t, () => ({
    '/api/v1/namespaces/test-space/secrets/rmq-acl': aclSecret,
  }));

  const serverDryRun = [
    '--dry-run=server',
    '--disable-openapi-validation',
    '--kubeconfig',
    kubeconfig,
    '--set',
    'eventTransport.enabled=true',
    '--set',
    'eventTransport.endpoints=rmq-proxy:8081',
    '--set',
    'eventTransport.existingSecret=rmq-acl',
  ];

  // Valid Secret with both keys succeeds.
  const valid = await render(serverDryRun);
  assert(find(valid, 'Deployment', 'fixture'));

  // Missing secret-key fails closed.
  delete aclSecret.data['secret-key'];
  await assert.rejects(
    render(serverDryRun),
    /Existing EventTransport Secret rmq-acl is missing secret-key/,
  );

  // Missing data map fails closed.
  delete aclSecret.data;
  await assert.rejects(
    render(serverDryRun),
    /Existing EventTransport Secret rmq-acl is missing access-key/,
  );
});

test('helm lint passes with EventTransport enabled', async () => {
  await execute(helm, [
    'lint',
    chart,
    ...inputs,
    '--set',
    'server.replicas=2',
    '--set',
    'eventTransport.enabled=true',
    '--set',
    'eventTransport.endpoints=rmq-proxy.rmq.svc.cluster.local:8081',
    '--set',
    'eventTransport.existingSecret=rmq-acl',
  ]);
});
