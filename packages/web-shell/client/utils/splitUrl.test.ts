// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildShareableSplitUrl,
  buildSplitUrl,
  clearSplitSessions,
  loadSplitLayoutMode,
  loadSplitReturnTarget,
  loadSplitSessions,
  parseSplitSessionIds,
  saveSplitLayoutMode,
  saveSplitReturnTarget,
  saveSplitSessions,
} from './splitUrl';

describe('buildSplitUrl', () => {
  it('opens the split for the given sessions on the same origin', () => {
    expect(
      buildSplitUrl(['a', 'b'], 'https://host:7777/session/other?x=1'),
    ).toBe('https://host:7777/?x=1&split=a%2Cb');
  });

  it('preserves the daemon target but removes query credentials', () => {
    const url = buildSplitUrl(
      ['s1', 's2'],
      'http://localhost:5173/?daemon=http://localhost:9000&token=secret',
    );
    expect(url).toContain('daemon=http');
    expect(url).not.toContain('token=secret');
    expect(url).toContain('split=s1%2Cs2');
  });

  it('strips the session deep-link so no single session competes', () => {
    expect(
      new URL(buildSplitUrl(['a'], 'https://host/session/x')).pathname,
    ).toBe('/');
  });

  it('preserves the deployment base path while stripping the session', () => {
    expect(
      new URL(buildSplitUrl(['a'], 'https://host/app/session/x')).pathname,
    ).toBe('/app');
  });

  it('carries the daemon token in the fragment when provided', () => {
    const url = new URL(
      buildSplitUrl(['a', 'b'], 'https://host/', 'secret-tok'),
    );
    expect(url.searchParams.get('split')).toBe('a,b');
    // In the hash, not the query — never sent to the server / logs.
    expect(url.search).not.toContain('secret-tok');
    expect(new URLSearchParams(url.hash.slice(1)).get('token')).toBe(
      'secret-tok',
    );
  });

  it('adds no fragment when no token is given', () => {
    expect(buildSplitUrl(['a'], 'https://host/')).not.toContain('#');
  });

  it('removes nested and routed credentials when no controlled token is available', () => {
    const nested =
      'https://daemon.example/callback?token=nested-secret&view=compact';
    const url = new URL(
      buildSplitUrl(
        ['s1', 's2'],
        `https://host/sub/session/s1?daemon=http%3A%2F%2Flocalhost%3A4170&next=${encodeURIComponent(nested)}#/session/s1?token=route-secret&view=grid`,
      ),
    );
    expect(url.pathname).toBe('/sub');
    expect(url.searchParams.get('daemon')).toBe('http://localhost:4170');
    expect(url.searchParams.get('next')).toBe(
      'https://daemon.example/callback?view=compact',
    );
    expect(url.hash).toBe('#/session/s1?view=grid');
  });

  it('uses only the controlled token in the new fragment', () => {
    const url = new URL(
      buildSplitUrl(
        ['s1'],
        'https://host/?token=old-query&Token=duplicate#/session/s1?token=old-fragment&view=grid',
        'controlled-secret',
      ),
    );
    expect(url.search).toBe('?split=s1');
    expect(url.hash).toBe('#token=controlled-secret');
  });
});

describe('parseSplitSessionIds', () => {
  it('reads the comma-separated ids', () => {
    expect(parseSplitSessionIds('?split=a,b,c')).toEqual(['a', 'b', 'c']);
  });

  it('round-trips with buildSplitUrl', () => {
    const url = new URL(buildSplitUrl(['s1', 's2'], 'https://host/'));
    expect(parseSplitSessionIds(url.search)).toEqual(['s1', 's2']);
  });

  it('returns an empty array when the param is absent or empty', () => {
    expect(parseSplitSessionIds('')).toEqual([]);
    expect(parseSplitSessionIds('?split=')).toEqual([]);
    expect(parseSplitSessionIds('?other=1')).toEqual([]);
  });

  it('trims and drops blank ids', () => {
    expect(parseSplitSessionIds('?split=a,,%20b%20,')).toEqual(['a', 'b']);
  });
});

