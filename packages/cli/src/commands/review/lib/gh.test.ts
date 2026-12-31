/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach, vi, beforeEach } from 'vitest';
import type { MockInstance } from 'vitest';

// Mock execFileSync before gh.ts is loaded. vi.mock is hoisted by vitest
// above all imports, so gh.ts sees the mock when it imports node:child_process.
const mockExecFileSync = vi.hoisted(() => vi.fn());
const mockExecFile = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({
  default: { execFileSync: mockExecFileSync, execFile: mockExecFile },
  execFileSync: mockExecFileSync,
  execFile: mockExecFile,
}));

import {
  ghEnv,
  resolveGhHost,
  setGhHost,
  parseNdjson,
  gh,
  ghAsync,
  ghRaw,
  ghWithInput,
  ghWithInputRetried,
  ensureAuthenticated,
  ensureLocalAuth,
  GH_NOT_AUTHENTICATED_MESSAGE,
  isGhAuthError,
  isOwnerRepo,
  ghApiAllNested,
  currentUser,
  REVIEW_IDENTITY_ENV,
} from './gh.js';

// The spawn-env pins below read CLICOLOR_FORCE, so stub it to the value that
// makes `env: ghEnv()` and `env: process.env` observably differ — otherwise
// those pins go inert on a machine that already exports CLICOLOR_FORCE=0.
beforeEach(() => {
  vi.stubEnv('CLICOLOR_FORCE', '1');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// Host targeting is code, not prose: the subcommands thread `--host` here,
// and every gh child gets GH_HOST from ghEnv(). These tests pin the pure
// state machine; the spawn-level cells below pin that the env actually
// reaches `execFileSync`.
// The fork lane runs the review agent under the read-only job token, and
// `GET /user` answers 403 to it, so the trusting workflow publishes the account
// it resolved with CI_BOT_PAT. These cells pin both halves: the published
// login is adopted without a call, and anything else keeps the old path.
describe('currentUser with a workflow-resolved identity', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    mockExecFileSync.mockReset();
  });

  it('adopts the resolved login without calling gh', () => {
    vi.stubEnv(REVIEW_IDENTITY_ENV, 'qwen-code-review-bot');

    expect(currentUser()).toBe('qwen-code-review-bot');
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('trims the published login', () => {
    vi.stubEnv(REVIEW_IDENTITY_ENV, '  qwen-code-review-bot \n');

    expect(currentUser()).toBe('qwen-code-review-bot');
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty value', ''],
    ['blank whitespace', '   '],
    ['a shell-shaped value', '$(whoami)'],
    ['a login that starts with a hyphen', '-reviewer'],
    ['an over-long login', 'a'.repeat(40)],
    ['a login with a space', 'two words'],
  ])('falls back to gh for %s', (_label, value) => {
    vi.stubEnv(REVIEW_IDENTITY_ENV, value);
    mockExecFileSync.mockReturnValueOnce('lane-user\n');

    expect(currentUser()).toBe('lane-user');
    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
  });
});

describe('setGhHost / ghEnv', () => {
  afterEach(() => setGhHost(undefined));

  it('inherits the parent env and adds no GH_HOST of its own by default', () => {
    const env = ghEnv();
    // Inherited keys survive — gh still needs PATH, HOME, its auth env.
    expect(env['PATH']).toBe(process.env['PATH']);
    // Pass-through, not absence: an operator-exported GH_HOST must still reach
    // the child, so asserting `undefined` here would go red in a GHE shell
    // against correct code.
    expect(env['GH_HOST']).toBe(process.env['GH_HOST']);
  });

  it('turns off forced colour and TTY emulation before spawning gh', () => {
    // Neither default is safe to leave alone: gh reads ANY non-empty
    // GH_FORCE_TTY as "yes" (`GH_FORCE_TTY=0` still colourises), so the key is
    // deleted rather than zeroed, and NO_COLOR does NOT override an exported
    // CLICOLOR_FORCE=1, so that one is pinned to '0'.
    //
    // Forced colour is not cosmetic on this path. Measured on gh 2.97.0 with a
    // piped stdout, `CLICOLOR_FORCE=1 gh api … --jq '.[] | {sha}'` interleaves
    // SGR escapes BETWEEN tokens AND switches the output from one JSON value
    // per line to pretty-printed multi-line, so `parseNdjson`'s per-line
    // JSON.parse sees `{` on a line of its own — a failure no strip-ANSI pass
    // can undo, and `ghRaw`'s diff bytes carry the escapes into the file that
    // is written back.
    const savedForce = process.env['CLICOLOR_FORCE'];
    const savedTty = process.env['GH_FORCE_TTY'];
    process.env['CLICOLOR_FORCE'] = '1';
    process.env['GH_FORCE_TTY'] = '1';
    try {
      const env = ghEnv();
      expect(env['CLICOLOR_FORCE']).toBe('0');
      expect('GH_FORCE_TTY' in env).toBe(false);
    } finally {
      if (savedForce === undefined) delete process.env['CLICOLOR_FORCE'];
      else process.env['CLICOLOR_FORCE'] = savedForce;
      if (savedTty === undefined) delete process.env['GH_FORCE_TTY'];
      else process.env['GH_FORCE_TTY'] = savedTty;
    }
  });

  it('with a host set, extends the inherited env with GH_HOST', () => {
    setGhHost('github.example.com');
    const env = ghEnv();
    expect(env).toBeDefined();
    expect(env!['GH_HOST']).toBe('github.example.com');
    // Inherited keys survive — gh still needs PATH, HOME, its auth env.
    expect(env!['PATH']).toBe(process.env['PATH']);
  });

  it('accepts a host:port and resets on undefined or empty string', () => {
    setGhHost('ghe.internal:8443');
    expect(ghEnv()['GH_HOST']).toBe('ghe.internal:8443');
    // Reset means "adds no GH_HOST of its own", not "no env object": the
    // colour/TTY neutralising is unconditional, so ghEnv() always returns one.
    setGhHost('');
    expect(ghEnv()['GH_HOST']).toBe(process.env['GH_HOST']);
    setGhHost('ghe.internal');
    setGhHost(undefined);
    expect(ghEnv()['GH_HOST']).toBe(process.env['GH_HOST']);
  });

  it('rejects non-hostname input (an env value must never smuggle shell or spaces)', () => {
    expect(() => setGhHost('ghe.internal; rm -rf /')).toThrow(/--host/);
    expect(() => setGhHost('bad host')).toThrow(/--host/);
    expect(() => setGhHost('https://ghe.internal')).toThrow(/--host/);
    // The rejection is a TypeError — the subcommand handlers split usage
    // (exit 2) from fetch failure (exit 1) on exactly this class.
    expect(() => setGhHost('bad host')).toThrow(TypeError);
    // Flag-shaped values are not hostnames (the weld interpolates unquoted).
    expect(() => setGhHost('--help')).toThrow(TypeError);
    // A non-empty all-whitespace value is an error, not a silent reset —
    // only ''/undefined mean "restore default".
    expect(() => setGhHost(' ')).toThrow(TypeError);
  });

  it('trims a padded valid host and stores the trimmed form', () => {
    setGhHost(' ghe.internal ');
    expect(ghEnv()!['GH_HOST']).toBe('ghe.internal');
    setGhHost(undefined);
  });
});

describe('resolveGhHost precedence', () => {
  it('trims the flag; an all-whitespace flag stays a real value, not an env fall-through', () => {
    expect(resolveGhHost(' ghe.example.com ')).toBe('ghe.example.com');
    const saved = process.env['GH_HOST'];
    process.env['GH_HOST'] = 'env.example.com';
    try {
      // A NON-EMPTY all-whitespace flag must NOT silently fall through to the
      // env (that would retarget a write at github.com). It is returned as ''
      // so callers validating the raw flag via setGhHost see a real value and
      // the documented TypeError fires.
      expect(resolveGhHost(' ')).toBe('');
      // Genuinely-absent input still inherits the env.
      expect(resolveGhHost(undefined)).toBe('env.example.com');
      expect(resolveGhHost('')).toBe('env.example.com');
    } finally {
      if (saved === undefined) delete process.env['GH_HOST'];
      else process.env['GH_HOST'] = saved;
    }
  });

  it('an explicit --host wins over an operator-exported GH_HOST', () => {
    // Load-bearing for the gates: a GHE operator who exports GH_HOST and
    // reviews a github.com PR must resolve to github.com, or the matcher
    // exits 6 and the write-side gates bind the wrong host.
    const savedGhHost = process.env['GH_HOST'];
    process.env['GH_HOST'] = 'ghe.example.com';
    try {
      expect(resolveGhHost('github.com')).toBe('github.com');
    } finally {
      if (savedGhHost === undefined) delete process.env['GH_HOST'];
      else process.env['GH_HOST'] = savedGhHost;
    }
  });
});

describe('parseNdjson (the paginated check-runs decode)', () => {
  it('parses one JSON value per non-blank line', () => {
    // `gh api --paginate <path> --jq '.check_runs[]'` applies the jq per page
    // and emits each element on its own line (NDJSON) — NOT one array, and NOT
    // the raw `{check_runs:[…]}{check_runs:[…]}` that a plain `--paginate` would
    // concatenate and make `JSON.parse` throw on. (`gh api` has no `--slurp`;
    // one real head had 508 check runs, so the first-page-only read missed 478.)
    expect(parseNdjson('{"name":"a"}\n{"name":"b"}\n{"name":"c"}')).toEqual([
      { name: 'a' },
      { name: 'b' },
      { name: 'c' },
    ]);
  });

  it('is strict by default — a non-JSON line throws rather than fail open', () => {
    // A check-runs snapshot feeds CI classification, and silently dropping a
    // malformed line could hide a *failing* run — the fail-open the pagination
    // fix closed, reintroduced by lenient parsing. So the default throws.
    expect(() =>
      parseNdjson('{"name":"a"}\ngh version 2.x available\n{"name":"b"}'),
    ).toThrow();
  });

  it('skips a non-JSON line only when explicitly non-strict', () => {
    // The opt-in for a caller that genuinely expects interleaved notices and
    // can tolerate a lost record — not the check-runs path.
    expect(
      parseNdjson('{"name":"a"}\ngh version 2.x available\n{"name":"b"}', {
        strict: false,
      }),
    ).toEqual([{ name: 'a' }, { name: 'b' }]);
  });

  it('returns [] for an empty response and ignores blank lines', () => {
    expect(parseNdjson('')).toEqual([]);
    expect(parseNdjson('{"name":"a"}\n\n')).toEqual([{ name: 'a' }]);
  });
});

// ---------------------------------------------------------------------------
// Transient-error retry
// ---------------------------------------------------------------------------

function ghError(stderr: string): Error & { stderr: string } {
  const err = new Error(`gh: ${stderr}`) as Error & { stderr: string };
  err.stderr = stderr;
  return err;
}

describe('gh() transient-error retry', () => {
  let atomsWaitSpy: MockInstance<typeof Atomics.wait>;

  beforeEach(() => {
    mockExecFileSync.mockReset();
    // Skip the real Atomics.wait delay so tests run instantly.
    atomsWaitSpy = vi.spyOn(Atomics, 'wait').mockReturnValue('ok');
  });

  afterEach(() => {
    atomsWaitSpy.mockRestore();
    setGhHost(undefined);
  });

  it('retries on HTTP 503 and succeeds, logging to stderr', () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    mockExecFileSync
      .mockImplementationOnce(() => {
        throw ghError(
          'No server is currently available to service your request. (HTTP 503)',
        );
      })
      .mockReturnValueOnce('{"ok":true}\n');

    const result = gh('api', 'repos/o/r/pulls/1');
    expect(result).toBe('{"ok":true}');
    expect(mockExecFileSync).toHaveBeenCalledTimes(2);
    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('retrying in 3000ms'),
    );
    stderrSpy.mockRestore();
  });

  it('retries up to MAX_RETRIES (2) then throws', () => {
    const err503 = ghError('server is currently unavailable (HTTP 503)');
    mockExecFileSync
      .mockImplementationOnce(() => {
        throw err503;
      })
      .mockImplementationOnce(() => {
        throw err503;
      })
      .mockImplementationOnce(() => {
        throw err503;
      });

    expect(() => gh('api', 'repos/o/r/pulls/1')).toThrow(
      /server is currently unavailable/,
    );
    expect(mockExecFileSync).toHaveBeenCalledTimes(3); // 1 initial + 2 retries
  });

  it('does not retry on non-transient errors (e.g. HTTP 404)', () => {
    mockExecFileSync.mockImplementationOnce(() => {
      throw ghError('Not Found (HTTP 404)');
    });

    expect(() => gh('api', 'repos/o/r/pulls/999')).toThrow(/Not Found/);
    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
  });

  it('applies increasing delay between retries', () => {
    const err502 = ghError('Bad Gateway (HTTP 502)');
    mockExecFileSync
      .mockImplementationOnce(() => {
        throw err502;
      })
      .mockImplementationOnce(() => {
        throw err502;
      })
      .mockReturnValueOnce('ok\n');

    gh('api', 'test');
    // Atomics.wait called with 3000ms then 6000ms
    expect(atomsWaitSpy).toHaveBeenCalledTimes(2);
    expect(atomsWaitSpy.mock.calls[0]![3]).toBe(3000);
    expect(atomsWaitSpy.mock.calls[1]![3]).toBe(6000);
  });
});

