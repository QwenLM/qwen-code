/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { runHostedHarnessTextTurn } from './hosted-harness-model.js';

interface Target {
  tenant: string;
  actor: string;
  sessionId: string;
  turnId: string;
  promptId: string;
  messageId: string;
  modelId: string;
  revision: number;
  requestDigest: string;
  path: string;
  scopeRevision: string;
  sha256: string;
}

function validPath(path: string) {
  return (
    path.length <= 1024 &&
    !/^[a-z]:|[\\\p{Cc}\p{Cs}]/iu.test(path) &&
    path
      .split('/')
      .every(
        (part) =>
          part &&
          !/^(?:\.|\.\.|\.git|\.qwen-child-workspaces)$|^\.qwen-managed-/iu.test(
            part,
          ),
      )
  );
}

// Only the authenticated SQL take may supply a delivery. Never parse it from prompt blocks.
export async function runHostedExternalText(
  target: Target,
  cwd: string,
  signal: AbortSignal,
  source: 'fresh' | 'recovery',
  take: () => Promise<unknown>,
) {
  const expected = { ...target };
  if (
    source !== 'fresh' ||
    ![
      expected.tenant,
      expected.actor,
      expected.sessionId,
      expected.turnId,
      expected.promptId,
      expected.modelId,
    ].every((id) => typeof id === 'string' && id.trim()) ||
    !/^ext:[a-f0-9-]{36}$/u.test(expected.messageId) ||
    !Number.isSafeInteger(expected.revision) ||
    expected.revision < 1 ||
    !/^sha256:[a-f0-9]{64}$/u.test(expected.requestDigest) ||
    !/^[a-f0-9]{64}$/u.test(expected.scopeRevision) ||
    !validPath(expected.path)
  )
    throw new Error('External text dispatch blocked.');
  signal.throwIfAborted();
  const delivery = await take();
  if (
    !delivery ||
    typeof delivery !== 'object' ||
    !('snapshot' in delivery) ||
    !delivery.snapshot ||
    typeof delivery.snapshot !== 'object' ||
    !('text' in delivery.snapshot)
  )
    throw new Error('Invalid external text delivery.');
  const { text } = delivery.snapshot;
  if (
    typeof text !== 'string' ||
    !text ||
    text.length > 24576 ||
    /[\0\p{Cs}]/u.test(text) ||
    Buffer.byteLength(text) > 24576 ||
    createHash('sha256').update(text).digest('hex') !== expected.sha256 ||
    !isDeepStrictEqual(delivery, {
      target: expected,
      snapshot: {
        type: 'external-text/1',
        requestDigest: expected.requestDigest,
        path: expected.path,
        name: expected.path.split('/').at(-1),
        scopeRevision: expected.scopeRevision,
        sha256: expected.sha256,
        mimeType: 'text/plain',
        byteLength: Buffer.byteLength(text),
        text,
      },
    })
  )
    throw new Error('Invalid external text delivery.');
  signal.throwIfAborted();
  return runHostedHarnessTextTurn({
    cwd,
    signal,
    sessionId: expected.sessionId,
    promptId: expected.promptId,
    modelSelection: { modelId: expected.modelId, revision: expected.revision },
    history: [],
    prompt: '',
    maxRounds: 1,
    attachmentParts: [
      { text: `Attached file ${JSON.stringify(expected.path)} (text/plain):` },
      { text },
    ],
  });
}