describe('split session persistence (sessionStorage)', () => {
  // Move the daemon target the way a real navigation does — same tab, same PAGE
  // origin, only the query changes (history Back/Forward, a bookmark, an
  // address-bar edit). None of those go through navigateToDaemon.
  function setDaemonParam(value: string | null) {
    const url = new URL(window.location.href);
    if (value === null) url.searchParams.delete('daemon');
    else url.searchParams.set('daemon', value);
    window.history.replaceState({}, '', url.toString());
  }

  beforeEach(() => {
    sessionStorage.clear();
    setDaemonParam(null);
  });

  it('round-trips the saved session set', () => {
    saveSplitSessions(['s1', 's2', 's3']);
    expect(loadSplitSessions()).toEqual(['s1', 's2', 's3']);
  });

  it('returns an empty array when nothing is saved', () => {
    expect(loadSplitSessions()).toEqual([]);
  });

  it('dedupes, drops blanks, and caps at MAX_SPLIT_PANES (6)', () => {
    saveSplitSessions(['a', 'a', '', 'b', 'c', 'd', 'e', 'f', 'g']);
    expect(loadSplitSessions()).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });

  it('clears the saved set', () => {
    saveSplitSessions(['s1', 's2']);
    clearSplitSessions();
    expect(loadSplitSessions()).toEqual([]);
  });

  it('drops the owner tag along with the set on clear', () => {
    saveSplitSessions(['s1']);
    clearSplitSessions();
    expect(
      sessionStorage.getItem('qwen-webshell-split-sessions-for'),
    ).toBeNull();
  });

  it('falls back to [] on malformed stored JSON', () => {
    // Seed the owner tag through the real save path, then corrupt only the ids:
    // without it the owner guard — not the malformed JSON — is what returns [].
    saveSplitSessions(['s1']);
    sessionStorage.setItem('qwen-webshell-split-sessions', '{not json');
    expect(loadSplitSessions()).toEqual([]);
  });

  it('falls back to [] when the stored value is not an array', () => {
    saveSplitSessions(['s1']);
    sessionStorage.setItem('qwen-webshell-split-sessions', '"s1"');
    expect(loadSplitSessions()).toEqual([]);
  });

  // sessionStorage is partitioned by the PAGE origin, which a `?daemon=` switch
  // does not change, so one storage is shared by every target this tab visited.
  it('ignores a set saved for a different daemon target', () => {
    setDaemonParam('http://dev-box:4170');
    saveSplitSessions(['d1', 'd2']);
    expect(loadSplitSessions()).toEqual(['d1', 'd2']);
    // The operator pressed Back: the target is the page origin again, and these
    // ids belong to a daemon that 404s on them and then re-saves the survivors.
    setDaemonParam(null);
    expect(loadSplitSessions()).toEqual([]);
  });

  it('does not apply the page-origin set to a remote target either', () => {
    saveSplitSessions(['p1']);
    expect(loadSplitSessions()).toEqual(['p1']);
    setDaemonParam('http://dev-box:4170');
    expect(loadSplitSessions()).toEqual([]);
  });

  it('round-trips and clears the split return target scoped to the active daemon', () => {
    expect(loadSplitReturnTarget()).toBeUndefined();
    saveSplitReturnTarget('chat');
    expect(loadSplitReturnTarget()).toBe('chat');

    setDaemonParam('http://dev-box:4170');
    expect(loadSplitReturnTarget()).toBeUndefined();

    setDaemonParam(null);
    expect(loadSplitReturnTarget()).toBe('chat');

    sessionStorage.setItem('qwen-webshell-split-return-target', 'invalid');
    expect(loadSplitReturnTarget()).toBeUndefined();

    saveSplitReturnTarget('sessions');
    expect(loadSplitReturnTarget()).toBe('sessions');
    clearSplitSessions();
    expect(loadSplitReturnTarget()).toBeUndefined();
    expect(
      sessionStorage.getItem('qwen-webshell-split-return-target'),
    ).toBeNull();
  });
});