describe('ghWithInputRetried() DOES retry (idempotent writes)', () => {
  beforeEach(() => {
    mockExecFileSync.mockReset();
  });

  it('retries a transient HTTP 500 and succeeds on the second attempt', () => {
    // The symmetric contract to ghWithInput's single-call pin below: the
    // retried variant exists precisely so publish-assets' content-hashed PUTs
    // survive a proxy blip, and a regression rewiring it to the plain
    // execFileSync path must fail here.
    mockExecFileSync
      .mockImplementationOnce(() => {
        throw ghError('Internal Server Error (HTTP 500)');
      })
      .mockReturnValueOnce('{"content":{}}\n');

    const result = ghWithInputRetried('{"x":1}', 'api', '--input', '-');
    expect(result).toBe('{"content":{}}');
    expect(mockExecFileSync).toHaveBeenCalledTimes(2);
    expect(mockExecFileSync.mock.calls[0]![2]).toHaveProperty(
      'input',
      '{"x":1}',
    );
  });

  it('throws immediately on a NON-transient error', () => {
    mockExecFileSync.mockImplementationOnce(() => {
      throw ghError('HTTP 401: Bad credentials');
    });
    expect(() => ghWithInputRetried('{"x":1}', 'api', '--input', '-')).toThrow(
      /401/,
    );
    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
  });
});

