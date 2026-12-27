/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  X509Certificate,
} from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { env, find, inputs, render } from './chart-test-helpers.mjs';

test('renders separated server and pull-only Harness Deployments over internal HTTPS', async () => {
  const objects = await render();
  const serverDeployment = find(objects, 'Deployment', 'fixture');
  const harnessDeployment = find(objects, 'Deployment', 'fixture-harness');
  assert(serverDeployment);
  assert(harnessDeployment);

  assert.equal(serverDeployment.spec.replicas, 1);
  assert.equal(serverDeployment.spec.strategy.type, 'RollingUpdate');
  assert.deepEqual(serverDeployment.spec.strategy.rollingUpdate, {
    maxSurge: 1,
    maxUnavailable: 0,
  });
  const serverPod = serverDeployment.spec.template.spec;
  assert.equal(serverPod.automountServiceAccountToken, false);
  assert.deepEqual(
    serverPod.containers.map((container) => container.name),
    ['server'],
  );
  const [server] = serverPod.containers;
  const serverEnv = env(server);
  assert.equal(serverEnv.QWEN_MANAGED_AGENT_HARNESS_ENABLED.value, 'true');
  for (const removed of [
    'SPRING_APPLICATION_JSON',
    'QWEN_MANAGED_AGENT_HARNESS_PULL_ENABLED',
    'QWEN_MANAGED_AGENT_HARNESS_PULL_FIRST_PLACEMENT_ENABLED',
    'QWEN_MANAGED_AGENT_EVENT_INGEST_ENABLED',
  ]) {
    assert.equal(serverEnv[removed], undefined, removed);
  }
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_WAKE_DISPATCH_ENABLED.value,
    'true',
  );
  assert.equal(serverEnv.QWEN_MANAGED_AGENT_AUTH_MODE.value, 'signed');
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_WORKSPACE_ID.value,
    createHash('sha256')
      .update(serverEnv.QWEN_MANAGED_AGENT_WORKSPACE_CWD.value)
      .digest('hex')
      .slice(0, 16),
  );
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_INTERNAL_SERVER_ADDRESS.value,
    '0.0.0.0',
  );
  assert.equal(serverEnv.QWEN_MANAGED_AGENT_INTERNAL_SERVER_PORT.value, '8081');
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_INTERNAL_SERVER_SSL_BUNDLE.value,
    'internal',
  );
  assert.equal(
    serverEnv.SPRING_SSL_BUNDLE_PEM_INTERNAL_KEYSTORE_CERTIFICATE.value,
    'file:/run/qwen-internal-tls/tls.crt',
  );
  assert.equal(
    serverEnv.SPRING_SSL_BUNDLE_PEM_INTERNAL_KEYSTORE_PRIVATE_KEY.value,
    'file:/run/qwen-internal-tls/tls.key',
  );
  assert.equal(
    serverEnv.SPRING_SSL_BUNDLE_PEM_INTERNAL_RELOAD_ON_UPDATE.value,
    'true',
  );
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL.value,
    'https://fixture-internal:8081',
  );
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_SESSION_STORE_ALLOW_INSECURE_HTTP,
    undefined,
  );
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_RUNTIME_BROKER_ENABLED.value,
    'false',
  );
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_WORKSPACE_FILES_ENABLED.value,
    'false',
  );
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_WORKSPACE_SHELL_ENABLED.value,
    'false',
  );
  assert.equal(serverEnv.OPENAI_API_KEY, undefined);
  assert.equal(server.livenessProbe.httpGet.path, '/actuator/health/liveness');
  assert.equal(
    server.readinessProbe.httpGet.path,
    '/actuator/health/readiness',
  );
  assert.equal(
    serverEnv.MANAGEMENT_ENDPOINT_HEALTH_GROUP_READINESS_INCLUDE.value,
    'readinessState,db,harnessContract',
  );
  assert.deepEqual(
    server.volumeMounts.find((mount) => mount.name === 'internal-tls'),
    {
      name: 'internal-tls',
      mountPath: '/run/qwen-internal-tls',
      readOnly: true,
    },
  );
  assert.deepEqual(
    serverPod.volumes.find((volume) => volume.name === 'internal-tls'),
    {
      name: 'internal-tls',
      secret: {
        secretName: 'fixture-internal-tls',
        defaultMode: 0o440,
        items: [
          { key: 'tls.crt', path: 'tls.crt' },
          { key: 'tls.key', path: 'tls.key' },
        ],
      },
    },
  );

  assert.equal(harnessDeployment.spec.replicas, 2);
  assert.equal(harnessDeployment.spec.strategy.type, 'RollingUpdate');
  assert.deepEqual(harnessDeployment.spec.strategy.rollingUpdate, {
    maxSurge: 1,
    maxUnavailable: 0,
  });
  const harnessPod = harnessDeployment.spec.template.spec;
  assert.equal(harnessPod.automountServiceAccountToken, false);
  assert.deepEqual(
    harnessPod.containers.map((container) => container.name),
    ['harness'],
  );
  const [harness] = harnessPod.containers;
  const harnessEnv = env(harness);
  assert.equal(harnessEnv.QWEN_MANAGED_RUNTIME_BROKER_URL, undefined);
  assert.equal(harnessEnv.QWEN_MANAGED_RUNTIME_BROKER_TOKEN, undefined);
  assert.deepEqual(harnessEnv.QWEN_HOSTED_HARNESS_INSTANCE_ID.valueFrom, {
    fieldRef: { fieldPath: 'metadata.name' },
  });
  assert.equal(
    harnessEnv.QWEN_MANAGED_HARNESS_WORK_URL.value,
    serverEnv.QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL.value,
  );
  assert.equal(
    harnessEnv.NODE_EXTRA_CA_CERTS.value,
    '/run/qwen-internal-tls/ca.crt',
  );
  assert.equal(
    harnessEnv.QWEN_MANAGED_HARNESS_WORK_ALLOW_INSECURE_HTTP,
    undefined,
  );
  assert.deepEqual(harness.args, [
    'serve',
    '--profile',
    'hosted-harness',
    '--no-web',
  ]);
  assert.equal(harness.args.includes('--hostname'), false);
  assert.equal(harness.args.includes('--port'), false);
  assert.deepEqual(
    serverEnv.QWEN_MANAGED_AGENT_HARNESS_TOKEN.valueFrom,
    harnessEnv.QWEN_SERVER_TOKEN.valueFrom,
  );
  assert.deepEqual(
    serverEnv.QWEN_MANAGED_AGENT_CAPABILITY_DIGEST.valueFrom,
    harnessEnv.QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST.valueFrom,
  );
  for (const serverOnlyKey of [
    'SPRING_DATASOURCE_PASSWORD',
    'QWEN_MANAGED_AGENT_AUTH_SIGNING_KEY',
    'QWEN_MANAGED_AGENT_SESSION_STORE_BINDING_KEY',
    'QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY',
  ]) {
    assert.equal(harnessEnv[serverOnlyKey], undefined, serverOnlyKey);
  }
  const aliveProbe = harness.livenessProbe.exec;
  assert(aliveProbe.command[2].includes('hosted-harness-health.json'));
  assert(aliveProbe.command[2].includes('qwen-hosted-harness-health/1'));
  assert(!aliveProbe.command[2].includes('127.0.0.1:4170'));
  assert.deepEqual(harness.startupProbe.exec, aliveProbe);
  const readyProbe = harness.readinessProbe.exec;
  assert(readyProbe.command[2].includes('hosted-harness-health.json'));
  assert(readyProbe.command[2].includes("d.state!=='ACCEPTING'"));
  assert(readyProbe.command[2].includes("d.pollStatus!=='ok'"));
  for (const [name, mountPath] of [
    ['harness-home', harnessEnv.QWEN_HOME.value],
    ['harness-tmp', '/tmp'],
  ]) {
    assert.deepEqual(
      harness.volumeMounts.find((mount) => mount.mountPath === mountPath),
      { name, mountPath },
    );
    assert.deepEqual(
      harnessPod.volumes.find((volume) => volume.name === name),
      { name, emptyDir: {} },
    );
  }
  assert.deepEqual(
    harness.volumeMounts.find((mount) => mount.name === 'internal-tls-ca'),
    {
      name: 'internal-tls-ca',
      mountPath: '/run/qwen-internal-tls',
      readOnly: true,
    },
  );
  assert.deepEqual(
    harnessPod.volumes.find((volume) => volume.name === 'internal-tls-ca'),
    {
      name: 'internal-tls-ca',
      secret: {
        secretName: 'fixture-internal-tls',
        defaultMode: 0o440,
        items: [{ key: 'ca.crt', path: 'ca.crt' }],
      },
    },
  );

  for (const container of [...serverPod.containers, ...harnessPod.containers]) {
    assert.equal(container.securityContext.runAsNonRoot, true);
    assert.equal(container.securityContext.readOnlyRootFilesystem, true);
    assert.equal(container.securityContext.allowPrivilegeEscalation, false);
    assert.deepEqual(container.securityContext.capabilities.drop, ['ALL']);
  }

  const api = find(objects, 'Service', 'fixture');
  assert.deepEqual(
    api.spec.ports.map((port) => port.port),
    [8080],
  );
  assert.deepEqual(
    api.spec.selector,
    serverDeployment.spec.selector.matchLabels,
  );
  assert.notEqual(api.spec.publishNotReadyAddresses, true);

  const internal = find(objects, 'Service', 'fixture-internal');
  assert.deepEqual(internal.spec.ports, [
    { name: 'internal', port: 8081, targetPort: 'internal' },
  ]);
  assert.deepEqual(
    internal.spec.selector,
    serverDeployment.spec.selector.matchLabels,
  );
  assert.equal(internal.spec.publishNotReadyAddresses, true);

  // Verify container named ports stay coupled to Service targetPorts and server env.
  assert.deepEqual(
    server.ports.find((port) => port.name === api.spec.ports[0].targetPort),
    { name: 'api', containerPort: 8080 },
  );
  assert.deepEqual(
    server.ports.find(
      (port) => port.name === internal.spec.ports[0].targetPort,
    ),
    {
      name: 'internal',
      containerPort: Number(
        serverEnv.QWEN_MANAGED_AGENT_INTERNAL_SERVER_PORT.value,
      ),
    },
  );

  // Verify each Deployment selector is a subset of its own Pod template labels,
  // and Harness Pods never match the server Services' component selector.
  for (const deployment of [serverDeployment, harnessDeployment]) {
    const podLabels = deployment.spec.template.metadata.labels;
    for (const [key, value] of Object.entries(
      deployment.spec.selector.matchLabels,
    )) {
      assert.equal(podLabels[key], value);
    }
  }
  assert.notEqual(
    harnessDeployment.spec.template.metadata.labels[
      'app.kubernetes.io/component'
    ],
    internal.spec.selector['app.kubernetes.io/component'],
  );
  assert.notEqual(
    harnessDeployment.spec.template.metadata.labels[
      'app.kubernetes.io/component'
    ],
    api.spec.selector['app.kubernetes.io/component'],
  );
});

