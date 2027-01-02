/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import {
  buildTailBytes,
  isWorkspaceBuild,
  workspaceBuildProgress,
} from './workspace-build-progress';

const scope = 'Scope: 42 of 44 workspace projects\n';
const start = 'packages/foo build$ tsc\n';
const done = 'packages/foo build: Done\n';
const log = scope + start + done;
function snapshot(text: string, nextLine = true) {
  const bytes = new TextEncoder().encode(
    text + (nextLine ? 'more output' : ''),
  );
  return {
    outputBytes: bytes.length,
    outputTail: new TextDecoder()
      .decode(bytes.slice(-buildTailBytes))
      .trimEnd(),
    outputTailTruncated: bytes.length > buildTailBytes,
  };
}

it('recognizes direct, wrapped and filtered builds but not chained commands', () => {
  for (const command of [
    'npm run build',
    'pnpm -r build',
    'corepack pnpm --recursive run build',
    'timeout 900 npm run build',
    'CI=1 timeout 900 npm run build',
    'CI=1 npm run build',
    'cd packages/app && npm run build',
    'pnpm -r --filter web-shell build',
    'pnpm -r --filter=web-shell run build',
    'pnpm -r build --silent',
  ])
    expect(isWorkspaceBuild(command)).toBe(true);
  for (const command of [
    'npm test',
    'npm run build && npm test',
    'CI=1 npm run build && npm test',
    'pnpm -r build; echo done',
    'pnpm -r build | tee log',
    'pnpm -r --filter foo test',
    'echo pnpm -r build',
    'timeout 900 npm test',
  ])
    expect(isWorkspaceBuild(command)).toBe(false);
});

it('advances on complete lines only and deduplicates events and repeated snapshots', () => {
  const parse = workspaceBuildProgress();
  const prefix = '> demo\r\n编译\r\n' + scope + start + start;
  expect(parse(snapshot(prefix + done.slice(0, -2), false))).toEqual({
    done: 0,
    total: 1,
  });
  const one = prefix + done + done;
  expect(parse(snapshot(one, false))).toEqual({ done: 1, total: 1 });
  expect(parse(snapshot(one, false))).toEqual({ done: 1, total: 1 });
  expect(
    parse(
      snapshot(
        one + 'packages/bar build$ tsc\npackages/bar build: Done\n',
        false,
      ),
    ),
  ).toEqual({ done: 2, total: 2 });
});

it('counts Unicode package paths on trimmed and confirmed lines', () => {
  const parse = workspaceBuildProgress();
  const first =
    'Scope: 3 of 4 workspace projects\n' +
    start +
    'packages/中文 build$ tsc\npackages/c build$ tsc\n' +
    'packages/中文 build: nested build: Done\n' +
    done +
    'packages/中文 build: Done\n';
  expect(parse(snapshot(first, false))).toEqual({ done: 2, total: 3 });
  expect(parse(snapshot(first + 'packages/c build: Done\n', false))).toEqual({
    done: 3,
    total: 3,
  });
});

it('handles every split including the trailing newline removed by the runtime', () => {
  const parse = workspaceBuildProgress();
  for (let i = 1; i < log.length - 1; i++) {
    expect(parse(snapshot(log.slice(0, i), false))?.done ?? 0).toBe(0);
  }
  expect(parse(snapshot(log.slice(0, -1), false))).toEqual({
    done: 1,
    total: 1,
  });
  expect(parse(snapshot(log))).toEqual({ done: 1, total: 1 });
});

it('counts a trailing Done line once without committing partial events', () => {
  const parse = workspaceBuildProgress();
  expect(parse(snapshot(log.slice(0, -2), false))?.done).toBe(0);
  expect(parse(snapshot(log, false))).toEqual({ done: 1, total: 1 });
  expect(parse(snapshot(log + 'next\n', false))).toEqual({
    done: 1,
    total: 1,
  });
  expect(
    workspaceBuildProgress()(
      snapshot(
        log.replace('build: Done\n', 'build: Done testing\n') + 'more\n',
        false,
      ),
    )?.done,
  ).toBe(0);
  const gap = workspaceBuildProgress();
  expect(gap(snapshot(log))).toEqual({ done: 1, total: 1 });
  expect(
    gap(snapshot(log + 'x'.repeat(buildTailBytes) + '\nmore\n')),
  ).toBeUndefined();
});