describe('ghWithInput() does NOT retry (non-idempotent POST)', () => {
  beforeEach(() => {
    mockExecFileSync.mockReset();
  });

  it('throws immediately on HTTP 500 without retrying', () => {
    mockExecFileSync.mockImplementationOnce(() => {
      throw ghError('Internal Server Error (HTTP 500)');
    });

    expect(() =>
      ghWithInput('{"body":"review"}', 'api', '--input', '-'),
    ).toThrow(/Internal Server Error/);
    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
  });

  it('passes input through on success', () => {
    mockExecFileSync.mockReturnValueOnce('{"id":1}\n');

    const result = ghWithInput('{"body":"review"}', 'api', '--input', '-');
    expect(result).toBe('{"id":1}');
    expect(mockExecFileSync.mock.calls[0]![2]).toHaveProperty(
      'input',
      '{"body":"review"}',
    );
    expect(mockExecFileSync.mock.calls[0]![2]).toHaveProperty(
      'env.CLICOLOR_FORCE',
      '0',
    );
  });
});

describe('ensureAuthenticated() transient retry', () => {
  let atomsWaitSpy: MockInstance<typeof Atomics.wait>;

  beforeEach(() => {
    mockExecFileSync.mockReset();
    atomsWaitSpy = vi.spyOn(Atomics, 'wait').mockReturnValue('ok');
  });

  afterEach(() => {
    atomsWaitSpy.mockRestore();
  });

  it('retries once on transient failure then succeeds', () => {
    mockExecFileSync
      .mockImplementationOnce(() => {
        throw new Error('keyring unlock failed');
      })
      .mockReturnValueOnce(Buffer.from(''));

    expect(() => ensureAuthenticated()).not.toThrow();
    expect(mockExecFileSync).toHaveBeenCalledTimes(2);
    expect(atomsWaitSpy).toHaveBeenCalledTimes(1);
    expect(atomsWaitSpy.mock.calls[0]![3]).toBe(2000);
    expect(mockExecFileSync.mock.calls[0]![2]).toHaveProperty(
      'env.CLICOLOR_FORCE',
      '0',
    );
  });

  it('throws after one retry when auth genuinely fails', () => {
    mockExecFileSync.mockImplementation(() => {
      throw new Error('not logged in');
    });

    expect(() => ensureAuthenticated()).toThrow(
      'gh CLI is not authenticated. Run `gh auth login` and retry.',
    );
    expect(mockExecFileSync).toHaveBeenCalledTimes(2); // 1 initial + 1 retry
  });

  it('does not retry when gh is not installed (ENOENT)', () => {
    const enoent = new Error('spawn gh ENOENT') as NodeJS.ErrnoException;
    enoent.code = 'ENOENT';
    mockExecFileSync.mockImplementation(() => {
      throw enoent;
    });

    expect(() => ensureAuthenticated()).toThrow(
      'gh CLI is not authenticated. Run `gh auth login` and retry.',
    );
    expect(mockExecFileSync).toHaveBeenCalledTimes(1); // no retry
    expect(atomsWaitSpy).not.toHaveBeenCalled();
  });
});

