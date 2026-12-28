/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { computeExternalStorageRef, sha256Hex } from './crypto-utils.js';
import { GatewayError } from './errors.js';
import { isStrictBase64, requireStrictOrigin } from './http-utils.js';
import {
  assertNoReservedTerminalCallId,
  buildVirtualMountRoot,
  isAttestPath,
  isOrdinaryToolExecutionPath,
  isValidCanonicalHostPath,
  isValidJavaRegisteredPath,
  mapHostPathToVirtual,
  mapVirtualPathToHost,
  translateAttestRequestBody,
  translateAttestResponseBody,
  translateBootForWorker,
} from './path-mapping.js';

function makeFlatJavaBoot(mountRoot: string): Record<string, unknown> {
  return {
    type: 'boot',
    version: 2,
    managedContext: 'managed-context/1',
    runtimeInstanceId: 'rt-1',
    runtimeIncarnation: 'inc-1',
    leaseId: 'lease-1',
    provisionRequestId: 'prov-1',
    epoch: 1,
    token: 'lease-secret-token',
    tenantId: 'tenant-1',
    workspaceId: 'pw_abc123',
    workspaceGeneration: '1',
    storageId: 'pw_abc123',
    mountRoot,
    capabilityDigest: `sha256:${'a'.repeat(64)}`,
    isolationClass: 'session',
    storage: {
      kind: 'external',
      physicalKey: 'pwk_0123456789abcdef',
      aliasPath: mountRoot,
      mountRoot,
      registrationRevision: 1,
    },
  };
}

