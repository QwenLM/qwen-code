#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const JAVA_PATHS = [
  /^packages\/(managed-agent-server|sdk-java)\//,
  /^scripts\/(check-flyway-migrations\.js|check-failsafe-reports\.js)$/,
  /^\.github\/scripts\/(maven-cache-seed|sdk-java-lock)\.sh$/,
];

const DAEMON_PATHS = [
  /^packages\/sdk-java\/qwencode\/src\/(main|test)\/java\/com\/alibaba\/qwen\/code\/daemon\//,
  /^packages\/acp-bridge\/src\//,
  /^packages\/acp-protocol\/src\//,
  /^packages\/serve\/src\//,
  /^packages\/core\/src\/managed-runtime\//,
  /^scripts\/run-java-daemon-sdk-e2e\.ts$/,
  /^integration-tests\/fake-openai-server\.ts$/,
];

const SHARED_PATHS = [
  /^\.github\/workflows\/(sdk-java|managed-agent-gate)\.yml$/,
  /^\.github\/scripts\/(managed-agent-gate-(scope\.mjs|tier\.sh|unit-shards\.mjs)|configure-maven-mirror\.sh)$/,
];

const BACKGROUND_PATHS = [
  /^packages\/channels\/github\/src\/managed-/,
  /^integration-tests\/helpers\/hosted-/,
  /^integration-tests\/vitest\.hosted\.config\.ts$/,
  /^scripts\/hosted-failsafe-shards\.json$/,
  /^scripts\/(run-managed-agent-server-e2e\.ts|run-managed-pr-watch-e2e\.mjs|run-managed-local-smoke\.mjs|rocketmq-lite-broker\.sh)$/,
];

export const ALL_HOSTED_SHARDS = [
  'workspace',
  'runtime-relay',
  'workflow-extensions',
  'public-workspace',
];

const FULL_SCOPE = Object.freeze({
  eventTransport: 'full',
  hostedShards: ALL_HOSTED_SHARDS,
  hostedFailover: 'full',
});

// Paths outside Java and the bundled CLI runtime that can safely be ignored
// when computing sub-module narrowing for a mixed PR. Anything touching core,
// cli, serve, web-shell, acp-*, build manifests, or scripts fails closed below.
const NON_JAVA_IGNORED_IN_MIXED_PR = [
  /^docs\//,
  /^packages\/(vscode-ide-companion|desktop|mobile-shell|sdk-python)\//,
];

// Strictly isolated scopes whose code has zero dependency on RocketMQ
// EventTransport, Hosted process fault gates, or Hosted failover E2E.
const ZERO_HOSTED_ZERO_ET_PATHS = [
  /^packages\/sdk-java\/qwencode\/src\/(main|test)\/java\/com\/alibaba\/qwen\/code\/cli\//,
  /^packages\/sdk-java\/qwencode\/src\/test\/java\/com\/alibaba\/qwen\/code\/daemon\//,
  /^packages\/sdk-java\/qwencode\/src\/test\/resources\//,
  /^packages\/sdk-java\/client\//,
  /^packages\/sdk-java\/managed-kubernetes-archive\//,
  /^packages\/managed-agent-server\/example\//,
  /^packages\/managed-agent-server\/distribution\//,
  /^packages\/managed-agent-server\/qwen-managed-agent-spring-boot-starter\/src\//,
];

const RUNTIME_SSH_OR_STATIC_PATHS = [
  /^packages\/managed-agent-server\/runtime-(ssh|static)\/src\//,
];

const RUNTIME_EXTERNAL_PATHS = [
  /^packages\/managed-agent-server\/runtime-external\/src\//,
];

const RUNTIME_BROKER_CORE_PATHS = [
  /^packages\/managed-agent-server\/runtime-(broker|local|host|http)\/src\//,
  /^packages\/managed-agent-server\/adapters\/src\/main\/java\/com\/alibaba\/qwen\/code\/runtimebroker\//,
  /^packages\/managed-agent-server\/server\/src\/main\/java\/com\/alibaba\/qwen\/code\/runtimebroker\//,
];