describe('ghRaw()', () => {
  beforeEach(() => {
    mockExecFileSync.mockReset();
  });

  afterEach(() => setGhHost(undefined));

  it('returns bytes untouched — no trim, no CRLF rewrite, no utf8 loss', () => {
    // A real Buffer carrying an invalid-UTF-8 byte (0xE9, Latin-1 é): the
    // latin1 decode must actually execute and preserve it. Mocking a JS
    // string here would make String.prototype.toString an identity call and
    // the decode would never run — a utf8 refactor would ship green while
    // corrupting the byte to U+FFFD.
    mockExecFileSync.mockReturnValueOnce(
      Buffer.from(' line one\r\n é\r\n', 'latin1'),
    );
    expect(ghRaw('pr', 'diff', '1')).toBe(' line one\r\n é\r\n');
    expect(mockExecFileSync).toHaveBeenCalledWith(
      'gh',
      expect.any(Array),
      expect.objectContaining({
        encoding: 'buffer',
        // The spawn must hand over ghEnv(), not the raw parent env — that is
        // the delivery path for the colour/TTY neutralising.
        env: expect.objectContaining({ CLICOLOR_FORCE: '0' }),
      }),
    );
  });

  it('gh() still trims and normalises (the contrast pin)', () => {
    mockExecFileSync.mockReturnValueOnce(' a\r\nb\n');
    expect(gh('pr', 'diff', '1')).toBe('a\nb');
  });
});

