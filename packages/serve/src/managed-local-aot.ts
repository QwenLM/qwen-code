/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';

const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_CENTRAL_DIR_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_HEADER_SIGNATURE = 0x04034b50;
const ZIP_MAX_EOCD_TAIL_BYTES = 65_557;
const ZIP_MAX_CENTRAL_DIR_BYTES = 16 * 1024 * 1024;
const ZIP_MAX_MANIFEST_BYTES = 256 * 1024;

const AOT_MANIFEST_HEADER = 'qwen-managed-local-aot';
const AOT_INITIALIZER_PATH =
  'com/alibaba/qwen/code/managedagent/ManagedAgentServerApplication__ApplicationContextInitializer.class';
const AOT_INITIALIZER_ENTRIES = new Set([
  `BOOT-INF/classes/${AOT_INITIALIZER_PATH}`,
  AOT_INITIALIZER_PATH,
]);

// Properties whose @ConditionalOnProperty beans are excluded from the
// managed-local AOT graph (evaluated false at build time) but may be enabled at
// runtime through passthrough environment variables.
const DYNAMIC_CONDITIONAL_KEYS = new Set([
  'QWENMANAGEDAGENTTELEMETRYENABLED',
  'QWENMANAGEDAGENTTELEMETRYMETRICSEXPORTENABLED',
  'QWENMANAGEDAGENTCHANNELSENABLED',
  'QWENMANAGEDAGENTTOOLPUBLICATIONENABLED',
  'QWENMANAGEDAGENTHARNESSEXTERNALWORKSPACESHELLENABLED',
  'QWENMANAGEDAGENTEXTERNALWORKSPACESHELLENABLED',
]);

const DISABLE_VALUES = new Set(['0', 'false', 'off', 'no']);

function canonicalSpringKey(key: string): string {
  return key.replace(/[._-]/g, '').toUpperCase();
}

function readExact(fd: number, target: Buffer, fileOffset: number): boolean {
  let filled = 0;
  while (filled < target.length) {
    const n = readSync(
      fd,
      target,
      filled,
      target.length - filled,
      fileOffset + filled,
    );
    if (n <= 0) {
      return false;
    }
    filled += n;
  }
  return true;
}

function manifestDeclaresManagedLocalAot(rawManifest: string): boolean {
  const unfolded = rawManifest.replace(/\r?\n /g, '');
  const lines = unfolded.split(/\r?\n/);
  for (const line of lines) {
    if (line.length === 0) {
      // Main attributes end at the first blank line.
      break;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) {
      continue;
    }
    const name = line.slice(0, colon).trim().toLowerCase();
    if (name === AOT_MANIFEST_HEADER) {
      return (
        line
          .slice(colon + 1)
          .trim()
          .toLowerCase() === 'true'
      );
    }
  }
  return false;
}

/**
 * Inspects a Spring Boot executable JAR (fat or `-Djarmode=tools` extracted)
 * without decompressing the archive, returning true only when it declares
 * `Qwen-Managed-Local-Aot: true` in `META-INF/MANIFEST.MF` and contains the
 * generated `ManagedAgentServerApplication__ApplicationContextInitializer`.
 */
