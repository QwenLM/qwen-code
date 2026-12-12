/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { arePermissionBitsEnforced } from '../../packages/serve/src/support/test-utils/permission-bits.js';

const workflow = readFileSync('.github/workflows/qwen-triage.yml', 'utf8');
const parsed = parse(workflow);

const BOOTSTRAP_START = '# Apt mirror & retry:';
const BOOTSTRAP_END = 'chmod 755 /usr/local/bin/qwen-apt-retry';

const SAMPLE_DEBIAN_SOURCES = [
  'Types: deb',
  '# http://snapshot.debian.org/archive/debian/20261123T000000Z',
  'URIs: http://deb.debian.org/debian',
  'Suites: bookworm bookworm-updates',
  'Components: main',
  'Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg',
  '',
  'Types: deb',
  '# http://snapshot.debian.org/archive/debian-security/20261123T000000Z',
  'URIs: http://deb.debian.org/debian-security',
  'Suites: bookworm-security',
  'Components: main',
  'Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg',
  '',
].join('\n');

const MIRROR_DEBIAN_SOURCES = SAMPLE_DEBIAN_SOURCES.replaceAll(
  'URIs: http://deb.debian.org/',
  'URIs: http://mirrors.cloud.aliyuncs.com/',
);

function extractAptBootstrap(runScript) {
  const start = runScript.indexOf(BOOTSTRAP_START);
  const end = runScript.indexOf(BOOTSTRAP_END);
  expect(start, 'apt bootstrap start marker').toBeGreaterThanOrEqual(0);
  expect(end, 'apt bootstrap end marker').toBeGreaterThan(start);
  return runScript.slice(start, end + BOOTSTRAP_END.length);
}

function extractRetryHelper(runScript) {
  const match = runScript.match(
    /cat > \/usr\/local\/bin\/qwen-apt-retry <<'APT_RETRY'\n([\s\S]*?)\nAPT_RETRY\n/,
  );
  expect(match?.[1], 'qwen-apt-retry heredoc').toBeTruthy();
  return match[1];
}

function rewriteProductionPaths(script, paths) {
  const replacements = [
    ['/etc/apt/apt.conf.d/99-qwen-ci', paths.conf],
    ['/etc/apt/sources.list.d/debian.sources', paths.sources],
    ['/etc/apt/debian.sources.orig', paths.orig],
    ['/usr/local/bin/qwen-apt-retry', paths.retryBin],
  ];
  let rewritten = script;
  for (const [from, to] of replacements) {
    if (to === undefined) continue;
    expect(rewritten, `expected literal ${from}`).toContain(from);
    rewritten = rewritten.replaceAll(from, to);
  }
  if (paths.delayZero) {
    expect(rewritten).toContain('delay=2');
    rewritten = rewritten.replaceAll('delay=2', 'delay=0');
  }
  return rewritten;
}

// Strip the two known data heredocs (qwen-apt-retry's own body and the
// JSON settings payload that carries denylist strings) while leaving every
// other shell statement across all steps of the three container jobs visible.
function stripKnownAptHeredocs(runScript) {
  return runScript
    .replace(
      /cat > \/usr\/local\/bin\/qwen-apt-retry <<'APT_RETRY'\n[\s\S]*?\nAPT_RETRY(?:\n|$)/g,
      '',
    )
    .replace(
      /cat > "\$QWEN_HOME\/settings\.json" <<'SETTINGS_JSON'\n[\s\S]*?\nSETTINGS_JSON(?:\n|$)/g,
      '',
    );
}

// Fail-closed scan over shell text (after stripping known data heredocs):
// skip only full-line comments (`^\s*#`), join line continuations, and inspect
// every standalone `apt-get` token (including absolute/relative paths). A
// match counts as wrapped ONLY when the token is literally `apt-get` and
// immediately preceded by `qwen-apt-retry` as its own command word. Avoids
// hand-rolled shell parsing that misses `if ! apt-get …` or `${PATH#*:}; …`.
const APT_GET_TOKEN_RE =
  /(?<![A-Za-z0-9_-])(?:(?:\/[\w.-]+)*\/)?apt-get(?![A-Za-z0-9_.-])/g;