describe('buildShareableSplitUrl', () => {
  it('strips query and fragment bearer tokens while keeping daemon and base path', () => {
    const url = buildShareableSplitUrl(
      ['s1', 's2'],
      'https://host:7777/sub/session/s1?daemon=http%3A%2F%2F127.0.0.1%3A4170&token=secret&Token=SECRET2#token=frag-secret&view=1',
    );
    expect(url).toBe(
      'https://host:7777/sub?daemon=http%3A%2F%2F127.0.0.1%3A4170&split=s1%2Cs2#view=1',
    );
  });

  it('strips percent-encoded and hash-query tokens while preserving non-token bare hash anchors', () => {
    expect(
      buildShareableSplitUrl(
        ['s1', 's2'],
        'https://host:7777/session/s1?%74oken=enc-secret#?token=hash-query-secret',
      ),
    ).toBe('https://host:7777/?split=s1%2Cs2');

    expect(
      buildShareableSplitUrl(
        ['s1', 's2'],
        'https://host:7777/session/s1#section-1',
      ),
    ).toBe('https://host:7777/?split=s1%2Cs2#section-1');
  });

  it('clears the fragment completely when token was the only fragment param', () => {
    const url = buildShareableSplitUrl(
      ['a', 'b'],
      'https://host:7777/session/a#token=only-secret',
    );
    expect(url).toBe('https://host:7777/?split=a%2Cb');
  });

  it('strips tokens from slash-routed hashes instead of keying the whole route', () => {
    expect(
      buildShareableSplitUrl(
        ['s1'],
        'https://host:7777/#/?token=router-root-secret&view=grid',
      ),
    ).toBe('https://host:7777/?split=s1#/?view=grid');

    expect(
      buildShareableSplitUrl(
        ['s1'],
        'https://host:7777/#/session/s1?token=router-nested-secret&view=grid',
      ),
    ).toBe('https://host:7777/?split=s1#/session/s1?view=grid');

    expect(
      buildShareableSplitUrl(
        ['s1'],
        'https://host:7777/#/session/s1?%74oken=router-encoded-secret&view=grid',
      ),
    ).toBe('https://host:7777/?split=s1#/session/s1?view=grid');

    expect(
      buildShareableSplitUrl(
        ['s1'],
        'https://host:7777/#/session/s1?token=only-secret',
      ),
    ).toBe('https://host:7777/?split=s1#/session/s1');
  });

  it('leaves a benign routed fragment byte-identical', () => {
    expect(
      buildShareableSplitUrl(
        ['s1'],
        'https://host:7777/#/session/s1?view=grid&next=a%20b',
      ),
    ).toBe('https://host:7777/?split=s1#/session/s1?view=grid&next=a%20b');
  });

  it('strips tokens from nested URLs and their routed fragments', () => {
    const nested =
      'https://daemon.example/callback?token=one&%74oken=two&Token=THREE&view=grid#/session/s1?token=route-secret&next=a%20b';
    const url = new URL(
      buildShareableSplitUrl(
        ['s1'],
        `https://host:7777/sub/session/s1?next=${encodeURIComponent(nested)}`,
      ),
    );
    const next = new URL(url.searchParams.get('next')!);
    expect(url.pathname).toBe('/sub');
    expect(next.search).toBe('?view=grid');
    expect(next.hash).toBe('#/session/s1?next=a+b');
  });

  it('strips a token from a URI with an additional encoding layer', () => {
    const nested = 'https://daemon.example/?token=double-secret&view=compact';
    const url = new URL(
      buildShareableSplitUrl(
        ['s1'],
        `https://host/session/s1?next=${encodeURIComponent(encodeURIComponent(nested))}`,
      ),
    );
    const encoded = url.searchParams.get('next')!;
    const next = new URL(decodeURIComponent(encoded));
    expect(next.search).toBe('?view=compact');
  });

  it('does not re-encode an ordinary nested URL while removing its token', () => {
    const nested = 'https://daemon.example/a%20b?token=secret&view=a%20b';
    const url = new URL(
      buildShareableSplitUrl(
        ['s1'],
        `https://host/session/s1?next=${encodeURIComponent(nested)}`,
      ),
    );
    expect(url.searchParams.get('next')).toBe(
      'https://daemon.example/a%20b?view=a+b',
    );
  });

  it('strips credentials from relative and protocol-relative nested URLs', () => {
    const cases = [
      ['/callback?token=relative-secret&view=grid', '/callback?view=grid'],
      ['session/s1?token=path-secret&view=grid', 'session/s1?view=grid'],
      [
        '//daemon.example/callback?token=protocol-secret&view=grid',
        '//daemon.example/callback?view=grid',
      ],
      [
        '//daemon.example/#/session/a&token=bare-protocol-secret&x=1?view=grid',
        '//daemon.example/',
      ],
      [
        'https://daemon.example/#/session/a&token=bare-absolute-secret&x=1?view=grid',
        'https://daemon.example/',
      ],
    ] as const;
    for (const [nested, expected] of cases) {
      const url = new URL(
        buildShareableSplitUrl(
          ['s1'],
          `https://host/session/s1?next=${encodeURIComponent(nested)}`,
        ),
      );
      expect(url.searchParams.get('next')).toBe(expected);
    }
  });

  it('fails closed for deep, malformed, or unparseable nested values', () => {
    let deep = 'https://daemon.example/?token=deep-secret&view=grid';
    for (let i = 0; i < 6; i++) deep = encodeURIComponent(deep);
    const deepUrl = new URL(
      buildShareableSplitUrl(
        ['s1'],
        `https://host/session/s1?keep=deployment&next=${deep}`,
      ),
    );
    expect(deepUrl.searchParams.get('keep')).toBe('deployment');
    expect(deepUrl.searchParams.has('next')).toBe(false);

    const malformed = 'https%3A%2F%2Fdaemon.example%2F%3Ftoken%3Dsecret%ZZ';
    const malformedUrl = new URL(
      buildShareableSplitUrl(
        ['s1'],
        `https://host/session/s1?next=${encodeURIComponent(malformed)}`,
      ),
    );
    expect(malformedUrl.searchParams.has('next')).toBe(false);

    const invalidUrl = new URL(
      buildShareableSplitUrl(
        ['s1'],
        `https://host/session/s1?next=${encodeURIComponent('https://[::1/?token=invalid-url-secret')}`,
      ),
    );
    expect(invalidUrl.searchParams.has('next')).toBe(false);
  });

  it.each([
    {
      name: 'absolute',
      nested:
        'https://daemon.example/callback%3Ftoken%3DENCODED_SECRET_42%26lang%3Dzh_CN#token=PLAIN_SECRET_42',
      encodedSecret: 'ENCODED_SECRET_42',
      plainSecret: 'PLAIN_SECRET_42',
    },
    {
      name: 'relative',
      nested:
        'session/callback%3Ftoken%3DENCODED_RELATIVE_SECRET%26lang%3Dzh_CN#token=PLAIN_RELATIVE_SECRET',
      encodedSecret: 'ENCODED_RELATIVE_SECRET',
      plainSecret: 'PLAIN_RELATIVE_SECRET',
    },
    {
      name: 'protocol-relative',
      nested:
        '//daemon.example/callback%3Ftoken%3DENCODED_PROTOCOL_SECRET%26lang%3Dzh_CN#token=PLAIN_PROTOCOL_SECRET',
      encodedSecret: 'ENCODED_PROTOCOL_SECRET',
      plainSecret: 'PLAIN_PROTOCOL_SECRET',
    },
  ])(
    'continues bounded decoding after direct cleanup: $name',
    ({ name, nested, encodedSecret, plainSecret }) => {
      const href =
        `https://host/session/s1?keep=${name}-marker&next=` +
        encodeURIComponent(nested);
      const shared = new URL(buildShareableSplitUrl(['s1'], href));
      const controlled = new URL(
        buildSplitUrl(['s1'], href, 'CONTROLLED_TOKEN'),
      );
      for (const url of [shared, controlled]) {
        expect(url.searchParams.get('keep')).toBe(`${name}-marker`);
        expect(url.searchParams.has('next')).toBe(false);
        expect(url.toString()).not.toContain(encodedSecret);
        expect(url.toString()).not.toContain(plainSecret);
      }
      expect(shared.hash).toBe('');
      expect(controlled.hash).toBe('#token=CONTROLLED_TOKEN');
    },
  );

  it.each([
    [
      'https://daemon.example/a%20b?token=secret&lang=zh_CN#section-1',
      'https://daemon.example/a%20b?lang=zh_CN#section-1',
    ],
    [
      'session/a%20b?token=secret&lang=zh_CN#section-1',
      'session/a%20b?lang=zh_CN#section-1',
    ],
    [
      '//daemon.example/a%20b?token=secret&lang=zh_CN#section-1',
      '//daemon.example/a%20b?lang=zh_CN#section-1',
    ],
    [
      'https://daemon.example/raw%ZZtext?token=secret&lang=zh_CN#section-1',
      'https://daemon.example/raw%ZZtext?lang=zh_CN#section-1',
    ],
  ])(
    'preserves safe escapes, markers, and fragments after direct cleanup',
    (nested, expected) => {
      const url = new URL(
        buildShareableSplitUrl(
          ['s1'],
          `https://host/session/s1?next=${encodeURIComponent(nested)}`,
        ),
      );
      expect(url.searchParams.get('next')).toBe(expected);
    },
  );

  it('bounds fragment recursion instead of overflowing the stack', () => {
    const href =
      'https://host/session/s1#' + '#'.repeat(20000) + 'token=secret&view=grid';
    expect(buildShareableSplitUrl(['s1'], href)).toBe('https://host/?split=s1');
    expect(buildSplitUrl(['s1'], href)).toBe('https://host/?split=s1');
    expect(buildSplitUrl(['s1'], href, 'CONTROLLED_TOKEN')).toBe(
      'https://host/?split=s1#token=CONTROLLED_TOKEN',
    );
  });

  it('keeps repeated non-token values and benign token substrings', () => {
    const nested =
      'https://daemon.example/callback?view=one&view=two&token=secret&opaque=tokenized';
    const url = new URL(
      buildShareableSplitUrl(
        ['token-report', 's2'],
        `https://host/session/s1?tag=one&tag=two&next=${encodeURIComponent(nested)}#/session/token-session?view=grid&next=a%20b`,
      ),
    );
    expect(url.searchParams.get('split')).toBe('token-report,s2');
    expect(url.searchParams.getAll('tag')).toEqual(['one', 'two']);
    const next = new URL(url.searchParams.get('next')!);
    expect(next.searchParams.getAll('view')).toEqual(['one', 'two']);
    expect(next.searchParams.get('opaque')).toBe('tokenized');
    expect(url.hash).toBe('#/session/token-session?view=grid&next=a%20b');
  });

  it('preserves benign encoded equals and slash values in routed fragments and nested queries', () => {
    const shared = new URL(
      buildShareableSplitUrl(
        ['s1'],
        'https://host/session/s1#/session/a?q=a%3D%2F',
      ),
    );
    expect(shared.searchParams.get('split')).toBe('s1');
    expect(shared.hash).toBe('#/session/a?q=a%3D%2F');
    expect(
      new URLSearchParams(shared.hash.slice(shared.hash.indexOf('?') + 1)).get(
        'q',
      ),
    ).toBe('a=/');

    const nested =
      'https://daemon.example/callback?param=' +
      encodeURIComponent('file=/etc/hosts');
    const nestedUrl = new URL(
      buildSplitUrl(
        ['s1'],
        `https://host/session/s1?next=${encodeURIComponent(nested)}`,
      ),
    );
    const next = new URL(nestedUrl.searchParams.get('next')!);
    expect(next.searchParams.get('param')).toBe('file=/etc/hosts');

    const flat = new URL(
      buildSplitUrl(['s1'], 'https://host/session/s1?param=a%3D%2F'),
    );
    expect(flat.searchParams.get('param')).toBe('a=/');
  });

  it('fails closed for token assignments nested in a callback path with a suffix query', () => {
    const inner = 'token=S3CR3T_XYZ?x=1';
    const middle = encodeURIComponent(
      `https://d.example/cb0?next=${encodeURIComponent(inner)}`,
    );
    const outer = encodeURIComponent(`https://d.example/cb1?next=${middle}`);
    const shared = new URL(
      buildSplitUrl(['s1'], `https://host/session/s1?next=${outer}`),
    );
    expect(shared.toString()).not.toContain('S3CR3T_XYZ');
    expect(shared.pathname).toBe('/');
    expect(shared.searchParams.get('split')).toBe('s1');
    const cb1 = new URL(shared.searchParams.get('next')!);
    expect(`${cb1.origin}${cb1.pathname}`).toBe('https://d.example/cb1');
    const cb0 = new URL(cb1.searchParams.get('next')!);
    expect(cb0.toString()).toBe('https://d.example/cb0');
    expect(cb0.searchParams.has('next')).toBe(false);
  });

  it('preserves benign nested callback paths whose first segment is token', () => {
    for (const nested of [
      'https://d.example/token?view=1',
      'https://d.example/token',
      'token?view=1',
    ]) {
      const shared = new URL(
        buildSplitUrl(
          ['s1'],
          `https://host/session/s1?next=${encodeURIComponent(nested)}`,
        ),
      );
      expect(shared.searchParams.get('next')).toBe(nested);
    }
  });
});