describe('isOwnerRepo', () => {
  it('allows a dash-prefixed REPO name but rejects a dash-prefixed OWNER', () => {
    // GitHub repo names can start with a hyphen (yezhaodan/-Git exists since
    // 2018); owners cannot. Only the owner half carries the flag-shape ban —
    // pinning BOTH directions so a "simplify to one segment rule" mutation
    // goes red (real dash-prefixed repos must stay reviewable).
    expect(isOwnerRepo('yezhaodan/-Git')).toBe(true);
    expect(isOwnerRepo('-evil/repo')).toBe(false);
    expect(isOwnerRepo('QwenLM/qwen-code')).toBe(true);
    expect(isOwnerRepo('../escape')).toBe(false);
    expect(isOwnerRepo('owner/..')).toBe(false);
  });
});

describe('ghRaw() transient retry (buffer stderr)', () => {
  let atomsWaitSpy: MockInstance<typeof Atomics.wait>;

  beforeEach(() => {
    mockExecFileSync.mockReset();
    atomsWaitSpy = vi.spyOn(Atomics, 'wait').mockReturnValue('ok');
  });

  afterEach(() => {
    atomsWaitSpy.mockRestore();
    setGhHost(undefined);
  });

  it('still retries on HTTP 503 when stderr arrives as a Buffer', () => {
    // In bytes mode `err.stderr` is a Buffer, so the typed-stderr check in
    // isTransientGhError cannot fire — retry depends on the marker being in
    // err.message (Node embeds it there). Pin that the retry still fires.
    const err = new Error(
      'gh: No server is currently available (HTTP 503)',
    ) as Error & { stderr: Buffer };
    err.stderr = Buffer.from('No server is currently available (HTTP 503)');
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    mockExecFileSync
      .mockImplementationOnce(() => {
        throw err;
      })
      .mockReturnValueOnce(Buffer.from('ok'));
    expect(ghRaw('pr', 'diff', '1')).toBe('ok');
    expect(mockExecFileSync).toHaveBeenCalledTimes(2);
    stderrSpy.mockRestore();
  });
});

