/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import lockfile from 'proper-lockfile';
import { valid } from 'semver';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';

type MirrorFailureKind =
  | 'not_published'
  | 'forbidden'
  | 'network'
  | 'integrity'
  | 'local';

class ManagedDownloadError extends Error {
  readonly kind: MirrorFailureKind;

  constructor(message: string, kind: MirrorFailureKind) {
    super(message);
    this.name = 'ManagedDownloadError';
    this.kind = kind;
  }
}

function toLocalError(error: unknown): ManagedDownloadError {
  if (error instanceof ManagedDownloadError) return error;
  return new ManagedDownloadError(
    error instanceof Error ? error.message : String(error),
    'local',
  );
}

async function download(
  url: string,
  destination: string,
  limit: number,
  signal: AbortSignal,
  version: string,
): Promise<string> {
  let response: Response;
  try {
    response = await fetch(url, {
      signal,
      headers: { 'User-Agent': `qwen-code/${version}` },
    });
  } catch (error) {
    throw new ManagedDownloadError(
      error instanceof Error ? error.message : String(error),
      'network',
    );
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    const kind: MirrorFailureKind =
      response.status === 404
        ? 'not_published'
        : response.status === 403
          ? 'forbidden'
          : 'network';
    throw new ManagedDownloadError(
      `Download returned HTTP ${response.status}.`,
      kind,
    );
  }
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body.cancel();
    throw new ManagedDownloadError(
      'Download exceeds the size limit.',
      'integrity',
    );
  }
  const digest = createHash('sha256');
  let received = 0;
  let destinationError: unknown;
  let destinationStream: ReturnType<typeof createWriteStream>;
  try {
    destinationStream = createWriteStream(destination, {
      flags: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    await response.body.cancel();
    throw toLocalError(error);
  }
  destinationStream.on('error', (error) => {
    destinationError = error;
  });
  try {
    await pipeline(
      Readable.fromWeb(response.body as ReadableStream<Uint8Array>),
      new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          received += chunk.length;
          if (received > limit) {
            callback(
              new ManagedDownloadError(
                'Download exceeds the size limit.',
                'integrity',
              ),
            );
            return;
          }
          digest.update(chunk);
          callback(null, chunk);
        },
      }),
      destinationStream,
    );
  } catch (error) {
    if (error instanceof ManagedDownloadError) throw error;
    if (destinationError !== undefined) throw toLocalError(destinationError);
    throw new ManagedDownloadError(
      error instanceof Error ? error.message : String(error),
      'network',
    );
  }
  return digest.digest('hex');
}