it.each([scope, 'Scope: all 2 workspace projects\n'])(
  'counts the first silent package once under %s',
  (header) => {
    const parse = workspaceBuildProgress();
    const first = header + start;
    expect(parse(snapshot(first, false))).toEqual({ done: 0, total: 1 });
    expect(parse(snapshot(first, false))).toEqual({ done: 0, total: 1 });
    expect(parse(snapshot(first + done, false))).toEqual({ done: 1, total: 1 });
  },
);

it('counts an unconfirmed trailing start in the denominator', () => {
  const parse = workspaceBuildProgress();
  const head =
    'Scope: 2 of 2 workspace projects\n' +
    'packages/a build$ sleep 0.5\n' +
    'packages/a build: Done\n';
  const bStarted = head + 'packages/b build$ sleep 3 && echo marker && sleep 1';
  expect(parse(snapshot(bStarted, false))).toEqual({ done: 1, total: 2 });
  expect(parse(snapshot(bStarted, false))).toEqual({ done: 1, total: 2 });
  const bPrinted = bStarted + '\nmarker';
  expect(parse(snapshot(bPrinted, false))).toEqual({ done: 1, total: 2 });
  expect(parse(snapshot(bPrinted + '\npackages/b build: Done', false))).toEqual(
    { done: 2, total: 2 },
  );
});

it.each(['packages/bar build$ tsc', 'packages/bar build: Done'])(
  'withdraws invalid progress before and after confirming %s',
  (line) => {
    const parse = workspaceBuildProgress();
    const complete = 'Scope: 1 of 2 workspace projects\n' + start + done;
    expect(parse(snapshot(complete, false))).toEqual({ done: 1, total: 1 });
    const invalid = complete + line + '\n';
    expect(parse(snapshot(invalid, false))).toBeUndefined();
    expect(parse(snapshot(invalid, false))).toBeUndefined();
    expect(parse(snapshot(invalid))).toBeUndefined();
  },
);

it('withdraws progress for trimmed pending failures and scopes', () => {
  const failed = workspaceBuildProgress();
  expect(failed(snapshot(log, false))).toEqual({ done: 1, total: 1 });
  expect(
    failed(snapshot(log + 'packages/bar build: Failed', false)),
  ).toBeUndefined();
  const scoped = workspaceBuildProgress();
  expect(scoped(snapshot(log, false))).toEqual({ done: 1, total: 1 });
  expect(
    scoped(snapshot(log + 'Scope: 43 of 44 workspace projects', false)),
  ).toBeUndefined();
});

it('rechecks a provisional event when the same line grows', () => {
  const parse = workspaceBuildProgress();
  const prefix = scope + start + 'packages/bar build: Done';
  expect(parse(snapshot(prefix, false))).toBeUndefined();
  expect(parse(snapshot(prefix + ' testing', false))).toEqual({
    done: 0,
    total: 1,
  });
});

it('accepts the pnpm auto-install scope in a fresh workspace', () => {
  const fresh =
    'Scope: 3 of 4 workspace projects\n' +
    'Scope: all 4 workspace projects\n' +
    '✓ Lockfile passes supply-chain policies (verified 30s ago)\n' +
    'Already up to date\n\n' +
    'Done in 662ms using pnpm v11.24.0\n';
  const parse = workspaceBuildProgress();
  const base = fresh + start + 'more\n';
  expect(parse(snapshot(base, false))).toEqual({ done: 0, total: 1 });
  expect(parse(snapshot(base + done, false))).toEqual({
    done: 1,
    total: 1,
  });
  expect(parse(snapshot(base + done + start, false))).toBeUndefined();
  const reversed = workspaceBuildProgress();
  expect(
    reversed(
      snapshot(
        'Scope: all 44 workspace projects\n' + scope + start + done,
        false,
      ),
    ),
  ).toEqual({ done: 1, total: 1 });
});