const WRAPPED_PREFIX_RE = /(?:^|[\s;&|({!])qwen-apt-retry\s+$/;

function scanAptGetCalls(runScript) {
  const cleaned = stripKnownAptHeredocs(runScript).replace(/\\\n/g, ' ');
  const unwrapped = [];
  let wrappedCount = 0;
  for (const rawLine of cleaned.split('\n')) {
    if (/^\s*#/.test(rawLine)) continue;
    for (const match of rawLine.matchAll(APT_GET_TOKEN_RE)) {
      const prefix = rawLine.slice(0, match.index);
      if (match[0] === 'apt-get' && WRAPPED_PREFIX_RE.test(prefix)) {
        wrappedCount++;
      } else {
        unwrapped.push(rawLine.trim());
      }
    }
  }
  return { wrappedCount, unwrapped };
}

function runRetryCase({ args, withMirror, sourcesContent, outcomes, outputs }) {
  const verifyResolver = parsed.jobs.verify.steps.find(
    (c) => c.name === 'Install PR resolver tools',
  ).run;
  const rawHelper = extractRetryHelper(verifyResolver);
  const dir = mkdtempSync(join(tmpdir(), 'qwen-apt-retry-'));
  try {
    const binDir = join(dir, 'bin');
    mkdirSync(binDir, { recursive: true });
    const sources = join(dir, 'debian.sources');
    const orig = join(dir, 'debian.sources.orig');
    const retryBin = join(dir, 'qwen-apt-retry');
    const logFile = join(dir, 'apt.log');
    const countFile = join(dir, 'apt.count');
    const initialSources =
      sourcesContent ??
      (withMirror ? MIRROR_DEBIAN_SOURCES : SAMPLE_DEBIAN_SOURCES);
    writeFileSync(sources, initialSources, { mode: 0o644 });
    if (withMirror) {
      writeFileSync(orig, SAMPLE_DEBIAN_SOURCES, { mode: 0o644 });
    }
    writeFileSync(countFile, '0', 'utf8');

    const helperBody = rewriteProductionPaths(rawHelper, {
      sources,
      orig,
      delayZero: true,
    });
    writeFileSync(retryBin, helperBody, { mode: 0o755 });

    // Emit each scripted transcript through a single-quoted heredoc so
    // multi-line fixtures arrive with real physical newlines (R2-5).
    const outCases = (outputs ?? []).flatMap((text, idx) => {
      if (!text) return [];
      const tag = `APT_OUT_${idx + 1}`;
      expect(text, `fixture must not contain ${tag}`).not.toContain(tag);
      return [`  ${idx + 1})`, `    cat <<'${tag}' >&2`, text, tag, '    ;;'];
    });
    writeFileSync(
      join(binDir, 'apt-get'),
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        `n=$(( $(cat "${countFile}") + 1 ))`,
        `printf '%s' "$n" > "${countFile}"`,
        `src_tag="$(grep -m1 '^URIs:' "${sources}")"`,
        `printf '%s\\t%s\\t%s\\n' "$n" "$src_tag" "$*" >> "${logFile}"`,
        'case "$n" in',
        ...outCases,
        'esac',
        `outcomes=(${outcomes.join(' ')})`,
        'idx=$(( n - 1 ))',
        'code="${outcomes[$idx]:-100}"',
        'exit "$code"',
      ].join('\n'),
      { mode: 0o755 },
    );

    const res = spawnSync(retryBin, args, {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
      encoding: 'utf8',
    });
    const calls = existsSync(logFile)
      ? readFileSync(logFile, 'utf8').trim().split('\n')
      : [];
    return {
      status: res.status,
      stdout: res.stdout,
      stderr: res.stderr,
      calls,
      sourcesAfter: readFileSync(sources, 'utf8'),
      origExists: existsSync(orig),
      origMode: existsSync(orig) ? lstatSync(orig).mode & 0o777 : null,
      sourcesMode: lstatSync(sources).mode & 0o777,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('qwen-triage container apt mirror & retry resilience', () => {
  it('wires identical apt bootstrap, producer-before-consumer order, denylist entries, and zero bare apt-get calls across all three container jobs', () => {
    const bootstrapSteps = [
      ['triage', 'Install triage tools'],
      ['tmux-testing', 'Install PR resolver tools'],
      ['verify', 'Install PR resolver tools'],
    ].map(([jobName, stepName]) => {
      const s = parsed.jobs[jobName].steps.find((c) => c.name === stepName);
      expect(s, `${jobName} / ${stepName}`).toBeDefined();
      return { jobName, stepName, run: s.run };
    });

    const firstBootstrap = extractAptBootstrap(bootstrapSteps[0].run);
    for (const { jobName, stepName, run } of bootstrapSteps) {
      expect(
        extractAptBootstrap(run),
        `${jobName} / ${stepName} bootstrap parity`,
      ).toBe(firstBootstrap);
      expect(run).toContain(
        'curl -fsSL --retry 3 --retry-delay 2 --max-time 30',
      );
    }

    // Producer-before-consumer order per job (R1-5 #3): qwen-apt-retry must
    // be installed before any later step invokes it.
    for (const [jobName, producer, consumer] of [
      [
        'tmux-testing',
        'Install PR resolver tools',
        'Install tmux runner tools',
      ],
      ['verify', 'Install PR resolver tools', 'Install verify runner tools'],
    ]) {
      const jobSteps = parsed.jobs[jobName].steps;
      const prodIdx = jobSteps.findIndex((s) => s.name === producer);
      const consIdx = jobSteps.findIndex((s) => s.name === consumer);
      expect(prodIdx, `${jobName} producer`).toBeGreaterThanOrEqual(0);
      expect(consIdx, `${jobName} consumer`).toBeGreaterThan(prodIdx);
    }

    // Fail-closed scan over EVERY run: step across all three container jobs
    // (R1-5 #2, R2-2): any `apt-get` token outside the known heredocs must be
    // immediately preceded by `qwen-apt-retry`.
    const wrappedCounts = {};
    for (const jobName of ['triage', 'tmux-testing', 'verify']) {
      wrappedCounts[jobName] = 0;
      for (const s of parsed.jobs[jobName].steps) {
        if (typeof s.run !== 'string') continue;
        const { wrappedCount, unwrapped } = scanAptGetCalls(s.run);
        expect(
          unwrapped,
          `Unwrapped apt-get in ${jobName} / ${s.name}`,
        ).toEqual([]);
        wrappedCounts[jobName] += wrappedCount;
      }
    }
    expect(wrappedCounts).toEqual({
      triage: 4,
      'tmux-testing': 5,
      verify: 5,
    });

    // Self-check the fail-closed scanner on shell forms that evade naive
    // keyword unwrappers (R2-2).
    for (const bypass of [
      'apt-get install -y zip',
      'if ! apt-get install -y zip; then echo missing; fi',
      'p=${PATH#*:}; apt-get install -y zip',
      'qwen-apt-retry apt-get update && apt-get install -y zip',
      '/usr/bin/apt-get update',
      'qwen-apt-retry /usr/bin/apt-get update',
      'fake-qwen-apt-retry apt-get update',
    ]) {
      expect(scanAptGetCalls(bypass).unwrapped.length, bypass).toBeGreaterThan(
        0,
      );
    }
    expect(
      scanAptGetCalls(
        'timeout -k 30 300 qwen-apt-retry apt-get install -y --no-install-recommends util-linux zip',
      ),
    ).toEqual({ wrappedCount: 1, unwrapped: [] });

    const tmuxRunner = parsed.jobs['tmux-testing'].steps.find(
      (c) => c.name === 'Install tmux runner tools',
    );
    expect(tmuxRunner.run).toContain(
      'qwen-apt-retry apt-get install -y --no-install-recommends tmux util-linux',
    );

    const verifyRunner = parsed.jobs.verify.steps.find(
      (c) => c.name === 'Install verify runner tools',
    );
    expect(verifyRunner.run).toContain(
      'timeout -k 30 300 qwen-apt-retry apt-get install -y --no-install-recommends util-linux zip',
    );

    // Triage agent denylist parity (R1-3): block qwen-apt-retry alongside apt.
    const triageContextRun = parsed.jobs.triage.steps.find(
      (s) => s.name === 'Prepare agent context',
    )?.run;
    const settingsMatch = triageContextRun?.match(
      /<<'SETTINGS_JSON'\n([\s\S]*?)\nSETTINGS_JSON(?:\n|$)/,
    );
    expect(settingsMatch?.[1], 'triage settings.json heredoc').toBeTruthy();
    const settings = JSON.parse(settingsMatch[1]);
    expect(settings.permissions.deny).toContain(
      'run_shell_command(qwen-apt-retry)',
    );
    expect(settings.permissions.deny).toContain(
      'run_shell_command(/usr/local/bin/qwen-apt-retry)',
    );
  });

  it('switches to mirrors.cloud.aliyuncs.com with DIRECT bypass only when debian.sources matches http://deb.debian.org and both PGP probes pass', () => {
    const verifyResolver = parsed.jobs.verify.steps.find(
      (c) => c.name === 'Install PR resolver tools',
    ).run;
    const rawBootstrap = extractAptBootstrap(verifyResolver);

    const cases = [
      {
        name: 'both-pgp-ok',
        sourcesContent: SAMPLE_DEBIAN_SOURCES,
        debianBody: '-----BEGIN PGP SIGNED MESSAGE-----\nHash: SHA256\n',
        securityBody: '-----BEGIN PGP SIGNED MESSAGE-----\nHash: SHA256\n',
        expectSwitch: true,
        expectProbeCalls: 2,
      },
      {
        name: 'probe1-fails-short-circuits',
        sourcesContent: SAMPLE_DEBIAN_SOURCES,
        debianExit: 28,
        securityBody: '-----BEGIN PGP SIGNED MESSAGE-----\n',
        expectSwitch: false,
        expectProbeCalls: 1,
      },
      {
        name: 'probe1-html-200-short-circuits',
        sourcesContent: SAMPLE_DEBIAN_SOURCES,
        debianBody: '<html><body>portal</body></html>\n',
        securityBody: '-----BEGIN PGP SIGNED MESSAGE-----\n',
        expectSwitch: false,
        expectProbeCalls: 1,
      },
      {
        name: 'probe2-fails-keeps-default',
        sourcesContent: SAMPLE_DEBIAN_SOURCES,
        debianBody: '-----BEGIN PGP SIGNED MESSAGE-----\n',
        securityExit: 22,
        expectSwitch: false,
        expectProbeCalls: 2,
      },
      {
        name: 'probe2-html-200-keeps-default',
        sourcesContent: SAMPLE_DEBIAN_SOURCES,
        debianBody: '-----BEGIN PGP SIGNED MESSAGE-----\n',
        securityBody: '<html>error</html>\n',
        expectSwitch: false,
        expectProbeCalls: 2,
      },
      {
        name: 'missing-sources-file-skips-probe',
        sourcesContent: null,
        debianBody: '-----BEGIN PGP SIGNED MESSAGE-----\n',
        securityBody: '-----BEGIN PGP SIGNED MESSAGE-----\n',
        expectSwitch: false,
        expectProbeCalls: 0,
      },
      {
        name: 'https-sources-skips-probe',
        sourcesContent: SAMPLE_DEBIAN_SOURCES.replaceAll(
          'URIs: http://deb.debian.org/',
          'URIs: https://deb.debian.org/',
        ),
        debianBody: '-----BEGIN PGP SIGNED MESSAGE-----\n',
        securityBody: '-----BEGIN PGP SIGNED MESSAGE-----\n',
        expectSwitch: false,
        expectProbeCalls: 0,
      },
    ];

    for (const tc of cases) {
      const dir = mkdtempSync(join(tmpdir(), `qwen-apt-boot-${tc.name}-`));
      try {
        const binDir = join(dir, 'bin');
        mkdirSync(binDir, { recursive: true });
        const conf = join(dir, '99-qwen-ci');
        const sources = join(dir, 'debian.sources');
        const orig = join(dir, 'debian.sources.orig');
        const retryBin = join(dir, 'qwen-apt-retry');
        const probeLog = join(dir, 'curl.log');
        if (tc.sourcesContent !== null) {
          writeFileSync(sources, tc.sourcesContent, { mode: 0o644 });
        }

        writeFileSync(
          join(binDir, 'curl'),
          [
            '#!/usr/bin/env bash',
            `printf '%s\\n' "$*" >> "${probeLog}"`,
            'url="${@: -1}"',
            'case "$url" in',
            '  */debian/dists/bookworm/InRelease)',
            tc.debianExit
              ? `    exit ${tc.debianExit}`
              : `    printf '%s' ${JSON.stringify(tc.debianBody)}`,
            '    ;;',
            '  */debian-security/dists/bookworm-security/InRelease)',
            tc.securityExit
              ? `    exit ${tc.securityExit}`
              : `    printf '%s' ${JSON.stringify(tc.securityBody)}`,
            '    ;;',
            '  *) exit 99 ;;',
            'esac',
          ].join('\n'),
          { mode: 0o755 },
        );

        const script =
          'set -euo pipefail\n' +
          rewriteProductionPaths(rawBootstrap, {
            conf,
            sources,
            orig,
            retryBin,
          });
        const res = spawnSync(
          'bash',
          ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', script],
          {
            env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
            encoding: 'utf8',
          },
        );
        expect(res.status, `${tc.name}: ${res.stderr}`).toBe(0);
        expect(res.stderr, `${tc.name} stderr`).toBe('');

        const calls = existsSync(probeLog)
          ? readFileSync(probeLog, 'utf8').trim().split('\n')
          : [];
        expect(calls.length, tc.name).toBe(tc.expectProbeCalls);
        for (const call of calls) {
          expect(call, tc.name).toContain('--noproxy *');
          expect(call, tc.name).toContain('--connect-timeout 2');
          expect(call, tc.name).toContain('--max-time 4');
          expect(call, tc.name).toContain('--range 0-255');
        }

        const confText = readFileSync(conf, 'utf8');
        expect(confText).toContain('Acquire::http::Timeout "30";');
        expect(confText).toContain('Acquire::https::Timeout "30";');
        expect(confText).toContain('Acquire::Retries "3";');
        expect(confText).toContain('Acquire::http::Pipeline-Depth "0";');
        expect(existsSync(retryBin)).toBe(true);

        if (tc.expectSwitch) {
          expect(confText).toContain(
            'Acquire::http::Proxy::mirrors.cloud.aliyuncs.com "DIRECT";',
          );
          expect(existsSync(orig)).toBe(true);
          expect(readFileSync(orig, 'utf8')).toBe(SAMPLE_DEBIAN_SOURCES);
          const sourcesText = readFileSync(sources, 'utf8');
          expect(sourcesText).toContain(
            'URIs: http://mirrors.cloud.aliyuncs.com/debian\n',
          );
          expect(sourcesText).toContain(
            'URIs: http://mirrors.cloud.aliyuncs.com/debian-security\n',
          );
          expect(sourcesText).toContain(
            '# http://snapshot.debian.org/archive/debian/20261123T000000Z',
          );
          expect(sourcesText).not.toContain('URIs: http://deb.debian.org/');
          if (arePermissionBitsEnforced()) {
            expect(lstatSync(sources).mode & 0o777).toBe(0o644);
            expect(lstatSync(orig).mode & 0o777).toBe(0o644);
          }
        } else {
          expect(confText).not.toContain('DIRECT');
          expect(existsSync(orig)).toBe(false);
          if (tc.sourcesContent === null) {
            expect(existsSync(sources)).toBe(false);
          } else {
            expect(readFileSync(sources, 'utf8')).toBe(tc.sourcesContent);
          }
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('recovers transient 502s on the mirror and falls back only on mirror-origin failures while keeping the backup reusable', () => {
    const mirrorErr =
      'Err:1 http://mirrors.cloud.aliyuncs.com/debian-security bookworm-security/main arm64 bsdutils\n  502 Bad Gateway\nE: Failed to fetch http://mirrors.cloud.aliyuncs.com/debian-security/pool/bsdutils.deb';

    // 1. Single 502 recovers on attempt 2 without abandoning the mirror.
    const transient = runRetryCase({
      args: ['apt-get', 'install', '-y', '--no-install-recommends', 'zip'],
      withMirror: true,
      outcomes: [100, 0],
      outputs: [mirrorErr, ''],
    });
    expect(transient.status).toBe(0);
    expect(transient.calls).toEqual([
      '1\tURIs: http://mirrors.cloud.aliyuncs.com/debian\tinstall -y --no-install-recommends zip',
      '2\tURIs: http://mirrors.cloud.aliyuncs.com/debian\tinstall -y --no-install-recommends zip',
    ]);
    expect(transient.origExists).toBe(true);
    expect(transient.sourcesAfter).toBe(MIRROR_DEBIAN_SOURCES);
    expect(transient.stdout).not.toContain('::warning::');

    // 2. Two mirror-origin failures on `install` restore default sources via
    //    `cp -pf` (keeping `.orig` at 0644), refresh lists, and succeed on
    //    attempt 3.
    const fallbackInstall = runRetryCase({
      args: [
        'apt-get',
        'install',
        '-y',
        '--no-install-recommends',
        'util-linux',
        'zip',
      ],
      withMirror: true,
      outcomes: [100, 100, 0, 0],
      outputs: [mirrorErr, mirrorErr, '', ''],
    });
    expect(fallbackInstall.status).toBe(0);
    expect(fallbackInstall.stdout).toContain(
      '::warning::apt-get failed on mirrors.cloud.aliyuncs.com; falling back to default Debian sources.',
    );
    expect(fallbackInstall.origExists).toBe(true);
    expect(fallbackInstall.sourcesAfter).toBe(SAMPLE_DEBIAN_SOURCES);
    if (arePermissionBitsEnforced()) {
      expect(fallbackInstall.origMode).toBe(0o644);
      expect(fallbackInstall.sourcesMode).toBe(0o644);
    }
    expect(fallbackInstall.calls).toEqual([
      '1\tURIs: http://mirrors.cloud.aliyuncs.com/debian\tinstall -y --no-install-recommends util-linux zip',
      '2\tURIs: http://mirrors.cloud.aliyuncs.com/debian\tinstall -y --no-install-recommends util-linux zip',
      '3\tURIs: http://deb.debian.org/debian\tupdate',
      '4\tURIs: http://deb.debian.org/debian\tinstall -y --no-install-recommends util-linux zip',
    ]);

    // 3. `apt-get -o ... update` skips a redundant extra `apt-get update`
    //    after restoring default sources on mirror-origin failure.
    const fallbackUpdate = runRetryCase({
      args: ['apt-get', '-o', 'Acquire::Retries=3', '-qq', 'update'],
      withMirror: true,
      outcomes: [100, 100, 0],
      outputs: [mirrorErr, mirrorErr, ''],
    });
    expect(fallbackUpdate.status).toBe(0);
    expect(fallbackUpdate.origExists).toBe(true);
    expect(fallbackUpdate.sourcesAfter).toBe(SAMPLE_DEBIAN_SOURCES);
    expect(fallbackUpdate.calls).toEqual([
      '1\tURIs: http://mirrors.cloud.aliyuncs.com/debian\t-o Acquire::Retries=3 -qq update',
      '2\tURIs: http://mirrors.cloud.aliyuncs.com/debian\t-o Acquire::Retries=3 -qq update',
      '3\tURIs: http://deb.debian.org/debian\t-o Acquire::Retries=3 -qq update',
    ]);

    // 4. Multi-line transcript where the mirror `Err:` is NOT line 1 (R2-5):
    //    proves the line-anchored fallback gate inspects every physical line.
    const multilineMirrorErr = [
      'Get:1 http://mirrors.cloud.aliyuncs.com/debian bookworm/main arm64 libsmartcols1 [105 kB]',
      'Err:2 http://mirrors.cloud.aliyuncs.com/debian-security bookworm-security/main arm64 bsdutils',
      '  502  Bad Gateway',
      'E: Failed to fetch http://mirrors.cloud.aliyuncs.com/debian-security/pool/bsdutils.deb  502  Bad Gateway',
    ].join('\n');
    const multilineFallback = runRetryCase({
      args: ['apt-get', 'install', '-y', '--no-install-recommends', 'zip'],
      withMirror: true,
      outcomes: [100, 100, 0, 0],
      outputs: [multilineMirrorErr, multilineMirrorErr, '', ''],
    });
    expect(multilineFallback.status).toBe(0);
    expect(multilineFallback.stdout).toContain(
      '::warning::apt-get failed on mirrors.cloud.aliyuncs.com; falling back to default Debian sources.',
    );
    expect(multilineFallback.sourcesAfter).toBe(SAMPLE_DEBIAN_SOURCES);
    expect(multilineFallback.calls).toEqual([
      '1\tURIs: http://mirrors.cloud.aliyuncs.com/debian\tinstall -y --no-install-recommends zip',
      '2\tURIs: http://mirrors.cloud.aliyuncs.com/debian\tinstall -y --no-install-recommends zip',
      '3\tURIs: http://deb.debian.org/debian\tupdate',
      '4\tURIs: http://deb.debian.org/debian\tinstall -y --no-install-recommends zip',
    ]);
  });

  it('keeps a healthy VPC mirror intact on foreign-repo failures and does not re-warn after fallback', () => {
    const mirrorErr =
      'Err:1 http://mirrors.cloud.aliyuncs.com/debian-security bookworm-security/main arm64 bsdutils\n  502 Bad Gateway\nE: Failed to fetch http://mirrors.cloud.aliyuncs.com/debian-security/pool/bsdutils.deb';
    const foreignUpdateErr = [
      'Hit:1 http://mirrors.cloud.aliyuncs.com/debian bookworm InRelease',
      'Hit:2 http://mirrors.cloud.aliyuncs.com/debian-security bookworm-security InRelease',
      'Err:3 https://cli.github.com/packages stable InRelease',
      "E: The repository 'https://cli.github.com/packages stable Release' does not have a Release file.",
    ].join('\n');

    // Foreign-source failure on `apt-get update`: healthy mirror must stay
    // active, `.orig` stays untouched, and no mirror warning is printed (R1-6).
    const foreignUpdate = runRetryCase({
      args: ['apt-get', 'update'],
      withMirror: true,
      outcomes: [100, 100, 0],
      outputs: [foreignUpdateErr, foreignUpdateErr, ''],
    });
    expect(foreignUpdate.status).toBe(0);
    expect(foreignUpdate.stdout).not.toContain('::warning::');
    expect(foreignUpdate.origExists).toBe(true);
    expect(foreignUpdate.sourcesAfter).toBe(MIRROR_DEBIAN_SOURCES);
    expect(foreignUpdate.calls).toEqual([
      '1\tURIs: http://mirrors.cloud.aliyuncs.com/debian\tupdate',
      '2\tURIs: http://mirrors.cloud.aliyuncs.com/debian\tupdate',
      '3\tURIs: http://mirrors.cloud.aliyuncs.com/debian\tupdate',
    ]);

    // Foreign-source failure on `apt-get install gh`: healthy mirror stays
    // active; attempt 3 still refreshes lists via the elif branch.
    const foreignInstallErr =
      'Err:1 https://cli.github.com/packages stable/main arm64 gh\nE: Failed to fetch https://cli.github.com/packages/pool/main/g/gh/gh.deb';
    const foreignInstall = runRetryCase({
      args: ['apt-get', 'install', '-y', '--no-install-recommends', 'gh'],
      withMirror: true,
      outcomes: [100, 100, 0, 0],
      outputs: [foreignInstallErr, foreignInstallErr, '', ''],
    });
    expect(foreignInstall.status).toBe(0);
    expect(foreignInstall.stdout).not.toContain('::warning::');
    expect(foreignInstall.origExists).toBe(true);
    expect(foreignInstall.sourcesAfter).toBe(MIRROR_DEBIAN_SOURCES);
    expect(foreignInstall.calls).toEqual([
      '1\tURIs: http://mirrors.cloud.aliyuncs.com/debian\tinstall -y --no-install-recommends gh',
      '2\tURIs: http://mirrors.cloud.aliyuncs.com/debian\tinstall -y --no-install-recommends gh',
      '3\tURIs: http://mirrors.cloud.aliyuncs.com/debian\tupdate',
      '4\tURIs: http://mirrors.cloud.aliyuncs.com/debian\tinstall -y --no-install-recommends gh',
    ]);

    // Cross-attempt `err_log` freshness (yiliang114 P2): attempt 1 hits a
    // transient mirror error, attempt 2 fails only on `cli.github.com`.
    // Because `tee "$err_log"` truncates per attempt, attempt 1's stale mirror
    // error must not trigger fallback (`tee -a` mutant gets killed here).
    const mixedAttempts = runRetryCase({
      args: ['apt-get', 'install', '-y', '--no-install-recommends', 'gh'],
      withMirror: true,
      outcomes: [100, 100, 0, 0],
      outputs: [mirrorErr, foreignInstallErr, '', ''],
    });
    expect(mixedAttempts.status).toBe(0);
    expect(mixedAttempts.stdout).not.toContain('::warning::');
    expect(mixedAttempts.origExists).toBe(true);
    expect(mixedAttempts.sourcesAfter).toBe(MIRROR_DEBIAN_SOURCES);
    expect(mixedAttempts.calls).toEqual([
      '1\tURIs: http://mirrors.cloud.aliyuncs.com/debian\tinstall -y --no-install-recommends gh',
      '2\tURIs: http://mirrors.cloud.aliyuncs.com/debian\tinstall -y --no-install-recommends gh',
      '3\tURIs: http://mirrors.cloud.aliyuncs.com/debian\tupdate',
      '4\tURIs: http://mirrors.cloud.aliyuncs.com/debian\tinstall -y --no-install-recommends gh',
    ]);

    // After fallback has already restored deb.debian.org (while `.orig` still
    // exists from `cp -pf`), a subsequent failure must not emit a duplicate
    // mirror-fallback warning.
    const postFallback = runRetryCase({
      args: ['apt-get', 'update'],
      withMirror: true,
      sourcesContent: SAMPLE_DEBIAN_SOURCES,
      outcomes: [100, 100, 0],
      outputs: [
        'E: Failed to fetch http://mirrors.cloud.aliyuncs.com/stale',
        'E: Failed to fetch http://mirrors.cloud.aliyuncs.com/stale',
        '',
      ],
    });
    expect(postFallback.status).toBe(0);
    expect(postFallback.stdout).not.toContain('::warning::');
    expect(postFallback.sourcesAfter).toBe(SAMPLE_DEBIAN_SOURCES);
  });

  it('survives partial fallback refresh errors, fails closed on total failure, and rejects non-apt-get commands', () => {
    const mirrorErr =
      'E: Failed to fetch http://mirrors.cloud.aliyuncs.com/debian-security/pool/zip.deb';

    // Partial refresh failure during fallback (R1-2): even when both fallback
    // `apt-get update` refreshes exit 100 (e.g. an unrelated repo is unsigned
    // while Debian lists refreshed), set -e must NOT abort before attempt 3.
    const partialRefresh = runRetryCase({
      args: ['apt-get', 'install', '-y', 'zip'],
      withMirror: true,
      outcomes: [100, 100, 100, 100, 0],
      outputs: [mirrorErr, mirrorErr, '', '', ''],
    });
    expect(partialRefresh.status).toBe(0);
    expect(partialRefresh.calls).toEqual([
      '1\tURIs: http://mirrors.cloud.aliyuncs.com/debian\tinstall -y zip',
      '2\tURIs: http://mirrors.cloud.aliyuncs.com/debian\tinstall -y zip',
      '3\tURIs: http://deb.debian.org/debian\tupdate',
      '4\tURIs: http://deb.debian.org/debian\tupdate',
      '5\tURIs: http://deb.debian.org/debian\tinstall -y zip',
    ]);

    // Total refresh + install failure (lists absent): attempt 3 runs and fails
    // closed with install's exact exit code (100).
    const listsAbsent = runRetryCase({
      args: ['apt-get', 'install', '-y', 'zip'],
      withMirror: true,
      outcomes: [100, 100, 100, 100, 100],
      outputs: [
        mirrorErr,
        mirrorErr,
        '',
        '',
        'E: Unable to locate package zip',
      ],
    });
    expect(listsAbsent.status).toBe(100);
    expect(listsAbsent.calls).toEqual([
      '1\tURIs: http://mirrors.cloud.aliyuncs.com/debian\tinstall -y zip',
      '2\tURIs: http://mirrors.cloud.aliyuncs.com/debian\tinstall -y zip',
      '3\tURIs: http://deb.debian.org/debian\tupdate',
      '4\tURIs: http://deb.debian.org/debian\tupdate',
      '5\tURIs: http://deb.debian.org/debian\tinstall -y zip',
    ]);

    // Already on default deb.debian.org: attempt 3 refreshes lists first.
    const defaultRefresh = runRetryCase({
      args: ['apt-get', 'install', '-y', 'zip'],
      withMirror: false,
      outcomes: [100, 100, 100, 0],
    });
    expect(defaultRefresh.status).toBe(0);
    expect(defaultRefresh.calls).toEqual([
      '1\tURIs: http://deb.debian.org/debian\tinstall -y zip',
      '2\tURIs: http://deb.debian.org/debian\tinstall -y zip',
      '3\tURIs: http://deb.debian.org/debian\tupdate',
      '4\tURIs: http://deb.debian.org/debian\tinstall -y zip',
    ]);

    // All 3 attempts fail -> fails closed with exact apt-get exit code 100.
    const exhausted = runRetryCase({
      args: ['apt-get', 'update'],
      withMirror: false,
      outcomes: [100, 100, 100],
    });
    expect(exhausted.status).toBe(100);
    expect(exhausted.calls.length).toBe(3);

    // Rejects non-apt-get invocation (fail closed).
    const rejected = runRetryCase({
      args: ['rm', '-rf', '/'],
      withMirror: false,
      outcomes: [0],
    });
    expect(rejected.status).toBe(2);
    expect(rejected.calls).toEqual([]);
  });

  it('resolves every design-doc pointer introduced or updated for apt resilience and size headroom in both languages', () => {
    const aptDoc = readFileSync(
      'docs/design/2026-12-12-triage-container-apt-resilience.md',
      'utf8',
    );
    const aptZh = readFileSync(
      'docs/design/2026-12-12-triage-container-apt-resilience.zh-CN.md',
      'utf8',
    );
    const aptRefs = [
      ...workflow.matchAll(
        /docs\/design\/2026-12-12-triage-container-apt-resilience\.md([^\n]+)/g,
      ),
    ];
    expect(aptRefs.length).toBe(3);
    for (const [, tail] of aptRefs) {
      const sections = [...tail.matchAll(/\u00a7(\d+)\./g)].map((m) => m[1]);
      expect(sections).toEqual(['1', '2', '3']);
      for (const n of sections) {
        expect(aptDoc).toContain(`## ${n}.`);
        expect(aptZh).toContain(`## ${n}.`);
      }
    }
    expect(aptDoc).toContain('## 4. Verification');
    expect(aptZh).toContain('## 4. 验证与验收标准');

    // `::stop-commands::` pointers must land on §7 of the recovery doc, and §7
    // itself must document `::stop-commands::` and `stop_token` in both twins
    // (R1-4).
    const recoveryDoc = readFileSync(
      'docs/design/2026-11-30-verify-publish-report-recovery.md',
      'utf8',
    );
    const recoveryZh = readFileSync(
      'docs/design/2026-11-30-verify-publish-report-recovery.zh-CN.md',
      'utf8',
    );
    const stopPointers = [
      ...workflow.matchAll(
        /docs\/design\/2026-11-30-verify-publish-report-recovery\.md \u00a77\./g,
      ),
    ];
    expect(stopPointers.length).toBe(3);
    for (const [label, text] of [
      ['en', recoveryDoc],
      ['zh', recoveryZh],
    ]) {
      const sec7Idx = text.indexOf('## 7.');
      expect(sec7Idx, `${label} ## 7.`).toBeGreaterThanOrEqual(0);
      const sec7 = text.slice(sec7Idx);
      expect(sec7, `${label} ::stop-commands::`).toContain('::stop-commands::');
      expect(sec7, `${label} stop_token`).toContain('stop_token');
      expect(sec7, `${label} printf resume`).toContain(
        'printf \'\\n::%s::\\n\' "$stop_token"',
      );
    }

    const tokenDoc = readFileSync(
      'docs/design/2026-11-06-triage-ecs-token-isolation.md',
      'utf8',
    );
    const tokenZh = readFileSync(
      'docs/design/2026-11-06-triage-ecs-token-isolation.zh-CN.md',
      'utf8',
    );
    expect(workflow).toContain(
      'docs/design/2026-11-06-triage-ecs-token-isolation.md (section D).',
    );
    expect(tokenDoc).toContain('### D. Agent settings and denylist scope');
    expect(tokenZh).toContain('### D. Agent 设置与 denylist 边界');

    const pushDoc = readFileSync(
      'docs/design/2026-11-29-verify-pr-on-push.md',
      'utf8',
    );
    const pushZh = readFileSync(
      'docs/design/2026-11-29-verify-pr-on-push.zh-CN.md',
      'utf8',
    );
    for (const [enHeading, zhHeading] of [
      ['Supersede policy', '取代策略'],
      ['Runner routing', 'runner 路由'],
      ['Report noise', '报告噪声'],
    ]) {
      expect(workflow).toContain(
        `docs/design/2026-11-29-verify-pr-on-push.md (${enHeading}).`,
      );
      expect(pushDoc).toContain(`### ${enHeading}`);
      expect(pushZh).toContain(`### ${zhHeading}`);
    }
  });
});
