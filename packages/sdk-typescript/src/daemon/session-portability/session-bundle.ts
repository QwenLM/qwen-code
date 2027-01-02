/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionBundleDownload,
  DaemonSessionBundleSummary,
} from './types.js';

const MANIFEST_LIMIT = 4 * 1024 * 1024;
const MANIFEST_NAME = 'manifest.json';

function parseSummary(bytes: Uint8Array): DaemonSessionBundleSummary {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const manifest = JSON.parse(text) as Omit<
    DaemonSessionBundleSummary,
    'artifacts'
  > & {
    artifacts: Array<
      DaemonSessionBundleSummary['artifacts'][number] & {
        file?: { relativePath: string };
      }
    >;
    format: string;
    version: number;
    requiredFeatures?: unknown;
  };
  if (
    manifest?.format !== 'qwen-session' ||
    manifest.version !== 1 ||
    (manifest.requiredFeatures !== undefined &&
      (!Array.isArray(manifest.requiredFeatures) ||
        manifest.requiredFeatures.length > 0)) ||
    typeof manifest.sourceSessionId !== 'string' ||
    typeof manifest.title !== 'string' ||
    !['excluded', 'complete', 'partial'].includes(manifest.artifactMode) ||
    !Array.isArray(manifest.artifacts) ||
    manifest.artifacts.length > 500 ||
    !manifest.artifacts.every((item) => {
      if (
        typeof item?.artifactId !== 'string' ||
        typeof item.title !== 'string'
      )
        return false;
      if (item.status === 'included') {
        const { file } = item;
        return (
          manifest.artifactMode !== 'excluded' &&
          typeof file?.relativePath === 'string' &&
          !!file.relativePath
        );
      }
      if (Object.hasOwn(item, 'file')) return false;
      if (manifest.artifactMode === 'complete')
        return item.status === 'reference';
      if (manifest.artifactMode === 'excluded')
        return ['excluded', 'reference', 'changed'].includes(item.status);
      return [
        'reference',
        'missing',
        'denied',
        'changed',
        'unsupported',
        'too_large',
      ].includes(item.status);
    })
  ) {
    throw new Error('Invalid or unsupported session manifest');
  }
  const { title, sourceSessionId, artifactMode, artifacts } = manifest;
  // A local ZIP can carry extra fields that resemble operation results.
  return {
    title,
    sourceSessionId,
    artifactMode,
    artifacts: artifacts.map(({ artifactId, title, status, file }) => ({
      artifactId,
      title,
      status,
      ...(file && { relativePath: file.relativePath }),
    })),
  };
}

// The first ZIP entry in v1 is stored with known sizes. Never inflate an
// untrusted file or wait for the end of a remote download to show its summary.
async function readSummary(
  stream: ReadableStream<Uint8Array>,
): Promise<DaemonSessionBundleSummary> {
  const reader = stream.getReader();
  let rest: Uint8Array = new Uint8Array(0);
  async function read(length: number) {
    const out = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      if (!rest.length) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('Truncated session bundle');
        rest = chunk.value;
      }
      const count = Math.min(rest.length, length - offset);
      out.set(rest.subarray(0, count), offset);
      rest = rest.subarray(count);
      offset += count;
    }
    return out;
  }

  try {
    const header = new DataView((await read(30)).buffer);
    const size = header.getUint32(18, true);
    if (
      header.getUint32(0, true) !== 0x04034b50 ||
      (header.getUint16(6, true) & ~0x0800) !== 0 ||
      header.getUint16(8, true) !== 0 ||
      size !== header.getUint32(22, true) ||
      size > MANIFEST_LIMIT ||
      header.getUint16(26, true) !== MANIFEST_NAME.length ||
      new TextDecoder().decode(await read(MANIFEST_NAME.length)) !==
        MANIFEST_NAME
    ) {
      throw new Error(
        'Expected a Qwen session bundle with manifest.json first',
      );
    }
    await read(header.getUint16(28, true));
    return parseSummary(await read(size));
  } finally {
    // Waiting for cancellation of a tee branch would block the other branch.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Preview the history metadata of a local session ZIP. */
export function previewSessionBundle(
  file: Blob,
): Promise<DaemonSessionBundleSummary> {
  return readSummary(file.stream());
}

export async function readSessionBundle(
  response: Response,
  sessionId: string,
  includeArtifacts: boolean,
): Promise<DaemonSessionBundleDownload> {
  if (
    !response.body ||
    response.headers
      .get('content-type')
      ?.split(';')[0]
      ?.trim()
      .toLowerCase() !== 'application/zip'
  ) {
    void response.body?.cancel().catch(() => {});
    throw new Error('Expected a binary session bundle');
  }
  const [preview, body] = response.body.tee();
  try {
    const summary = await readSummary(preview);
    if (summary.sourceSessionId !== sessionId) {
      throw new Error('Session bundle does not match the requested session');
    }
    if (includeArtifacts !== (summary.artifactMode !== 'excluded')) {
      throw new Error(
        'Session bundle does not match the requested file selection',
      );
    }
    const disposition = response.headers.get('content-disposition') ?? '';
    const filename =
      /filename="([^"/\\]+\.zip)"/i.exec(disposition)?.[1] ?? 'session.zip';
    return { body, filename, summary };
  } catch (error) {
    void body.cancel().catch(() => {});
    throw error;
  }
}