it('uses started packages as denominator when Scope includes skipped projects', () => {
  const head =
    'Scope: 6 of 7 workspace projects\n' +
    'Scope: all 7 workspace projects\n' +
    'packages/a build$ echo a\npackages/b build$ echo b\npackages/c build$ echo c\n';
  const parse = workspaceBuildProgress();
  const oneDone = head + 'packages/a build: Done\n';
  expect(parse(snapshot(oneDone, false))).toEqual({ done: 1, total: 3 });
  const twoDone = oneDone + 'packages/b build: Done\n';
  expect(parse(snapshot(twoDone, false))).toEqual({ done: 2, total: 3 });
  expect(parse(snapshot(twoDone + 'packages/c build: Done\n', false))).toEqual({
    done: 3,
    total: 3,
  });
  expect(
    workspaceBuildProgress()(
      snapshot(
        'Scope: 6 of 7 workspace projects\npackages/a build$ echo a\npackages/a build: Done\n',
        false,
      ),
    ),
  ).toEqual({ done: 1, total: 1 });
  expect(
    workspaceBuildProgress()(
      snapshot(
        'Scope: all 6 workspace projects\npackages/a build$ echo a\npackages/a build: Done\n',
        false,
      ),
    ),
  ).toEqual({ done: 1, total: 1 });
});

it('counts an all-selected multi-project build from Scope: all N', () => {
  const all = 'Scope: all 2 workspace projects\n';
  const build = 'packages/a build$ tsc\npackages/b build$ tsc\n';
  expect(
    workspaceBuildProgress()(
      snapshot(all + build + 'packages/a build: Done\n', false),
    ),
  ).toEqual({ done: 1, total: 2 });
  const fresh =
    all +
    all +
    'Already up to date\nDone in 644ms using pnpm v11.24.0\n' +
    build +
    'packages/a build: Done\npackages/b build: Done\n';
  expect(workspaceBuildProgress()(snapshot(fresh, false))).toEqual({
    done: 2,
    total: 2,
  });
  const refined =
    all +
    'Scope: 1 of 2 workspace projects\npackages/a build$ tsc\n' +
    'packages/a build: Done\n';
  expect(workspaceBuildProgress()(snapshot(refined, false))).toEqual({
    done: 1,
    total: 1,
  });
});

it('ignores a single-project install preamble without package events', () => {
  const single =
    'Scope: all 2 workspace projects\n' +
    'Already up to date\n' +
    'Done in 644ms using pnpm v11.24.0\n' +
    '$ echo AHOME\nAHOME\n';
  expect(workspaceBuildProgress()(snapshot(single))).toBeUndefined();
});

it('survives control characters stripped across a rolling window', () => {
  const noisy =
    scope +
    start +
    Array.from(
      { length: 2600 },
      (_, i) => `packages/web-shell build: \u0000warning ${i}\n`,
    ).join('') +
    done;
  const parse = workspaceBuildProgress();
  const stripControls = (value: string) =>
    Array.from(value)
      .filter((ch) => {
        const code = ch.codePointAt(0)!;
        return code === 9 || code === 10 || code === 13 || code >= 32;
      })
      .join('');
  const sample = (end: number) => {
    const raw = new TextEncoder().encode(noisy.slice(0, end));
    const windowStart = Math.max(0, raw.length - buildTailBytes);
    const text = stripControls(
      new TextDecoder().decode(raw.subarray(windowStart)),
    ).trimEnd();
    return parse({
      outputBytes: raw.length,
      outputTail: text,
      outputTailTruncated: windowStart > 0,
    });
  };
  let last;
  for (let cut = 100; cut < noisy.length; cut += 512) {
    const result = sample(cut);
    if (result) last = result;
  }
  expect(last).toEqual({ done: 0, total: 1 });
  expect(sample(noisy.length)).toEqual({ done: 1, total: 1 });
});

it('keeps counting through repeated log lines without confusing the confirmed boundary', () => {
  const warning =
    'packages/a build: warning repeating sentence for periodic output\n';
  const scope3 = 'Scope: 3 of 3 workspace projects\n';
  const head =
    scope3 +
    'packages/a build$ tsc\npackages/b build$ tsc\n' +
    warning.repeat(20) +
    'packages/c build$ tsc\npackages/c build: Done\n' +
    warning.repeat(20);
  const full = head + 'packages/a build: Done\npackages/b build: Done\ntail\n';
  const parse = workspaceBuildProgress();
  expect(parse(snapshot(head.slice(0, -5), false))).toEqual({
    done: 1,
    total: 3,
  });
  expect(parse(snapshot(head, false))).toEqual({ done: 1, total: 3 });
  expect(parse(snapshot(full, false))).toEqual({ done: 3, total: 3 });
});