export async function installManagedLocalRuntime(
  version: string,
  target: string,
  directory: string,
): Promise<void> {
  if (
    version.length > 128 ||
    valid(version) !== version ||
    !/^(?:darwin|linux)-(?:arm64|x64)$/u.test(target)
  ) {
    throw new Error(
      'Managed runtime download requires a release version and supported target.',
    );
  }
  const parent = path.dirname(directory);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const release = await lockfile.lock(directory, {
    realpath: false,
    stale: 120_000,
    retries: { retries: 600, minTimeout: 1000, maxTimeout: 1000 },
  });
  try {
    try {
      await lstat(directory);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const temporaryPrefix = `.${target}-download-`;
    for (const entry of await readdir(parent)) {
      if (entry.startsWith(temporaryPrefix)) {
        await rm(path.join(parent, entry), { recursive: true, force: true });
      }
    }
    const tag = encodeURIComponent(`v${version}`);
    const name = `qwen-managed-agent-server-${version}.jar`;
    const sources = [
      `https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/${tag}`,
      `https://github.com/QwenLM/qwen-code/releases/download/${tag}`,
    ];
    const failures: Array<{
      kind: MirrorFailureKind;
      isOssMirror: boolean;
      detail: string;
    }> = [];
    for (const source of sources) {
      const sourceHost = new URL(source).hostname;
      const isOssMirror =
        sourceHost === 'qwen-code-assets.oss-cn-hangzhou.aliyuncs.com';
      let temporary: string | undefined;
      try {
        try {
          temporary = await mkdtemp(path.join(parent, temporaryPrefix));
        } catch (error) {
          throw toLocalError(error);
        }
        writeStderrLine(
          `Downloading Managed server ${version} from ${sourceHost}...`,
        );
        const signal = AbortSignal.timeout(300_000);
        const checksumFile = path.join(temporary, 'checksum');
        await download(
          `${source}/${name}.sha256`,
          checksumFile,
          1024,
          signal,
          version,
        );
        let checksum: string;
        try {
          checksum = (await readFile(checksumFile, 'utf8')).trim();
        } catch (error) {
          throw toLocalError(error);
        }
        const expected = /^([a-f0-9]{64}) {2}(\S+)$/u.exec(checksum);
        if (!expected || expected[2] !== name) {
          throw new ManagedDownloadError(
            'Invalid Managed server checksum file.',
            'integrity',
          );
        }
        const serverJar = path.join(temporary, 'server.jar');
        const actual = await download(
          `${source}/${name}`,
          serverJar,
          256 * 1024 * 1024,
          signal,
          version,
        );
        if (actual !== expected[1]) {
          throw new ManagedDownloadError(
            'Server checksum mismatch.',
            'integrity',
          );
        }
        try {
          const jar = await open(serverJar, 'r');
          try {
            const header = Buffer.alloc(4);
            await jar.read(header, 0, header.length, 0);
            if (header.toString('hex') !== '504b0304') {
              throw new ManagedDownloadError(
                'Managed server is not a JAR.',
                'integrity',
              );
            }
          } finally {
            await jar.close();
          }
          await rm(checksumFile);
          await writeFile(
            path.join(temporary, 'manifest.json'),
            `${JSON.stringify(
              {
                schemaVersion: 1,
                cliVersion: version,
                target,
                javaMajor: 21,
                javaSource: 'system',
                serverSha256: actual,
              },
              null,
              2,
            )}\n`,
            { mode: 0o600 },
          );
          await rename(temporary, directory);
        } catch (error) {
          throw toLocalError(error);
        }
        writeStderrLine(
          `Managed server ${version} installed. Subsequent starts use the local cache.`,
        );
        return;
      } catch (error) {
        const kind: MirrorFailureKind =
          error instanceof ManagedDownloadError ? error.kind : 'local';
        failures.push({
          kind,
          isOssMirror,
          detail: `${sourceHost}: ${error instanceof Error ? error.message : String(error)}`,
        });
        if (kind === 'local') {
          break;
        }
      } finally {
        if (temporary) {
          await rm(temporary, { recursive: true, force: true });
        }
      }
    }
    const details = failures.map((failure) => failure.detail).join(' ');
    const hasLocal = failures.some((failure) => failure.kind === 'local');
    const hasIntegrity = failures.some(
      (failure) => failure.kind === 'integrity',
    );
    const hasNotPublished = failures.some(
      (failure) => failure.kind === 'not_published',
    );
    const hasForbidden = failures.some(
      (failure) => failure.kind === 'forbidden',
    );
    const hasNetwork = failures.some((failure) => failure.kind === 'network');
    const allUnpublished =
      hasNotPublished &&
      failures.every(
        (failure) =>
          failure.kind === 'not_published' ||
          (failure.isOssMirror && failure.kind === 'forbidden'),
      );
    const allNetwork = failures.every((failure) => failure.kind === 'network');
    if (hasLocal) {
      throw new Error(
        `Could not install Managed runtime for CLI ${version}, ${target} at ${directory} due to a local filesystem error (${details}). Check free disk space and directory permissions at ${directory}, or set QWEN_MANAGED_LOCAL_RUNTIME_DIR to a locally packaged runtime directory.`,
      );
    }
    if (hasIntegrity) {
      throw new Error(
        `Could not install Managed runtime for CLI ${version}, ${target} at ${directory}: downloaded artifacts failed verification (${details}). Retry later or upgrade to a newer CLI release. You can also set QWEN_MANAGED_LOCAL_RUNTIME_DIR to a locally verified runtime directory, or run \`npm run dev:managed-local\` from a source checkout.`,
      );
    }
    if (allUnpublished) {
      throw new Error(
        `Could not install Managed runtime for CLI ${version}, ${target} at ${directory}: release artifacts for v${version} are not published yet on the download mirrors (${details}). Retry shortly or upgrade to a newer CLI release. You can also set QWEN_MANAGED_LOCAL_RUNTIME_DIR to a locally packaged runtime directory, or run \`npm run dev:managed-local\` from a source checkout.`,
      );
    }
    if (allNetwork) {
      throw new Error(
        `Could not install Managed runtime for CLI ${version}, ${target} at ${directory} due to a network or mirror error (${details}). Check your network/proxy settings and retry, preinstall a matching managed-runtime archive for offline use, set QWEN_MANAGED_LOCAL_RUNTIME_DIR, or run \`npm run dev:managed-local\` from a source checkout.`,
      );
    }
    if (hasForbidden && !hasNotPublished && !hasNetwork) {
      throw new Error(
        `Could not install Managed runtime for CLI ${version}, ${target} at ${directory}: download mirrors returned HTTP 403 (${details}), which typically indicates a proxy/firewall refusal, rate limit, or restricted mirror access (though the OSS mirror may also return 403 before publication). Check your network/proxy settings and retry, preinstall a matching managed-runtime archive for offline use, set QWEN_MANAGED_LOCAL_RUNTIME_DIR, or run \`npm run dev:managed-local\` from a source checkout.`,
      );
    }
    if (hasNotPublished && hasNetwork) {
      throw new Error(
        `Could not install Managed runtime for CLI ${version}, ${target} at ${directory}: the release artifact for v${version} was not found on one mirror and another failed with a network error (${details}). Check your network and retry, or upgrade to a newer CLI release if v${version} has no published Managed runtime artifacts. You can also set QWEN_MANAGED_LOCAL_RUNTIME_DIR to a locally packaged runtime directory, or run \`npm run dev:managed-local\` from a source checkout.`,
      );
    }
    throw new Error(
      `Could not install Managed runtime for CLI ${version}, ${target} at ${directory}: one mirror returned HTTP 403 and another failed (${details}). Check your network/proxy settings and verify whether v${version} has published Managed runtime artifacts, preinstall a matching managed-runtime archive for offline use, set QWEN_MANAGED_LOCAL_RUNTIME_DIR, or run \`npm run dev:managed-local\` from a source checkout.`,
    );
  } finally {
    await release();
  }
}