describe('encoded token keys', () => {
  it('unwraps a token key in a direct query without touching benign metadata', () => {
    const currentHref =
      'https://host:7777/app/session/original' +
      '?daemon=http%3A%2F%2Flocalhost%3A4170&%2574oken=query-secret' +
      '&tokenized=kept&label=tokenized&page=2';
    const expected =
      'https://host:7777/app?daemon=http%3A%2F%2Flocalhost%3A4170' +
      '&tokenized=kept&label=tokenized&page=2&split=token-report%2Cs2';
    expect(buildShareableSplitUrl(['token-report', 's2'], currentHref)).toBe(
      expected,
    );
    expect(buildSplitUrl(['token-report', 's2'], currentHref)).toBe(expected);
  });

  it('unwraps a token key in a raw fragment', () => {
    const currentHref =
      'https://host/session/original' +
      '#%2574oken=fragment-secret&view=grid&page=2&tokenized=kept';
    const expected =
      'https://host/?split=token-report%2Cs2' +
      '#view=grid&page=2&tokenized=kept';
    expect(buildShareableSplitUrl(['token-report', 's2'], currentHref)).toBe(
      expected,
    );
    expect(buildSplitUrl(['token-report', 's2'], currentHref)).toBe(expected);
  });

  it('unwraps a token key inside a nested callback URI', () => {
    const nested =
      'https://daemon.example/callback?%2574oken=nested-secret' +
      '&view=grid&tokenized=kept';
    const url = new URL(
      buildShareableSplitUrl(
        ['s1', 's2'],
        `https://host/session/s1?next=${encodeURIComponent(nested)}`,
      ),
    );
    expect(url.searchParams.get('split')).toBe('s1,s2');
    const next = new URL(url.searchParams.get('next')!);
    expect(next.search).toBe('?view=grid&tokenized=kept');
  });

  it('fails closed for over-depth or ambiguous encoded keys but preserves opaque percent text', () => {
    let deepKey = '%74oken';
    for (let i = 0; i < 8; i++) deepKey = encodeURIComponent(deepKey);
    const url = new URL(
      buildShareableSplitUrl(
        ['s1'],
        `https://host/session/s1?${deepKey}=deep-secret` +
          '&%2574oken%ZZ=ambiguous-secret&safe%ZZ=raw-percent' +
          '&page%2531=7&page=2',
      ),
    );
    expect(url.toString()).not.toContain('deep-secret');
    expect(url.toString()).not.toContain('ambiguous-secret');
    expect(Array.from(url.searchParams.keys())).toEqual([
      'safe%ZZ',
      'page%31',
      'page',
      'split',
    ]);
    expect(url.searchParams.get('safe%ZZ')).toBe('raw-percent');
    expect(url.searchParams.get('page%31')).toBe('7');
    expect(url.searchParams.get('page')).toBe('2');
    expect(url.searchParams.get('split')).toBe('s1');
  });
});

