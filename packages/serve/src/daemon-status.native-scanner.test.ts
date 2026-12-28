/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  inspectSessionScannerHealth,
  resetSessionScannerCacheForTesting,
  type SessionScannerHealth,
} from '@qwen-code/qwen-code-core/services/session-scanner.js';
import { warnIfNativeSessionScannerUnavailable } from './core-runtime.js';
import {
  captureStatusRoute,
  makeOptions,
} from './daemon-status.test-helpers.js';
import { buildDaemonStatusResponse } from './daemon-status.js';

const scannerHealthOverride = vi.hoisted(() => ({
  value: undefined as
    | import('@qwen-code/qwen-code-core/services/session-scanner.js').SessionScannerHealth
    | undefined,
}));
const nativeAdoptionRoot = vi.hoisted(
  () =>
    `${process.env['RUNNER_TEMP'] || process.env['TMPDIR'] || '/tmp'}/qwen-scanner-adoption-${process.pid}-${Math.random().toString(16).slice(2)}`,
);

vi.mock(
  '@qwen-code/qwen-code-core/utils/bundlePaths.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/bundlePaths.js')
      >();
    return {
      ...actual,
      // Exercise the installation-owned default candidate without moving a
      // real binary in the checkout or consulting QWEN_SESSION_SCAN_BIN.
      resolveBundleDir: (url: string) =>
        /\/services\/session-scanner\.[jt]s$/.test(url)
          ? `${nativeAdoptionRoot}/node_modules/@qwen-code/qwen-code`
          : actual.resolveBundleDir(url),
    };
  },
);

vi.mock(
  '@qwen-code/qwen-code-core/services/session-scanner.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/session-scanner.js')
      >();
    return {
      ...actual,
      inspectSessionScannerHealth: (
        ...args: Parameters<typeof actual.inspectSessionScannerHealth>
      ): SessionScannerHealth =>
        scannerHealthOverride.value ??
        actual.inspectSessionScannerHealth(...args),
    };
  },
);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  scannerHealthOverride.value = undefined;
  resetSessionScannerCacheForTesting();
});

afterAll(() => {
  fs.rmSync(nativeAdoptionRoot, { recursive: true, force: true });
});