it('rejects a gap hidden behind repeated log lines', () => {
  const warning =
    'packages/a build: warning repeating sentence for periodic output\n';
  const pre =
    'Scope: 2 of 2 workspace projects\n' +
    'packages/a build$ tsc\npackages/b build$ tsc\n' +
    warning.repeat(500);
  const raw =
    pre +
    'packages/b build: Done\n' +
    warning.repeat(3000) +
    'packages/a build: Done\n';
  const bytes = new TextEncoder().encode(raw);
  const sample = (size: number) => {
    const start = Math.max(0, size - buildTailBytes);
    const text = new TextDecoder()
      .decode(bytes.subarray(start, size))
      .trimEnd();
    return {
      outputBytes: size,
      outputTail: text,
      outputTailTruncated: start > 0,
    };
  };
  const parse = workspaceBuildProgress();
  expect(parse(sample(new TextEncoder().encode(pre).length))).toEqual({
    done: 0,
    total: 2,
  });
  expect(parse(sample(bytes.length))).toBeUndefined();
  expect(parse(sample(bytes.length))).toBeUndefined();
});

it('rejects missing or insufficient overlap between repeated warnings after ANSI stripping', () => {
  const warning = 'packages/a build: warning'.padEnd(63, '.') + '\n';
  const head =
    'Scope: 3 of 4 workspace projects\n' +
    'packages/a build$ tsc\npackages/b build$ tsc\npackages/c build$ tsc\n';
  const colored = 'packages/a build: \u001b[32mOK\u001b[0m\n';
  const gap = 'packages/b build: Done\n';
  const last = 'packages/a build: Done\n';
  const tail =
    warning.repeat(1000).padEnd(buildTailBytes - last.length - 1, 'x') +
    '\n' +
    last;
  const sample = (text: string) => {
    const result = snapshot(text, false);
    result.outputTail = result.outputTail.replaceAll('\u001b', '');
    return result;
  };
  const first = head + colored.repeat(12) + warning.repeat(10);
  const next = sample(first + gap + tail);
  const parse = workspaceBuildProgress();
  expect(parse(sample(first))).toEqual({ done: 0, total: 3 });
  expect(parse(next)).toBeUndefined();

  const rolling = workspaceBuildProgress();
  const before = head + colored.repeat(500) + warning.repeat(600);
  const after = before + warning.repeat(300);
  expect(rolling(sample(before))).toEqual({ done: 0, total: 3 });
  expect(rolling(sample(after))).toEqual({ done: 0, total: 3 });
  expect(rolling(sample(after + gap + tail))).toBeUndefined();

  const short = workspaceBuildProgress();
  short(sample(first));
  expect(short(sample(first + tail.slice(warning.length)))).toBeUndefined();

  const continuous = workspaceBuildProgress();
  expect(continuous(sample(first))).toEqual({ done: 0, total: 3 });
  expect(continuous(sample(first + gap + warning.repeat(3)))).toEqual({
    done: 1,
    total: 3,
  });
  expect(continuous(next)).toEqual({ done: 2, total: 3 });
});

it('recovers after a transiently inconsistent runtime sample', () => {
  const base = scope + start + 'more\n';
  const grown = base + 'packages/bar build$ tsc\n';
  const parse = workspaceBuildProgress();
  expect(parse(snapshot(base, false))).toEqual({ done: 0, total: 1 });
  expect(
    parse({
      ...snapshot(grown, false),
      outputBytes: new TextEncoder().encode(base).length,
    }),
  ).toBeUndefined();
  expect(parse(snapshot(grown))).toEqual({ done: 0, total: 2 });
});

it('corrects a stale byte count across the truncation boundary', () => {
  const pump = Array.from(
    { length: 900 },
    (_, i) => `unique line ${i} ${'x'.repeat(60)}\n`,
  ).join('');
  const raw =
    'Scope: 2 of 2 workspace projects\n' +
    'packages/a build$ tsc\n' +
    'packages/b build$ tsc\n' +
    'packages/a build: Done\n' +
    pump +
    'packages/b build: Done\n';
  const bytes = new TextEncoder().encode(raw);
  const parse = workspaceBuildProgress();
  const sample = (readSize: number, reportedSize = readSize) => {
    const start = Math.max(0, readSize - buildTailBytes);
    return {
      outputBytes: reportedSize,
      outputTail: new TextDecoder()
        .decode(bytes.subarray(start, readSize))
        .trimEnd(),
      outputTailTruncated: start > 0,
    };
  };
  expect(parse(sample(64000))).toEqual({ done: 1, total: 2 });
  expect(parse(sample(65605, 65600))).toEqual({ done: 1, total: 2 });
  expect(parse(sample(65700))).toEqual({ done: 1, total: 2 });
  expect(parse(sample(bytes.length))).toEqual({ done: 2, total: 2 });
});

