/* global Buffer, console, process */
import { createServer } from 'node:http';
import { readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function createUpgradeServer({ inspect, upgrade, origin, file }) {
  let state;
  function save(next) {
    writeFileSync(`${file}.tmp`, JSON.stringify(next), {
      mode: 0o600,
      flush: true,
    });
    renameSync(`${file}.tmp`, file);
    state = next;
  }
  try {
    state = JSON.parse(readFileSync(file, 'utf8'));
    if (!['failed', 'succeeded'].includes(state.phase)) {
      console.error(
        'Managed upgrade interrupted at %s; marking failed',
        state.phase,
      );
      save({ ...state, phase: 'failed' });
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    state = { phase: 'idle', target: null };
  }
  const locked = () => !['idle', 'succeeded'].includes(state.phase);
  async function run(version) {
    try {
      await upgrade(version, async (phase) => save({ ...state, phase }));
      const { current } = await inspect({ installedOnly: true });
      if (current !== version) throw new Error('Installed version mismatch');
      save({ current, phase: 'succeeded', target: version });
    } catch {
      console.error('Managed upgrade failed at %s', state.phase);
      save({ ...state, phase: 'failed' });
    }
  }
  return createServer({ requestTimeout: 15000 }, async (req, res) => {
    function reply(code, data) {
      res.writeHead(code, {
        'Cache-Control': 'no-store',
        'Content-Type': 'application/json',
      });
      res.end(JSON.stringify(data));
    }
    const { headers, method, url } = req;
    if (headers['x-managed-admin'] !== '1') return reply(403);
    try {
      const snapshot = state;
      if (method === 'GET' && url === '/managed-upgrade/v1/status') {
        let versions;
        if (!locked()) {
          try {
            versions = await inspect();
          } catch (error) {
            if (snapshot.phase !== 'succeeded') throw error;
            const { current } = await inspect({ installedOnly: true });
            if (current !== snapshot.target) throw error;
            versions = { current, discoveryFailed: true };
          }
        }
        return reply(200, {
          ...state,
          available: null,
          ...(snapshot === state && versions),
        });
      }
      if (method !== 'POST' || url !== '/managed-upgrade/v1/apply')
        return reply(404);
      if (
        !origin ||
        headers.origin !== origin ||
        headers['x-managed-upgrade'] !== '1' ||
        headers['content-type'] !== 'application/json'
      )
        return reply(403);
      if (locked()) return reply(409);
      let body = '';
      for await (const chunk of req) {
        if (Buffer.byteLength(body) + chunk.length > 256) return reply(413);
        body += chunk;
      }
      let version;
      try {
        ({ version } = JSON.parse(body));
      } catch {
        return reply(400);
      }
      const { current, available } = await inspect();
      // A competing upgrade may already have finished while inspection awaited I/O.
      if (!available || version !== available || state !== snapshot)
        return reply(409);
      save({ phase: 'preflight', current, target: version });
      reply(202);
      void run(version).catch(() => process.exit(1));
    } catch {
      console.error(
        'Managed upgrade request failed: %s %s',
        req.method,
        req.url,
      );
      if (!res.headersSent) reply(503);
    }
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  const { inspect, upgrade } = await import('./managed-upgrade-runner.mjs');
  if (
    process.env.LISTEN_PID !== String(process.pid) ||
    process.env.LISTEN_FDS !== '1'
  )
    throw new Error('Requires systemd socket activation');
  createUpgradeServer({
    inspect,
    upgrade,
    origin: process.env.MANAGED_UPGRADE_ORIGIN,
    file: '/var/lib/qwen-managed-upgrade/state.json',
  }).listen({ fd: 3 });
}