test('supports independent multi-replica scaling and fails closed on invalid replica counts', async () => {
  const scaled = await render([
    '--set',
    'server.replicas=3',
    '--set',
    'harness.replicas=5',
  ]);
  const serverDeployment = find(scaled, 'Deployment', 'fixture');
  const harnessDeployment = find(scaled, 'Deployment', 'fixture-harness');
  assert.equal(serverDeployment.spec.replicas, 3);
  assert.equal(serverDeployment.spec.strategy.type, 'RollingUpdate');
  assert.equal(harnessDeployment.spec.replicas, 5);
  assert.equal(harnessDeployment.spec.strategy.type, 'RollingUpdate');

  for (const key of ['server.replicas', 'harness.replicas']) {
    for (const [flag, value] of [
      ['--set', '0'],
      ['--set', '-1'],
      ['--set', '1.5'],
      ['--set', '1001'],
      ['--set', '3000000000'],
      ['--set', ''],
      ['--set', 'null'],
      ['--set', 'true'],
      ['--set-string', '2'],
      ['--set-string', 'abc'],
    ]) {
      await assert.rejects(
        render([flag, `${key}=${value}`]),
        new RegExp(
          `Set ${key.replace('.', '\\.')} to an integer between 1 and 1000\\.`,
        ),
      );
    }
  }
});