it('accounts for stripped controls when a stale byte count hides lag', () => {
  let raw =
    'Scope: 2 of 2 workspace projects\n' +
    'packages/a build$ tsc\npackages/b build$ tsc\n';
  raw += Array.from(
    { length: 125 },
    (_, i) =>
      `packages/a build: \u001b[31mwarning ${i}\u001b[0m ${'w'.repeat(30)}\n`,
  ).join('');
  const byteLength = () => new TextEncoder().encode(raw).length;
  let lineNo = 0;
  const padTo = (target: number) => {
    const line = () =>
      `packages/a build: filler ${lineNo++} ${'x'.repeat(20)}\n`;
    while (byteLength() + new TextEncoder().encode(line()).length <= target) {
      raw += line();
    }
    const remain = target - byteLength();
    if (remain > 0) raw += `${'p'.repeat(remain - 1)}\n`;
  };
  padTo(14464);
  raw += 'packages/a build: Done\n';
  padTo(80000);
  padTo(145336);
  const bytes = new TextEncoder().encode(raw);
  const sample = (readSize: number, reportedSize = readSize) => {
    const start = Math.max(0, readSize - buildTailBytes);
    const text = new TextDecoder()
      .decode(bytes.subarray(start, readSize))
      .split('\u001b')
      .join('')
      .trimEnd();
    return {
      outputBytes: reportedSize,
      outputTail: text,
      outputTailTruncated: start > 0,
    };
  };
  const parse = workspaceBuildProgress();
  expect(parse(sample(20000))).toEqual({ done: 1, total: 2 });
  expect(parse(sample(80000, 79750))).toEqual({ done: 1, total: 2 });
  expect(parse(sample(145336))).toEqual({ done: 1, total: 2 });
});

it('tolerates a window starting inside a multibyte character', () => {
  const raw =
    'Scope: 2 of 3 workspace projects\n' +
    'packages/a build$ tsc\n' +
    'packages/b build$ tsc\n' +
    Array.from(
      { length: 1600 },
      (_, i) => `packages/a build: 中文警告 🚀 line ${i} ${'x'.repeat(20)}\n`,
    ).join('') +
    'packages/a build: Done\nmore\n';
  const bytes = new TextEncoder().encode(raw);
  const parse = workspaceBuildProgress();
  const sample = (size: number) => {
    const start = Math.max(0, size - buildTailBytes);
    let offset = 0;
    const chunk = bytes.subarray(start, size);
    if (start > 0) {
      while (offset < chunk.length && (chunk[offset]! & 0xc0) === 0x80) {
        offset++;
      }
    }
    return {
      outputBytes: size,
      outputTail: new TextDecoder().decode(chunk.subarray(offset)).trimEnd(),
      outputTailTruncated: start > 0,
    };
  };
  expect(parse(sample(50000))).toEqual({ done: 0, total: 2 });
  expect(parse(sample(70000))).toEqual({ done: 0, total: 2 });
  const midChar = Array.from({ length: 64 }, (_, i) => 70001 + i).find(
    (size) => (bytes[size - buildTailBytes]! & 0xc0) === 0x80,
  );
  expect(midChar).toBeDefined();
  expect(parse(sample(midChar!))).toEqual({ done: 0, total: 2 });
  expect(parse(sample(midChar!))).toEqual({ done: 0, total: 2 });
});

it('measures minimum overlap in bytes for a multibyte log', () => {
  const line = '警告中文日志内容测试一二三四五六七八九十\n';
  const head = 'Scope: 1 of 2 workspace projects\npackages/a build$ tsc\n';
  const encoder = new TextEncoder();
  const bytes = encoder.encode(head + line.repeat(1200));
  const oldSize = encoder.encode(head + line.repeat(9)).length;
  const startOffset =
    encoder.encode(head).length + 5 * encoder.encode(line).length;
  const newSize = buildTailBytes + startOffset + 2;
  const parse = workspaceBuildProgress();
  const sample = (size: number) => {
    const start = Math.max(0, size - buildTailBytes);
    const chunk = bytes.subarray(start, size);
    let offset = 0;
    while (
      start > 0 &&
      offset < chunk.length &&
      (chunk[offset]! & 0xc0) === 0x80
    ) {
      offset++;
    }
    return {
      outputBytes: size,
      outputTail: new TextDecoder().decode(chunk.subarray(offset)).trimEnd(),
      outputTailTruncated: start > 0,
    };
  };
  expect(parse(sample(oldSize))).toEqual({ done: 0, total: 1 });
  expect(parse(sample(newSize))).toEqual({ done: 0, total: 1 });
});

