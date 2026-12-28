/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type FrameStage = 'first' | 'second' | 'ext2' | 'ext8' | 'mask' | 'payload';

export function createWsCloseCodeWatcher(
  onCode: (code: number) => void,
): (chunk: Buffer) => void {
  let stage: FrameStage = 'first';
  let masked = false;
  let isClose = false;
  let extRemaining = 0;
  let extBytes: number[] = [];
  let maskKey: number[] = [];
  let maskIndex = 0;
  let payloadRemaining = 0;
  let closeBytes: number[] = [];

  const resetFrame = () => {
    stage = 'first';
    masked = false;
    isClose = false;
    extRemaining = 0;
    extBytes = [];
    maskKey = [];
    maskIndex = 0;
    payloadRemaining = 0;
    closeBytes = [];
  };

  const finishLength = () => {
    maskIndex = 0;
    closeBytes = [];
    if (isClose) {
      if (payloadRemaining === 0) resetFrame();
      else stage = 'payload';
      return;
    }
    if (masked) {
      stage = 'mask';
      return;
    }
    beginPayload();
  };

  const beginPayload = () => {
    stage = 'payload';
    if (payloadRemaining === 0) resetFrame();
  };

  return (chunk: Buffer) => {
    let offset = 0;
    while (offset < chunk.length) {
      if (stage === 'payload') {
        if (payloadRemaining === 0) {
          resetFrame();
          continue;
        }
        if (!isClose) {
          const skip = Math.min(payloadRemaining, chunk.length - offset);
          offset += skip;
          payloadRemaining -= skip;
          if (payloadRemaining === 0) resetFrame();
          continue;
        }
        const encoded = chunk[offset++];
        const decoded = masked
          ? encoded ^ maskKey[maskIndex % maskKey.length]!
          : encoded;
        maskIndex++;
        payloadRemaining--;
        if (closeBytes.length < 2) closeBytes.push(decoded);
        if (payloadRemaining === 0) {
          if (closeBytes.length === 2) {
            const code = (closeBytes[0]! << 8) | closeBytes[1]!;
            if (code >= 1000 && code <= 4999) onCode(code);
          }
          resetFrame();
        }
        continue;
      }
      const byte = chunk[offset++];
      if (stage === 'first') {
        isClose = (byte & 0x0f) === 0x8;
        stage = 'second';
        continue;
      }
      if (stage === 'second') {
        masked = (byte & 0x80) !== 0;
        const length = byte & 0x7f;
        if (length === 126) {
          extRemaining = 2;
          extBytes = [];
          stage = 'ext2';
        } else if (length === 127) {
          extRemaining = 8;
          extBytes = [];
          stage = 'ext8';
        } else {
          payloadRemaining = length;
          if (masked) {
            maskKey = [];
            stage = 'mask';
          } else {
            finishLength();
          }
        }
        continue;
      }
      if (stage === 'ext2' || stage === 'ext8') {
        extBytes.push(byte);
        extRemaining--;
        if (extRemaining === 0) {
          if (stage === 'ext2') {
            payloadRemaining = (extBytes[0]! << 8) | extBytes[1]!;
          } else {
            const value = extBytes.reduce(
              (acc, part) => acc * 256n + BigInt(part),
              0n,
            );
            payloadRemaining =
              value > BigInt(Number.MAX_SAFE_INTEGER)
                ? Number.MAX_SAFE_INTEGER
                : Number(value);
          }
          if (masked) {
            maskKey = [];
            stage = 'mask';
          } else {
            finishLength();
          }
        }
        continue;
      }
      if (stage === 'mask') {
        maskKey.push(byte);
        if (maskKey.length === 4) {
          beginPayload();
        }
      }
    }
  };
}