test('passes an optional resident Session limit to Harness Pods and fails closed on invalid limits', async () => {
  const limit = async (args) =>
    env(
      find(await render(args), 'Deployment', 'fixture-harness').spec.template
        .spec.containers[0],
    ).QWEN_HOSTED_HARNESS_MAX_SESSIONS;

  for (const args of [
    [],
    ['--set', 'harness.maxSessions=null'],
    ['--set', 'harness.maxSessions='],
  ])
    assert.equal(await limit(args), undefined);
  assert.deepEqual(await limit(['--set', 'harness.maxSessions=500']), {
    name: 'QWEN_HOSTED_HARNESS_MAX_SESSIONS',
    value: '500',
  });

  for (const [flag, value] of [
    ['--set', '0'],
    ['--set', '-1'],
    ['--set', '1.5'],
    ['--set', '1000000000'],
    ['--set', 'true'],
    ['--set-string', '200'],
    ['--set-string', 'abc'],
  ]) {
    await assert.rejects(
      render([flag, `harness.maxSessions=${value}`]),
      /Set harness\.maxSessions to an integer between 1 and 999999999, or leave it empty\./,
    );
  }
});

test('parks waiting Turns only when server.actionParking is on', async () => {
  for (const [args, value] of [
    [[], 'false'],
    [['--set', 'server.actionParking=true'], 'true'],
  ]) {
    const { spec } = find(await render(args), 'Deployment', 'fixture').spec
      .template;
    const serverEnv = env(spec.containers[0]);
    assert.equal(
      serverEnv.QWEN_MANAGED_AGENT_ACTION_PARKING_ENABLED.value,
      value,
    );
    assert.equal(serverEnv.QWEN_MANAGED_AGENT_MCP_PARKING_ENABLED.value, value);
  }
});

