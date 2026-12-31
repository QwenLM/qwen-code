import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createManager } from './manager.mjs';

export async function managerFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'runner-manager-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'state'));
  await mkdir(join(dir, 'logs'));
  const config = {
    repo: 'owner/repo',
    poolId: 'trial',
    image: `image@sha256:${'a'.repeat(64)}`,
    slots: 1,
    runnerGroupId: 1,
    labels: ['self-hosted', 'ecs-qwen-ephemeral'],
    cpus: 1,
    memory: '1g',
    pidsLimit: 100,
    ttlSeconds: 2,
    shutdownGraceSeconds: 0,
    minDiskBytes: 0,
    stateDir: join(dir, 'state'),
    logDir: join(dir, 'logs'),
  };
  const calls = [];
  const containers = new Map();
  const networks = new Map();
  let runners = [];
  let runnerCounter = 0;
  let networkCounter = 0;
  let containerCounter = 0;
  let orphanCounter = 0;
  let foreignCounter = 0;
  let failRemove = false;
  let failNetworkRemove = false;
  let failNetworkCreate = false;
  let keepContainerAfterRemove = false;
  let loseJit = false;
  let failDelete = false;
  let deleteStatus = 422;
  let extraRunners = [];
  let rejectFirstDelete = false;
  let jitFailure = null;
  let listFailure = null;
  const layerlessContainers = new Set();
  const goneContainers = new Set();
  const dockerError = (message, stderr) =>
    Object.assign(new Error(message), { exitCode: 1, status: 0, stderr });
  const storageFailure = (id) => {
    if (goneContainers.has(id))
      return dockerError(
        'docker failed (exit 1)',
        `Error response from daemon: No such container: ${id}`,
      );
    if (layerlessContainers.has(id))
      return dockerError(
        'docker failed (exit 1)',
        `Error response from daemon: RWLayer of container ${id} is unexpectedly nil`,
      );
    return null;
  };
  const labelsFromArgs = (args) => {
    const labels = {};
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] !== '--label' || typeof args[i + 1] !== 'string') continue;
      const at = args[i + 1].indexOf('=');
      if (at > 0) labels[args[i + 1].slice(0, at)] = args[i + 1].slice(at + 1);
    }
    return labels;
  };
  const filtersFromArgs = (args) => {
    const filters = [];
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--filter' && typeof args[i + 1] === 'string')
        filters.push(args[i + 1].replace(/^label=/, ''));
    }
    return filters;
  };
  const matchesFilters = (entry, args) =>
    filtersFromArgs(args).every((filter) => {
      const at = filter.indexOf('=');
      if (at < 0) return true;
      return entry.labels[filter.slice(0, at)] === filter.slice(at + 1);
    });
  async function command(program, args, options = {}) {
    calls.push({ program, args, options });
    if (program === 'gh') {
      const path = args.find((v) => v.startsWith('/'));
      if (path.includes('generate-jitconfig')) {
        const body = JSON.parse(options.input);
        const runner = { id: ++runnerCounter, name: body.name };
        if (jitFailure) throw jitFailure();
        runners.push(runner);
        if (loseJit) throw new Error('network failure');
        return JSON.stringify({ runner, encoded_jit_config: 'jit-secret' });
      }
      if (args.includes('DELETE')) {
        if (rejectFirstDelete) {
          rejectFirstDelete = false;
          const error = new Error(`gh failed (exit 1, HTTP ${deleteStatus})`);
          error.status = deleteStatus;
          throw error;
        }
        if (failDelete) {
          const error = new Error(`gh failed (exit 1, HTTP ${deleteStatus})`);
          error.status = deleteStatus;
          throw error;
        }
        const id = Number(path.split('/').pop());
        runners = runners.filter((entry) => entry.id !== id);
        extraRunners = extraRunners.filter((entry) => entry.id !== id);
        return '';
      }
      if (listFailure) throw listFailure();
      if (/\/actions\/runners\/\d+$/.test(path)) {
        const id = Number(path.split('/').pop());
        const found = [...runners, ...extraRunners].find(
          (entry) => entry.id === id,
        );
        if (!found) {
          const error = new Error('gh failed (exit 1, HTTP 404)');
          error.status = 404;
          throw error;
        }
        return JSON.stringify({ ...found, status: found.status ?? 'online' });
      }
      const listed = [...runners, ...extraRunners];
      return JSON.stringify({ total_count: listed.length, runners: listed });
    }
    if (args[0] === 'inspect') {
      if (args.includes('{{json .State}}'))
        return JSON.stringify({ Status: 'running', ExitCode: 0 });
      const entry = containers.get(args[args.length - 1]);
      return `${entry?.labels['qwen.instance'] ?? ''}\n`;
    }
    if (args[0] === 'ps') {
      const matched = [...containers.entries()].filter(([, entry]) =>
        matchesFilters(entry, args),
      );
      if (!matched.length) return '';
      if (args.includes('--format'))
        return `${matched.map(([, entry]) => entry.labels['qwen.slot'] ?? '').join('\n')}\n`;
      return `${matched.map(([id]) => id).join('\n')}\n`;
    }
    if (args[0] === 'network' && args[1] === 'ls') {
      const matched = [...networks.entries()].filter(([, entry]) =>
        matchesFilters(entry, args),
      );
      return matched.length ? `${matched.map(([id]) => id).join('\n')}\n` : '';
    }
    if (args[0] === 'network' && args[1] === 'create') {
      if (failNetworkCreate) throw new Error('network creation failed');
      const id = `network-${++networkCounter}`;
      networks.set(id, { labels: labelsFromArgs(args) });
      return id;
    }
    if (args[0] === 'network' && args[1] === 'rm') {
      if (failNetworkRemove) throw new Error('network removal failed');
      networks.delete(args[args.length - 1]);
      return '';
    }
    if (args[0] === 'network' && args[1] === 'inspect') {
      const entry = networks.get(args[args.length - 1]);
      if (args.some((value) => String(value).includes('qwen.instance')))
        return `${entry?.labels['qwen.instance'] ?? ''}\n`;
      return `${entry?.labels['qwen.slot'] ?? ''}\n`;
    }
    if (args[0] === 'info' && args[2]?.includes('DriverStatus'))
      return `${JSON.stringify(dir)}\n"overlay2"\n[]`;
    if (args[0] === 'info') return `${dir}\n`;
    if (args[0] === 'create') {
      const containerId = ++containerCounter;
      const id = options.env?.DOCKER_HOST?.startsWith('ssh://')
        ? containerId.toString(16).padStart(64, '0')
        : `container-${containerId}`;
      containers.set(id, {
        labels: labelsFromArgs(args),
        network: args[args.indexOf('--network') + 1],
      });
      return id;
    }
    if (args[0] === 'logs') {
      const failure = storageFailure(args[args.length - 1]);
      if (failure) throw failure;
      return 'runner log';
    }
    if (args[0] === 'cp') {
      const failure = storageFailure(String(args[1]).split(':')[0]);
      if (failure) throw failure;
      return '';
    }
    if (args[0] === 'rm') {
      const failure = storageFailure(args[args.length - 1]);
      if (failure) {
        // A daemon-dropped container also disappears from later ps calls.
        if (goneContainers.has(args[args.length - 1]))
          containers.delete(args[args.length - 1]);
        throw failure;
      }
      if (failRemove) throw new Error('docker unavailable');
      if (!keepContainerAfterRemove) containers.delete(args[args.length - 1]);
      return '';
    }
    if (args[0] === 'wait') return '0\n';
    if (args[0] === 'start') return '';
    return '';
  }
  return {
    config,
    calls,
    command,
    sleep: async () => {},
    addForeignNetwork(labels) {
      const id = `network-foreign-${++foreignCounter}`;
      networks.set(id, { labels });
      return id;
    },
    networkIds: () => [...networks.keys()],
    containerNetworkSlot: (id) =>
      networks.get(containers.get(id)?.network)?.labels['qwen.slot'],
    setFailRemove: (v) => {
      failRemove = v;
    },
    setLoseJit: (v) => {
      loseJit = v;
    },
    setFailNetworkRemove: (v) => {
      failNetworkRemove = v;
    },
    setFailNetworkCreate: (v) => {
      failNetworkCreate = v;
    },
    setKeepContainerAfterRemove: (v) => {
      keepContainerAfterRemove = v;
    },
    setFailDelete: (v, status = 422) => {
      failDelete = v;
      deleteStatus = status;
    },
    setJitStatus: (status) => {
      jitFailure = () =>
        Object.assign(new Error('gh failed (exit 1)'), {
          status,
        });
    },
    setListStatus: (status) => {
      listFailure = () =>
        Object.assign(new Error('gh failed (exit 1)'), {
          status,
        });
    },
    setRunner: (value) => {
      runners = [
        'status' in value
          ? { busy: false, ...value }
          : { status: 'offline', busy: false, ...value },
      ];
    },
    setExtraRunners: (values) => {
      extraRunners = values.map((value) => ({
        status: 'offline',
        busy: false,
        ...value,
      }));
    },
    runnerList: () => [...runners, ...extraRunners],
    setRejectFirstDelete: (status = 422) => {
      rejectFirstDelete = true;
      deleteStatus = status;
    },
    addOrphanContainer(labels) {
      const id = `container-orphan-${orphanCounter++}`;
      containers.set(id, { labels });
      return id;
    },
    setLayerless: (id) => {
      layerlessContainers.add(id);
    },
    setGone: (id) => {
      goneContainers.add(id);
    },
    removeContainerRecord: (id) => {
      containers.delete(id);
    },
  };
}

export async function leaveFleetSlot(t) {
  const f = await managerFixture(t);
  f.setFailRemove(true);
  const previous = createManager(f.config, {
    ...f,
    fleetNodeId: 'a',
    async command(program, args, options) {
      if (args[0] === 'start') previous.stop();
      return f.command(program, args, options);
    },
  });
  let timedOut = false;
  const watchdog = setTimeout(() => {
    timedOut = true;
    previous.stop();
  }, 5_000);
  await previous.start().finally(() => clearTimeout(watchdog));
  assert.ok(!timedOut, 'fleet slot did not start within 5 seconds');
  assert.equal(f.networkIds().length, 1);
  assert.equal(f.runnerList().length, 1);
  assert.match(
    f.runnerList()[0].name,
    /^ecs-qwen-fleet-[0-9a-f]{32}-01-[0-9a-f]{8}$/,
  );
  f.calls.length = 0;
  return f;
}
