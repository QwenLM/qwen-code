#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  fail,
  isMainModule,
  parseArgs as parseOptions,
} from './release-script-utils.js';
import { uploadWithRetry } from './upload-aliyun-oss-assets.js';

const DEFAULT_MANIFEST_PATH =
  'packages/web-templates/src/export-html/dist/export-transcript-renderer-manifest.json';
const IMMUTABLE_CACHE_CONTROL = 'public,max-age=31536000,immutable';
// The v0.30.2 release exhausted three 60s attempts, so an attempt has to
// outlast a slow egress path rather than win a race against it.
const UPLOAD_ATTEMPT_TIMEOUT_MS = 180_000;
const OSS_ORIGIN = 'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com';
const ASSET_TYPES = {
  'export-transcript-document.js': 'application/javascript; charset=utf-8',
  'export-transcript-document.css': 'text/css; charset=utf-8',
};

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
  const args = parseOptions(argv, {
    '--manifest': { key: 'manifest', type: 'value' },
    '--verify-only': { key: 'verifyOnly', type: 'flag' },
    '--bucket': { key: 'bucket', type: 'value' },
    '--config': { key: 'config', type: 'value' },
    '--max-time': { key: 'maxTimeSec', type: 'value' },
    '--retry-delay': { key: 'retryDelaySec', type: 'value' },
  });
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
  return {
    ...args,
    manifest: args.manifest ?? DEFAULT_MANIFEST_PATH,
    maxTimeSec: parseNonNegativeInt(args.maxTimeSec ?? '60', '--max-time'),
    retryDelaySec: parseNonNegativeInt(
      args.retryDelaySec ?? '5',
      '--retry-delay',
    ),
  };
}

function sha384Integrity(buffer) {
  return `sha384-${createHash('sha384').update(buffer).digest('base64')}`;
}

function readAndVerifyManifest(manifestPath) {
  const resolvedManifestPath = path.resolve(manifestPath);
  const distDir = path.dirname(resolvedManifestPath);
  const manifest = JSON.parse(readFileSync(resolvedManifestPath, 'utf8'));
  const assetTypes = Object.entries(ASSET_TYPES);
  if (
    !Array.isArray(manifest?.assets) ||
    manifest.assets.length !== assetTypes.length
  ) {
    fail(
      `Manifest ${manifestPath} must contain the JS and CSS renderer assets`,
    );
  }

  return assetTypes.map(([file, contentType]) => {
    const asset = manifest.assets.find((entry) => entry?.file === file);
    if (!asset) {
      fail(`Manifest ${manifestPath} is missing ${file}`);
    }
    const localPath = path.join(distDir, file);
    if (!lstatSync(localPath).isFile()) {
      fail(`Local asset ${localPath} must be a regular file`);
    }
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
    const hash = Buffer.from(actualIntegrity.slice('sha384-'.length), 'base64')
      .toString('hex')
      .slice(0, 32);
    const objectKey = `export-renderer/sha384-${hash}/${file}`;
    const url = `${OSS_ORIGIN}/${objectKey}`;
    if (
      asset.objectKey !== objectKey ||
      asset.url !== url ||
      asset.contentType !== contentType
    ) {
      fail(
        `Manifest entry for ${file} does not match its OSS URL, key or content type`,
      );
    }
    return {
      file,
      localPath,
      objectKey,
      url,
      integrity: actualIntegrity,
      contentType,
    };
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

function uploadAssetToOss(
  asset,
  { bucket, config },
  { ossutilCommand = 'ossutil', ossutilCommandArgs = [], sleep } = {},
) {
  uploadWithRetry(asset.localPath, bucket, asset.objectKey, config, {
    ossutilCommand,
    ossutilCommandArgs,
    attemptTimeoutMs: UPLOAD_ATTEMPT_TIMEOUT_MS,
    metadata: `Cache-Control:${IMMUTABLE_CACHE_CONTROL}#Content-Type:${asset.contentType}`,
    sleep,
  });
}

async function verifyRemoteAssetWithRetry(
  url,
  expectedIntegrity,
  {
    deadline,
    retryDelaySec,
    fetchImpl = fetch,
    sleepAsync = delay,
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
      signal: AbortSignal.timeout(Math.ceil(remainingMs)),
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
    sleep,
    sleepAsync = delay,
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
        signal: AbortSignal.timeout(Math.max(1, args.maxTimeSec * 1000)),
      });
      if (existing.ok) {
        console.log(
          `Export renderer ${asset.file} already live and verified at ${asset.url}; skipping upload.`,
        );
        continue;
      }
      console.log(
        `Uploading export renderer ${asset.file} to oss://${args.bucket}/${asset.objectKey} (public probe returned ${existing.reason})...`,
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

export {
  DEFAULT_MANIFEST_PATH,
  IMMUTABLE_CACHE_CONTROL,
  UPLOAD_ATTEMPT_TIMEOUT_MS,
  parseArgs,
  probeRemoteAsset,
  publishOrVerifyExportRenderer,
  readAndVerifyManifest,
  sha384Integrity,
  uploadAssetToOss,
};
