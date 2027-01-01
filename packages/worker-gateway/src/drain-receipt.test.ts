/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IncomingMessage } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { fileReceipt, pinnedDrain } from './drain-receipt.js';
import type { RuntimeLeaseRecord } from './types.js';

const VALID_RESOURCE_ID = 'f120dc54-3d91-4dbb-84e3-3ca1127a883c';
const VALID_CHANNEL_ID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const VALID_DIGEST = '0123456789abcdef'.repeat(4);

function makeProof(
  overrides?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    resourceId: VALID_RESOURCE_ID,
    kind: 'external-publication',
    schemaVersion: 1,
    byteLength: 231,
    digest: VALID_DIGEST,
    ...overrides,
  };
}

function makeReceipt(
  overrides?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    protocolVersion: 2,
    state: 'drained',
    proof: makeProof(),
    receipts: [],
    ...overrides,
  };
}

function makeLease(
  overrides?: Partial<RuntimeLeaseRecord>,
): RuntimeLeaseRecord {
  return {
    filesDrain: true,
    leaseId: 'lease-1',
    leaseTokenHash: 'b'.repeat(64),
    leaseEpoch: 1,
    handle: 'str:handle-1',
    runtimeInstanceId: 'rt-1',
    runtimeIncarnation: 'inc-1',
    provisionRequestId: 'prov-1',
    identity: 'ident-1',
    tenantId: 'tenant-1',
    actorId: 'actor-1',
    workspaceId: 'pw_ws1',
    nodeId: 'pwn_1',
    canonicalRoot: '/home/alice/repo',
    virtualMountRoot: '/personal/pw_ws1',
    providerId: 'worker-gateway',
    physicalKey: 'pwk_1',
    registrationRevision: 7,
    storageRef: 'ref-1',
    state: 'RUNNING',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeRequest(
  overrides?: Partial<Pick<IncomingMessage, 'method' | 'headers'>>,
): IncomingMessage {
  return {
    method: 'POST',
    headers: {
      'x-qwen-managed-runtime-incarnation': 'inc-1',
      'x-qwen-managed-storage-revision': '7',
    },
    ...overrides,
  } as IncomingMessage;
}

describe('fileReceipt', () => {
  it('accepts valid compact JSON receipts across byteLength and UUIDv4 boundaries', () => {
    expect(fileReceipt(JSON.stringify(makeReceipt()))).toBe(true);

    // Distinct key orders remain compact round-trip JSON accepted by both gateway and Java.
    const altOrder = JSON.stringify({
      protocolVersion: 2,
      proof: {
        kind: 'external-publication',
        schemaVersion: 1,
        resourceId: 'f120dc54-3d91-4dbb-94e3-3ca1127a883c',
        digest: 'f'.repeat(64),
        byteLength: 1,
      },
      receipts: [],
      state: 'drained',
    });
    expect(fileReceipt(altOrder)).toBe(true);

    for (const variant of ['8', '9', 'a', 'b']) {
      const receipt = makeReceipt({
        proof: makeProof({
          resourceId: `f120dc54-3d91-4dbb-${variant}4e3-3ca1127a883c`,
        }),
      });
      expect(fileReceipt(JSON.stringify(receipt))).toBe(true);
    }

    expect(
      fileReceipt(
        JSON.stringify(makeReceipt({ proof: makeProof({ byteLength: 1 }) })),
      ),
    ).toBe(true);
    expect(
      fileReceipt(
        JSON.stringify(
          makeReceipt({ proof: makeProof({ byteLength: 67108864 }) }),
        ),
      ),
    ).toBe(true);
  });

  it('rejects non-empty receipts including realistic external-shell receipt entries', () => {
    const realisticEntry = {
      channelId: VALID_CHANNEL_ID,
      receipt: makeProof({
        resourceId: 'b120dc54-3d91-4dbb-a4e3-3ca1127a883c',
        byteLength: 128,
        digest: 'c'.repeat(64),
      }),
    };
    expect(
      fileReceipt(JSON.stringify(makeReceipt({ receipts: [realisticEntry] }))),
    ).toBe(false);
    expect(
      fileReceipt(
        JSON.stringify(
          makeReceipt({ receipts: [realisticEntry, realisticEntry] }),
        ),
      ),
    ).toBe(false);
    expect(fileReceipt(JSON.stringify(makeReceipt({ receipts: [{}] })))).toBe(
      false,
    );
  });

  it('rejects empty, undefined, oversized (>65536 bytes), non-JSON, and non-object inputs', () => {
    expect(fileReceipt(undefined)).toBe(false);
    expect(fileReceipt('')).toBe(false);

    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      const oversizedAscii = 'a'.repeat(65537);
      expect(Buffer.byteLength(oversizedAscii)).toBe(65537);
      expect(fileReceipt(oversizedAscii)).toBe(false);
      expect(parseSpy).not.toHaveBeenCalled();

      // Multi-byte UTF-8: fewer than 65536 UTF-16 code units, but 65537 UTF-8 bytes.
      const oversizedUtf8 = `${'中'.repeat(21845)}aa`;
      expect(oversizedUtf8.length).toBeLessThan(65536);
      expect(Buffer.byteLength(oversizedUtf8, 'utf8')).toBe(65537);
      expect(fileReceipt(oversizedUtf8)).toBe(false);
      expect(parseSpy).not.toHaveBeenCalled();
    } finally {
      parseSpy.mockRestore();
    }

    for (const invalid of [
      '{not-json',
      '{"protocolVersion":2',
      'null',
      '[]',
      '123',
      '"drained"',
      'true',
    ]) {
      expect(fileReceipt(invalid)).toBe(false);
    }
  });

  it('rejects non-canonical JSON (extra whitespace, duplicate keys, non-canonical numbers or escapes)', () => {
    const valid = JSON.stringify(makeReceipt());
    expect(fileReceipt(` ${valid}`)).toBe(false);
    expect(fileReceipt(`${valid} `)).toBe(false);
    expect(fileReceipt(`${valid}\n`)).toBe(false);
    expect(fileReceipt(JSON.stringify(makeReceipt(), null, 2))).toBe(false);
    expect(
      fileReceipt(valid.replace('"protocolVersion":2', '"protocolVersion": 2')),
    ).toBe(false);
    expect(
      fileReceipt(
        valid.replace('"protocolVersion":2', '"protocolVersion":2.0'),
      ),
    ).toBe(false);
    expect(
      fileReceipt(valid.replace('"byteLength":231', '"byteLength":2.31e2')),
    ).toBe(false);
    expect(fileReceipt(valid.replace('"drained"', '"\\u0064rained"'))).toBe(
      false,
    );
    expect(
      fileReceipt(
        valid.replace(
          '"protocolVersion":2',
          '"protocolVersion":2,"protocolVersion":2',
        ),
      ),
    ).toBe(false);
  });

  it('rejects missing/extra top-level keys and invalid protocolVersion, state, or receipts type', () => {
    for (const key of ['protocolVersion', 'state', 'proof', 'receipts']) {
      const missing = makeReceipt();
      delete missing[key];
      expect(fileReceipt(JSON.stringify(missing))).toBe(false);
    }

    expect(fileReceipt(JSON.stringify(makeReceipt({ extra: true })))).toBe(
      false,
    );

    for (const protocolVersion of [1, 3, '2', null, true]) {
      expect(
        fileReceipt(JSON.stringify(makeReceipt({ protocolVersion }))),
      ).toBe(false);
    }

    for (const state of ['undrained', 'unknown', 'DRAINED', '', null]) {
      expect(fileReceipt(JSON.stringify(makeReceipt({ state })))).toBe(false);
    }

    for (const receipts of [null, {}, '[]', 0, false]) {
      expect(fileReceipt(JSON.stringify(makeReceipt({ receipts })))).toBe(
        false,
      );
    }
  });

  it('rejects malformed proof objects and missing/extra proof keys', () => {
    for (const proof of [null, [], 'proof', 123, true]) {
      expect(fileReceipt(JSON.stringify(makeReceipt({ proof })))).toBe(false);
    }

    for (const key of [
      'resourceId',
      'kind',
      'schemaVersion',
      'byteLength',
      'digest',
    ]) {
      const missing = makeProof();
      delete missing[key];
      expect(fileReceipt(JSON.stringify(makeReceipt({ proof: missing })))).toBe(
        false,
      );
    }

    expect(
      fileReceipt(
        JSON.stringify(makeReceipt({ proof: makeProof({ extra: 1 }) })),
      ),
    ).toBe(false);

    for (const kind of [
      'internal-publication',
      'EXTERNAL-PUBLICATION',
      '',
      1,
    ]) {
      expect(
        fileReceipt(
          JSON.stringify(makeReceipt({ proof: makeProof({ kind }) })),
        ),
      ).toBe(false);
    }

    for (const schemaVersion of [0, 2, '1', null, 1.5]) {
      expect(
        fileReceipt(
          JSON.stringify(makeReceipt({ proof: makeProof({ schemaVersion }) })),
        ),
      ).toBe(false);
    }
  });

  it('rejects non-UUIDv4 resourceId, malformed digest, and out-of-range byteLength', () => {
    for (const resourceId of [
      123,
      null,
      '',
      'f120dc54-3d91-3dbb-84e3-3ca1127a883c', // v3
      'f120dc54-3d91-5dbb-84e3-3ca1127a883c', // v5
      'f120dc54-3d91-4dbb-04e3-3ca1127a883c', // variant 0
      'f120dc54-3d91-4dbb-74e3-3ca1127a883c', // variant 7
      'f120dc54-3d91-4dbb-c4e3-3ca1127a883c', // variant c
      'F120DC54-3D91-4DBB-84E3-3CA1127A883C', // uppercase
      'f120dc543d914dbb84e33ca1127a883c', // missing hyphens
      ` ${VALID_RESOURCE_ID}`,
      `${VALID_RESOURCE_ID} `,
    ]) {
      expect(
        fileReceipt(
          JSON.stringify(makeReceipt({ proof: makeProof({ resourceId }) })),
        ),
      ).toBe(false);
    }

    for (const digest of [
      123,
      null,
      'a'.repeat(63),
      'a'.repeat(65),
      'A'.repeat(64),
      `${'a'.repeat(63)}A`,
      'g'.repeat(64),
      `sha256:${'a'.repeat(64)}`,
    ]) {
      expect(
        fileReceipt(
          JSON.stringify(makeReceipt({ proof: makeProof({ digest }) })),
        ),
      ).toBe(false);
    }

    for (const byteLength of [
      0,
      -1,
      1.5,
      67108865,
      '1',
      null,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(
        fileReceipt(
          JSON.stringify(makeReceipt({ proof: makeProof({ byteLength }) })),
        ),
      ).toBe(false);
    }
  });
});

describe('pinnedDrain', () => {
  it('accepts POST with non-empty lease.identity, matching headers, and either canonical body key order', () => {
    const lease = makeLease();
    expect(
      pinnedDrain(
        makeRequest(),
        lease,
        '{"protocolVersion":2,"channel":"all"}',
      ),
    ).toBe(true);
    expect(
      pinnedDrain(
        makeRequest(),
        lease,
        '{"channel":"all","protocolVersion":2}',
      ),
    ).toBe(true);
    expect(
      pinnedDrain(
        makeRequest({
          headers: {
            'x-qwen-managed-runtime-incarnation': ['inc-1'],
            'x-qwen-managed-storage-revision': ['7'],
          },
        }),
        lease,
        '{"protocolVersion":2,"channel":"all"}',
      ),
    ).toBe(true);
  });

  it('rejects non-POST methods and empty lease identity', () => {
    const body = '{"protocolVersion":2,"channel":"all"}';
    for (const method of ['GET', 'PUT', 'DELETE', undefined]) {
      expect(pinnedDrain(makeRequest({ method }), makeLease(), body)).toBe(
        false,
      );
    }

    expect(
      pinnedDrain(makeRequest(), makeLease({ identity: null }), body),
    ).toBe(false);
    expect(pinnedDrain(makeRequest(), makeLease({ identity: '' }), body)).toBe(
      false,
    );
  });

  it('rejects missing, mismatched, empty, or duplicate incarnation and storage-revision headers', () => {
    const lease = makeLease();
    const body = '{"protocolVersion":2,"channel":"all"}';

    for (const headers of [
      { 'x-qwen-managed-storage-revision': '7' },
      {
        'x-qwen-managed-runtime-incarnation': '',
        'x-qwen-managed-storage-revision': '7',
      },
      {
        'x-qwen-managed-runtime-incarnation': '   ',
        'x-qwen-managed-storage-revision': '7',
      },
      {
        'x-qwen-managed-runtime-incarnation': 'inc-other',
        'x-qwen-managed-storage-revision': '7',
      },
      {
        'x-qwen-managed-runtime-incarnation': ['inc-1', 'inc-1'],
        'x-qwen-managed-storage-revision': '7',
      },
      { 'x-qwen-managed-runtime-incarnation': 'inc-1' },
      {
        'x-qwen-managed-runtime-incarnation': 'inc-1',
        'x-qwen-managed-storage-revision': '',
      },
      {
        'x-qwen-managed-runtime-incarnation': 'inc-1',
        'x-qwen-managed-storage-revision': '8',
      },
      {
        'x-qwen-managed-runtime-incarnation': 'inc-1',
        'x-qwen-managed-storage-revision': ['7', '7'],
      },
    ]) {
      expect(pinnedDrain(makeRequest({ headers }), lease, body)).toBe(false);
    }
  });

  it('rejects missing, whitespace-padded, extra-field, or malformed bodies', () => {
    const lease = makeLease();
    const req = makeRequest();

    for (const body of [
      undefined,
      '',
      '{"protocolVersion": 2, "channel": "all"}',
      ' {"protocolVersion":2,"channel":"all"}',
      '{"protocolVersion":2,"channel":"all"}\n',
      '{"protocolVersion":2,"channel":"all","extra":true}',
      '{"protocolVersion":1,"channel":"all"}',
      '{"protocolVersion":2,"channel":"events"}',
      '{"protocolVersion":2}',
      '{not-json',
    ]) {
      expect(pinnedDrain(req, lease, body)).toBe(false);
    }
  });
});