const WORKFLOW_EXT_AND_PUBLIC_PATHS = [
  /^packages\/managed-agent-server\/control-plane\/src\/main\/java\/com\/alibaba\/qwen\/code\/managedagent\/(channel|extensions|memory)\//,
  /^packages\/managed-agent-server\/adapters\/src\/main\/java\/com\/alibaba\/qwen\/code\/managedagent\/(adapter\/memory|adapters\/extensions)\//,
  /^packages\/channels\/github\/src\/managed-/,
];

const AUTOMATION_PATHS = [
  /^packages\/managed-agent-server\/control-plane\/src\/main\/java\/com\/alibaba\/qwen\/code\/managedagent\/automation\//,
];

const WORKSPACE_ARTIFACT_CATALOG_PATHS = [
  /^packages\/managed-agent-server\/control-plane\/src\/main\/java\/com\/alibaba\/qwen\/code\/managedagent\/(workspace|artifact|catalog)\//,
  /^packages\/managed-agent-server\/adapters\/src\/main\/java\/com\/alibaba\/qwen\/code\/managedagent\/adapters\/(workspace|artifact)\//,
];

const EVENT_TRANSPORT_TEST_OR_SCRIPT_PATHS = [
  /^packages\/managed-agent-server\/verification\/src\/test\/java\/com\/alibaba\/qwen\/code\/managedagent\/EventTransport(Broker|MultiNode)Gate\.java$/,
  /^packages\/managed-agent-server\/verification\/src\/test\/event-transport-multi-node-includes\.txt$/,
  /^scripts\/rocketmq-lite-broker\.sh$/,
];

const RUNTIME_BROKER_UNIT_TEST_PATHS = [
  /^packages\/managed-agent-server\/verification\/src\/test\/java\/com\/alibaba\/qwen\/code\/runtimebroker\/.*Test\.java$/,
];

const HOSTED_IT_TEST_RE =
  /^packages\/managed-agent-server\/verification\/src\/test\/java\/(com\/alibaba\/qwen\/code\/managedagent\/(?:.+\/)?Hosted[A-Za-z0-9_]*IT)\.java$/;

const DEFAULT_ROSTER_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../scripts/hosted-failsafe-shards.json',
);