describe('ghApiAllNested() paginates, decodes, and fails closed', () => {
  beforeEach(() => {
    mockExecFileSync.mockReset();
  });

  afterEach(() => setGhHost(undefined));

  it('passes --paginate and the per-key jq, and decodes the streamed NDJSON', () => {
    // presubmit.test.ts mocks this helper out entirely, so nothing in the suite
    // pins the argv it actually builds — yet that argv IS the fix for the
    // first-page-only CI-classification bug: a plain ghApiAll would concatenate
    // raw `{<key>:[…]}` pages into unparseable output, so this instead streams
    // each element as NDJSON via `--paginate --jq '.<key>[]'`. A `--slurp`-based
    // rewrite is not a drop-in here: these commands shell out to the caller's
    // `gh` with no minimum-version gate, and `--slurp` is not available on every
    // gh this runs against. A refactor that dropped --paginate, projected a
    // single object (`.key` not `.key[]`), or switched the transport fails here.
    mockExecFileSync.mockReturnValueOnce('{"name":"a"}\n{"name":"b"}\n');

    const result = ghApiAllNested(
      'repos/o/r/commits/sha/check-runs',
      'check_runs',
    );

    expect(mockExecFileSync).toHaveBeenCalledWith(
      'gh',
      [
        'api',
        '--paginate',
        'repos/o/r/commits/sha/check-runs',
        '--jq',
        '.check_runs[]',
      ],
      expect.anything(),
    );
    // One request per call: a silent second round-trip (e.g. an empty-result
    // fallback to an older-gh workaround) would double the CI-snapshot fetches.
    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
    expect(result).toEqual([{ name: 'a' }, { name: 'b' }]);
  });

  it('interpolates the caller-provided key into the jq projection', () => {
    // The jq expression is templated on `key`, not hardcoded to check_runs: pin
    // a second key so a regression that bakes in the first call site's key
    // (silently mis-projecting other endpoints' nested arrays) goes red.
    mockExecFileSync.mockReturnValueOnce('');

    ghApiAllNested('repos/o/r/actions/workflows', 'workflows');

    const argv = mockExecFileSync.mock.calls[0][1];
    expect(argv).toContain('--jq');
    expect(argv[argv.indexOf('--jq') + 1]).toBe('.workflows[]');
    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
  });

  it('surfaces a non-transient fetch failure instead of an empty snapshot', () => {
    // ghApiAllNested has no defensive `return []` (unlike ghApiAll): a failed
    // fetch must throw, not collapse to an empty list. If it were harmonized
    // with ghApiAll's `try { … } catch { return []; }`, a non-transient 403/401
    // (TRANSIENT_RE only covers the 5xx family, so it is not retried) would hand
    // classifyCi([], []) the no_checks/totalChecks:0 state the approve gate
    // exempts — the fail-open this file's pagination fix exists to close.
    mockExecFileSync.mockImplementationOnce(() => {
      throw ghError('Not Found (HTTP 404)');
    });

    expect(() =>
      ghApiAllNested('repos/o/r/commits/sha/check-runs', 'check_runs'),
    ).toThrow(/Not Found/);
    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
  });

  it('fails closed on a malformed streamed line (strict-parse wiring)', () => {
    // ghApiAllNested opts into strict parsing: flipping it to strict:false would
    // silently skip a non-JSON line — e.g. an interleaved `gh version …` upgrade
    // notice — hiding a failing check run. Blank lines are skipped
    // unconditionally, so the fixture is a non-blank, non-JSON *string* line.
    mockExecFileSync.mockReturnValueOnce(
      '{"name":"a"}\ngh version 2.x available\n{"name":"b"}',
    );

    expect(() =>
      ghApiAllNested('repos/o/r/commits/sha/check-runs', 'check_runs'),
    ).toThrow();
  });

  it('decodes every streamed record (no silent page cap)', () => {
    // A decode-side cap defeats the pagination fix but is invisible to a
    // 2-record fixture (`.slice(0, 30)` still returns both). Feed well past one
    // default page — a documented real head had 508 check runs — so any cap
    // below this count reddens and a failing run can never hide behind it.
    const lines = Array.from(
      { length: 509 },
      (_, i) => `{"name":"r${i}"}`,
    ).join('\n');
    mockExecFileSync.mockReturnValueOnce(lines);

    expect(
      ghApiAllNested('repos/o/r/commits/sha/check-runs', 'check_runs'),
    ).toHaveLength(509);
  });
});

