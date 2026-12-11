/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  AUX_MODEL_SELECTOR_SETTING_KEYS,
  formatAuxModelSelectorForDisplay,
  formatSettingRowValue,
  findUnregisteredAllowlistDrop,
  isAuxModelSelectorSettingKey,
  publicAuxModelSelectorValue,
} from './aux-model-selector.js';

describe('findUnregisteredAllowlistDrop (issue #12805)', () => {
  const OFF = 'https://external-llm.example/v1';
  const ON = 'https://corp.example/v1';
  const models = (
    registered: Array<{
      id: string;
      registryBaseUrl?: string;
      isRuntimeModel?: boolean;
    }>,
  ) => ({
    getAllConfiguredModels: () =>
      registered.map((model) => ({
        ...model,
        label: model.id,
        authType: 'openai',
      })) as never,
    getAllowlistDroppedModels: () => [
      { id: 'gpt-4o', authType: 'openai' as never, baseUrl: OFF },
    ],
  });

  it('matches only the dropped route when the selector names an endpoint', () => {
    expect(
      findUnregisteredAllowlistDrop(models([]), `gpt-4o\0${OFF}`),
    ).toMatchObject({ id: 'gpt-4o' });
    expect(
      findUnregisteredAllowlistDrop(
        models([]),
        'gpt-4o\0https://other.example/v1',
      ),
    ).toBeUndefined();
  });

  it('matches bare and auth-type-qualified ids, not other auth types', () => {
    expect(findUnregisteredAllowlistDrop(models([]), 'gpt-4o')).toBeDefined();
    expect(
      findUnregisteredAllowlistDrop(models([]), 'openai:gpt-4o'),
    ).toBeDefined();
    expect(
      findUnregisteredAllowlistDrop(models([]), 'anthropic:gpt-4o'),
    ).toBeUndefined();
  });

  it('ignores a dropped id whose selected route is registered', () => {
    const registered = models([{ id: 'gpt-4o', registryBaseUrl: ON }]);
    expect(findUnregisteredAllowlistDrop(registered, 'gpt-4o')).toBeUndefined();
    expect(
      findUnregisteredAllowlistDrop(registered, `gpt-4o\0${ON}`),
    ).toBeUndefined();
    // The registered route does not cover the dropped endpoint itself.
    expect(
      findUnregisteredAllowlistDrop(registered, `gpt-4o\0${OFF}`),
    ).toBeDefined();
  });

  it('does not let a runtime snapshot of a dropped id count as registered', () => {
    // A runtime model is not a registry route: counting it would re-admit
    // the dropped model the predicate exists to refuse.
    expect(
      findUnregisteredAllowlistDrop(
        models([{ id: 'gpt-4o', isRuntimeModel: true }]),
        'gpt-4o',
      ),
    ).toMatchObject({ id: 'gpt-4o' });
  });

  it('resolves the fast alias and trims around the colon like the consumers do (R3-12)', () => {
    // Every consumer resolves the selector through resolveModelId before
    // dialing: it trims whitespace around the colon and expands `fast` to
    // the configured fast model. The predicate must use the same identity,
    // or both forms slip past the gate while the runtime reaches the
    // dropped route (issue #12805).
    expect(
      findUnregisteredAllowlistDrop(models([]), 'openai : gpt-4o'),
    ).toMatchObject({ id: 'gpt-4o' });
    expect(findUnregisteredAllowlistDrop(models([]), 'fast')).toBeUndefined();
    expect(
      findUnregisteredAllowlistDrop(models([]), 'fast', {
        fastModel: 'openai:gpt-4o',
      }),
    ).toMatchObject({ id: 'gpt-4o' });
    expect(
      findUnregisteredAllowlistDrop(models([]), 'fast', {
        fastModel: `openai:gpt-4o\0${OFF}`,
      }),
    ).toMatchObject({ id: 'gpt-4o' });
    // A fast model whose selected route is registered is not a drop.
    expect(
      findUnregisteredAllowlistDrop(
        models([{ id: 'gpt-4o', registryBaseUrl: ON }]),
        'fast',
        { fastModel: `openai:gpt-4o\0${ON}` },
      ),
    ).toBeUndefined();
    // The alias expands to the fast model's endpoint when it carries one.
    expect(
      findUnregisteredAllowlistDrop(models([]), 'fast', {
        fastModel: `openai:gpt-4o\0https://other.example/v1`,
      }),
    ).toBeUndefined();
  });
});

describe('AUX_MODEL_SELECTOR_SETTING_KEYS', () => {
  it('covers the aux-model selector settings', () => {
    for (const key of [
      'visionModel',
      'imageModel',
      'voiceModel',
      'advisorModel',
      'fastModel',
      'compactionModel',
    ]) {
      expect(isAuxModelSelectorSettingKey(key)).toBe(true);
      expect(AUX_MODEL_SELECTOR_SETTING_KEYS.has(key)).toBe(true);
    }
  });

  it('does not match unrelated or nested keys', () => {
    for (const key of ['model.name', 'mcpServers', 'model']) {
      expect(isAuxModelSelectorSettingKey(key)).toBe(false);
    }
  });
});

