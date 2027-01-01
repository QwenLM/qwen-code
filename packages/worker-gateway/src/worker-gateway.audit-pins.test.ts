/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { isDirectCliEntry } from './cli.js';
import {
  filterOutgoingHeaders,
  isValidConnectionId,
  isValidWorkerSuccessStatus,
  parseReplyStatus,
  readBoundedBody,
  writeJson,
} from './http-utils.js';
import { createWorkerGateway } from './index.js';
import { actorHeaders, postJson } from './test-helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      // Ignore cleanup errors.
    }
  }
});

async function startHttpServer(
  handler: http.RequestListener,
): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind test server'));
        return;
      }
      resolve(addr.port);
    });
  });
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

describe('Worker Gateway audit pins (HTTP utils, WSS guards, long-poll status, CLI entry)', () => {
  it('bounds outgoing headers to 64 entries and 8 KiB values, and blocks prototype keys', () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < 70; i++) {
      many[`x-header-${i}`] = `v-${i}`;
    }
    const capped = filterOutgoingHeaders(many);
    expect(Object.keys(capped)).toHaveLength(64);
    expect(capped['x-header-63']).toBe('v-63');
    expect(Object.hasOwn(capped, 'x-header-64')).toBe(false);

    // 8 KiB value boundary in both ASCII and multi-byte UTF-8.
    const bounded = filterOutgoingHeaders({
      'x-ascii-ok': 'a'.repeat(8192),
      'x-ascii-over': 'a'.repeat(8193),
      'x-utf8-ok': 'é'.repeat(4096),
      'x-utf8-over': 'é'.repeat(4097),
    });
    expect(Object.hasOwn(bounded, 'x-ascii-ok')).toBe(true);
    expect(Object.hasOwn(bounded, 'x-ascii-over')).toBe(false);
    expect(Object.hasOwn(bounded, 'x-utf8-ok')).toBe(true);
    expect(Object.hasOwn(bounded, 'x-utf8-over')).toBe(false);

    const protoHeaders: Record<string, string> = {
      constructor: 'blocked-constructor',
      prototype: 'blocked-prototype',
      'x-constructor': 'allowed-x-constructor',
      'x-ok': 'ok',
      location: 'https://evil.example/x',
      'set-cookie': 'sid=evil',
      'x-crlf': 'line1\r\nline2',
    };
    Object.defineProperty(protoHeaders, '__proto__', {
      value: 'blocked-proto',
      enumerable: true,
    });
    const sanitized = filterOutgoingHeaders(protoHeaders);
    expect(Object.hasOwn(sanitized, 'constructor')).toBe(false);
    expect(Object.hasOwn(sanitized, 'prototype')).toBe(false);
    expect(Object.hasOwn(sanitized, '__proto__')).toBe(false);
    expect(Object.hasOwn(sanitized, 'location')).toBe(false);
    expect(Object.hasOwn(sanitized, 'set-cookie')).toBe(false);
    expect(Object.hasOwn(sanitized, 'x-crlf')).toBe(false);
    expect(sanitized['x-constructor']).toBe('allowed-x-constructor');
    expect(sanitized['x-ok']).toBe('ok');

    // Header values Node rejects outside tab / 0x20-0x7E / 0x80-0xFF are dropped instead of crashing writeHead.
    const specialValues = filterOutgoingHeaders({
      'x-soh': 'bad\x01value',
      'x-del': 'bad\x7fvalue',
      'x-above-latin1': 'bad\u0100value',
      'x-tab-ok': 'left\tright',
      'x-latin1-ok': 'café',
    });
    expect(Object.hasOwn(specialValues, 'x-soh')).toBe(false);
    expect(Object.hasOwn(specialValues, 'x-del')).toBe(false);
    expect(Object.hasOwn(specialValues, 'x-above-latin1')).toBe(false);
    expect(specialValues['x-tab-ok']).toBe('left\tright');
    expect(specialValues['x-latin1-ok']).toBe('café');
  });

  it('rejects all Unicode control/format/separator characters in connectionId and parses reply statuses strictly', () => {
    for (const bad of [
      '',
      'a'.repeat(65),
      'bad\nid',
      'bad\tid',
      'bad\u0000id',
      'bad\u007fid',
      'bad\u0085id',
      'bad\u009fid',
      'bad\u2028id',
      'bad\u2029id',
      'bad\u202eid',
      'bad\ud800id',
      '\u2028conn-1',
      'conn-1\n',
      // ZWJ-composed emoji contains U+200D (Format, \p{Cf}) and is rejected by policy.
      'conn-👨‍👩‍👧',
    ]) {
      expect(isValidConnectionId(bad)).toBe(false);
    }
    for (const good of [
      'conn-1',
      'a'.repeat(64),
      'conn with space',
      '连接-中文',
      'conn-🚀',
    ]) {
      expect(isValidConnectionId(good)).toBe(true);
    }

    expect(parseReplyStatus(200)).toBe(200);
    expect(parseReplyStatus(404)).toBe(404);
    expect(parseReplyStatus(250)).toBe(250);
    for (const invalid of [
      undefined,
      null,
      '200',
      true,
      {},
      200.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      expect(parseReplyStatus(invalid)).toBe(502);
    }

    expect(isValidWorkerSuccessStatus(200)).toBe(true);
    expect(isValidWorkerSuccessStatus(299)).toBe(true);
    expect(isValidWorkerSuccessStatus(199)).toBe(false);
    expect(isValidWorkerSuccessStatus(300)).toBe(false);
    expect(isValidWorkerSuccessStatus(200.5)).toBe(false);
  });

  it('clamps invalid writeJson status codes to 502 and preserves valid statuses', async () => {
    const server = await startHttpServer((req, res) => {
      const requested = Number(
        new URL(req.url ?? '/', 'http://x').searchParams.get('status'),
      );
      writeJson(res, requested, { statusRequested: requested });
    });
    cleanups.push(() => server.close());

    for (const invalid of [999, 600, 1000, 99, 200.5, Number.NaN]) {
      const res = await fetch(
        `${server.url}/?status=${encodeURIComponent(String(invalid))}`,
      );
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({
        statusRequested: Number.isNaN(invalid) ? null : invalid,
      });
    }
    for (const valid of [200, 201, 404, 503]) {
      const res = await fetch(`${server.url}/?status=${valid}`);
      expect(res.status).toBe(valid);
    }
  });

  it('removes all listeners from readBoundedBody after a successful read', async () => {
    const events = ['data', 'end', 'error', 'aborted', 'close'] as const;
    const server = await startHttpServer((req, res) => {
      const before = Object.fromEntries(
        events.map((ev) => [ev, req.listenerCount(ev)]),
      );
      void readBoundedBody(req, 1024).then(
        (buf) => {
          const after = Object.fromEntries(
            events.map((ev) => [ev, req.listenerCount(ev)]),
          );
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({ before, after, body: buf.toString('utf8') }),
          );
        },
        (error: unknown) => {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        },
      );
    });
    cleanups.push(() => server.close());

    const res = await fetch(`${server.url}/`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'listener-cleanup-check',
    });
    expect(res.status).toBe(200);
    const payload = (await res.json()) as {
      before: Record<string, number>;
      after: Record<string, number>;
      body: string;
    };
    expect(payload.body).toBe('listener-cleanup-check');
    for (const ev of events) {
      expect(payload.after[ev]).toBe(payload.before[ev]);
    }
  });

  it('removes all listeners from readBoundedBody after a failed read', async () => {
    const events = ['data', 'end', 'error', 'aborted', 'close'] as const;
    const server = await startHttpServer((req, res) => {
      const before = Object.fromEntries(
        events.map((ev) => [ev, req.listenerCount(ev)]),
      );
      void readBoundedBody(req, 2).catch((error: unknown) => {
        const after = Object.fromEntries(
          events.map((ev) => [ev, req.listenerCount(ev)]),
        );
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            before,
            after,
            code:
              error && typeof error === 'object' && 'code' in error
                ? (error as { code?: unknown }).code
                : undefined,
          }),
        );
      });
    });
    cleanups.push(() => server.close());

    const payload = await new Promise<{
      before: Record<string, number>;
      after: Record<string, number>;
      code?: unknown;
    }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: server.port,
          path: '/',
          method: 'POST',
          headers: { 'transfer-encoding': 'chunked' },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            try {
              resolve(
                JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
                  before: Record<string, number>;
                  after: Record<string, number>;
                  code?: unknown;
                },
              );
            } catch (err) {
              reject(err);
            }
          });
        },
      );
      req.once('error', reject);
      req.write('too-long');
      req.end();
    });
    expect(payload.code).toBe('payload_too_large');
    for (const ev of events) {
      expect(payload.after[ev]).toBe(payload.before[ev]);
    }
  });

  it('rejects chunked uploads destroyed mid-stream with request_aborted and cleans listeners', async () => {
    const events = ['data', 'end', 'error', 'aborted', 'close'] as const;
    let markObserved: (value: {
      before: Record<string, number>;
      after: Record<string, number>;
      code?: unknown;
    }) => void = () => {};
    const observedPromise = new Promise<{
      before: Record<string, number>;
      after: Record<string, number>;
      code?: unknown;
    }>((resolve) => {
      markObserved = resolve;
    });
    const server = await startHttpServer((req) => {
      const before = Object.fromEntries(
        events.map((ev) => [ev, req.listenerCount(ev)]),
      );
      void readBoundedBody(req, 1024).then(
        () => {
          markObserved({ before, after: before, code: 'unexpected_resolve' });
        },
        (error: unknown) => {
          const after = Object.fromEntries(
            events.map((ev) => [ev, req.listenerCount(ev)]),
          );
          markObserved({
            before,
            after,
            code:
              error && typeof error === 'object' && 'code' in error
                ? (error as { code?: unknown }).code
                : undefined,
          });
        },
      );
    });
    cleanups.push(() => server.close());

    const socket = net.connect(server.port, '127.0.0.1', () => {
      socket.write(
        'POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhe',
      );
      setTimeout(() => socket.destroy(), 20);
    });
    socket.on('error', () => {
      // Client-side destroy produces expected socket errors.
    });

    const payload = await Promise.race([
      observedPromise,
      new Promise<never>((_resolve, reject) =>
        setTimeout(
          () => reject(new Error('readBoundedBody did not settle on abort')),
          3000,
        ),
      ),
    ]);
    expect(payload.code).toBe('request_aborted');
    for (const ev of events) {
      expect(payload.after[ev]).toBe(payload.before[ev]);
    }
  });

  it('strips control/BiDi characters from pairing display name, platform, and client version', async () => {
    const gateway = await createWorkerGateway({
      dbPath: ':memory:',
      providerToken: 'java-provider-secret',
      managementToken: 'mgmt-secret',
      sweepIntervalMs: 0,
    });
    cleanups.push(() => gateway.close());

    const started = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/pairing/start`,
      {
        displayName: 'Evil\u202eName\x1b',
        platform: 'lin\u2066ux\u200b',
        clientVersion: '0.35.0\u202e\x1b[31m',
        protocolVersion: 1,
      },
    );
    expect(started.status).toBe(200);
    const pairingId = String(started.json['pairingId']);
    const deviceCode = String(started.json['deviceCode']);
    expect(pairingId.length).toBeGreaterThan(0);
    const polled = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/pairing/poll`,
      { deviceCode },
    );
    expect(polled.status).toBe(200);
    expect(polled.json['status']).toBe('pending');
    expect(polled.json['displayName']).toBe('EvilName');

    // Approve so the sanitized platform/clientVersion become observable through
    // the node list (pairing responses only echo displayName).
    const approved = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/device-codes/approve`,
      { userCode: started.json['userCode'] },
      actorHeaders('tenant-clean', 'alice', 'mgmt-secret'),
    );
    expect(approved.status).toBe(200);
    const enrolled = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/pairing/poll`,
      { deviceCode },
    );
    expect(enrolled.status).toBe(200);
    expect(enrolled.json['status']).toBe('approved');
    const nodesRes = await fetch(
      `${gateway.publicUrl}/v1/personal-workers/nodes?includeRevoked=true`,
      { headers: actorHeaders('tenant-clean', 'alice', 'mgmt-secret') },
    );
    expect(nodesRes.status).toBe(200);
    const nodeList = (await nodesRes.json()) as {
      nodes: Array<Record<string, unknown>>;
    };
    const saved = nodeList.nodes.find(
      (node) => String(node['nodeId']) === String(enrolled.json['nodeId']),
    );
    expect(saved?.['displayName']).toBe('EvilName');
    expect(saved?.['platform']).toBe('linux');
    expect(saved?.['clientVersion']).toBe('0.35.0[31m');
    const serializedNodes = JSON.stringify(nodeList);
    for (const codePoint of [
      0x061c, 0x200b, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e,
      0x2060, 0x2066, 0x2067, 0x2068, 0x2069, 0xfeff, 0x1b,
    ]) {
      expect(serializedNodes).not.toContain(String.fromCharCode(codePoint));
    }

    const fallback = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/pairing/start`,
      {
        displayName: '',
        platform: '\u202eEvilPlatform',
        clientVersion: '0.35.0',
        protocolVersion: 1,
      },
    );
    expect(fallback.status).toBe(200);
    const fallbackPolled = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/pairing/poll`,
      { deviceCode: String(fallback.json['deviceCode']) },
    );
    expect(fallbackPolled.status).toBe(200);
    expect(fallbackPolled.json['displayName']).toBe('EvilPlatform');
  });

  it('preserves joined emoji (ZWJ and TAG sequences) in display names', async () => {
    const gateway = await createWorkerGateway({
      dbPath: ':memory:',
      providerToken: 'java-provider-secret',
      managementToken: 'mgmt-secret',
      sweepIntervalMs: 0,
    });
    cleanups.push(() => gateway.close());

    // 👩‍💻 relies on ZWJ; 🏴󠁧󠁢󠁳󠁣󠁴󠁿 relies on TAG code points.
    const joinedEmoji = '\u{1F469}\u200D\u{1F4BB}';
    const tagFlag =
      '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}';
    const started = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/pairing/start`,
      {
        displayName: `Alice ${joinedEmoji} ${tagFlag}`,
        platform: 'darwin',
        protocolVersion: 1,
      },
    );
    expect(started.status).toBe(200);
    const polled = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/pairing/poll`,
      { deviceCode: String(started.json['deviceCode']) },
    );
    expect(polled.status).toBe(200);
    expect(polled.json['displayName']).toBe(`Alice ${joinedEmoji} ${tagFlag}`);
  });

  it('closes WSS handshake with 4400 on control-character connectionId and pins HTTP long-poll reply status fallback', async () => {
    const gateway = await createWorkerGateway({
      dbPath: ':memory:',
      providerToken: 'java-provider-secret',
      managementToken: 'mgmt-secret',
      sweepIntervalMs: 0,
    });
    cleanups.push(() => gateway.close());

    const tok = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/enrollment-tokens`,
      { displayName: 'PinBox' },
      actorHeaders('tenant-p', 'alice', 'mgmt-secret'),
    );
    const enrolled = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/enroll`,
      {
        enrollmentToken: tok.json['enrollmentToken'],
        protocolVersion: 1,
      },
    );
    const nodeId = String(enrolled.json['nodeId']);
    const deviceToken = String(enrolled.json['deviceToken']);

    // HTTP poll validates the raw connectionId before trimming, rejecting leading/trailing controls.
    for (const badConn of ['\u2028conn-1', 'conn-1\n']) {
      const res = await postJson(
        `${gateway.publicUrl}/v1/worker/v1/poll`,
        { connectionId: badConn, waitMillis: 0 },
        { Authorization: `Bearer ${deviceToken}` },
      );
      expect(res.status).toBe(400);
      expect((res.json['error'] as Record<string, unknown>)['code']).toBe(
        'invalid_connection_id',
      );
    }
    const spacedConn = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/poll`,
      { connectionId: ' conn-1 ', waitMillis: 0 },
      { Authorization: `Bearer ${deviceToken}` },
    );
    expect(spacedConn.status).toBe(200);

    // WSS hello validates the raw connectionId before trimming, closing with 4400.
    const wsUrl =
      gateway.publicUrl.replace(/^http/, 'ws') + '/v1/worker/v1/stream';
    for (const badConn of ['bad\u0085id', '\u2028conn-1', 'conn-1\n']) {
      const badWs = new WebSocket(wsUrl, {
        headers: { Authorization: `Bearer ${deviceToken}` },
      });
      const closeInfo = await new Promise<{ code: number; reason: string }>(
        (resolve, reject) => {
          const timer = setTimeout(() => {
            badWs.terminate();
            reject(
              new Error('Expected WSS close 4400 for invalid connectionId'),
            );
          }, 2000);
          badWs.once('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
          badWs.once('open', () => {
            badWs.send(
              JSON.stringify({
                type: 'hello',
                connectionId: badConn,
                agentBootId: 'ab',
                hostBootId: 'hb',
                protocolVersion: 1,
                clientVersion: '0.31.0',
                platform: 'linux',
                capabilities: [],
                allowedRoots: [],
              }),
            );
          });
          badWs.once('close', (code, reasonBuf) => {
            clearTimeout(timer);
            resolve({ code, reason: reasonBuf.toString('utf8') });
          });
        },
      );
      expect(closeInfo.code).toBe(4400);
      expect(closeInfo.reason).toBe('invalid_connection_id');
    }

    // HTTP long-poll reply omitting status must surface as 502 to the relay waiter.
    const pollPromise = postJson(
      `${gateway.publicUrl}/v1/worker/v1/poll`,
      {
        connectionId: 'poll-conn-pin',
        protocolVersion: 1,
        maxItems: 4,
        waitMillis: 5000,
      },
      { Authorization: `Bearer ${deviceToken}` },
    );
    await new Promise((r) => setTimeout(r, 40));
    const relayPromise = gateway.relayCoordinator.send('tenant-p', nodeId, {
      kind: 'RUNTIME_HTTP',
      method: 'POST',
      path: '/internal/managed-runtime/v3/executions',
      headers: {},
      body: '{}',
      timeoutMs: 5000,
    });
    const pollRes = await pollPromise;
    expect(pollRes.status).toBe(200);
    const requests = pollRes.json['requests'] as Array<Record<string, unknown>>;
    expect(requests).toHaveLength(1);

    const replyNoStatus = await postJson(
      `${gateway.publicUrl}/v1/worker/v1/requests/${String(requests[0]!['requestId'])}:reply`,
      {
        connectionId: 'poll-conn-pin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true }),
      },
      { Authorization: `Bearer ${deviceToken}` },
    );
    expect(replyNoStatus.status).toBe(200);
    expect(replyNoStatus.json['accepted']).toBe(true);
    const relayed = await relayPromise;
    expect(relayed.status).toBe(502);
  });

  it('detects symlinked CLI entrypoints through realpath resolution', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-cli-entry-'));
    try {
      const target = path.join(tmpDir, 'cli-target.mjs');
      const link = path.join(tmpDir, 'cli-link.mjs');
      fs.writeFileSync(target, '// test target\n');
      fs.symlinkSync(target, link);

      const moduleUrl = pathToFileURL(target).href;
      expect(isDirectCliEntry(target, moduleUrl)).toBe(true);
      expect(isDirectCliEntry(link, moduleUrl)).toBe(true);
      expect(isDirectCliEntry(path.join(tmpDir, 'other.mjs'), moduleUrl)).toBe(
        false,
      );
      expect(isDirectCliEntry(undefined, moduleUrl)).toBe(false);
      // Sanity check with a real file URL produced by fileURLToPath.
      expect(fileURLToPath(moduleUrl)).toBe(target);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