it('falls back to a shorter valid overlap for repeated content', () => {
  const line =
    'warning: repeated periodic log line that keeps appearing in output for every package iteration\n';
  const raw =
    'Scope: 4 of 4 workspace projects\n' +
    'packages/p0 build$ tsc\npackages/p1 build$ tsc\n' +
    line.repeat(1500) +
    'packages/p0 build: Done\n' +
    line.repeat(1500) +
    'packages/p1 build: Done\n';
  const bytes = new TextEncoder().encode(raw);
  const parse = workspaceBuildProgress();
  const sample = (size: number) => {
    const start = Math.max(0, size - buildTailBytes);
    return {
      outputBytes: size,
      outputTail: new TextDecoder()
        .decode(bytes.subarray(start, size))
        .trimEnd(),
      outputTailTruncated: start > 0,
    };
  };
  for (const size of [50000, 70000, 100000, 130000]) {
    expect(parse(sample(size))).toEqual({ done: 0, total: 2 });
  }
  for (let size = 160000; size < bytes.length; size += 40000) {
    expect(parse(sample(size))).toEqual({ done: 1, total: 2 });
  }
  expect(parse(sample(bytes.length))).toEqual({ done: 2, total: 2 });
});

it('recovers from a stale byte count on a truncated window', () => {
  let seq = 0;
  const filler = (n: number) => {
    let text = '';
    while (new TextEncoder().encode(text).length < n) {
      text += `unique output line ${seq++} ${'x'.repeat(60)}\n`;
    }
    return text;
  };
  let raw = 'Scope: 4 of 4 workspace projects\n';
  for (let i = 0; i < 4; i++) raw += `packages/p${i} build$ tsc\n`;
  raw +=
    filler(80000) +
    'packages/p0 build: Done\n' +
    filler(50000) +
    'packages/p1 build: Done\n' +
    filler(50000);
  const bytes = new TextEncoder().encode(raw);
  const parse = workspaceBuildProgress();
  const sample = (readSize: number, reportedSize = readSize) => {
    const start = Math.max(0, readSize - buildTailBytes);
    return {
      outputBytes: reportedSize,
      outputTail: new TextDecoder()
        .decode(bytes.subarray(start, readSize))
        .trimEnd(),
      outputTailTruncated: start > 0,
    };
  };
  expect(parse(sample(50000))).toEqual({ done: 0, total: 4 });
  expect(parse(sample(100000))).toEqual({ done: 1, total: 4 });
  expect(parse(sample(101100, 100100))).toEqual({ done: 1, total: 4 });
  expect(parse(sample(101100))).toEqual({ done: 1, total: 4 });
  for (let size = 131100; size < bytes.length; size += 30000) {
    expect(parse(sample(size))).toEqual({ done: 2, total: 4 });
  }
  expect(parse(sample(bytes.length))).toEqual({ done: 2, total: 4 });
});

it('tracks the window end when the byte count lags every sample', () => {
  const lines = (start: number, end: number) =>
    Array.from(
      { length: end - start },
      (_, i) => `unique output ${start + i} ${'x'.repeat(60)}\n`,
    ).join('');
  const header =
    'Scope: 2 of 2 workspace projects\n' +
    'packages/a build$ tsc\n' +
    'packages/b build$ tsc\n';
  const beforeDone = header + lines(0, 1000);
  const raw =
    beforeDone +
    'packages/a build: Done\n' +
    lines(1000, 1060) +
    'packages/b build: Done\n';
  const bytes = new TextEncoder().encode(raw);
  const doneAPos = new TextEncoder().encode(beforeDone).length;
  const parse = workspaceBuildProgress();
  const sample = (readSize: number) => {
    const start = Math.max(0, readSize - buildTailBytes);
    return {
      outputBytes: readSize - 5,
      outputTail: new TextDecoder()
        .decode(bytes.subarray(start, readSize))
        .trimEnd(),
      outputTailTruncated: start > 0,
    };
  };
  for (const [size, done] of [
    [10000, 0],
    [30000, 0],
    [60000, 0],
    [70000, 0],
    [doneAPos + 50, 1],
    [bytes.length, 2],
  ]) {
    expect(parse(sample(size))).toEqual({ done, total: 2 });
  }
});