for (const [name, variable, max] of [
  ['approvalTimeoutSeconds', 'QWEN_MANAGED_AGENT_APPROVAL_TIMEOUT', 86400],
  ['turnDeadlineSeconds', 'QWEN_MANAGED_AGENT_HARNESS_TURN_DEADLINE', 2147483],
]) {
  test(`passes an optional server.${name} and fails closed on invalid values`, async (t) => {
    const limit = async (args) =>
      env(
        find(await render(args), 'Deployment', 'fixture').spec.template.spec
          .containers[0],
      )[variable]?.value;

    for (const args of [[], ['--set', `server.${name}=null`]])
      assert.equal(await limit(args), undefined);
    for (const seconds of [1, max])
      assert.equal(
        await limit(['--set', `server.${name}=${seconds}`]),
        `${seconds}s`,
      );

    // Helm reads a number in a values file as a float, and one in --set as an int.
    const directory = await mkdtemp(join(tmpdir(), 'qwen-turn-limit-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const values = join(directory, 'values.yaml');
    await writeFile(values, `server:\n  ${name}: 28800\n`);
    assert.equal(await limit(['-f', values]), '28800s');

    for (const [flag, value] of [
      ['--set', '0'],
      ['--set', '1.5'],
      ['--set', String(max + 1)],
      ['--set-string', '600'],
    ])
      await assert.rejects(
        render([flag, `server.${name}=${value}`]),
        new RegExp(
          `Set server\\.${name} to an integer between 1 and ${max}, or leave it empty\\.`,
        ),
      );
  });
}

test('keeps the Harness Pod grace period longer than its drain limit and fails closed on invalid limits', async (t) => {
  const drain = async (args) => {
    const { spec } = find(await render(args), 'Deployment', 'fixture-harness')
      .spec.template;
    return {
      grace: spec.terminationGracePeriodSeconds,
      limit: env(spec.containers[0]).QWEN_HOSTED_HARNESS_DRAIN_TIMEOUT_MS
        ?.value,
    };
  };

  for (const args of [[], ['--set', 'harness.drainTimeoutSeconds=null']])
    assert.deepEqual(await drain(args), { grace: 60, limit: undefined });
  for (const [seconds, grace, limit] of [
    [1, 16, '1000'],
    [999999, 1000014, '999999000'],
  ])
    assert.deepEqual(
      await drain(['--set', `harness.drainTimeoutSeconds=${seconds}`]),
      { grace, limit },
    );

  // Helm reads a number in a values file as a float, and one in --set as an int.
  const directory = await mkdtemp(join(tmpdir(), 'qwen-drain-limit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const values = join(directory, 'values.yaml');
  await writeFile(values, 'harness:\n  drainTimeoutSeconds: 600\n');
  assert.deepEqual(await drain(['-f', values]), {
    grace: 615,
    limit: '600000',
  });

  for (const [flag, value] of [
    ['--set', '0'],
    ['--set', '1.5'],
    ['--set', '1000000'],
    ['--set-string', '600'],
  ]) {
    await assert.rejects(
      render([flag, `harness.drainTimeoutSeconds=${value}`]),
      /Set harness\.drainTimeoutSeconds to an integer between 1 and 999999, or leave it empty\./,
    );
  }
});

test('generates a CA-signed internal TLS Secret with cluster DNS SANs and supports existingSecret', async () => {
  const objects = await render();
  const tlsSecret = find(objects, 'Secret', 'fixture-internal-tls');
  assert(tlsSecret);
  assert.equal(tlsSecret.type, 'kubernetes.io/tls');
  assert.equal(
    tlsSecret.metadata.annotations['helm.sh/resource-policy'],
    'keep',
  );
  const decode = (name) =>
    Buffer.from(tlsSecret.data[name], 'base64').toString();
  const caPem = decode('ca.crt');
  const certPem = decode('tls.crt');
  const keyPem = decode('tls.key');

  const ca = new X509Certificate(caPem);
  const cert = new X509Certificate(certPem);
  assert.equal(ca.ca, true);
  assert.equal(cert.ca, false);
  assert.equal(cert.checkIssued(ca), true);
  assert.equal(cert.verify(ca.publicKey), true);
  const leafDays =
    (Date.parse(cert.validTo) - Date.parse(cert.validFrom)) / 86_400_000;
  const caDays =
    (Date.parse(ca.validTo) - Date.parse(ca.validFrom)) / 86_400_000;
  assert(
    leafDays >= 364 && leafDays <= 366,
    `unexpected leaf validity ${leafDays}`,
  );
  assert(caDays >= 3649 && caDays <= 3651, `unexpected CA validity ${caDays}`);
  for (const dns of [
    'DNS:fixture-internal',
    'DNS:fixture-internal.test-space',
    'DNS:fixture-internal.test-space.svc',
    'DNS:fixture-internal.test-space.svc.cluster.local',
  ]) {
    assert(
      cert.subjectAltName.includes(dns),
      `${cert.subjectAltName} missing ${dns}`,
    );
  }
  const privateKey = createPrivateKey(keyPem);
  assert.equal(
    createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }),
    cert.publicKey.export({ type: 'spki', format: 'pem' }),
  );

  const external = await render([
    '--set',
    'internalTls.existingSecret=cert-manager-tls',
  ]);
  assert.equal(find(external, 'Secret', 'fixture-internal-tls'), undefined);
  assert.equal(find(external, 'Secret', 'cert-manager-tls'), undefined);
  assert.equal(
    find(external, 'Deployment', 'fixture').spec.template.spec.volumes.find(
      (volume) => volume.name === 'internal-tls',
    ).secret.secretName,
    'cert-manager-tls',
  );
  assert.equal(
    find(
      external,
      'Deployment',
      'fixture-harness',
    ).spec.template.spec.volumes.find(
      (volume) => volume.name === 'internal-tls-ca',
    ).secret.secretName,
    'cert-manager-tls',
  );
});

test('supports opt-in internal HTTP when internalTls.enabled is false and fails closed on invalid combinations', async () => {
  const objects = await render([
    '--set',
    'internalTls.enabled=false',
    '--set',
    'server.replicas=3',
    '--set',
    'harness.replicas=4',
  ]);
  assert.equal(find(objects, 'Secret', 'fixture-internal-tls'), undefined);

  const serverDeployment = find(objects, 'Deployment', 'fixture');
  const serverPod = serverDeployment.spec.template.spec;
  const [server] = serverPod.containers;
  const serverEnv = env(server);
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL.value,
    'http://fixture-internal:8081',
  );
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_SESSION_STORE_ALLOW_INSECURE_HTTP.value,
    'true',
  );
  for (const tlsEnv of [
    'QWEN_MANAGED_AGENT_INTERNAL_SERVER_SSL_BUNDLE',
    'SPRING_SSL_BUNDLE_PEM_INTERNAL_KEYSTORE_CERTIFICATE',
    'SPRING_SSL_BUNDLE_PEM_INTERNAL_KEYSTORE_PRIVATE_KEY',
    'SPRING_SSL_BUNDLE_PEM_INTERNAL_RELOAD_ON_UPDATE',
  ]) {
    assert.equal(serverEnv[tlsEnv], undefined, tlsEnv);
  }
  assert.equal(
    server.volumeMounts.find((mount) => mount.name === 'internal-tls'),
    undefined,
  );
  assert.equal(
    serverPod.volumes.find((volume) => volume.name === 'internal-tls'),
    undefined,
  );

  const harnessDeployment = find(objects, 'Deployment', 'fixture-harness');
  assert.equal(
    harnessDeployment.spec.template.metadata.annotations[
      'checksum/internal-tls-ca'
    ],
    undefined,
  );
  const harnessPod = harnessDeployment.spec.template.spec;
  const [harness] = harnessPod.containers;
  const harnessEnv = env(harness);
  assert.equal(
    harnessEnv.QWEN_MANAGED_HARNESS_WORK_URL.value,
    'http://fixture-internal:8081',
  );
  assert.equal(
    harnessEnv.QWEN_MANAGED_HARNESS_WORK_ALLOW_INSECURE_HTTP.value,
    'true',
  );
  assert.equal(harnessEnv.NODE_EXTRA_CA_CERTS, undefined);
  assert.equal(
    harness.volumeMounts.find((mount) => mount.name === 'internal-tls-ca'),
    undefined,
  );
  assert.equal(
    harnessPod.volumes.find((volume) => volume.name === 'internal-tls-ca'),
    undefined,
  );

  // Offline GitOps upgrade with internalTls.enabled=false and external credentials
  // succeeds without requiring an internal TLS Secret.
  const offlineUpgrade = await render([
    '--is-upgrade',
    '--set',
    'model.apiKey=',
    '--set',
    'credentials.existingSecret=operator-keys',
    '--set',
    'internalTls.enabled=false',
  ]);
  assert.deepEqual(
    offlineUpgrade.filter((object) => object.kind === 'Secret'),
    [],
  );

  // Fail closed on incompatible options and non-boolean internalTls.enabled.
  await assert.rejects(
    render([
      '--set',
      'internalTls.enabled=false',
      '--set',
      'runtime.enabled=true',
      '--set',
      'runtime.nodeName=trusted-node',
    ]),
    /runtime\.enabled requires internalTls\.enabled=true/,
  );
  await assert.rejects(
    render([
      '--set',
      'internalTls.enabled=false',
      '--set',
      'internalTls.existingSecret=operator-tls',
    ]),
    /internalTls\.existingSecret cannot be set when internalTls\.enabled is false/,
  );
  for (const [flag, value] of [
    ['--set-string', 'false'],
    ['--set-string', 'true'],
    ['--set', 'null'],
    ['--set', '1'],
    ['--set', '""'],
  ]) {
    await assert.rejects(
      render([flag, `internalTls.enabled=${value}`]),
      /Set internalTls\.enabled to a boolean/,
    );
  }
});

