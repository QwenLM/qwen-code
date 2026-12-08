#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fail, isMainModule, readOptionValue } from './release-script-utils.js';

const DEFAULT_MANIFEST_PATH =
  'packages/web-templates/src/export-html/dist/export-transcript-renderer-manifest.json';
const MAX_UPLOAD_ATTEMPTS = 3;
const INITIAL_UPLOAD_BACKOFF_MS = 2000;
const IMMUTABLE_CACHE_CONTROL = 'public,max-age=31536000,immutable';

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    printUsage();
    return;
  }
  await publishOrVerifyExportRenderer(args);
}

function printUsage() {
  console.log(`Usage: node scripts/publish-export-renderer-oss.js [options]

Publishes (or verifies) the content-addressed export transcript renderer assets
on Aliyun OSS and confirms CORS (Origin: null) and sha384 SRI integrity.

Options:
  --manifest PATH     Path to export-transcript-renderer-manifest.json
                      (default: ${DEFAULT_MANIFEST_PATH})
  --verify-only       Only verify public availability, CORS, and sha384 bytes
  --bucket NAME       OSS bucket name (required unless --verify-only)
  --config PATH       ossutil config path (required unless --verify-only)
  --max-time SEC      Total verification retry budget in seconds (default: 60)
  --retry-delay SEC   Delay between verification retries in seconds (default: 5)
  -h, --help          Show this help message
`);
}

function parseNonNegativeInt(raw, flag) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    fail(`${flag} must be a non-negative integer, got ${JSON.stringify(raw)}`);
  }
  return value;
}

function parseArgs(argv) {
  const args = {
    manifest: DEFAULT_MANIFEST_PATH,
    verifyOnly: false,
    bucket: '',
    config: '',
    maxTimeSec: 60,
    retryDelaySec: 5,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      args.help = true;
      continue;
    }
    if (arg === '--verify-only') {
      args.verifyOnly = true;
      continue;
    }
    if (arg === '--manifest') {
      args.manifest = readOptionValue(argv, index, arg);
      index += 1;
      continue;
    }
    if (arg === '--bucket') {
      args.bucket = readOptionValue(argv, index, arg);
      index += 1;
      continue;
    }
    if (arg === '--config') {
      args.config = readOptionValue(argv, index, arg);
      index += 1;
      continue;
    }
    if (arg === '--max-time') {
      args.maxTimeSec = parseNonNegativeInt(
        readOptionValue(argv, index, arg),
        arg,
      );
      index += 1;
      continue;
    }
    if (arg === '--retry-delay') {
      args.retryDelaySec = parseNonNegativeInt(
        readOptionValue(argv, index, arg),
        arg,
      );
      index += 1;
      continue;
    }
    fail(`Unknown option: ${arg}`);
  }

  if (args.help) {
    return args;
  }
  if (!args.verifyOnly) {
    if (!args.bucket) {
      fail('--bucket requires a value');
    }
    if (!args.config) {
      fail('--config requires a value');
    }
  }
  return args;
}

function sha384Integrity(buffer) {
  return `sha384-${createHash('sha384').update(buffer).digest('base64')}`;
}

function readAndVerifyManifest(manifestPath) {
  const resolvedManifestPath = path.resolve(manifestPath);
  const distDir = path.dirname(resolvedManifestPath);
  const manifest = JSON.parse(readFileSync(resolvedManifestPath, 'utf8'));
  if (!Array.isArray(manifest.assets) || manifest.assets.length === 0) {
    fail(`Manifest ${manifestPath} has no assets`);
  }

  return manifest.assets.map((asset) => {
    if (
      !asset.file ||
      !asset.objectKey ||
      !asset.url ||
      !asset.integrity ||
      !asset.contentType
    ) {
      fail(
        `Manifest entry is missing required fields: ${JSON.stringify(asset)}`,
      );
    }
    const localPath = path.join(distDir, asset.file);
    const localBytes = readFileSync(localPath);
    const actualIntegrity = sha384Integrity(localBytes);
    if (actualIntegrity !== asset.integrity) {
      fail(
        `Local asset ${localPath} sha384 mismatch: expected ${asset.integrity}, got ${actualIntegrity}`,
      );
    }
    if (
      typeof asset.bytes === 'number' &&
      localBytes.byteLength !== asset.bytes
    ) {
      fail(
        `Local asset ${localPath} byte length mismatch: expected ${asset.bytes}, got ${localBytes.byteLength}`,
      );
    }
    return { ...asset, localPath, localBytes };
  });
}