describe('publicAuxModelSelectorValue', () => {
  it('passes a plain selector without a suffix through unchanged', () => {
    expect(publicAuxModelSelectorValue('openai:gpt-x')).toBe('openai:gpt-x');
  });

  it('keeps the empty-suffix form unchanged', () => {
    expect(publicAuxModelSelectorValue('openai:gpt-x\0')).toBe(
      'openai:gpt-x\0',
    );
  });

  it('serves a clean http(s) suffix byte-identically', () => {
    const value = 'openai:gpt-x\0https://api.example.com/v1';
    expect(publicAuxModelSelectorValue(value)).toBe(value);
  });

  it('serves a credential-free @ in the path byte-identically', () => {
    // The fold guard must not degrade into an `includes('@')` test: an `@` in
    // the path is not userinfo, and blanking the suffix would drop the very
    // endpoint pin it exists to keep.
    const value = 'openai:gpt-x\0https://host.example/v1/@org/model';
    expect(publicAuxModelSelectorValue(value)).toBe(value);
  });

  it('strips userinfo credentials from the suffix', () => {
    expect(
      publicAuxModelSelectorValue(
        'openai:gpt-x\0https://user:sk-secret@api.example.com/v1',
      ),
    ).toBe('openai:gpt-x\0https://api.example.com/v1');
  });

  it('strips query and hash from the suffix', () => {
    expect(
      publicAuxModelSelectorValue(
        'openai:gpt-x\0https://api.example.com/v1?api-key=sk-secret#frag',
      ),
    ).toBe('openai:gpt-x\0https://api.example.com/v1');
  });

  it('drops a non-http(s) suffix rather than emitting it', () => {
    expect(
      publicAuxModelSelectorValue('openai:gpt-x\0ftp://user:sk-secret@host/'),
    ).toBe('openai:gpt-x');
    expect(publicAuxModelSelectorValue('openai:gpt-x\0not-a-url')).toBe(
      'openai:gpt-x',
    );
  });

  it.each([
    ['a second NUL (C0)', '\0'],
    ['DEL', '\u007f'],
    ['the C1 range', '\u009f'],
    ['an ASCII space', ' '],
    ['a backslash', '\\'],
    ['NBSP', '\u00a0'],
    ['U+2028', '\u2028'],
    ['an ideographic space', '\u3000'],
    ['a pipe', '|'],
    ['a double quote', '"'],
    ['a backtick', '`'],
    ['an angle bracket', '<'],
  ])('drops a suffix whose credential hides behind %s', (_label, folded) => {
    // `new URL()` succeeds on every one of these with the joining character
    // folded into the pathname, so username/password/search/hash all read
    // empty while the credential text after it is still in the string. The
    // "already clean" shortcut inspects parsed fields but returns the
    // UNPARSED input, so it must not fire on any of them. Narrowing the
    // guard back to `\p{Cc}` alone must red every non-control row.
    const hidden = `openai:gpt-x\0https://gw.example/v1${folded}https://user:sk-secret@other.example/v1`;
    expect(publicAuxModelSelectorValue(hidden)).toBe('openai:gpt-x');
  });

  it.each([
    ['a plain slash', '/'],
    ['an opening brace', '{'],
    ['a semicolon', ';'],
    ['a percent-encoded space', '%20'],
    ['a zero-width space (U+200B)', '\u200b'],
  ])(
    'drops a suffix whose second authority hides behind %s the fold guard does not list',
    (_label, join) => {
      // An input-character enumeration cannot converge: each of these joins
      // also leaves `username`/`password`/`search`/`hash` empty, and a plain
      // `/` involves no folding at all, so the "already clean" shortcut used
      // to return the UNPARSED suffix with the credential still in it. The
      // gate validates the text it is about to emit instead — a pathname that
      // embeds a second authority is not publishable — so removing that output
      // check must red every row here.
      const hidden = `openai:gpt-x\0https://gw.example/v1${join}https://user:sk-secret@other.example/v1`;
      expect(publicAuxModelSelectorValue(hidden)).toBe('openai:gpt-x');
      expect(publicAuxModelSelectorValue(hidden)).not.toContain('sk-secret');
    },
  );

  it('renders a non-string value instead of throwing', () => {
    // `loadSettings` applies no type validation, so a workspace-scope
    // `settings.json` can hand a wire site `fastModel: 42`. The scrub's first
    // statement is `value.indexOf('\0')`; throwing there takes out the whole
    // enclosing status cell, not just this field.
    expect(publicAuxModelSelectorValue(42)).toBe('42');
    expect(publicAuxModelSelectorValue(true)).toBe('true');
    expect(publicAuxModelSelectorValue({ a: 1 })).toBe('[object Object]');
    expect(publicAuxModelSelectorValue(undefined)).toBe('');
  });

  it('scrubs the suffix even when the selector itself is empty', () => {
    // Malformed value (no selector): readers drop it, but the credential must
    // still not pass through.
    expect(
      publicAuxModelSelectorValue('\0https://user:sk-secret@host/v1'),
    ).toBe('\0https://host/v1');
  });
});