describe('path-mapping and contract utilities', () => {
  it('validates Java registeredPath syntax strictly', () => {
    expect(isValidJavaRegisteredPath('/personal/pw_abc-123.v1')).toBe(true);
    expect(isValidJavaRegisteredPath('/')).toBe(false);
    expect(isValidJavaRegisteredPath('/personal/My Project')).toBe(false);
    expect(isValidJavaRegisteredPath('/personal/中文目录')).toBe(false);
    expect(isValidJavaRegisteredPath('C:\\Users\\alice\\repo')).toBe(false);
    expect(isValidJavaRegisteredPath('/personal/../etc')).toBe(false);
    expect(isValidJavaRegisteredPath('/personal/./repo')).toBe(false);
    expect(buildVirtualMountRoot('pw_abc123')).toBe('/personal/pw_abc123');
    expect(() => buildVirtualMountRoot('bad id with space')).toThrow(
      GatewayError,
    );
  });

  it('maps POSIX paths with spaces and CJK bidirectionally', () => {
    const virtualRoot = '/personal/pw_cjk01';
    const realRoot = '/Users/alice/My Project/代码仓库';

    expect(isValidCanonicalHostPath(realRoot)).toBe(true);
    expect(mapVirtualPathToHost(virtualRoot, virtualRoot, realRoot)).toBe(
      realRoot,
    );
    expect(
      mapVirtualPathToHost(
        `${virtualRoot}/packages/app`,
        virtualRoot,
        realRoot,
      ),
    ).toBe(`${realRoot}/packages/app`);
    expect(mapHostPathToVirtual(realRoot, virtualRoot, realRoot)).toBe(
      virtualRoot,
    );
    expect(
      mapHostPathToVirtual(`${realRoot}/packages/app`, virtualRoot, realRoot),
    ).toBe(`${virtualRoot}/packages/app`);
  });

  it('maps Windows drive paths bidirectionally and blocks traversal', () => {
    const virtualRoot = '/personal/pw_win01';
    const realRoot = 'C:\\Users\\alice\\My Project\\repo';

    expect(isValidCanonicalHostPath(realRoot)).toBe(true);
    expect(mapVirtualPathToHost(virtualRoot, virtualRoot, realRoot)).toBe(
      realRoot,
    );
    expect(
      mapVirtualPathToHost(`${virtualRoot}/src/nested`, virtualRoot, realRoot),
    ).toBe('C:\\Users\\alice\\My Project\\repo\\src\\nested');
    expect(
      mapHostPathToVirtual(
        'c:\\users\\alice\\my project\\repo\\src\\nested',
        virtualRoot,
        realRoot,
      ),
    ).toBe(`${virtualRoot}/src/nested`);

    expect(() =>
      mapVirtualPathToHost(`${virtualRoot}/../escape`, virtualRoot, realRoot),
    ).toThrow(GatewayError);
    expect(() =>
      mapVirtualPathToHost(`${virtualRoot}/bad\0seg`, virtualRoot, realRoot),
    ).toThrow(GatewayError);
    expect(() =>
      mapVirtualPathToHost('/personal/other_ws/src', virtualRoot, realRoot),
    ).toThrow(GatewayError);
    expect(
      mapHostPathToVirtual('D:\\other\\repo', virtualRoot, realRoot),
    ).toBeNull();
  });

  it('translates flat Java boot v2 documents and strips extraneous storage key', () => {
    const virtualRoot = '/personal/pw_abc123';
    const realRoot = '/Users/alice/My Project/代码';
    const flatBoot = makeFlatJavaBoot(virtualRoot);

    const translated = translateBootForWorker(flatBoot, virtualRoot, realRoot);
    expect(translated.workerBoot['mountRoot']).toBe(realRoot);
    expect(Object.hasOwn(translated.workerBoot, 'storage')).toBe(false);
    expect(translated.runtimeInstanceId).toBe('rt-1');
    expect(translated.leaseId).toBe('lease-1');
    expect(translated.leaseEpoch).toBe(1);
  });

  it('translates wrapped boot.context + boot.storage shapes and rejects mismatched roots', () => {
    const virtualRoot = '/personal/pw_abc123';
    const realRoot = 'C:\\Users\\alice\\My Repo';
    const inner = makeFlatJavaBoot(virtualRoot);
    delete inner['storage'];

    const wrapped = {
      context: inner,
      storage: {
        kind: 'external',
        mountRoot: virtualRoot,
        physicalKey: 'pwk_0123456789abcdef',
      },
    };
    const translated = translateBootForWorker(wrapped, virtualRoot, realRoot);
    expect(translated.workerBoot['mountRoot']).toBe(realRoot);

    const mismatched = {
      ...wrapped,
      storage: { mountRoot: '/personal/other_ws' },
    };
    expect(() =>
      translateBootForWorker(mismatched, virtualRoot, realRoot),
    ).toThrow(GatewayError);
  });

  it('translates /attest requests and responses bidirectionally', () => {
    const virtualRoot = '/personal/pw_abc123';
    const realRoot = '/Users/alice/My Project';

    const reqBody = JSON.stringify({
      protocolVersion: 3,
      mountRoot: virtualRoot,
      tenantId: 'tenant-1',
    });
    const translatedReq = translateAttestRequestBody(
      reqBody,
      virtualRoot,
      realRoot,
    );
    expect(JSON.parse(translatedReq!)).toEqual({
      protocolVersion: 3,
      mountRoot: realRoot,
      tenantId: 'tenant-1',
    });

    const respBody = JSON.stringify({
      protocolVersion: 3,
      mountRoot: realRoot,
      runtimeInstanceId: 'rt-1',
    });
    const translatedResp = translateAttestResponseBody(
      respBody,
      virtualRoot,
      realRoot,
    );
    expect(JSON.parse(translatedResp!)).toEqual({
      protocolVersion: 3,
      mountRoot: virtualRoot,
      runtimeInstanceId: 'rt-1',
    });
  });

  it('matches Java ExternalWorkspaceProvisioner.storageRef canonical digest', () => {
    const expected = sha256Hex(
      '{"physicalKey":"pwk_1234","providerId":"worker-gateway","registrationRevision":1}',
    );
    expect(computeExternalStorageRef('worker-gateway', 'pwk_1234', 1)).toBe(
      expected,
    );
  });

  it('enforces strict origin and strict base64 validation', () => {
    expect(requireStrictOrigin('http://127.0.0.1:8782')).toBe(
      'http://127.0.0.1:8782',
    );
    expect(requireStrictOrigin('https://proxy.example.com')).toBe(
      'https://proxy.example.com',
    );
    expect(() => requireStrictOrigin('http://127.0.0.1:8782/proxy')).toThrow(
      GatewayError,
    );
    expect(() => requireStrictOrigin('http://127.0.0.1:8782/')).toThrow(
      GatewayError,
    );
    expect(() =>
      requireStrictOrigin('http://user:pass@127.0.0.1:8782'),
    ).toThrow(GatewayError);

    expect(isStrictBase64('')).toBe(true);
    expect(isStrictBase64(Buffer.from('hello world').toString('base64'))).toBe(
      true,
    );
    expect(isStrictBase64('not-valid-base64!!!')).toBe(false);
    expect(isStrictBase64('abc')).toBe(false);
    expect(isStrictBase64('ab=c')).toBe(false);
  });

  it('rejects all UNC spellings, control chars, sibling-prefix escapes, and Windows trailing-dot/space traversal', () => {
    expect(isValidCanonicalHostPath('\\\\attacker\\share')).toBe(false);
    expect(isValidCanonicalHostPath('//attacker/share')).toBe(false);
    expect(isValidCanonicalHostPath('/\\attacker\\share')).toBe(false);
    expect(isValidCanonicalHostPath('/home/alice/bad\u0000dir')).toBe(false);
    expect(isValidCanonicalHostPath('/home/alice/bad\u001fdir')).toBe(false);
    expect(isValidCanonicalHostPath('C:\\Users\\alice\\.. \\repo')).toBe(false);
    expect(isValidCanonicalHostPath('C:\\Users\\alice\\repo')).toBe(true);
    expect(isValidCanonicalHostPath('C:/Users/alice/repo')).toBe(true);

    // Sibling-prefix escapes rejected in both directions.
    expect(() =>
      mapVirtualPathToHost(
        '/personal/pw_1_other/src',
        '/personal/pw_1',
        '/Users/alice/My Project',
      ),
    ).toThrow(GatewayError);
    expect(
      mapHostPathToVirtual(
        '/Users/alice/My Project_other/src',
        '/personal/pw_1',
        '/Users/alice/My Project',
      ),
    ).toBeNull();

    // Windows trailing-dot/space traversal segments rejected in both directions.
    expect(() =>
      mapVirtualPathToHost(
        '/personal/pw_win/.. ',
        '/personal/pw_win',
        'C:\\Users\\alice\\repo',
      ),
    ).toThrow(GatewayError);
    expect(() =>
      mapVirtualPathToHost(
        '/personal/pw_win/. ',
        '/personal/pw_win',
        'C:\\Users\\alice\\repo',
      ),
    ).toThrow(GatewayError);
    expect(
      mapHostPathToVirtual(
        'C:\\Users\\alice\\repo\\.. ',
        '/personal/pw_win',
        'C:\\Users\\alice\\repo',
      ),
    ).toBeNull();
    expect(
      mapHostPathToVirtual(
        '/Users/alice/My Project/sub\u0000evil',
        '/personal/pw_1',
        '/Users/alice/My Project',
      ),
    ).toBeNull();
  });

  it('translates /v2/attest workspaceCwd bidirectionally and blocks non-canonical or deeply nested terminal-attach: payloads', () => {
    const virtualRoot = '/personal/pw_v2';
    const realRoot = '/Users/alice/v2 repo';

    expect(isAttestPath('/internal/managed-runtime/v2/attest')).toBe(true);
    expect(isAttestPath('/internal/managed-runtime/v2//attest/')).toBe(true);
    expect(
      JSON.parse(
        translateAttestRequestBody(
          JSON.stringify({ workspaceCwd: virtualRoot }),
          virtualRoot,
          realRoot,
        )!,
      ),
    ).toEqual({ workspaceCwd: realRoot });
    expect(
      JSON.parse(
        translateAttestResponseBody(
          JSON.stringify({ workspaceCwd: realRoot }),
          virtualRoot,
          realRoot,
        )!,
      ),
    ).toEqual({ workspaceCwd: virtualRoot });

    // Non-canonical route spellings normalize before matching ordinary execution paths.
    expect(
      isOrdinaryToolExecutionPath('/internal/managed-runtime/v3/%65xecute'),
    ).toBe(true);
    expect(
      isOrdinaryToolExecutionPath('/internal/managed-runtime/v3//execute'),
    ).toBe(true);
    expect(
      isOrdinaryToolExecutionPath(
        '/internal/managed-runtime/v3/foo/../execute',
      ),
    ).toBe(true);
    expect(
      isOrdinaryToolExecutionPath('/internal/managed-runtime/v3%5Cexecute'),
    ).toBe(true);
    expect(
      isOrdinaryToolExecutionPath('/internal/managed-runtime/v3\\execute'),
    ).toBe(true);

    // Leading whitespace and deep nesting (>8 levels) are all caught without stack overflow.
    expect(() =>
      assertNoReservedTerminalCallId(
        '/internal/managed-runtime/v3/%65xecute',
        JSON.stringify({ executionCallId: '   terminal-attach:trimmed' }),
      ),
    ).toThrow(GatewayError);

    // BOM-prefixed and unparseable payloads carrying terminal-attach: fail closed.
    expect(() =>
      assertNoReservedTerminalCallId(
        '/internal/managed-runtime/v3/execute',
        `\uFEFF${JSON.stringify({ executionCallId: 'terminal-attach:bom' })}`,
      ),
    ).toThrow(GatewayError);
    expect(() =>
      assertNoReservedTerminalCallId(
        '/internal/managed-runtime/v3/execute',
        '{"executionCallId":"terminal-attach:truncated"',
      ),
    ).toThrow(GatewayError);

    let deep: Record<string, unknown> = {
      executionCallId: 'terminal-attach:deep-30',
    };
    for (let i = 0; i < 30; i++) {
      deep = { nested: deep };
    }
    expect(() =>
      assertNoReservedTerminalCallId(
        '/internal/managed-runtime/v3//execute',
        JSON.stringify(deep),
      ),
    ).toThrow(GatewayError);
  });
});
