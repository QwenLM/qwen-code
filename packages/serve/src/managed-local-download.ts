/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import {
  access,
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import lockfile from 'proper-lockfile';
import { valid } from 'semver';
import { writeStderrLine } from './support/utils/stdioHelpers.js';

export type ManagedLocalDownloadFailureCategory =
  | 'unpublished'
  | 'network'
  | 'mixed-not-found-network'
  | 'verification'
  | 'filesystem';

async function makeDirectoriesOwnerWritable(root: string): Promise<void> {
  const info = await lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!info?.isDirectory()) return;
  await chmod(root, info.mode | 0o700);
  for (const entry of await readdir(root)) {
    await makeDirectoriesOwnerWritable(path.join(root, entry));
  }
}

export interface InstallManagedLocalRuntimeOptions {
  cliVersion?: string;
  protocolVersion?: number;
  expectedServerSha256?: string;
  devMode?: boolean;
  bundledJre?: string;
  verifyBeforePublish?: (directory: string) => Promise<void>;
}

export class ManagedLocalDownloadError extends Error {
  readonly category: ManagedLocalDownloadFailureCategory;
  readonly runtimeVersion: string;
  readonly target: string;
  readonly mirrorDetails: string;

  constructor(
    message: string,
    options: {
      category: ManagedLocalDownloadFailureCategory;
      runtimeVersion: string;
      target: string;
      mirrorDetails: string;
    },
  ) {
    super(message);
    this.name = 'ManagedLocalDownloadError';
    this.category = options.category;
    this.runtimeVersion = options.runtimeVersion;
    this.target = options.target;
    this.mirrorDetails = options.mirrorDetails;
  }
}

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/u;

type MirrorFailureKind =
  | 'not_published'
  | 'forbidden'
  | 'network'
  | 'integrity'
  | 'verification'
  | 'local';

class MirrorAttemptError extends Error {
  readonly kind: MirrorFailureKind;

  constructor(message: string, kind: MirrorFailureKind) {
    super(message);
    this.name = 'MirrorAttemptError';
    this.kind = kind;
  }
}

function toLocalError(error: unknown): MirrorAttemptError {
  if (error instanceof MirrorAttemptError) return error;
  return new MirrorAttemptError(
    error instanceof Error ? error.message : String(error),
    'local',
  );
}

const NETWORK_OR_STREAM_ERROR_CODES = new Set([
  'ERR_STREAM_PREMATURE_CLOSE',
  'ECONNRESET',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ABORT_ERR',
]);

function isNetworkOrStreamAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (
    error instanceof TypeError ||
    error.name === 'AbortError' ||
    error.name === 'TimeoutError'
  ) {
    return true;
  }
  const code = (error as NodeJS.ErrnoException).code;
  if (
    typeof code === 'string' &&
    (NETWORK_OR_STREAM_ERROR_CODES.has(code) || code.startsWith('UND_ERR_'))
  ) {
    return true;
  }
  const cause = (error as { cause?: unknown }).cause;
  return cause !== undefined && cause !== error
    ? isNetworkOrStreamAbortError(cause)
    : false;
}