describe('native-scanner diagnostics', () => {
  it('includes runtime.nativeScanner when supplied and omits it otherwise', async () => {
    const omitted = await buildDaemonStatusResponse('summary', makeOptions());
    expect(omitted.runtime.nativeScanner).toBeUndefined();
    expect(omitted.status).toBe('ok');
    expect(omitted.issues).toEqual([]);

    const getHealth = vi.fn(() => ({
      available: false,
      disabled: false,
      sessionScanShipped: true,
      expectedPackage: '@qwen-code/native-linux-x64',
    }));
    const degraded = await buildDaemonStatusResponse('summary', {
      ...makeOptions(),
      getNativeScannerHealth: getHealth,
    });
    expect(getHealth).toHaveBeenCalledTimes(1);
    expect(degraded.runtime.nativeScanner).toEqual({
      available: false,
      disabled: false,
      sessionScanShipped: true,
      expectedPackage: '@qwen-code/native-linux-x64',
    });
    expect(degraded.status).toBe('warning');
    expect(degraded.issues).toContainEqual({
      code: 'native_scanner_unavailable',
      severity: 'warning',
      message:
        'Native session-scan helper (@qwen-code/native-linux-x64) is unavailable; falling back to JavaScript scanners.',
    });

    // The rollup is pushed above the detail=full branch, so it must also fire
    // on the expensive detail — summary-only coverage would miss a section.
    const full = await buildDaemonStatusResponse('full', {
      ...makeOptions(),
      getNativeScannerHealth: getHealth,
    });
    expect(full.status).toBe('warning');
    expect(full.issues).toContainEqual(degraded.issues[0]);
  });

  it('omits native_scanner_unavailable when healthy, disabled, or not shipped for the target', async () => {
    const cases = [
      {
        available: true,
        disabled: false,
        sessionScanShipped: true,
        expectedPackage: '@qwen-code/native-linux-x64',
      },
      {
        available: false,
        disabled: true,
        sessionScanShipped: true,
        expectedPackage: '@qwen-code/native-linux-x64',
      },
      {
        available: false,
        disabled: false,
        sessionScanShipped: false,
      },
    ];

    for (const health of cases) {
      const response = await buildDaemonStatusResponse('summary', {
        ...makeOptions(),
        getNativeScannerHealth: () => health,
      });
      expect(response.status).toBe('ok');
      expect(
        response.issues.filter(
          (issue) => issue.code === 'native_scanner_unavailable',
        ),
      ).toEqual([]);
    }

    const degradedWithoutPackage = await buildDaemonStatusResponse('summary', {
      ...makeOptions(),
      getNativeScannerHealth: () => ({
        available: false,
        disabled: false,
        sessionScanShipped: true,
      }),
    });
    expect(degradedWithoutPackage.status).toBe('warning');
    expect(degradedWithoutPackage.issues).toContainEqual({
      code: 'native_scanner_unavailable',
      severity: 'warning',
      message:
        'Native session-scan helper is unavailable; falling back to JavaScript scanners.',
    });
  });

  it('names the real cause in native_scanner_unavailable instead of blaming expectedPackage', async () => {
    const expectedPackage = '@qwen-code/native-linux-arm64';
    const overrideHealth = {
      available: false,
      disabled: false,
      sessionScanShipped: true,
      expectedPackage,
      unavailableReason: 'env_override' as const,
    };

    for (const detail of ['summary', 'full'] as const) {
      const response = await buildDaemonStatusResponse(detail, {
        ...makeOptions(),
        getNativeScannerHealth: () => overrideHealth,
      });
      expect(response.status).toBe('warning');
      expect(response.runtime.nativeScanner).toEqual(overrideHealth);
      const scannerIssue = response.issues.find(
        (issue) => issue.code === 'native_scanner_unavailable',
      );
      expect(scannerIssue).toEqual({
        code: 'native_scanner_unavailable',
        severity: 'warning',
        message:
          'Native session-scan helper override (QWEN_SESSION_SCAN_BIN) could not be resolved; falling back to JavaScript scanners.',
      });
      expect(scannerIssue!.message).not.toContain(expectedPackage);
    }

    const missingPackageResponse = await buildDaemonStatusResponse('summary', {
      ...makeOptions(),
      getNativeScannerHealth: () => ({
        available: false,
        disabled: false,
        sessionScanShipped: true,
        expectedPackage,
        unavailableReason: 'missing_package' as const,
      }),
    });
    expect(missingPackageResponse.runtime.nativeScanner).toMatchObject({
      unavailableReason: 'missing_package',
    });
    expect(missingPackageResponse.issues).toContainEqual({
      code: 'native_scanner_unavailable',
      severity: 'warning',
      message:
        'Native session-scan helper (@qwen-code/native-linux-arm64) is unavailable; falling back to JavaScript scanners.',
    });

    const retiredWithoutReason = await buildDaemonStatusResponse('summary', {
      ...makeOptions(),
      getNativeScannerHealth: () => ({
        available: false,
        disabled: false,
        sessionScanShipped: true,
        expectedPackage,
        unavailableReason: 'retired' as const,
        retired: true as const,
      }),
    });
    const retiredIssue = retiredWithoutReason.issues.find(
      (issue) => issue.code === 'native_scanner_unavailable',
    );
    expect(retiredIssue).toEqual({
      code: 'native_scanner_unavailable',
      severity: 'warning',
      message:
        'Native session-scan helper was retired at runtime; falling back to JavaScript scanners.',
    });
    expect(retiredIssue!.message).not.toContain(expectedPackage);

    // Healthy and disabled states never project a stray unavailableReason.
    for (const health of [
      {
        available: true,
        disabled: false,
        sessionScanShipped: true,
        expectedPackage,
        unavailableReason: 'env_override' as const,
      },
      {
        available: false,
        disabled: true,
        sessionScanShipped: true,
        expectedPackage,
        unavailableReason: 'env_override' as const,
      },
    ]) {
      const response = await buildDaemonStatusResponse('summary', {
        ...makeOptions(),
        getNativeScannerHealth: () => health,
      });
      expect(response.runtime.nativeScanner).not.toHaveProperty(
        'unavailableReason',
      );
    }

    // On an unshipped target, a bad override is projected as env_override
    // without raising a rollup warning (JS scanning is the normal path there).
    const unshippedOverride = await buildDaemonStatusResponse('summary', {
      ...makeOptions(),
      getNativeScannerHealth: () => ({
        available: false,
        disabled: false,
        sessionScanShipped: false,
        unavailableReason: 'env_override' as const,
      }),
    });
    expect(unshippedOverride.status).toBe('ok');
    expect(unshippedOverride.runtime.nativeScanner).toEqual({
      available: false,
      disabled: false,
      sessionScanShipped: false,
      unavailableReason: 'env_override',
    });
    expect(
      unshippedOverride.issues.filter(
        (issue) => issue.code === 'native_scanner_unavailable',
      ),
    ).toEqual([]);
  });

  it('raises native_scanner_unavailable for a runtime-retired shipped helper', async () => {
    const response = await buildDaemonStatusResponse('summary', {
      ...makeOptions(),
      getNativeScannerHealth: () => ({
        available: false,
        disabled: false,
        sessionScanShipped: true,
        expectedPackage: '@qwen-code/native-linux-x64',
        unavailableReason: 'retired',
        retired: true,
        retiredReason:
          '2 consecutive empty-stdout SIGKILL exits (scan-catalog)',
      }),
    });
    expect(response.status).toBe('warning');
    const issue = response.issues.find(
      (entry) => entry.code === 'native_scanner_unavailable',
    );
    expect(issue).toEqual({
      code: 'native_scanner_unavailable',
      severity: 'warning',
      message:
        'Native session-scan helper was retired at runtime (2 consecutive empty-stdout SIGKILL exits (scan-catalog)); falling back to JavaScript scanners.',
    });
    expect(issue!.message).not.toContain('@qwen-code/native-linux-x64');
    expect(response.runtime.nativeScanner).toMatchObject({
      unavailableReason: 'retired',
      retired: true,
      available: false,
    });

    // Legacy/synthetic retired inputs without unavailableReason still word as retired.
    const legacyRetired = await buildDaemonStatusResponse('summary', {
      ...makeOptions(),
      getNativeScannerHealth: () => ({
        available: false,
        disabled: false,
        sessionScanShipped: true,
        expectedPackage: '@qwen-code/native-linux-x64',
        retired: true,
        retiredReason:
          '2 consecutive empty-stdout SIGKILL exits (scan-catalog)',
      }),
    });
    expect(legacyRetired.issues).toContainEqual(issue);
  });

  it('wires runtime.nativeScanner through /daemon/status without leaking host paths', async () => {
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', '/nonexistent/home/qwen-session-scan');

    const { poll } = captureStatusRoute();
    const initial = await poll();
    const payload = initial.body;
    expect(initial.statusCode).toBe(200);
    const nativeScanner = (payload?.['runtime'] as Record<string, unknown>)?.[
      'nativeScanner'
    ] as Record<string, unknown>;
    expect(nativeScanner).toMatchObject({
      available: false,
      disabled: false,
      unavailableReason: 'env_override',
    });
    expect(nativeScanner).not.toHaveProperty('retired');
    expect(nativeScanner).not.toHaveProperty('retiredReason');
    expect(nativeScanner).not.toHaveProperty('expectedPath');
    expect(nativeScanner).not.toHaveProperty('resolvedPath');
    const issues = (payload?.['issues'] ?? []) as Array<{
      code: string;
      severity: string;
      message: string;
    }>;
    const scannerIssues = issues.filter(
      (issue) => issue.code === 'native_scanner_unavailable',
    );
    // Expectation comes from the production probe, not from the response under
    // test: branching on the projected flag would pass silently if the route
    // dropped it.
    const hostHealth = inspectSessionScannerHealth();
    expect(nativeScanner['sessionScanShipped']).toBe(
      hostHealth.sessionScanShipped,
    );
    if (hostHealth.sessionScanShipped) {
      expect(payload?.['status']).toBe('warning');
      expect(scannerIssues).toHaveLength(1);
      expect(scannerIssues[0]!.message).toContain('QWEN_SESSION_SCAN_BIN');
      expect(scannerIssues[0]!.message).not.toContain('/nonexistent');
      if (hostHealth.expectedPackage) {
        expect(scannerIssues[0]!.message).not.toContain(
          hostHealth.expectedPackage,
        );
      }
    } else {
      expect(scannerIssues).toEqual([]);
    }

    // When the helper was retired at runtime, /daemon/status projects retired
    // and the path-free retiredReason while still withholding host paths.
    scannerHealthOverride.value = {
      available: false,
      disabled: false,
      sessionScanShipped: true,
      expectedPackage: '@qwen-code/native-darwin-arm64',
      expectedPath: '/secret/home/qwen-session-scan',
      unavailableReason: 'retired',
      retired: true,
      retiredReason: '2 consecutive empty-stdout SIGKILL exits (scan-catalog)',
    };
    const retired = await poll();
    expect(retired.statusCode).toBe(200);
    const retiredNativeScanner = (
      retired.body?.['runtime'] as Record<string, unknown>
    )?.['nativeScanner'] as Record<string, unknown>;
    expect(retiredNativeScanner).toEqual({
      available: false,
      disabled: false,
      sessionScanShipped: true,
      expectedPackage: '@qwen-code/native-darwin-arm64',
      unavailableReason: 'retired',
      retired: true,
      retiredReason: '2 consecutive empty-stdout SIGKILL exits (scan-catalog)',
    });
    expect(retiredNativeScanner).not.toHaveProperty('expectedPath');
    expect(retiredNativeScanner).not.toHaveProperty('resolvedPath');
    const retiredIssues = (
      (retired.body?.['issues'] ?? []) as Array<{
        code: string;
        message: string;
      }>
    ).filter((issue) => issue.code === 'native_scanner_unavailable');
    expect(retiredIssues).toHaveLength(1);
    expect(retiredIssues[0]!.message).toContain('retired at runtime');
    expect(retiredIssues[0]!.message).toContain(
      '2 consecutive empty-stdout SIGKILL exits (scan-catalog)',
    );
    expect(retiredIssues[0]!.message).not.toContain(
      '@qwen-code/native-darwin-arm64',
    );
    expect(retiredIssues[0]!.message).not.toContain('/secret');
  });

  // The fixture writes a POSIX script, not a Windows .exe.
  it.skipIf(
    process.platform === 'win32' ||
      !inspectSessionScannerHealth().sessionScanShipped,
  )(
    'raises and clears native_scanner_unavailable when the default native package appears',
    async () => {
      const expectedPackage = `@qwen-code/native-${process.platform}-${process.arch}`;
      const cliRoot = path.join(
        nativeAdoptionRoot,
        'node_modules',
        '@qwen-code',
        'qwen-code',
      );
      const nativeRoot = path.join(
        nativeAdoptionRoot,
        'node_modules',
        ...expectedPackage.split('/'),
      );
      const version = '2.0.0';
      fs.mkdirSync(cliRoot, { recursive: true });
      fs.writeFileSync(
        path.join(cliRoot, 'package.json'),
        JSON.stringify({
          optionalDependencies: { [expectedPackage]: version },
        }),
      );

      const { poll } = captureStatusRoute();
      const scannerIssuesOf = (
        body: Record<string, unknown>,
      ): Array<{ code: string; message: string }> =>
        (body['issues'] as Array<{ code: string; message: string }>).filter(
          (issue) => issue.code === 'native_scanner_unavailable',
        );

      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
      vi.stubEnv('QWEN_SESSION_SCAN_BIN', '');
      expect(inspectSessionScannerHealth().available).toBe(false);
      const degraded = (await poll()).body;
      const degradedIssues = scannerIssuesOf(degraded);
      expect(degradedIssues).toHaveLength(1);
      expect(degradedIssues[0]!.message).toContain(expectedPackage);
      expect(degraded['status']).toBe('warning');
      expect(
        (degraded['runtime'] as Record<string, unknown>)['nativeScanner'],
      ).toMatchObject({
        available: false,
        disabled: false,
        expectedPackage,
        unavailableReason: 'missing_package',
      });

      fs.mkdirSync(nativeRoot, { recursive: true });
      fs.writeFileSync(
        path.join(nativeRoot, 'package.json'),
        JSON.stringify({ name: expectedPackage, version }),
      );
      const helper = path.join(
        nativeRoot,
        'vendor',
        'session-scan',
        `${process.arch}-${process.platform}`,
        'qwen-session-scan',
      );
      fs.mkdirSync(path.dirname(helper), { recursive: true });
      fs.writeFileSync(helper, '#!/bin/sh\nexit 0\n');
      fs.chmodSync(helper, 0o755);
      const recovered = (await poll()).body;
      expect(scannerIssuesOf(recovered)).toEqual([]);
      expect(recovered['status']).toBe('ok');
      const recoveredNativeScanner = (
        recovered['runtime'] as Record<string, unknown>
      )['nativeScanner'] as Record<string, unknown>;
      expect(recoveredNativeScanner).toMatchObject({
        available: true,
        disabled: false,
        expectedPackage,
      });
      expect(recoveredNativeScanner).not.toHaveProperty('unavailableReason');
      expect(inspectSessionScannerHealth().resolvedPath).toBe(
        fs.realpathSync(helper),
      );
    },
  );

  it('warns at daemon startup only when native session-scan is unexpectedly unavailable', () => {
    const warn = vi.fn();
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', '/nonexistent/qwen-session-scan');

    warnIfNativeSessionScannerUnavailable({ warn });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'native session-scan helper unavailable; falling back to JS scanners',
      expect.objectContaining({
        expectedPath: '/nonexistent/qwen-session-scan',
      }),
    );

    warn.mockClear();
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '1');
    warnIfNativeSessionScannerUnavailable({ warn });
    expect(warn).not.toHaveBeenCalled();
  });

  it('stays silent on a healthy install', () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'scan-warn-healthy-'));
    try {
      const helper = path.join(dir, 'qwen-session-scan');
      fs.writeFileSync(helper, '#!/bin/sh\nexit 0\n');
      fs.chmodSync(helper, 0o755);
      const warn = vi.fn();
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
      vi.stubEnv('QWEN_SESSION_SCAN_BIN', helper);

      warnIfNativeSessionScannerUnavailable({ warn });

      expect(warn).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stays silent on out-of-matrix targets but warns on a failed override there', () => {
    const warn = vi.fn();
    // An OS/arch outside the native platform matrix: absence is by design.
    scannerHealthOverride.value = {
      available: false,
      disabled: false,
      sessionScanShipped: false,
    };
    warnIfNativeSessionScannerUnavailable({ warn });
    expect(warn).not.toHaveBeenCalled();

    // An operator override that cannot resolve is still a real degradation.
    scannerHealthOverride.value = {
      available: false,
      disabled: false,
      sessionScanShipped: false,
      expectedPath: '/nonexistent/qwen-session-scan',
    };
    warnIfNativeSessionScannerUnavailable({ warn });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