describe('fragment credential boundaries', () => {
  it.each([
    ['#token=secret?view=grid', ''],
    ['#token=secret#anchor', ''],
    [
      '#//daemon.example/callback#token=route-secret',
      '#//daemon.example/callback',
    ],
    ['#/login#token=route-secret', '#/login'],
    ['#token=secret#https://daemon.example/callback?token=nested-secret', ''],
    [
      '#https://daemon.example/callback?token=first-secret&view=grid&token=second-secret',
      '#https://daemon.example/callback?view=grid',
    ],
    [
      '#session/callback?token=first-secret&view=grid&token=second-secret',
      '#session/callback?view=grid',
    ],
    [
      '#https://daemon.example/callback?token=query-secret#route?token=hash-secret',
      '#https://daemon.example/callback#route',
    ],
    [
      '#https://daemon.example/callback%3Ftoken%3DSECRET_1_9f27%26lang%3Dzh_CN#token=DECOY_1_71bc',
      '',
    ],
    [
      '#session/callback%3Ftoken%3DRELATIVE_SECRET_28%26lang%3Dzh_CN#token=RELATIVE_DECOY_28',
      '',
    ],
    [
      '#//daemon.example/callback%3Ftoken%3DPROTOCOL_SECRET_28%26lang%3Dzh_CN#token=PROTOCOL_DECOY_28',
      '',
    ],
    ['#/callback%3Ftoken%3DNEW_SLASH_SECRET_83ad%26view%3Dgrid', ''],
    ['#%2Fcallback%3Ftoken%3DENCODED_SLASH_SECRET_28%26view%3Dgrid', ''],
    ['#/session/a&token=ROUTE_SECRET&view=grid', ''],
    ['#//daemon.example/callback&token=ROUTE_SECRET&view=grid', ''],
    ['#https://daemon.example/callback&token=ROUTE_SECRET&view=grid', ''],
    ['#/session/a&%2574oken=ROUTE_SECRET&view=grid', ''],
    ['#/session/a&token=ROUTE_SECRET&x=1?view=grid', ''],
    ['#/session/a&%74oken=ENCODED_KEY_SECRET&x=1?view=grid', ''],
    [
      '#/session/a&view=grid&x=1?view=grid',
      '#/session/a&view=grid&x=1?view=grid',
    ],
    ['#/session/a&view=grid', '#/session/a&view=grid'],
  ])('does not forward credentials in %s', (fragment, expectedHash) => {
    const shared = buildShareableSplitUrl(
      ['s1'],
      `https://host/session/s1${fragment}`,
    );
    expect(shared).toBe(`https://host/?split=s1${expectedHash}`);

    const newTab = buildSplitUrl(['s1'], `https://host/session/s1${fragment}`);
    expect(newTab).toBe(`https://host/?split=s1${expectedHash}`);

    const controlled = buildSplitUrl(
      ['s1'],
      `https://host/session/s1${fragment}`,
      'controlled-token',
    );
    expect(controlled).toBe('https://host/?split=s1#token=controlled-token');
  });

  it('drops bare-token nested slash routes instead of forwarding outbound credentials', () => {
    const paths = [
      '/session/a&token=RELATIVE_NESTED_SECRET&view=grid',
      'session/a&token=RELATIVE_PLAIN_NESTED_SECRET&view=grid',
      './session/a&token=RELATIVE_DOT_NESTED_SECRET&view=grid',
      '//daemon.example/session/a&token=PROTOCOL_NESTED_SECRET&view=grid',
      'https://daemon.example/session/a&token=ABSOLUTE_NESTED_SECRET&view=grid',
    ];
    for (const path of paths) {
      for (let depth = 0; depth <= 3; depth++) {
        let nested = path;
        for (let i = 0; i < depth; i++) nested = encodeURIComponent(nested);
        const href =
          'https://host/session/current?next=' + encodeURIComponent(nested);
        const outputs = [
          buildShareableSplitUrl(['s1'], href),
          buildSplitUrl(['s1'], href),
          buildSplitUrl(['s1'], href, 'controlled-token'),
        ];
        for (const output of outputs) {
          const url = new URL(output);
          expect(url.searchParams.get('next')).toBeNull();
          expect(url.search).not.toContain('NESTED_SECRET');
          expect(output).not.toContain('NESTED_SECRET');
        }
      }
    }
  });

  it('preserves safe nested slash routes and their benign query fields', () => {
    for (const [nested, retained] of [
      ['/session/a?view=grid&token=removed', '/session/a?view=grid'],
      ['/session/a&view=grid', '/session/a&view=grid'],
      ['session/a&view=grid', 'session/a&view=grid'],
      [
        '//daemon.example/callback?view=grid&safe=tokenized',
        '//daemon.example/callback?view=grid&safe=tokenized',
      ],
    ]) {
      const href =
        'https://host/session/current?next=' + encodeURIComponent(nested);
      const shared = buildShareableSplitUrl(['s1'], href);
      const fresh = buildSplitUrl(['s1'], href);
      expect(new URL(shared).searchParams.get('next')).toBe(retained);
      expect(new URL(fresh).searchParams.get('next')).toBe(retained);
    }
  });

  it('preserves benign encoded fragments through bounded follow-up', () => {
    const fragments = [
      '#section%20one',
      '#/session/a%20b?view=grid',
      '#https://daemon.example/a%20b?view=grid',
      '#session/a%20b?view=grid',
      '#//daemon.example/a%20b?view=grid',
      '#anchor%ZZ',
    ];
    for (const fragment of fragments) {
      const href = `https://host/session/s1${fragment}`;
      const expected = `https://host/?split=s1${fragment}`;
      expect(buildShareableSplitUrl(['s1'], href)).toBe(expected);
      expect(buildSplitUrl(['s1'], href)).toBe(expected);
    }
  });

  it('keeps daemon targets and benign params while removing query and nested fragment tokens', () => {
    const currentHref =
      'https://host:7777/app/session/original' +
      '?daemon=http%3A%2F%2Flocalhost%3A4170&tag=one&tag=two' +
      '#//daemon.example/callback?view=grid&token=query-secret' +
      '#token=hash-secret&mode=split';
    const expected =
      'https://host:7777/app?daemon=http%3A%2F%2Flocalhost%3A4170' +
      '&tag=one&tag=two&split=token-report%2Cs2' +
      '#//daemon.example/callback?view=grid#mode=split';
    const shared = buildShareableSplitUrl(['token-report', 's2'], currentHref);
    expect(shared).toBe(expected);
    expect(shared).not.toContain('query-secret');
    expect(shared).not.toContain('hash-secret');
    expect(shared).not.toContain('split.invalid');
    expect(buildSplitUrl(['token-report', 's2'], currentHref)).toBe(expected);
  });

  it('still replaces all legacy hash credentials when a controlled token is supplied', () => {
    const url = buildSplitUrl(
      ['s1'],
      'https://host/session/s1#token=old#anchor',
      'controlled-token',
    );
    expect(url).toBe('https://host/?split=s1#token=controlled-token');
  });
});

describe('split layout mode storage', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('defaults to columns and round-trips grid per tab', () => {
    expect(loadSplitLayoutMode()).toBe('columns');
    saveSplitLayoutMode('grid');
    expect(loadSplitLayoutMode()).toBe('grid');
    saveSplitLayoutMode('columns');
    expect(loadSplitLayoutMode()).toBe('columns');
  });

  it('falls back to columns on unexpected stored values', () => {
    sessionStorage.setItem('qwen-webshell-split-layout-mode', 'masonry');
    expect(loadSplitLayoutMode()).toBe('columns');
  });
});
