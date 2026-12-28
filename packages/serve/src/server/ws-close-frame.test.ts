/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { createWsCloseCodeWatcher } from './ws-close-frame.js';

const maskKey = Buffer.from([0x12, 0x34, 0x56, 0x78]);

function buildFrame(
  opcode: number,
  payload: Buffer,
  options: { masked?: boolean; ext?: 16 | 64 } = {},
): Buffer {
  const maskBit = options.masked ? 0x80 : 0;
  let header: Buffer;
  if (options.ext === 16) {
    header = Buffer.from([
      0x80 | opcode,
      maskBit | 126,
      (payload.length >> 8) & 0xff,
      payload.length & 0xff,
    ]);
  } else if (options.ext === 64) {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  } else {
    header = Buffer.from([0x80 | opcode, maskBit | payload.length]);
  }
  if (!options.masked) return Buffer.concat([header, payload]);
  const maskedPayload = Buffer.from(
    payload.map((byte, index) => byte ^ maskKey[index % 4]!),
  );
  return Buffer.concat([header, maskKey, maskedPayload]);
}

function closePayload(code: number): Buffer {
  const payload = Buffer.alloc(2);
  payload.writeUInt16BE(code, 0);
  return payload;
}

function collect(chunks: Buffer[]): number[] {
  const codes: number[] = [];
  const feed = createWsCloseCodeWatcher((code) => codes.push(code));
  for (const chunk of chunks) feed(chunk);
  return codes;
}

it.each([false, true])(
  'decodes close codes across byte-split chunks (masked=%s)',
  (masked) => {
    for (const code of [1000, 1001, 1011, 4999]) {
      const frame = buildFrame(0x8, closePayload(code), { masked });
      const chunks = Array.from(frame, (byte) => Buffer.from([byte]));
      expect(collect(chunks)).toEqual([code]);
    }
  },
);

it('decodes masked and unmasked extended-length close frames', () => {
  for (const masked of [false, true]) {
    expect(
      collect([buildFrame(0x8, closePayload(4401), { masked, ext: 16 })]),
    ).toEqual([4401]);
    expect(
      collect([buildFrame(0x8, closePayload(4000), { masked, ext: 64 })]),
    ).toEqual([4000]);
  }
});

it('skips non-close frames before a close frame', () => {
  const data = buildFrame(0x1, Buffer.alloc(200, 0x61), {
    masked: true,
    ext: 16,
  });
  const close = buildFrame(0x8, closePayload(4401), { masked: true });
  const combined = Buffer.concat([data, close]);
  expect(collect([combined.subarray(0, 1)])).toEqual([]);
  expect(collect([combined.subarray(0, 100), combined.subarray(100)])).toEqual([
    4401,
  ]);
});

it('maps a status-free close frame to 1005', () => {
  for (const masked of [false, true]) {
    expect(collect([buildFrame(0x8, Buffer.alloc(0), { masked })])).toEqual([
      1005,
    ]);
  }
});

it('ignores out-of-range and truncated close codes', () => {
  for (const payload of [
    closePayload(999),
    closePayload(5000),
    Buffer.from([1]),
  ]) {
    for (const masked of [false, true]) {
      expect(collect([buildFrame(0x8, payload, { masked })])).toEqual([]);
    }
  }
});

it('emits every close frame in a multi-frame chunk', () => {
  const frames = Buffer.concat([
    buildFrame(0x8, closePayload(1000), { masked: true }),
    buildFrame(0x8, closePayload(4401), { masked: false }),
  ]);
  expect(collect([frames])).toEqual([1000, 4401]);
});
