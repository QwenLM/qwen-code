/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let bit = 0; bit < 8; bit++) {
    crc = (crc >>> 1) ^ ((crc & 1) === 1 ? 0xedb88320 : 0);
  }
  return crc >>> 0;
});

function chunkCrc(buffer: Buffer, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let offset = start; offset < end; offset++) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buffer[offset]) & 0xff]!;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

type PngContainerValidation = { byteLength: number } | { error: string };

/**
 * Validates the PNG datastream through its first IEND and returns its byte length.
 * Bytes after that boundary are not part of the image and must not be forwarded.
 * The caller has already identified the PNG signature; pixel decoding and image
 * limits remain the image processor's responsibility.
 */
export function validatePngContainer(buffer: Buffer): PngContainerValidation {
  let offset = 8;
  let hasHeader = false;
  let hasImageData = false;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) return { error: 'invalid chunk type' };
    const end = offset + length + 12;
    if (end > buffer.length) return { error: `incomplete ${type} chunk` };
    if (!hasHeader && type !== 'IHDR') {
      return { error: 'missing initial IHDR chunk' };
    }
    if (type === 'IHDR') {
      if (hasHeader || length !== 13) return { error: 'invalid IHDR chunk' };
      hasHeader = true;
    }
    if (
      chunkCrc(buffer, offset + 4, end - 4) !== buffer.readUInt32BE(end - 4)
    ) {
      return { error: `CRC mismatch in ${type} chunk` };
    }
    if (type === 'IDAT') hasImageData = true;
    if (type === 'IEND') {
      if (length !== 0) return { error: 'invalid IEND chunk' };
      if (!hasImageData) return { error: 'missing IDAT chunk' };
      return { byteLength: end };
    }
    offset = end;
  }
  return {
    error: hasHeader ? 'missing IEND chunk' : 'missing initial IHDR chunk',
  };
}