test('secrets are distinct, retained and absent from model ConfigMap and argv', async () => {
  const objects = await render();
  const secret = find(objects, 'Secret', 'fixture-keys');
  const decode = (name) => Buffer.from(secret.data[name], 'base64').toString();
  assert.equal(secret.metadata.annotations['helm.sh/resource-policy'], 'keep');
  assert(decode('auth-signing-key').length >= 32);
  assert.notEqual(
    decode('auth-signing-key'),
    decode('session-store-binding-key'),
  );
  assert.match(decode('capability-digest'), /^sha256:[0-9a-f]{64}$/);
  assert.equal(decode('model-api-key'), 'fixture-key');
  const config = find(objects, 'ConfigMap');
  assert(!JSON.stringify(config).includes('fixture-key'));
  const settings = JSON.parse(config.data['settings.json']);
  assert.equal(settings.security.auth.selectedType, 'openai');
  assert.equal(settings.model.name, settings.modelProviders.openai[0].id);
  assert.equal(settings.modelProviders.openai[0].envKey, 'OPENAI_API_KEY');
  const deployments = objects.filter((object) => object.kind === 'Deployment');
  assert.equal(deployments.length, 2);
  for (const deployment of deployments) {
    for (const container of deployment.spec.template.spec.containers) {
      assert(!JSON.stringify(container.args ?? []).includes('fixture-key'));
    }
  }
});

test('bundled MySQL persists data and grants the actual Flyway boot probe', async () => {
  const objects = await render([
    '--set',
    'mysql.storage.size=20Gi',
    '--set',
    'mysql.storage.className=fast',
    '--set',
    'imagePullSecrets[0].name=private-registry',
  ]);
  const mysql = find(objects, 'StatefulSet');
  assert.equal(
    mysql.spec.volumeClaimTemplates[0].spec.storageClassName,
    'fast',
  );
  assert.equal(
    mysql.spec.volumeClaimTemplates[0].spec.resources.requests.storage,
    '20Gi',
  );
  assert.match(
    find(objects, 'ConfigMap').data['mysql-init.sql'],
    /GRANT SELECT ON performance_schema\.user_variables_by_thread TO 'qwen'@'%'/,
  );
  const pod = mysql.spec.template.spec;
  assert.equal(pod.automountServiceAccountToken, false);
  assert.match(pod.containers[0].readinessProbe.exec.command[2], /--user=qwen/);
  assert.match(
    pod.containers[0].readinessProbe.exec.command[2],
    /performance_schema\.user_variables_by_thread/,
  );
  assert.equal(
    pod.containers[0].volumeMounts.find((mount) => mount.name === 'data')
      .subPath,
    'mysql',
  );
  const workloads = objects.filter((item) =>
    ['Deployment', 'StatefulSet'].includes(item.kind),
  );
  assert.equal(workloads.length, 3);
  for (const object of workloads) {
    assert.deepEqual(object.spec.template.spec.imagePullSecrets, [
      { name: 'private-registry' },
    ]);
  }
});

