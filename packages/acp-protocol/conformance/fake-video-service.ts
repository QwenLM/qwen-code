/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { writeFile } from 'node:fs/promises';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { TEST_TLS_CERT, TEST_TLS_KEY } from './test-tls-cert.js';

// Only the header of an MP4 file, which is what a child can check.
const VIDEO = Buffer.from('\0\0\0\x18ftypisom\0\0\x02\0isomiso2', 'latin1');

export interface FakeVideoService {
  readonly baseUrl: string;
  /** Its certificate, for `NODE_EXTRA_CA_CERTS`. */
  readonly caFile: string;
  close(): Promise<void>;
}

/** An OpenAI Videos service over HTTPS whose videos are ready at once. */
export async function startFakeVideoService(
  dir: string,
): Promise<FakeVideoService> {
  const caFile = path.join(dir, 'video-service.pem');
  await writeFile(caFile, TEST_TLS_CERT);

  const server = https.createServer(
    { cert: TEST_TLS_CERT, key: TEST_TLS_KEY },
    (req, res) => {
      req.resume();
      const request = `${req.method} ${req.url}`;
      if (request === 'GET /v1/videos/video_1/content') {
        res.writeHead(200, { 'content-type': 'video/mp4' }).end(VIDEO);
      } else if (
        request === 'POST /v1/videos' ||
        request === 'GET /v1/videos/video_1'
      ) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'video_1', status: 'completed' }));
      } else {
        res.writeHead(404).end();
      }
    },
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `https://127.0.0.1:${port}/v1`,
    caFile,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