it('rejects conflicting or malformed install scopes', () => {
  for (const preamble of [
    'Scope: all 5 workspace projects\n',
    'Scope: all 0 workspace projects\n',
    'Scope: all nope workspace projects\n',
    'Scope: 2 of 3 workspace projects\n',
  ]) {
    const parse = workspaceBuildProgress();
    expect(parse(snapshot(scope + preamble + start))).toBeUndefined();
    expect(parse(snapshot(scope + preamble + start + done))).toBeUndefined();
  }
  expect(
    workspaceBuildProgress()(
      snapshot('Scope: all 44 workspace projects\n' + scope + start + done),
    ),
  ).toEqual({ done: 1, total: 1 });
});

it('rejects failures, replacement characters and stays invalid after a bad sample', () => {
  const failed =
    scope + start + 'packages/bar build$ tsc\npackages/bar build: Failed\n';
  expect(workspaceBuildProgress()(snapshot(failed))).toBeUndefined();
  expect(
    workspaceBuildProgress()(
      snapshot(scope + start + done + 'packages/bar build: Failed\n'),
    ),
  ).toBeUndefined();
  expect(workspaceBuildProgress()(snapshot(log + '\uFFFD\n'))).toBeUndefined();
  const parse = workspaceBuildProgress();
  expect(parse(snapshot(log))).toEqual({ done: 1, total: 1 });
  expect(
    parse(snapshot(log + 'Scope: 41 of 44 workspace projects\n')),
  ).toBeUndefined();
  expect(
    parse(snapshot(log + 'Scope: 41 of 44 workspace projects\n' + start)),
  ).toBeUndefined();
});

it('only accepts a rolling tail after a continuous prefix and verified overlap', () => {
  const parse = workspaceBuildProgress();
  const first = 'a'.repeat(40000) + '\n' + scope + start + 'waiting\n';
  const next = first + 'b'.repeat(40000) + '\n' + done;
  expect(workspaceBuildProgress()(snapshot(next))).toBeUndefined();
  expect(parse(snapshot(first, false))).toEqual({ done: 0, total: 1 });
  expect(parse(snapshot(next, false))).toEqual({ done: 1, total: 1 });
  expect(
    parse(snapshot(next + 'c'.repeat(buildTailBytes) + '\n' + log, false)),
  ).toBeUndefined();
});

it('rejects lost, replaced and inconsistent output', () => {
  for (const bad of [
    snapshot(scope),
    snapshot(log.replace('foo', 'bar')),
    { ...snapshot(log), outputBytes: 1 },
    { ...snapshot(log), outputTailTruncated: true },
    { ...snapshot(log), outputError: 'read failed' },
    { ...snapshot(log), outputRedirectedTarget: 'elsewhere' },
  ]) {
    const parse = workspaceBuildProgress();
    expect(parse(snapshot(log))).toEqual({ done: 1, total: 1 });
    expect(parse(bad)).toBeUndefined();
  }
});

it('handles untrusted line separators without backtracking', () => {
  const segment = 'packages/a build$ tsc ';
  const body = segment
    .repeat(Math.floor((buildTailBytes - 1024) / segment.length))
    .slice(0, -1);
  for (const separator of ['\r', '\u2028', '\u2029']) {
    const sample = snapshot(scope + start + body + separator + 'tail', false);
    const parse = workspaceBuildProgress();
    const startedAt = performance.now();
    expect(parse(sample)).toEqual({ done: 0, total: 1 });
    expect(parse(sample)).toEqual({ done: 0, total: 1 });
    expect(performance.now() - startedAt).toBeLessThan(200);
  }
});

it.each([
  start + done,
  scope + done,
  log + scope,
  log + start,
  log + 'packages/foo build: Failed\n',
  log.replace('42', '45'),
  log.replace('42', '0'),
  log.replace('42', '1') + 'packages/bar build$ tsc\n',
])('does not infer progress for ambiguous log %#', (text) => {
  expect(workspaceBuildProgress()(snapshot(text))).toBeUndefined();
});