test('LOCAL tools require a fixed single-replica server node and persist private state outside Workspaces', async () => {
  await assert.rejects(
    render(['--set', 'runtime.enabled=true']),
    /Set runtime.nodeName/,
  );
  await assert.rejects(
    render([
      '--set',
      'runtime.enabled=true',
      '--set',
      'runtime.nodeName=trusted-node',
      '--set',
      'server.replicas=2',
    ]),
    /runtime\.enabled requires server\.replicas=1/,
  );
  const objects = await render([
    '--set',
    'runtime.enabled=true',
    '--set',
    'runtime.nodeName=trusted-node',
    '--set',
    'runtime.storage.className=local',
    '--set',
    'harness.replicas=3',
  ]);
  const serverDeployment = find(objects, 'Deployment', 'fixture');
  assert.equal(serverDeployment.spec.replicas, 1);
  assert.equal(serverDeployment.spec.strategy.type, 'Recreate');
  const pod = serverDeployment.spec.template.spec;
  assert.equal(pod.nodeName, undefined);
  assert.deepEqual(
    pod.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution
      .nodeSelectorTerms[0].matchFields,
    [{ key: 'metadata.name', operator: 'In', values: ['trusted-node'] }],
  );
  assert.equal(pod.securityContext.fsGroupChangePolicy, 'OnRootMismatch');
  const [server] = pod.containers;
  const serverEnv = env(server);
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_WORKSPACE_ID.value,
    createHash('sha256')
      .update(serverEnv.QWEN_MANAGED_AGENT_WORKSPACE_CWD.value)
      .digest('hex')
      .slice(0, 16),
  );
  for (const key of [
    'QWEN_MANAGED_AGENT_RUNTIME_BROKER_ENABLED',
    'QWEN_MANAGED_AGENT_WORKSPACE_FILES_ENABLED',
    'QWEN_MANAGED_AGENT_WORKSPACE_SHELL_ENABLED',
    'QWEN_MANAGED_AGENT_RUNTIME_VERIFIED_WORKSPACE_RECOVERY_ENABLED',
    'QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS',
  ]) {
    assert.equal(serverEnv[key].value, 'true');
  }
  for (const key of [
    'QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY',
    'QWEN_MANAGED_AGENT_WORKSPACE_CHILD_AGENTS_ENABLED',
    'QWEN_MANAGED_AGENT_TOOL_PUBLICATION_ENABLED',
  ]) {
    assert.equal(serverEnv[key].value, 'false');
  }
  assert.equal(serverEnv.QWEN_MANAGED_AGENT_APPROVAL_MODE.value, 'default');
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_RUNTIME_STATE_DIRECTORY.value,
    '/runtime-data/state',
  );
  assert.equal(serverEnv.QWEN_HOME.value, '/runtime-data/home');
  assert.equal(
    serverEnv.QWEN_MANAGED_AGENT_WORKSPACE_CREATION_ROOT.value,
    '/workspaces',
  );

  const harnessDeployment = find(objects, 'Deployment', 'fixture-harness');
  assert.equal(harnessDeployment.spec.replicas, 3);
  assert.equal(harnessDeployment.spec.strategy.type, 'RollingUpdate');
  const harnessPod = harnessDeployment.spec.template.spec;
  assert.equal(harnessPod.affinity, undefined);
  const [harness] = harnessPod.containers;
  const harnessEnv = env(harness);
  assert.equal(
    harnessEnv.QWEN_MANAGED_RUNTIME_BROKER_URL.value,
    serverEnv.QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL.value,
  );
  assert.deepEqual(
    serverEnv.QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN.valueFrom,
    harnessEnv.QWEN_MANAGED_RUNTIME_BROKER_TOKEN.valueFrom,
  );
  assert(
    !harness.volumeMounts.some((mount) =>
      ['runtime-data', 'workspaces', 'machine-id'].includes(mount.name),
    ),
  );

  assert.deepEqual(
    pod.volumes.find((volume) => volume.name === 'machine-id').hostPath,
    { path: '/etc/machine-id', type: 'File' },
  );
  assert.equal(
    server.volumeMounts.find((mount) => mount.name === 'machine-id').readOnly,
    true,
  );
  const claims = objects.filter(
    (object) => object.kind === 'PersistentVolumeClaim',
  );
  assert.equal(claims.length, 2);
  for (const claim of claims) {
    assert.equal(claim.metadata.annotations['helm.sh/resource-policy'], 'keep');
    assert.equal(claim.spec.storageClassName, 'local');
  }
  const key = find(objects, 'Secret', 'fixture-keys').data[
    'runtime-credential-key'
  ];
  assert.equal(
    Buffer.from(Buffer.from(key, 'base64').toString(), 'base64').length,
    32,
  );
});

test('WebShell keeps its fixed identity and signing key server-side across server replicas', async () => {
  await assert.rejects(
    render(['--set', 'web.enabled=true']),
    /Set web.tenantId/,
  );
  const objects = await render([
    '--set',
    'server.replicas=2',
    '--set',
    'web.enabled=true',
    '--set',
    'web.tenantId=tenant-a',
    '--set',
    'web.actorId=actor-a',
    '--set',
    'web.allowOrigins[0]=https://agent.example',
  ]);
  const serverDeployment = find(objects, 'Deployment', 'fixture');
  assert.equal(serverDeployment.spec.replicas, 2);
  assert.equal(serverDeployment.spec.strategy.type, 'RollingUpdate');
  const pod = serverDeployment.spec.template.spec;
  const web = pod.containers.find((container) => container.name === 'web');
  assert.equal(web.image, 'harness:test');
  assert.deepEqual(web.args, [
    'serve',
    '--managed-web-config',
    '/etc/qwen-web/config.json',
    '--hostname',
    '0.0.0.0',
    '--port',
    '4171',
    '--allow-origin',
    'https://agent.example',
  ]);
  const webEnv = env(web);
  assert.equal(
    webEnv.QWEN_SERVER_TOKEN.valueFrom.secretKeyRef.key,
    'web-token',
  );
  assert(!webEnv.OPENAI_API_KEY);
  assert(!webEnv.QWEN_MANAGED_AGENT_AUTH_SIGNING_KEY);
  assert(
    !web.volumeMounts.some((mount) =>
      ['workspace', 'workspaces', 'runtime-data', 'internal-tls'].includes(
        mount.name,
      ),
    ),
  );
  const signingVolume = pod.volumes.find(
    (volume) => volume.name === 'web-signing-key',
  );
  assert.deepEqual(signingVolume.secret.items, [
    { key: 'auth-signing-key', path: 'auth-signing-key' },
  ]);
  const config = find(objects, 'ConfigMap');
  assert.deepEqual(JSON.parse(config.data['managed-web.json']), {
    apiUrl: 'http://127.0.0.1:8080',
    tenantId: 'tenant-a',
    actorId: 'actor-a',
    signingKeyFile: '/run/qwen-web/auth-signing-key',
  });
  assert(!JSON.stringify(config).includes('fixture-key'));
  const secret = find(objects, 'Secret', 'fixture-keys');
  assert.notEqual(secret.data['web-token'], secret.data['auth-signing-key']);
  assert.match(web.readinessProbe.exec.command[2], /4171\/health/);
  const service = find(objects, 'Service', 'fixture');
  assert.deepEqual(
    service.spec.ports.map((port) => port.port),
    [8080, 4171],
  );
  const internal = find(objects, 'Service', 'fixture-internal');
  assert.deepEqual(
    internal.spec.ports.map((port) => port.port),
    [8081],
  );
});