async function probeRemoteAsset(
  url,
  expectedIntegrity,
  { fetchImpl = fetch, signal } = {},
) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { Origin: 'null' },
      redirect: 'error',
      signal,
    });
  } catch (error) {
    return {
      ok: false,
      reason: `request failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (response.status !== 200) {
    return { ok: false, reason: `HTTP ${response.status}` };
  }
  const allowOrigin = response.headers.get('access-control-allow-origin');
  if (allowOrigin !== '*') {
    return {
      ok: false,
      reason: `missing or unexpected Access-Control-Allow-Origin header (${JSON.stringify(allowOrigin)})`,
    };
  }
  let body;
  try {
    body = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    return {
      ok: false,
      reason: `body read failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const actualIntegrity = sha384Integrity(body);
  if (actualIntegrity !== expectedIntegrity) {
    return {
      ok: false,
      reason: `sha384 mismatch: expected ${expectedIntegrity}, got ${actualIntegrity}`,
    };
  }
  return { ok: true };
}

function timeoutSignal(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  timer.unref?.();
  return controller.signal;
}

function uploadAssetToOss(
  asset,
  { bucket, config },
  {
    ossutilCommand = 'ossutil',
    ossutilCommandArgs = [],
    sleep = sleepSync,
  } = {},
) {
  const destination = `oss://${bucket}/${asset.objectKey.replace(/^\/+/, '')}`;
  const metaHeader = `Cache-Control:${IMMUTABLE_CACHE_CONTROL}#Content-Type:${asset.contentType}`;
  for (let attempt = 1; attempt <= MAX_UPLOAD_ATTEMPTS; attempt += 1) {
    const result = spawnSync(
      ossutilCommand,
      [
        ...ossutilCommandArgs,
        'cp',
        asset.localPath,
        destination,
        '-c',
        config,
        '-f',
        '--acl',
        'public-read',
        '--meta',
        metaHeader,
      ],
      { stdio: 'inherit' },
    );
    if (result.error) {
      throw result.error;
    }
    if (result.status === 0) {
      return;
    }
    if (attempt < MAX_UPLOAD_ATTEMPTS) {
      const delayMs = INITIAL_UPLOAD_BACKOFF_MS * 2 ** (attempt - 1);
      console.warn(
        `Upload attempt ${attempt}/${MAX_UPLOAD_ATTEMPTS} failed for ${asset.file}, retrying in ${delayMs / 1000}s...`,
      );
      sleep(delayMs);
    }
  }
  fail(
    `ossutil failed after ${MAX_UPLOAD_ATTEMPTS} attempts while uploading ${asset.localPath} to ${destination}`,
  );
}

async function verifyRemoteAssetWithRetry(
  url,
  expectedIntegrity,
  {
    deadline,
    retryDelaySec,
    fetchImpl = fetch,
    sleepAsync = delayAsync,
    now = Date.now,
  },
) {
  let lastReason = 'unknown error';
  for (let attempt = 1; ; attempt += 1) {
    const remainingMs = deadline - now();
    if (remainingMs <= 0) {
      fail(
        `Failed to verify published export renderer ${url} after ${attempt} attempt(s): ${lastReason}`,
      );
    }
    const result = await probeRemoteAsset(url, expectedIntegrity, {
      fetchImpl,
      signal: timeoutSignal(Math.ceil(remainingMs)),
    });
    if (result.ok) {
      return;
    }
    lastReason = result.reason;
    const remainingAfterAttempt = deadline - now();
    if (remainingAfterAttempt <= 0) {
      fail(
        `Failed to verify published export renderer ${url} after ${attempt} attempt(s): ${lastReason}`,
      );
    }
    const waitMs = Math.min(retryDelaySec * 1000, remainingAfterAttempt);
    console.warn(
      `Verification attempt ${attempt} for ${url} failed (${lastReason}); retrying in ${(waitMs / 1000).toFixed(1)}s...`,
    );
    await sleepAsync(waitMs);
  }
}

async function publishOrVerifyExportRenderer(
  args,
  {
    fetchImpl = fetch,
    ossutilCommand = 'ossutil',
    ossutilCommandArgs = [],
    sleep = sleepSync,
    sleepAsync = delayAsync,
    now = Date.now,
  } = {},
) {
  const assets = readAndVerifyManifest(args.manifest);
  // Publication has its own retry budget and must not eat the verification
  // budget: a slow-but-successful upload or its retries would otherwise
  // exhaust a deadline started before it and fail the release over a live
  // asset. Start the shared deadline only after publication.
  if (!args.verifyOnly) {
    for (const asset of assets) {
      const existing = await probeRemoteAsset(asset.url, asset.integrity, {
        fetchImpl,
        signal: timeoutSignal(Math.max(1, args.maxTimeSec * 1000)),
      });
      if (existing.ok) {
        console.log(
          `Export renderer ${asset.file} already live and verified at ${asset.url}; skipping upload.`,
        );
        continue;
      }
      console.log(
        `Uploading export renderer ${asset.file} to oss://${args.bucket}/${asset.objectKey} (${existing.reason})...`,
      );
      uploadAssetToOss(
        asset,
        { bucket: args.bucket, config: args.config },
        { ossutilCommand, ossutilCommandArgs, sleep },
      );
    }
  }
  const deadline = now() + args.maxTimeSec * 1000;
  for (const asset of assets) {
    await verifyRemoteAssetWithRetry(asset.url, asset.integrity, {
      deadline,
      retryDelaySec: args.retryDelaySec,
      fetchImpl,
      sleepAsync,
      now,
    });
    console.log(`Verified published export renderer: ${asset.url}`);
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function delayAsync(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export {
  DEFAULT_MANIFEST_PATH,
  IMMUTABLE_CACHE_CONTROL,
  parseArgs,
  probeRemoteAsset,
  publishOrVerifyExportRenderer,
  readAndVerifyManifest,
  sha384Integrity,
  uploadAssetToOss,
};