describe('formatAuxModelSelectorForDisplay', () => {
  it('shows a plain selector as-is', () => {
    expect(formatAuxModelSelectorForDisplay('openai:gpt-x')).toBe(
      'openai:gpt-x',
    );
  });

  it('renders a clean suffix as selector (baseUrl)', () => {
    expect(
      formatAuxModelSelectorForDisplay('openai:gpt-x\0https://a.example/v1'),
    ).toBe('openai:gpt-x (https://a.example/v1)');
  });

  it('strips userinfo credentials in the rendered baseUrl', () => {
    expect(
      formatAuxModelSelectorForDisplay(
        'openai:gpt-x\0https://user:sk-secret@a.example/v1',
      ),
    ).toBe('openai:gpt-x (https://a.example/v1)');
  });

  it('omits an unpublishable suffix from the display', () => {
    expect(formatAuxModelSelectorForDisplay('openai:gpt-x\0not-a-url')).toBe(
      'openai:gpt-x',
    );
  });

  it('emits neither a raw NUL nor the credential for a two-NUL suffix', () => {
    const twoNul =
      'openai:gpt-x\0https://gw.example/v1\0https://user:sk-secret@other.example/v1';
    const rendered = formatAuxModelSelectorForDisplay(twoNul);
    expect(rendered).toBe('openai:gpt-x');
    expect(rendered).not.toContain('sk-secret');
    expect(rendered).not.toContain('\0');
  });

  it('renders a non-string setting instead of throwing', () => {
    // Settings are not type-validated on load, and `getExtendedSystemInfo`
    // has no enclosing try: a non-string `fastModel` must render, not reject.
    expect(formatAuxModelSelectorForDisplay(42)).toBe('42');
    expect(formatAuxModelSelectorForDisplay(true)).toBe('true');
    expect(formatAuxModelSelectorForDisplay({ a: 1 })).toBe('[object Object]');
    expect(formatAuxModelSelectorForDisplay(undefined)).toBe('');
  });

  it('keeps the NUL-escaped rendering for unparseable values', () => {
    expect(formatAuxModelSelectorForDisplay('\0https://a.example/v1')).toBe(
      '\\0https://a.example/v1',
    );
  });

  it('scrubs the credential on the empty-selector branch too', () => {
    // Fail closed: `publicAuxModelSelectorValue` scrubs this same input on the
    // wire, so the display path must not be the one surface that echoes it.
    const malformed = '\0https://user:sk-secret@host/v1';
    expect(formatAuxModelSelectorForDisplay(malformed)).toBe(
      '\\0https://host/v1',
    );
    expect(formatAuxModelSelectorForDisplay(malformed)).not.toContain(
      'sk-secret',
    );
    expect(formatAuxModelSelectorForDisplay(malformed)).not.toContain('\0');
  });

  it('drops an unpublishable suffix on the empty-selector branch', () => {
    expect(formatAuxModelSelectorForDisplay('\0not-a-url')).toBe('');
    expect(formatAuxModelSelectorForDisplay('\0ftp://user:sk@host/')).toBe('');
  });
});

describe('formatSettingRowValue', () => {
  // Both `/settings` renderers route their inline rows through this one copy,
  // so neither dialog can re-render a credential-bearing suffix raw.
  const credentialSelector = 'o:f\0https://user:sk-secret@h.example/v1';

  it('redacts userinfo from every aux-model selector row', () => {
    for (const key of AUX_MODEL_SELECTOR_SETTING_KEYS) {
      expect(formatSettingRowValue(key, credentialSelector)).toBe(
        'o:f (https://h.example/v1)',
      );
    }
  });

  it('drops an unpublishable suffix instead of echoing it', () => {
    expect(formatSettingRowValue('fastModel', 'o:f\0not-a-url')).toBe('o:f');
  });

  it('keeps non-aux keys and non-string values on the legacy String() path', () => {
    expect(formatSettingRowValue('general.preferredEditor', 'nvim')).toBe(
      'nvim',
    );
    // An aux key with a non-string value is not a selector, so the suffix
    // branch must not fire; a plain number still renders as before.
    expect(formatSettingRowValue('fastModel', 42)).toBe('42');
  });
});