test('numeric browser identities and model keys render as strings', async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), 'qwen-helm-values-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const valuesFile = join(temporary, 'values.yaml');
  for (const value of [0, 123]) {
    await writeFile(
      valuesFile,
      `web:\n  enabled: true\n  tenantId: ${value}\n  actorId: ${value}\nmodel:\n  apiKey: ${value}\n`,
    );
    for (const args of [
      ['--values', valuesFile],
      [
        '--set',
        'web.enabled=true',
        '--set',
        `web.tenantId=${value}`,
        '--set',
        `web.actorId=${value}`,
        '--set',
        `model.apiKey=${value}`,
      ],
    ]) {
      const objects = await render(args, inputs.slice(0, -2));
      const config = JSON.parse(
        find(objects, 'ConfigMap').data['managed-web.json'],
      );
      assert.equal(config.tenantId, String(value));
      assert.equal(config.actorId, String(value));
      assert.equal(
        Buffer.from(
          find(objects, 'Secret', 'fixture-keys').data['model-api-key'],
          'base64',
        ).toString(),
        String(value),
      );
    }
  }
});

test('missing, null or whitespace browser identities and keys fail closed', async () => {
  const web = [
    '--set',
    'web.enabled=true',
    '--set',
    'web.tenantId=tenant-a',
    '--set',
    'web.actorId=actor-a',
  ];
  for (const key of ['web.tenantId', 'web.actorId', 'model.apiKey']) {
    for (const [flag, value] of [
      ['--set', ''],
      ['--set', 'null'],
      ['--set-string', '  '],
    ]) {
      await assert.rejects(render([...web, flag, `${key}=${value}`]), (error) =>
        error.message.includes(`Set ${key}`),
      );
    }
  }
});

test('missing installation inputs or missing upgrade credentials fail closed', async () => {
  for (const key of [
    'server.image',
    'harness.image',
    'model.id',
    'model.baseUrl',
    'model.apiKey',
  ]) {
    await assert.rejects(render(['--set', `${key}=`]), /Set /);
  }
  await assert.rejects(render(['--is-upgrade']), /restore it before upgrading/);
  // Offline --is-upgrade with credentials.existingSecret still fails closed if
  // internalTls.existingSecret is omitted, preventing silent CA regeneration.
  await assert.rejects(
    render([
      '--is-upgrade',
      '--set',
      'model.apiKey=',
      '--set',
      'credentials.existingSecret=operator-keys',
    ]),
    /internal TLS Secret fixture-internal-tls is missing/,
  );

  const allExternal = await render([
    '--is-upgrade',
    '--set',
    'model.apiKey=',
    '--set',
    'credentials.existingSecret=operator-keys',
    '--set',
    'internalTls.existingSecret=operator-tls',
  ]);
  assert.deepEqual(
    allExternal.filter((object) => object.kind === 'Secret'),
    [],
  );
  assert.equal(
    env(
      find(allExternal, 'Deployment', 'fixture').spec.template.spec
        .containers[0],
    ).SPRING_DATASOURCE_PASSWORD.valueFrom.secretKeyRef.name,
    'operator-keys',
  );
  assert.equal(
    env(
      find(allExternal, 'Deployment', 'fixture-harness').spec.template.spec
        .containers[0],
    ).QWEN_SERVER_TOKEN.valueFrom.secretKeyRef.name,
    'operator-keys',
  );
});