function loadHostedRosterMap(rosterPath = DEFAULT_ROSTER_PATH) {
  try {
    const raw = JSON.parse(readFileSync(rosterPath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const map = new Map();
    for (const [shard, classes] of Object.entries(raw)) {
      if (!ALL_HOSTED_SHARDS.includes(shard) || !Array.isArray(classes)) {
        return null;
      }
      for (const fqcn of classes) {
        map.set(fqcn, shard);
      }
    }
    return map;
  } catch {
    return null;
  }
}

export function managedAgentCoverage(paths) {
  const matches = (patterns) =>
    paths.some(
      (path) => !path.endsWith('.md') && patterns.some((re) => re.test(path)),
    );

  if (matches(SHARED_PATHS)) return 'both';

  const java = matches(JAVA_PATHS);
  const daemon = matches(DAEMON_PATHS);
  if (java && daemon) return 'both';
  if (java) return 'java';
  if (daemon) return 'daemon';
  return matches(BACKGROUND_PATHS) ? 'background' : 'none';
}

// Fail-closed sub-module scoping for approval-triggered full runs. Every
// non-markdown changed file must belong to a proven disjoint allowlist to
// narrow any lane; any shared core, POM, migration, workflow, script,
// resource, or unclassified path immediately fails closed to the full suite.
export function managedAgentFullScope(paths, { rosterPath } = {}) {
  const relevant = paths.filter(
    (entry) =>
      typeof entry === 'string' && entry.length > 0 && !entry.endsWith('.md'),
  );
  if (relevant.length === 0)
    return { ...FULL_SCOPE, hostedShards: [...ALL_HOSTED_SHARDS] };

  // A directory-prefix allowlist below would otherwise accept a POM inside it.
  if (relevant.some((file) => /(?:^|\/)pom\.xml$/.test(file)))
    return { ...FULL_SCOPE, hostedShards: [...ALL_HOSTED_SHARDS] };

  let eventTransport = false;
  let hostedFailover = false;
  const hostedShards = new Set();
  let matchedScopedPath = false;
  let hostedRosterMap;

  const any = (patterns, file) => patterns.some((re) => re.test(file));

  for (const file of relevant) {
    if (any(NON_JAVA_IGNORED_IN_MIXED_PR, file)) {
      continue;
    }
    if (any(ZERO_HOSTED_ZERO_ET_PATHS, file)) {
      matchedScopedPath = true;
      continue;
    }
    if (any(RUNTIME_SSH_OR_STATIC_PATHS, file)) {
      matchedScopedPath = true;
      hostedFailover = true;
      hostedShards.add('runtime-relay');
      continue;
    }
    if (any(RUNTIME_EXTERNAL_PATHS, file)) {
      matchedScopedPath = true;
      hostedFailover = true;
      hostedShards.add('runtime-relay');
      hostedShards.add('workflow-extensions');
      continue;
    }
    if (any(RUNTIME_BROKER_CORE_PATHS, file)) {
      matchedScopedPath = true;
      hostedFailover = true;
      for (const shard of ALL_HOSTED_SHARDS) hostedShards.add(shard);
      continue;
    }
    if (any(WORKFLOW_EXT_AND_PUBLIC_PATHS, file)) {
      matchedScopedPath = true;
      hostedFailover = true;
      hostedShards.add('workflow-extensions');
      hostedShards.add('public-workspace');
      continue;
    }
    if (any(AUTOMATION_PATHS, file)) {
      matchedScopedPath = true;
      hostedFailover = true;
      hostedShards.add('workspace');
      hostedShards.add('runtime-relay');
      hostedShards.add('workflow-extensions');
      continue;
    }
    if (any(WORKSPACE_ARTIFACT_CATALOG_PATHS, file)) {
      matchedScopedPath = true;
      hostedFailover = true;
      for (const shard of ALL_HOSTED_SHARDS) hostedShards.add(shard);
      continue;
    }
    if (any(EVENT_TRANSPORT_TEST_OR_SCRIPT_PATHS, file)) {
      matchedScopedPath = true;
      eventTransport = true;
      continue;
    }
    if (any(RUNTIME_BROKER_UNIT_TEST_PATHS, file)) {
      matchedScopedPath = true;
      hostedShards.add('runtime-relay');
      continue;
    }
    const hostedMatch = HOSTED_IT_TEST_RE.exec(file);
    if (hostedMatch) {
      if (hostedRosterMap === undefined) {
        hostedRosterMap = loadHostedRosterMap(rosterPath);
      }
      const fqcn = hostedMatch[1].replaceAll('/', '.');
      const owner = hostedRosterMap?.get(fqcn);
      if (owner) {
        matchedScopedPath = true;
        hostedShards.add(owner);
        continue;
      }
    }

    // Any shared core, pom.xml, SQL migration, workflow, script, contracts,
    // persistence, session, daemon main, or unknown file fails closed.
    return { ...FULL_SCOPE, hostedShards: [...ALL_HOSTED_SHARDS] };
  }

  if (!matchedScopedPath) {
    return { ...FULL_SCOPE, hostedShards: [...ALL_HOSTED_SHARDS] };
  }

  return {
    eventTransport: eventTransport ? 'full' : 'skip',
    hostedShards: ALL_HOSTED_SHARDS.filter((shard) => hostedShards.has(shard)),
    hostedFailover: hostedFailover ? 'full' : 'skip',
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const paths = readFileSync(0, 'utf8').split('\0');
  if (process.argv.includes('--full-scope')) {
    const scope = managedAgentFullScope(paths);
    process.stdout.write(
      `event_transport=${scope.eventTransport}\n` +
        `hosted_shards=${JSON.stringify(scope.hostedShards)}\n` +
        `hosted_failover=${scope.hostedFailover}\n`,
    );
  } else {
    process.stdout.write(`${managedAgentCoverage(paths)}\n`);
  }
}