export function hasManagedLocalAotArtifact(serverJarPath: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(serverJarPath, 'r');
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 22 || stat.size >= 0xffffffff) {
      return false;
    }
    const tailSize = Math.min(stat.size, ZIP_MAX_EOCD_TAIL_BYTES);
    const tail = Buffer.allocUnsafe(tailSize);
    if (!readExact(fd, tail, stat.size - tailSize)) {
      return false;
    }

    let eocdOffset = -1;
    for (let i = tailSize - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === ZIP_EOCD_SIGNATURE) {
        const commentLen = tail.readUInt16LE(i + 20);
        if (i + 22 + commentLen === tailSize) {
          eocdOffset = i;
          break;
        }
      }
    }
    if (eocdOffset < 0) {
      return false;
    }

    const cdSize = tail.readUInt32LE(eocdOffset + 12);
    const cdOffset = tail.readUInt32LE(eocdOffset + 16);
    if (
      cdSize === 0xffffffff ||
      cdOffset === 0xffffffff ||
      cdSize === 0 ||
      cdSize > ZIP_MAX_CENTRAL_DIR_BYTES ||
      cdOffset + cdSize > stat.size
    ) {
      return false;
    }

    const cd = Buffer.allocUnsafe(cdSize);
    if (!readExact(fd, cd, cdOffset)) {
      return false;
    }

    let hasInitializer = false;
    let manifestEntry:
      | {
          method: number;
          compSize: number;
          uncompSize: number;
          localHeaderOffset: number;
        }
      | undefined;

    let pos = 0;
    while (pos + 46 <= cd.length) {
      if (cd.readUInt32LE(pos) !== ZIP_CENTRAL_DIR_SIGNATURE) {
        return false;
      }
      const method = cd.readUInt16LE(pos + 10);
      const compSize = cd.readUInt32LE(pos + 20);
      const uncompSize = cd.readUInt32LE(pos + 24);
      const nameLen = cd.readUInt16LE(pos + 28);
      const extraLen = cd.readUInt16LE(pos + 30);
      const commentLen = cd.readUInt16LE(pos + 32);
      const localHeaderOffset = cd.readUInt32LE(pos + 42);
      const nextPos = pos + 46 + nameLen + extraLen + commentLen;
      if (nextPos > cd.length) {
        return false;
      }
      const name = cd.toString('utf8', pos + 46, pos + 46 + nameLen);
      if (AOT_INITIALIZER_ENTRIES.has(name)) {
        hasInitializer = true;
      } else if (name === 'META-INF/MANIFEST.MF') {
        manifestEntry = { method, compSize, uncompSize, localHeaderOffset };
      }
      pos = nextPos;
    }

    if (!hasInitializer || !manifestEntry) {
      return false;
    }
    if (
      manifestEntry.compSize === 0xffffffff ||
      manifestEntry.uncompSize === 0xffffffff ||
      manifestEntry.compSize > ZIP_MAX_MANIFEST_BYTES ||
      manifestEntry.uncompSize > ZIP_MAX_MANIFEST_BYTES ||
      manifestEntry.localHeaderOffset + 30 > stat.size
    ) {
      return false;
    }

    const localHeader = Buffer.allocUnsafe(30);
    if (!readExact(fd, localHeader, manifestEntry.localHeaderOffset)) {
      return false;
    }
    if (localHeader.readUInt32LE(0) !== ZIP_LOCAL_HEADER_SIGNATURE) {
      return false;
    }
    const localNameLen = localHeader.readUInt16LE(26);
    const localExtraLen = localHeader.readUInt16LE(28);
    const dataOffset =
      manifestEntry.localHeaderOffset + 30 + localNameLen + localExtraLen;
    if (dataOffset + manifestEntry.compSize > stat.size) {
      return false;
    }

    const rawData = Buffer.allocUnsafe(manifestEntry.compSize);
    if (!readExact(fd, rawData, dataOffset)) {
      return false;
    }
    let manifestBytes: Buffer;
    if (manifestEntry.method === 0) {
      manifestBytes = rawData;
    } else if (manifestEntry.method === 8) {
      manifestBytes = inflateRawSync(rawData, {
        maxOutputLength: ZIP_MAX_MANIFEST_BYTES,
      });
    } else {
      return false;
    }

    return manifestDeclaresManagedLocalAot(manifestBytes.toString('utf8'));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function isTruthySpringFlag(value: unknown): boolean {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    return value.trim().toLowerCase() === 'true';
  }
  return false;
}

function hasDynamicConditionalInJsonObject(
  node: unknown,
  prefix: string,
): boolean {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    return false;
  }
  for (const [key, value] of Object.entries(node)) {
    const combined = prefix ? `${prefix}.${key}` : key;
    if (
      DYNAMIC_CONDITIONAL_KEYS.has(canonicalSpringKey(combined)) &&
      isTruthySpringFlag(value)
    ) {
      return true;
    }
    if (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      hasDynamicConditionalInJsonObject(value, combined)
    ) {
      return true;
    }
  }
  return false;
}

function hasDynamicConditionalOverride(javaEnv: NodeJS.ProcessEnv): boolean {
  for (const [key, value] of Object.entries(javaEnv)) {
    if (
      typeof value === 'string' &&
      DYNAMIC_CONDITIONAL_KEYS.has(canonicalSpringKey(key)) &&
      isTruthySpringFlag(value)
    ) {
      return true;
    }
  }
  const springJson = javaEnv['SPRING_APPLICATION_JSON'];
  if (typeof springJson === 'string' && springJson.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(springJson);
      if (hasDynamicConditionalInJsonObject(parsed, '')) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

function isAotExplicitlyDisabled(env: NodeJS.ProcessEnv): boolean {
  for (const [key, value] of Object.entries(env)) {
    if (
      typeof value === 'string' &&
      canonicalSpringKey(key) === 'QWENMANAGEDAGENTAOT' &&
      DISABLE_VALUES.has(value.trim().toLowerCase())
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true when it is safe and supported to launch the managed-local Java
 * control plane with `-Dspring.aot.enabled=true`:
 * 1. `QWEN_MANAGED_AGENT_AOT` is not explicitly disabled in the host env.
 * 2. `SPRING_PROFILES_ACTIVE` is strictly `managed-local`.
 * 3. No runtime passthrough property toggles a `@ConditionalOnProperty` bean
 *    that was excluded at AOT build time (e.g. OTel tracing / OTLP metrics).
 * 4. The target server JAR ships matching `managed-local` AOT artifacts.
 */
export function shouldEnableManagedLocalAot(
  serverJarPath: string,
  javaEnv: NodeJS.ProcessEnv,
  hostEnv: NodeJS.ProcessEnv,
): boolean {
  if (isAotExplicitlyDisabled(hostEnv)) {
    return false;
  }
  if (javaEnv['SPRING_PROFILES_ACTIVE']?.trim() !== 'managed-local') {
    return false;
  }
  if (hasDynamicConditionalOverride(javaEnv)) {
    return false;
  }
  return hasManagedLocalAotArtifact(serverJarPath);
}