async function download(
  url: string,
  destination: string,
  limit: number,
  signal: AbortSignal,
  userAgentVersion: string,
): Promise<string> {
  let response: Response;
  try {
    response = await fetch(url, {
      signal,
      headers: { 'User-Agent': `qwen-code/${userAgentVersion}` },
    });
  } catch (error) {
    throw new MirrorAttemptError(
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
    throw new MirrorAttemptError(
      `Download returned HTTP ${response.status}.`,
      kind,
    );
  }
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body.cancel();
    throw new MirrorAttemptError(
      'Download exceeds the size limit.',
      'integrity',
    );
  }
  const digest = createHash('sha256');
  let received = 0;
  let firstErrorSource: 'source' | 'destination' | undefined;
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
  const sourceStream = Readable.fromWeb(
    response.body as ReadableStream<Uint8Array>,
  );
  // pipeline() propagates upstream read failures onto destinationStream.destroy(),
  // so track which side emitted an error first to avoid misclassifying mid-body
  // network disconnects as local filesystem errors.
  sourceStream.on('error', () => {
    if (firstErrorSource === undefined) {
      firstErrorSource = 'source';
    }
  });
  destinationStream.on('error', (error) => {
    if (firstErrorSource === undefined) {
      firstErrorSource = 'destination';
    }
    destinationError = error;
  });
  try {
    await pipeline(
      sourceStream,
      new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          received += chunk.length;
          if (received > limit) {
            callback(
              new MirrorAttemptError(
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
    if (error instanceof MirrorAttemptError) throw error;
    if (
      firstErrorSource === 'destination' &&
      destinationError !== undefined &&
      !isNetworkOrStreamAbortError(destinationError)
    ) {
      throw toLocalError(destinationError);
    }
    throw new MirrorAttemptError(
      error instanceof Error ? error.message : String(error),
      'network',
    );
  }
  return digest.digest('hex');
}

export async function installManagedLocalRuntime(
  runtimeVersion: string,
  target: string,
  directory: string,
  options?: InstallManagedLocalRuntimeOptions,
): Promise<void> {
  if (
    runtimeVersion.length > 128 ||
    valid(runtimeVersion) !== runtimeVersion ||
    !/^(?:darwin|linux)-(?:arm64|x64)$/u.test(target)
  ) {
    throw new Error(
      'Managed runtime download requires a release version and supported target.',
    );
  }
  const protocolVersion = options?.protocolVersion ?? 1;
  if (!Number.isInteger(protocolVersion) || protocolVersion < 1) {
    throw new Error(
      'Managed runtime download requires a positive integer protocolVersion.',
    );
  }
  const expectedServerSha256 = options?.expectedServerSha256;
  if (
    expectedServerSha256 !== undefined &&
    !SHA256_HEX_PATTERN.test(expectedServerSha256)
  ) {
    throw new Error(
      'Managed runtime download requires a 64-character lowercase hex SHA-256.',
    );
  }
  const cliVersion = options?.cliVersion ?? runtimeVersion;
  const devMode = options?.devMode === true;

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
        const stale = path.join(parent, entry);
        try {
          await makeDirectoriesOwnerWritable(stale);
          await rm(stale, { recursive: true, force: true });
        } catch (error) {
          writeStderrLine(
            `Warning: failed to remove stale Managed runtime staging ${entry}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }
    const tag = encodeURIComponent(`v${runtimeVersion}`);
    const name = `qwen-managed-agent-server-${runtimeVersion}.jar`;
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
          `Downloading Managed server ${runtimeVersion} from ${sourceHost}...`,
        );
        const signal = AbortSignal.timeout(300_000);
        let expectedDigest: string;
        let checksumFile: string | undefined;
        if (expectedServerSha256 !== undefined) {
          expectedDigest = expectedServerSha256;
        } else {
          checksumFile = path.join(temporary, 'checksum');
          await download(
            `${source}/${name}.sha256`,
            checksumFile,
            1024,
            signal,
            cliVersion,
          );
          let checksum: string;
          try {
            checksum = (await readFile(checksumFile, 'utf8')).trim();
          } catch (error) {
            throw toLocalError(error);
          }
          const expected = /^([a-f0-9]{64}) {2}(\S+)$/u.exec(checksum);
          if (!expected || expected[2] !== name) {
            throw new MirrorAttemptError(
              'Invalid Managed server checksum file.',
              'integrity',
            );
          }
          expectedDigest = expected[1];
        }
        const serverJar = path.join(temporary, 'server.jar');
        const actual = await download(
          `${source}/${name}`,
          serverJar,
          256 * 1024 * 1024,
          signal,
          cliVersion,
        );
        if (actual !== expectedDigest) {
          throw new MirrorAttemptError(
            expectedServerSha256 !== undefined
              ? 'Pinned server checksum mismatch.'
              : 'Server checksum mismatch.',
            'integrity',
          );
        }
        try {
          const jar = await open(serverJar, 'r');
          try {
            const header = Buffer.alloc(4);
            await jar.read(header, 0, header.length, 0);
            if (header.toString('hex') !== '504b0304') {
              throw new MirrorAttemptError(
                'Managed server is not a JAR.',
                'integrity',
              );
            }
          } finally {
            await jar.close();
          }
          if (checksumFile) {
            await rm(checksumFile);
          }
          await writeFile(
            path.join(temporary, 'manifest.json'),
            `${JSON.stringify(
              {
                schemaVersion: 1,
                // Keep legacy cliVersion equal to runtimeVersion so older CLIs sharing the same runtime cache directory still validate it.
                cliVersion: runtimeVersion,
                runtimeVersion,
                protocolVersion,
                target,
                javaMajor: 21,
                javaSource: options?.bundledJre ? 'bundled' : 'system',
                serverSha256: actual,
              },
              null,
              2,
            )}\n`,
            { mode: 0o600 },
          );
          if (options?.bundledJre) {
            let sourceRootReal: string;
            try {
              sourceRootReal = await realpath(options.bundledJre);
            } catch (error) {
              throw new MirrorAttemptError(
                `Bundled Java source is unreadable: ${
                  error instanceof Error ? error.message : String(error)
                }`,
                'verification',
              );
            }
            await cp(options.bundledJre, path.join(temporary, 'jre'), {
              recursive: true,
              dereference: true,
              filter: async (file) => {
                let linkInfo;
                try {
                  linkInfo = await lstat(file);
                } catch (error) {
                  throw new MirrorAttemptError(
                    `Bundled Java entry is unreadable: ${
                      error instanceof Error ? error.message : String(error)
                    }`,
                    'verification',
                  );
                }
                if (linkInfo.isSymbolicLink()) {
                  let resolved: string;
                  try {
                    resolved = await realpath(file);
                  } catch (error) {
                    throw new MirrorAttemptError(
                      `Bundled Java link cannot be resolved: ${
                        error instanceof Error ? error.message : String(error)
                      }`,
                      'verification',
                    );
                  }
                  if (
                    resolved !== sourceRootReal &&
                    !resolved.startsWith(`${sourceRootReal}${path.sep}`)
                  ) {
                    throw new MirrorAttemptError(
                      'Bundled Java symlink escapes the runtime directory.',
                      'verification',
                    );
                  }
                }
                let info;
                try {
                  info = await stat(file);
                } catch (error) {
                  throw new MirrorAttemptError(
                    `Bundled Java entry is unreadable: ${
                      error instanceof Error ? error.message : String(error)
                    }`,
                    'verification',
                  );
                }
                if (linkInfo.isSymbolicLink() && info.isDirectory()) {
                  throw new MirrorAttemptError(
                    'Bundled Java directory symlinks are not supported.',
                    'verification',
                  );
                }
                if (!info.isDirectory() && !info.isFile()) {
                  throw new MirrorAttemptError(
                    'Bundled Java requires regular files and directories.',
                    'verification',
                  );
                }
                try {
                  await access(
                    file,
                    info.isDirectory()
                      ? constants.R_OK | constants.X_OK
                      : constants.R_OK,
                  );
                } catch (error) {
                  throw new MirrorAttemptError(
                    `Bundled Java entry is unreadable: ${
                      error instanceof Error ? error.message : String(error)
                    }`,
                    'verification',
                  );
                }
                return true;
              },
            });
            await makeDirectoriesOwnerWritable(path.join(temporary, 'jre'));
          }
          if (options?.verifyBeforePublish) {
            try {
              await options.verifyBeforePublish(temporary);
            } catch (error) {
              throw new MirrorAttemptError(
                `Managed runtime verification failed: ${
                  error instanceof Error ? error.message : String(error)
                }`,
                'verification',
              );
            }
          }
          await rename(temporary, directory);
        } catch (error) {
          throw toLocalError(error);
        }
        writeStderrLine(
          `Managed server ${runtimeVersion} installed. Subsequent starts use the local cache.`,
        );
        return;
      } catch (error) {
        const kind: MirrorFailureKind =
          error instanceof MirrorAttemptError ? error.kind : 'local';
        failures.push({
          kind,
          isOssMirror,
          detail: `${sourceHost}: ${error instanceof Error ? error.message : String(error)}`,
        });
        if (kind === 'local' || kind === 'verification') {
          break;
        }
      } finally {
        if (temporary) {
          try {
            await makeDirectoriesOwnerWritable(temporary);
            await rm(temporary, { recursive: true, force: true });
          } catch (error) {
            writeStderrLine(
              `Warning: failed to clean Managed runtime staging directory: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
      }
    }
    const details = failures.map((failure) => failure.detail).join(' ');
    const hasLocal = failures.some((failure) => failure.kind === 'local');
    const hasVerification = failures.some(
      (failure) => failure.kind === 'verification',
    );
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
    const header =
      cliVersion !== runtimeVersion
        ? `Could not install Managed runtime v${runtimeVersion} (required by CLI v${cliVersion}, ${target}) at ${directory}`
        : `Could not install Managed runtime v${runtimeVersion} (${target}) at ${directory}`;
    const devSuffix = devMode
      ? ' For local development in a source checkout, run `npm run dev:managed-local` or set QWEN_MANAGED_LOCAL_RUNTIME_DIR to a locally built runtime directory.'
      : '';
    const raise = (
      category: ManagedLocalDownloadFailureCategory,
      message: string,
    ): never => {
      throw new ManagedLocalDownloadError(`${message}${devSuffix}`, {
        category,
        runtimeVersion,
        target,
        mirrorDetails: details,
      });
    };

    if (hasLocal) {
      raise(
        'filesystem',
        `${header} due to a local filesystem error (${details}). Check free disk space and directory permissions at ${path.dirname(directory)}, then retry.`,
      );
    }
    if (hasVerification) {
      raise(
        'verification',
        `${header}: runtime verification failed (${details}). No partial runtime was installed.`,
      );
    }
    if (hasIntegrity) {
      raise(
        'verification',
        `${header}: downloaded artifacts failed integrity verification (${details}). No partial runtime was installed. Retry later or reinstall Qwen Code rather than bypassing verification.`,
      );
    }
    if (allUnpublished) {
      raise(
        'unpublished',
        `${header}: release artifacts for v${runtimeVersion} are not published yet on the download mirrors (${details}). Wait a few minutes and retry, upgrade to a newer Qwen Code release, or downgrade to the previous CLI version until v${runtimeVersion} is available.`,
      );
    }
    if (allNetwork) {
      raise(
        'network',
        `${header} due to a network or mirror error (${details}). Check your internet connection, proxy/firewall settings, and access to Aliyun OSS or GitHub Releases, then retry.`,
      );
    }
    if (hasForbidden && !hasNotPublished && !hasNetwork) {
      raise(
        'network',
        `${header}: download mirrors returned HTTP 403 (${details}), which typically indicates a proxy/firewall refusal, rate limit, or restricted mirror access (though the OSS mirror may also return 403 before publication). Check your network/proxy settings and retry.`,
      );
    }
    if (hasNotPublished && hasNetwork) {
      raise(
        'mixed-not-found-network',
        `${header}: the release artifact for v${runtimeVersion} was not found on one mirror while another mirror failed with a network error (${details}). Check your network/proxy settings and retry, or upgrade/downgrade Qwen Code if v${runtimeVersion} has no published Managed runtime artifacts.`,
      );
    }
    raise(
      'network',
      `${header}: one mirror returned HTTP 403 and another failed (${details}). Check your network/proxy settings and retry, or verify whether v${runtimeVersion} has published Managed runtime artifacts.`,
    );
  } finally {
    await release();
  }
}
