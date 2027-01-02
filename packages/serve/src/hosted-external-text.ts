/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { runHostedHarnessTextTurn } from './hosted-harness-model.js';
import {
  parseHostedModelSelection,
  type HostedModelSelection,
} from './hosted-model-selection.js';

interface Target {
  tenant: string;
  actor: string;
  sessionId: string;
  turnId: string;
  promptId: string;
  messageId: string;
  modelId: string;
  revision: number;
  modelSelection: unknown;
  requestDigest: string;
  path: string;
  scopeRevision: string;
  sha256: string;
}

function validPath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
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
  if (!target || typeof target !== 'object' || Array.isArray(target))
    throw new Error('External text dispatch blocked.');
  const expected = {
    tenant: target.tenant,
    actor: target.actor,
    sessionId: target.sessionId,
    turnId: target.turnId,
    promptId: target.promptId,
    messageId: target.messageId,
    modelId: target.modelId,
    revision: target.revision,
    modelSelection: target.modelSelection,
    requestDigest: target.requestDigest,
    path: target.path,
    scopeRevision: target.scopeRevision,
    sha256: target.sha256,
  };
  let modelSelection: HostedModelSelection | undefined;
  try {
    modelSelection = parseHostedModelSelection(expected.modelSelection);
  } catch {
    throw new Error('External text dispatch blocked.');
  }
  if (
    source !== 'fresh' ||
    modelSelection?.hostCatalog !== true ||
    modelSelection.modelId !== expected.modelId ||
    modelSelection.revision !== expected.revision ||
    ![
      expected.tenant,
      expected.actor,
      expected.sessionId,
      expected.turnId,
      expected.promptId,
      expected.messageId,
      expected.modelId,
      expected.requestDigest,
      expected.sha256,
      expected.scopeRevision,
    ].every((value) => typeof value === 'string' && value.trim()) ||
    !/^ext:[a-f0-9-]{36}$/u.test(expected.messageId) ||
    !Number.isSafeInteger(expected.revision) ||
    expected.revision < 1 ||
    !/^sha256:[a-f0-9]{64}$/u.test(expected.requestDigest) ||
    !/^[a-f0-9]{64}$/u.test(expected.sha256) ||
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
      target: { ...expected, modelSelection },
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
    modelSelection,
    history: [],
    prompt: '',
    maxRounds: 1,
    attachmentParts: [
      { text: `Attached file ${JSON.stringify(expected.path)} (text/plain):` },
      { text },
    ],
  });
}