describe('ensureLocalAuth() & isGhAuthError()', () => {
  let atomsWaitSpy: MockInstance<typeof Atomics.wait>;

  beforeEach(() => {
    mockExecFileSync.mockReset();
    setGhHost(undefined);
    vi.stubEnv('GH_HOST', '');
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');
    vi.stubEnv('GH_ENTERPRISE_TOKEN', '');
    vi.stubEnv('GITHUB_ENTERPRISE_TOKEN', '');
    atomsWaitSpy = vi.spyOn(Atomics, 'wait').mockReturnValue('ok');
  });

  afterEach(() => {
    atomsWaitSpy.mockRestore();
    setGhHost(undefined);
  });

  it('skips spawning gh when GH_TOKEN or GITHUB_TOKEN is set for github.com or *.ghe.com', () => {
    vi.stubEnv('GH_TOKEN', 'tok_dotcom');
    expect(() => ensureLocalAuth()).not.toThrow();
    setGhHost('corp.ghe.com');
    expect(() => ensureLocalAuth()).not.toThrow();
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', 'tok_fallback');
    setGhHost('www.github.com:443');
    expect(() => ensureLocalAuth()).not.toThrow();
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('does not accept GH_TOKEN for a GHES host, and accepts GH_ENTERPRISE_TOKEN without spawning', () => {
    vi.stubEnv('GH_TOKEN', 'tok_dotcom_only');
    setGhHost('ghe.example.com');
    mockExecFileSync.mockReturnValueOnce(Buffer.from(''));
    expect(() => ensureLocalAuth()).not.toThrow();
    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
    expect(mockExecFileSync).toHaveBeenCalledWith(
      'gh',
      ['auth', 'token', '--hostname', 'ghe.example.com'],
      expect.objectContaining({
        stdio: ['ignore', 'ignore', 'pipe'],
      }),
    );

    mockExecFileSync.mockReset();
    vi.stubEnv('GH_ENTERPRISE_TOKEN', 'tok_ghe');
    expect(() => ensureLocalAuth()).not.toThrow();
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('normalizes hostnames for gh auth token while preserving non-default ports and never buffering stdout', () => {
    setGhHost('GHE.Corp:8443');
    mockExecFileSync.mockReturnValueOnce(Buffer.from(''));
    ensureLocalAuth();
    expect(mockExecFileSync).toHaveBeenCalledWith(
      'gh',
      ['auth', 'token', '--hostname', 'ghe.corp:8443'],
      expect.objectContaining({
        stdio: ['ignore', 'ignore', 'pipe'],
        timeout: 10_000,
        env: expect.objectContaining({
          CLICOLOR_FORCE: '0',
          GH_HOST: 'GHE.Corp:8443',
        }),
      }),
    );
  });

  it('retries once on transient keyring failure, skips retry on ENOENT, and throws clear login message', () => {
    mockExecFileSync
      .mockImplementationOnce(() => {
        throw new Error('keyring locked');
      })
      .mockReturnValueOnce(Buffer.from(''));
    expect(() => ensureLocalAuth()).not.toThrow();
    expect(mockExecFileSync).toHaveBeenCalledTimes(2);
    expect(atomsWaitSpy).toHaveBeenCalledTimes(1);

    mockExecFileSync.mockReset();
    atomsWaitSpy.mockClear();
    const enoent = new Error('spawn gh ENOENT') as NodeJS.ErrnoException;
    enoent.code = 'ENOENT';
    mockExecFileSync.mockImplementation(() => {
      throw enoent;
    });
    expect(() => ensureLocalAuth()).toThrow(GH_NOT_AUTHENTICATED_MESSAGE);
    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
    expect(atomsWaitSpy).not.toHaveBeenCalled();
  });

  it('detects real gh authentication failures without false positives', () => {
    expect(
      isGhAuthError(
        Object.assign(new Error('fail'), {
          stderr: 'gh: Bad credentials (HTTP 401)',
        }),
      ),
    ).toBe(true);
    expect(
      isGhAuthError(
        new Error('To get started with GitHub CLI, please run:  gh auth login'),
      ),
    ).toBe(true);
    expect(
      isGhAuthError(
        Object.assign(new Error('fail'), {
          stderr: 'no oauth token found for ghe.corp',
        }),
      ),
    ).toBe(true);
    expect(
      isGhAuthError(
        Object.assign(new Error('fail'), {
          stderr: 'gh: Not Found (HTTP 404)',
        }),
      ),
    ).toBe(false);
    expect(isGhAuthError(new Error('gh: HTTP 502: Bad Gateway'))).toBe(false);
  });
});

describe('ghAsync()', () => {
  beforeEach(() => {
    mockExecFile.mockReset();
  });

  it('normalizes CRLF, trims output, and forwards ghEnv + timeout', async () => {
    setGhHost('ghe.example.com');
    try {
      mockExecFile.mockImplementationOnce(
        (
          _bin: string,
          _args: string[],
          opts: { env?: Record<string, string>; timeout?: number },
          cb: (err: Error | null, stdout: string, stderr: string) => void,
        ) => {
          expect(opts.env?.['GH_HOST']).toBe('ghe.example.com');
          expect(opts.timeout).toBeGreaterThan(0);
          cb(null, 'line1\r\nline2\r\n', '');
        },
      );
      await expect(
        ghAsync(['api', 'repos/o/r/actions/jobs/1/logs'], { timeoutMs: 5000 }),
      ).resolves.toBe('line1\nline2');
    } finally {
      setGhHost(undefined);
    }
  });

  it('does not retry non-transient 404 errors and attaches stderr', async () => {
    mockExecFile.mockImplementationOnce(
      (
        _bin: string,
        _args: string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        cb(new Error('Command failed'), '', 'gh: Not Found (HTTP 404)\n');
      },
    );
    await expect(
      ghAsync(['api', 'repos/o/r/actions/jobs/99/logs']),
    ).rejects.toMatchObject({ stderr: 'gh: Not Found (HTTP 404)\n' });
    expect(mockExecFile).toHaveBeenCalledTimes(1);
  });

  it('aborts retry when remaining timeoutMs cannot fit the backoff delay', async () => {
    mockExecFile.mockImplementationOnce(
      (
        _bin: string,
        _args: string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        cb(new Error('Command failed'), '', 'Bad Gateway (HTTP 502)');
      },
    );
    await expect(
      ghAsync(['api', 'repos/o/r/actions/jobs/1/logs'], { timeoutMs: 1000 }),
    ).rejects.toMatchObject({ stderr: 'Bad Gateway (HTTP 502)' });
    expect(mockExecFile).toHaveBeenCalledTimes(1);
  });

  it('retries a transient 502 when timeoutMs allows and succeeds on retry', async () => {
    vi.useFakeTimers();
    try {
      mockExecFile
        .mockImplementationOnce(
          (
            _bin: string,
            _args: string[],
            _opts: unknown,
            cb: (err: Error | null, stdout: string, stderr: string) => void,
          ) => {
            cb(new Error('Command failed'), '', 'Bad Gateway (HTTP 502)');
          },
        )
        .mockImplementationOnce(
          (
            _bin: string,
            _args: string[],
            _opts: unknown,
            cb: (err: Error | null, stdout: string, stderr: string) => void,
          ) => {
            cb(null, 'ok\n', '');
          },
        );
      const pending = ghAsync(['api', 'repos/o/r/actions/jobs/1/logs'], {
        timeoutMs: 30_000,
      });
      await vi.advanceTimersByTimeAsync(3000);
      await expect(pending).resolves.toBe('ok');
      expect(mockExecFile).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