test('server-side Helm rendering preserves credentials and internal TLS across upgrades', async (t) => {
  const initialObjects = await render();
  const original = find(initialObjects, 'Secret', 'fixture-keys');
  let storedSecret = original;
  let storedTlsSecret;
  let externalTlsSecret;
  let existingPublicService = {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: { name: 'fixture' },
  };
  let existingInternalService;
  let retainedClaim;
  let retainedRuntime;
  const visited = [];
  const peer = createServer((request, response) => {
    visited.push(request.url);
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
      '/api/v1/namespaces/test-space/services/fixture': existingPublicService,
      '/api/v1/namespaces/test-space/services/fixture-internal':
        existingInternalService,
      '/api/v1/namespaces/test-space/secrets/fixture-keys': storedSecret,
      '/api/v1/namespaces/test-space/secrets/fixture-internal-tls':
        storedTlsSecret,
      '/api/v1/namespaces/test-space/secrets/operator-tls': externalTlsSecret,
      '/api/v1/namespaces/test-space/persistentvolumeclaims/data-fixture-mysql-0':
        retainedClaim,
      '/api/v1/namespaces/test-space/persistentvolumeclaims/fixture-runtime':
        retainedRuntime,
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
  const temporary = await mkdtemp(join(tmpdir(), 'qwen-helm-lookup-'));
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

  const serverDryRun = [
    '--dry-run=server',
    '--disable-openapi-validation',
    '--kubeconfig',
    kubeconfig,
  ];

  // First upgrade from a pre-split release (has fixture-keys, no fixture-internal-tls):
  // preserves fixture-keys and generates fixture-internal-tls.
  const preSplitUpgrade = await render([
    '--is-upgrade',
    ...serverDryRun,
    '--set',
    'model.apiKey=must-not-rotate',
  ]);
  const upgraded = find(preSplitUpgrade, 'Secret', 'fixture-keys');
  const createdTls = find(preSplitUpgrade, 'Secret', 'fixture-internal-tls');
  assert(
    visited.includes('/api/v1/namespaces/test-space/secrets/fixture-keys'),
  );
  assert(
    visited.includes(
      '/api/v1/namespaces/test-space/secrets/fixture-internal-tls',
    ),
  );
  assert.deepEqual(upgraded.data, original.data);
  assert(createdTls.data['ca.crt']);
  assert(createdTls.data['tls.crt']);
  assert(createdTls.data['tls.key']);

  // Subsequent upgrade preserves the existing managed internal TLS Secret verbatim
  // and pins a checksum of ca.crt on the Harness Pod template so CA rotation rolls it.
  existingInternalService = {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: { name: 'fixture-internal' },
  };
  storedTlsSecret = createdTls;
  storedTlsSecret.data['operator-note'] =
    Buffer.from('preserve-tls-extra').toString('base64');
  const nextUpgrade = await render(['--is-upgrade', ...serverDryRun]);
  assert.deepEqual(
    find(nextUpgrade, 'Secret', 'fixture-internal-tls').data,
    storedTlsSecret.data,
  );
  const initialCaChecksum = find(nextUpgrade, 'Deployment', 'fixture-harness')
    .spec.template.metadata.annotations['checksum/internal-tls-ca'];
  assert.match(initialCaChecksum, /^[0-9a-f]{64}$/);

  // Rotating ca.crt updates the Harness Pod annotation checksum.
  const originalCa = storedTlsSecret.data['ca.crt'];
  storedTlsSecret.data['ca.crt'] =
    Buffer.from('rotated-ca-bundle').toString('base64');
  const rotatedUpgrade = await render(['--is-upgrade', ...serverDryRun]);
  const rotatedCaChecksum = find(
    rotatedUpgrade,
    'Deployment',
    'fixture-harness',
  ).spec.template.metadata.annotations['checksum/internal-tls-ca'];
  assert.notEqual(rotatedCaChecksum, initialCaChecksum);
  storedTlsSecret.data['ca.crt'] = originalCa;

  // Missing internal TLS Secret on an already-split release fails closed
  // rather than silently regenerating a new CA, unless internalTls.enabled=false.
  storedTlsSecret = undefined;
  await assert.rejects(
    render(['--is-upgrade', ...serverDryRun]),
    /internal TLS Secret fixture-internal-tls is missing/,
  );
  const plaintextUpgrade = await render([
    '--is-upgrade',
    ...serverDryRun,
    '--set',
    'internalTls.enabled=false',
  ]);
  assert.equal(
    find(plaintextUpgrade, 'Secret', 'fixture-internal-tls'),
    undefined,
  );
  assert.equal(
    find(plaintextUpgrade, 'Deployment', 'fixture-harness').spec.template
      .metadata.annotations['checksum/internal-tls-ca'],
    undefined,
  );
  storedTlsSecret = createdTls;

  // Corrupt existing managed internal TLS Secret fails closed.
  const savedTlsKey = storedTlsSecret.data['tls.key'];
  delete storedTlsSecret.data['tls.key'];
  await assert.rejects(
    render(['--is-upgrade', ...serverDryRun]),
    /Existing internal TLS Secret fixture-internal-tls is missing tls\.key/,
  );
  storedTlsSecret.data['tls.key'] = savedTlsKey;

  // External internal TLS Secret validates required keys when reachable via server lookup.
  externalTlsSecret = {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: { name: 'operator-tls' },
    data: {
      'ca.crt': createdTls.data['ca.crt'],
      'tls.crt': createdTls.data['tls.crt'],
      'tls.key': createdTls.data['tls.key'],
    },
  };
  const externalTlsRender = await render([
    '--is-upgrade',
    ...serverDryRun,
    '--set',
    'internalTls.existingSecret=operator-tls',
  ]);
  assert.equal(
    find(externalTlsRender, 'Secret', 'fixture-internal-tls'),
    undefined,
  );
  delete externalTlsSecret.data['ca.crt'];
  await assert.rejects(
    render([
      '--is-upgrade',
      ...serverDryRun,
      '--set',
      'internalTls.existingSecret=operator-tls',
    ]),
    /Existing internal TLS Secret operator-tls is missing ca\.crt/,
  );
  delete externalTlsSecret.data;
  await assert.rejects(
    render([
      '--is-upgrade',
      ...serverDryRun,
      '--set',
      'internalTls.existingSecret=operator-tls',
    ]),
    /Existing internal TLS Secret operator-tls is missing ca\.crt/,
  );

  storedSecret.data['operator-note'] =
    Buffer.from('preserve-extra-key').toString('base64');
  const optional = [
    '--set',
    'runtime.enabled=true',
    '--set',
    'runtime.nodeName=trusted-node',
    '--set',
    'web.enabled=true',
    '--set',
    'web.tenantId=tenant-a',
    '--set',
    'web.actorId=actor-a',
  ];
  const enabled = find(
    await render(['--is-upgrade', ...serverDryRun, ...optional]),
    'Secret',
    'fixture-keys',
  );
  for (const [key, value] of Object.entries(storedSecret.data)) {
    assert.equal(enabled.data[key], value);
  }
  assert(enabled.data['runtime-broker-token']);
  assert(enabled.data['runtime-credential-key']);
  assert(enabled.data['web-token']);
  storedSecret = enabled;
  const disabled = find(
    await render(['--is-upgrade', ...serverDryRun]),
    'Secret',
    'fixture-keys',
  );
  assert.deepEqual(disabled.data, enabled.data);
  const external = ['--set', 'credentials.existingSecret=fixture-keys'];
  delete storedSecret.data['runtime-credential-key'];
  retainedRuntime = {
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata: { name: 'fixture-runtime' },
  };
  await assert.rejects(
    render(['--is-upgrade', ...serverDryRun, ...optional]),
    /retained Runtime PVC is missing its credentials/,
  );
  await assert.rejects(
    render([...serverDryRun, ...optional, ...external]),
    /missing runtime-credential-key/,
  );
  storedSecret.data['runtime-credential-key'] =
    enabled.data['runtime-broker-token'];
  storedSecret.data['web-token'] = storedSecret.data['auth-signing-key'];
  await assert.rejects(
    render([...serverDryRun, ...optional, ...external]),
    /web-token must differ/,
  );
  storedSecret = undefined;
  retainedClaim = {
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata: { name: 'data-fixture-mysql-0' },
  };
  await assert.rejects(
    render([...serverDryRun]),
    /retained database PVC exists without its Secret/,
  );
});
