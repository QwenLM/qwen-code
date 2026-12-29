/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function writeChainedTranscript(
  filePath,
  sid,
  cwd,
  count,
  { forceDense = false } = {},
) {
  const fd = fs.openSync(filePath, 'w');
  let prev = null;
  let branchParent = null;
  let buf = '';
  for (let i = 0; i < count; i += 1) {
    const uuid = randomUUID();
    const isUser = i === 0;
    // Two final sibling assistant records sharing one parent make the cold
    // preflight decline deterministically with zero compact spawns, keeping
    // the exact record/UUID count while routing both arms through dense index.
    const parentUuid =
      forceDense && count >= 4 && i === count - 1 ? branchParent : prev;
    const rec = {
      uuid,
      parentUuid,
      sessionId: sid,
      timestamp: `2026-12-04T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
      type: isUser ? 'user' : 'assistant',
      ...(isUser ? { provenance: 'real_user' } : {}),
      cwd,
      message: {
        role: isUser ? 'user' : 'model',
        parts: [{ text: isUser ? 'first prompt' : `reply-${i}` }],
      },
    };
    buf += `${JSON.stringify(rec)}\n`;
    if (buf.length >= 256 * 1024) {
      fs.writeSync(fd, buf);
      buf = '';
    }
    if (i === count - 3) branchParent = uuid;
    prev = uuid;
  }
  if (buf.length > 0) fs.writeSync(fd, buf);
  fs.closeSync(fd);
}

export const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
export const scriptPath = path.join(
  repoRoot,
  'scripts/bench-transcript-index.mjs',
);
export const coreDistReader = path.join(
  repoRoot,
  'packages/core/dist/src/services/session-transcript-reader.js',
);
export const hasHelper =
  fs.existsSync(coreDistReader) &&
  fs.existsSync(
    path.join(
      repoRoot,
      `packages/core/vendor/session-scan/${process.arch}-${process.platform}/qwen-session-scan`,
    ),
  );
