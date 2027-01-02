/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Response } from 'express';
import { z } from 'zod';
import {
  PROMPT_IDEMPOTENCY_KEY_MAX_LENGTH,
  type findPromptReceipt,
} from './session-prompt-admission.js';

const callerId = z.uuidv4().lowercase();

export function readPromptIdentity(
  body: Record<string, unknown>,
  res: Response,
) {
  const promptId = body['promptId'];
  if (
    promptId !== undefined &&
    (typeof promptId !== 'string' || !callerId.safeParse(promptId).success)
  ) {
    res.status(400).json({
      code: 'invalid_prompt_id',
      error: 'promptId must be a lowercase UUID v4',
    });
    return;
  }
  const rawIdempotencyKey = body['idempotencyKey'];
  let idempotencyKey: string | undefined;
  if (rawIdempotencyKey !== undefined && rawIdempotencyKey !== null) {
    if (
      typeof rawIdempotencyKey !== 'string' ||
      rawIdempotencyKey.length === 0 ||
      rawIdempotencyKey.length > PROMPT_IDEMPOTENCY_KEY_MAX_LENGTH
    ) {
      res.status(400).json({
        error: `\`idempotencyKey\` must be a non-empty string of at most ${PROMPT_IDEMPOTENCY_KEY_MAX_LENGTH} characters`,
        code: 'invalid_idempotency_key',
      });
      return;
    }
    idempotencyKey = rawIdempotencyKey;
  }
  if (promptId !== undefined) {
    if (idempotencyKey !== undefined && idempotencyKey !== promptId) {
      res.status(400).json({
        code: 'invalid_idempotency_key',
        error: 'When promptId is supplied, idempotencyKey must match it',
      });
      return;
    }
    idempotencyKey = promptId;
  }

  return { promptId, idempotencyKey };
}

export function rejectPromptId(res: Response) {
  res.status(409).json({
    code: 'prompt_id_conflict',
    error: 'This promptId is already in use in this session',
  });
  return true;
}

export function incompatiblePromptReceipt(
  res: Response,
  {
    previous,
    promptId,
    promptHash,
    extensionGeneration,
    eventEpoch,
  }: {
    previous: ReturnType<typeof findPromptReceipt>;
    promptId?: string;
    promptHash?: string;
    extensionGeneration?: number;
    eventEpoch: () => string;
  },
): boolean {
  if (!previous) return false;
  // A key-only request must not claim a caller-ID receipt, or vice versa.
  if (previous.callerAssigned || promptId !== undefined) {
    if (
      !previous.callerAssigned ||
      previous.promptId !== promptId ||
      previous.promptHash !== promptHash ||
      previous.replayCursor?.eventEpoch !== eventEpoch()
    ) {
      return rejectPromptId(res);
    }
  }
  if (
    previous.extensionGeneration === extensionGeneration &&
    (extensionGeneration === undefined ||
      (previous.replayCursor?.eventEpoch === eventEpoch() &&
        previous.promptHash === promptHash))
  )
    return false;
  res.status(409).json({
    code: 'turn_extension_receipt_conflict',
    error:
      'The idempotency key belongs to a different prompt or extension generation',
  });
  return true;
}
