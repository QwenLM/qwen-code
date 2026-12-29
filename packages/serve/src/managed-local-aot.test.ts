/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  hasManagedLocalAotArtifact,
  shouldEnableManagedLocalAot,
} from './managed-local-aot.js';
import { managedLocalJavaEnvironment } from './managed-local-serve.js';
import type { ManagedLocalState } from './managed-local-state.js';

const AOT_INIT_CLASS =
  'com/alibaba/qwen/code/managedagent/ManagedAgentServerApplication__ApplicationContextInitializer.class';

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(
  entries: ReadonlyArray<{
    name: string;
    content: Buffer | string;
    compress?: boolean;
  }>,
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const plain = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, 'utf8');
    const method = entry.compress ? 8 : 0;
    const payload = entry.compress ? deflateRawSync(plain) : plain;
    const crc = crc32(plain);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(plain.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(plain.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(offset, 42);

    localParts.push(local, nameBuf, payload);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

describe('managed-local-aot', () => {
  const tempDirs: string[] = [];

  function makeJar(filename: string, content: Buffer): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'managed-local-aot-'));
    tempDirs.push(dir);
    const jarPath = path.join(dir, filename);
    writeFileSync(jarPath, content);
    return jarPath;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects a fat JAR built with -Pmanaged-local-aot (DEFLATE and STORE)', () => {
    for (const compress of [false, true]) {
      const jarPath = makeJar(
        `fat-${compress}.jar`,
        buildZip([
          {
            name: 'META-INF/MANIFEST.MF',
            content:
              'Manifest-Version: 1.0\r\nMain-Class: org.springframework.boot.loader.launch.JarLauncher\r\nQwen-Managed-Local-Aot: true\r\n\r\n',
            compress,
          },
          {
            name: `BOOT-INF/classes/${AOT_INIT_CLASS}`,
            content: Buffer.from('cafe'),
            compress,
          },
        ]),
      );
      expect(hasManagedLocalAotArtifact(jarPath)).toBe(true);
    }
  });

  it('detects an extracted Spring Boot JAR layout and unfolded manifest lines', () => {
    const jarPath = makeJar(
      'extracted.jar',
      buildZip([
        {
          name: 'META-INF/MANIFEST.MF',
          content:
            'Manifest-Version: 1.0\r\nQwen-Managed-Local-\r\n Aot: true\r\n\r\n',
          compress: true,
        },
        {
          name: AOT_INIT_CLASS,
          content: Buffer.from('cafe'),
        },
      ]),
    );
    expect(hasManagedLocalAotArtifact(jarPath)).toBe(true);
  });

  it('returns false when manifest header or initializer class is missing, or for non-ZIP files', () => {
    const noManifestHeader = makeJar(
      'no-header.jar',
      buildZip([
        {
          name: 'META-INF/MANIFEST.MF',
          content: 'Manifest-Version: 1.0\r\n\r\n',
        },
        {
          name: `BOOT-INF/classes/${AOT_INIT_CLASS}`,
          content: Buffer.from('cafe'),
        },
      ]),
    );
    expect(hasManagedLocalAotArtifact(noManifestHeader)).toBe(false);

    const noInitializer = makeJar(
      'no-init.jar',
      buildZip([
        {
          name: 'META-INF/MANIFEST.MF',
          content:
            'Manifest-Version: 1.0\r\nQwen-Managed-Local-Aot: true\r\n\r\n',
        },
      ]),
    );
    expect(hasManagedLocalAotArtifact(noInitializer)).toBe(false);

    const falseHeader = makeJar(
      'false-header.jar',
      buildZip([
        {
          name: 'META-INF/MANIFEST.MF',
          content:
            'Manifest-Version: 1.0\r\nQwen-Managed-Local-Aot: false\r\n\r\n',
        },
        {
          name: `BOOT-INF/classes/${AOT_INIT_CLASS}`,
          content: Buffer.from('cafe'),
        },
      ]),
    );
    expect(hasManagedLocalAotArtifact(falseHeader)).toBe(false);

    const notAZip = makeJar('fake.jar', Buffer.from('not a zip file'));
    expect(hasManagedLocalAotArtifact(notAZip)).toBe(false);
    expect(hasManagedLocalAotArtifact('/nonexistent/server.jar')).toBe(false);
  });

  it('gates AOT activation on profile, escape hatch, and dynamic @ConditionalOnProperty telemetry flags', () => {
    const aotJar = makeJar(
      'aot.jar',
      buildZip([
        {
          name: 'META-INF/MANIFEST.MF',
          content:
            'Manifest-Version: 1.0\r\nQwen-Managed-Local-Aot: true\r\n\r\n',
        },
        {
          name: `BOOT-INF/classes/${AOT_INIT_CLASS}`,
          content: Buffer.from('cafe'),
        },
      ]),
    );
    const baseJavaEnv: NodeJS.ProcessEnv = {
      SPRING_PROFILES_ACTIVE: 'managed-local',
      SPRING_APPLICATION_JSON: JSON.stringify({
        'server.port': '43210',
        'qwen.managed-agent.telemetry.session-component-timings-enabled': true,
      }),
    };

    expect(shouldEnableManagedLocalAot(aotJar, baseJavaEnv, {})).toBe(true);

    const defaultJar = makeJar(
      'default.jar',
      buildZip([
        {
          name: 'META-INF/MANIFEST.MF',
          content: 'Manifest-Version: 1.0\r\n\r\n',
        },
      ]),
    );
    expect(shouldEnableManagedLocalAot(defaultJar, baseJavaEnv, {})).toBe(
      false,
    );
    expect(
      shouldEnableManagedLocalAot(
        aotJar,
        {
          SPRING_PROFILES_ACTIVE: 'managed-local',
          SPRING_APPLICATION_JSON: '{malformed',
        },
        {},
      ),
    ).toBe(false);

    // Explicit escape hatch disables AOT (including Spring relaxed spellings).
    for (const [envKey, value] of [
      ['QWEN_MANAGED_AGENT_AOT', 'false'],
      ['QWEN_MANAGED_AGENT_AOT', '0'],
      ['QWEN_MANAGED_AGENT_AOT', 'off'],
      ['QWEN_MANAGED_AGENT_AOT', 'NO'],
      ['qwen.managed-agent.aot', 'false'],
    ] as const) {
      expect(
        shouldEnableManagedLocalAot(aotJar, baseJavaEnv, {
          [envKey]: value,
        }),
      ).toBe(false);
    }
    expect(
      shouldEnableManagedLocalAot(aotJar, baseJavaEnv, {
        QWEN_MANAGED_AGENT_AOT: 'true',
      }),
    ).toBe(true);

    // Non-managed-local profiles never activate managed-local AOT.
    expect(
      shouldEnableManagedLocalAot(
        aotJar,
        { ...baseJavaEnv, SPRING_PROFILES_ACTIVE: 'managed-local,extra' },
        {},
      ),
    ).toBe(false);

    // Dynamic telemetry, channels, and tool-publication/external-shell flags fall back to non-AOT mode.
    for (const envKey of [
      'QWEN_MANAGED_AGENT_TELEMETRY_ENABLED',
      'qwen.managed-agent.telemetry.enabled',
      'QWEN_MANAGED_AGENT_TELEMETRY_METRICS_EXPORT_ENABLED',
      'qwen.managed-agent.telemetry.metrics-export-enabled',
      'QWEN_MANAGED_AGENT_CHANNELS_ENABLED',
      'qwen.managed-agent.channels.enabled',
      'QWEN_MANAGED_AGENT_TOOL_PUBLICATION_ENABLED',
      'qwen.managed-agent.tool-publication.enabled',
      'QWEN_MANAGED_AGENT_EXTERNAL_WORKSPACE_SHELL_ENABLED',
      'qwen.managed-agent.harness.external-workspace-shell-enabled',
    ]) {
      expect(
        shouldEnableManagedLocalAot(
          aotJar,
          { ...baseJavaEnv, [envKey]: 'true' },
          {},
        ),
      ).toBe(false);
    }

    // Nested or flat telemetry flags inside SPRING_APPLICATION_JSON also fall back.
    expect(
      shouldEnableManagedLocalAot(
        aotJar,
        {
          SPRING_PROFILES_ACTIVE: 'managed-local',
          SPRING_APPLICATION_JSON: JSON.stringify({
            qwen: { 'managed-agent': { telemetry: { enabled: true } } },
          }),
        },
        {},
      ),
    ).toBe(false);

    // Explicit telemetry=false still keeps AOT enabled.
    expect(
      shouldEnableManagedLocalAot(
        aotJar,
        {
          ...baseJavaEnv,
          QWEN_MANAGED_AGENT_TELEMETRY_ENABLED: 'false',
        },
        {},
      ),
    ).toBe(true);

    for (const json of [
      JSON.stringify({ 'qwen.managed-agent.channels.enabled': true }),
      JSON.stringify({
        qwen: { 'managed-agent': { channels: { enabled: true } } },
      }),
    ]) {
      expect(
        shouldEnableManagedLocalAot(
          aotJar,
          { ...baseJavaEnv, SPRING_APPLICATION_JSON: json },
          {},
        ),
      ).toBe(false);
    }

    const state: ManagedLocalState = {
      schemaVersion: 1,
      installationId: 'local-id',
      publicToken: 'public-token',
      harnessToken: 'harness-token',
      brokerToken: 'broker-token',
      signingKey: 'signing-key',
      writerBindingKey: 'writer-key',
      runtimeCredentialKey: 'runtime-key',
      capabilityDigest: `sha256:${'a'.repeat(64)}`,
      javaPort: 5011,
      harnessPort: 5012,
    };
    const runtime = { java: '/java', serverJar: aotJar, cliEntry: '/cli.js' };
    const baseServeJavaEnv = managedLocalJavaEnvironment(
      state,
      '/tmp/managed-local-aot-test',
      runtime,
    );
    expect(shouldEnableManagedLocalAot(aotJar, baseServeJavaEnv, {})).toBe(
      true,
    );
    const channelJavaEnv = managedLocalJavaEnvironment(
      state,
      '/tmp/managed-local-aot-test',
      runtime,
      [],
      'default',
      undefined,
      undefined,
      { internalPort: 5013 },
    );
    expect(shouldEnableManagedLocalAot(aotJar, channelJavaEnv, {})).toBe(false);
  });
});
