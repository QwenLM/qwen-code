/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import {
  joinPasteDrafts,
  remapPasteCursor,
  collapsePastes,
  collapseRewrite,
  expandPendingPastePlaceholders,
  restorePasteDraft,
  framePasteExpansion,
  unframeClipboardPastes,
  CLIPBOARD_PASTE_FRAMING,
} from './paste-placeholders.js';

describe('remapPasteCursor', () => {
  const first = '[Pasted Content 1200 chars]';
  const second = '[Pasted Content 1300 chars]';
  const length = (text: string) => Array.from(text).length;

  it.each([
    ['', ' #2'],
    [' #10', ' #2'],
    [' #2', ' #10'],
  ])(
    'keeps digits typed after a label separate when changing "%s" to "%s"',
    (from, to) => {
      const prefix = '🌱 ' + first;
      const before = prefix + from + '56';
      const renamed = new Map([[first + from, first + to]]);
      for (const digits of [0, 1, 2]) {
        expect(
          remapPasteCursor(before, length(prefix + from) + digits, renamed),
        ).toBe(length(prefix + to) + digits);
      }
    },
  );

  it('counts only renames before the cursor across lines and emoji', () => {
    const before = `🌱 ${first}5\n${second} #107`;
    const after = `🌱 ${first} #25\n${second} #37`;
    const renamed = new Map([
      [first, first + ' #2'],
      [second + ' #10', second + ' #3'],
    ]);
    expect(remapPasteCursor(before, 1, renamed)).toBe(1);
    const middle = length(`🌱 ${first}5\n`);
    expect(remapPasteCursor(before, middle, renamed)).toBe(middle + 3);
    expect(remapPasteCursor(before, length(before) - 1, renamed)).toBe(
      length(after) - 1,
    );
    expect(remapPasteCursor(before, length(before), renamed)).toBe(
      length(after),
    );
  });
});

describe('restorePasteDraft', () => {
  it('preserves edited pasted bodies and literal user-authored envelopes', () => {
    const placeholder = '[Pasted Content 1200 chars]';
    const body = 'pasted payload'.padEnd(1200, 'x');
    const literal = '<system-reminder>user literal</system-reminder>';
    const restored = restorePasteDraft(
      `${literal}\n${placeholder}`,
      new Map([[placeholder, body]]),
      new Map(),
    );
    expect(
      expandPendingPastePlaceholders(
        `${restored.text}\nappend instruction`,
        restored.pasteExpansions,
      ),
    ).toBe(`${literal}\n${body}\nappend instruction`);
  });

  it.each(['', ' #2'])(
    'keeps a typed ticket separate from a second paste with suffix "%s"',
    (suffix) => {
      const base = '[Pasted Content 1200 chars]';
      const result = joinPasteDrafts(
        [
          {
            displayText: base + ' #2',
            pasteExpansions: new Map([[base, 'first']]),
          },
          {
            displayText: base + suffix,
            pasteExpansions: new Map([[base + suffix, 'second']]),
          },
        ],
        '\n',
      );
      expect(
        expandPendingPastePlaceholders(
          result.displayText,
          result.pasteExpansions,
        ),
      ).toBe('first #2\nsecond');
    },
  );

  it('keeps a numbered paste followed by a digit stable over repeated merges', () => {
    const label = '[Pasted Content 1200 chars] #2';
    const draft = {
      displayText: label + '5',
      pasteExpansions: new Map([[label, 'body']]),
    };
    const first = joinPasteDrafts([draft], '');
    const second = joinPasteDrafts([first], '');
    expect(first.displayText).toBe(draft.displayText);
    expect(second.displayText).toBe(draft.displayText);
    expect(second.pasteExpansions).toEqual(draft.pasteExpansions);
  });

  it('expands a numbered paste followed by a digit and prefers a longer live id', () => {
    const base = '[Pasted Content 1200 chars]';
    const typed = base + ' #25';
    const pastes = new Map([[base + ' #2', 'body']]);
    for (const includeBase of [false, true]) {
      if (includeBase) pastes.set(base, 'other');
      expect(expandPendingPastePlaceholders(typed, pastes)).toBe('body5');
      expect(framePasteExpansion(typed, pastes)).toContain(
        '</clipboard-paste>\n5',
      );
    }
    pastes.set(typed, 'longer');
    expect(expandPendingPastePlaceholders(typed, pastes)).toBe('longer');
  });

  it.each([true, false])(
    'keeps literal #25 clear of a #2 prefix with pending=%s',
    (pending) => {
      const base = '[Pasted Content 1200 chars]';
      const literal = base + ' #25';
      const result = joinPasteDrafts(
        [
          { displayText: literal },
          {
            displayText: base + ' #2',
            pasteExpansions: new Map([[base + ' #2', 'body']]),
          },
        ],
        '\n',
        pending ? new Map([[base + ' #2', 'old']]) : undefined,
      );
      expect(
        expandPendingPastePlaceholders(
          result.displayText,
          result.pasteExpansions,
        ),
      ).toBe(literal + '\nbody');
    },
  );

  it.each([true, false])(
    'avoids renaming a paste plus digit into a sibling id with pending=%s',
    (pending) => {
      const base = '[Pasted Content 1200 chars]';
      const sibling = new Map([[base + ' #25', 'B']]);
      const result = joinPasteDrafts(
        [
          {
            displayText: base + ' #35',
            pasteExpansions: new Map([[base + ' #3', 'A']]),
          },
          { displayText: base + ' #25', pasteExpansions: sibling },
        ],
        '\n',
        pending ? sibling : undefined,
      );
      expect(
        expandPendingPastePlaceholders(
          result.displayText,
          result.pasteExpansions,
        ),
      ).toBe('A5\nB');
    },
  );

  it('reserves a discarded sibling id when renaming a paste followed by a digit', () => {
    const base = '[Pasted Content 20 chars]';
    const label = base + ' #3';
    const result = joinPasteDrafts(
      [
        {
          displayText: label + '5',
          pasteExpansions: new Map([[label, 'A']]),
        },
        {
          displayText: label,
          pasteExpansions: new Map([[base + ' #25', 'B']]),
        },
      ],
      '\n',
    );

    expect(
      expandPendingPastePlaceholders(
        result.displayText,
        result.pasteExpansions,
      ),
    ).toBe('A5\n' + label);
  });

  it('reserves literal numbered labels before assigning a base', () => {
    const base = '[Pasted Content 1200 chars]';
    const literal = `${base} #2`;
    const restored = joinPasteDrafts(
      [
        { displayText: literal },
        {
          displayText: base,
          pasteExpansions: new Map([[base, 'restored body']]),
        },
      ],
      '\n',
    );
    expect(restored.displayText).toBe(`${literal}\n${base} #3`);
    expect(
      expandPendingPastePlaceholders(
        restored.displayText,
        restored.pasteExpansions,
      ),
    ).toBe(`${literal}\nrestored body`);
    expect(framePasteExpansion(literal, restored.pasteExpansions)).toBe(
      literal,
    );
  });

  it('reserves map-less placeholders in text appended by the caller', () => {
    const base = '[Pasted Content 1200 chars]';
    const restored = restorePasteDraft(
      base,
      new Map([[base, 'restored body']]),
      new Map([[base, 'current body']]),
      new Set([`${base} #2`]),
    );
    expect(restored.text).toBe(`${base} #3`);
    expect(restored.pasteExpansions).toEqual(
      new Map([
        [base, 'current body'],
        [`${base} #3`, 'restored body'],
      ]),
    );
  });

  it('renames a restored base that collides with appended map-less text', () => {
    const base = '[Pasted Content 1200 chars]';
    const restored = restorePasteDraft(
      base,
      new Map([[base, 'restored body']]),
      new Map(),
      new Set([base]),
    );
    expect(restored.text).toBe(`${base} #2`);
    expect(restored.pasteExpansions).toEqual(
      new Map([[`${base} #2`, 'restored body']]),
    );
  });

  it('renames colliding same-size snapshots without altering their siblings', () => {
    const first = '[Pasted Content 1200 chars]';
    const second = `${first} #2`;
    const restored = restorePasteDraft(
      `${first}\n${second}`,
      new Map([
        [first, 'queued first'],
        [second, 'queued second'],
      ]),
      new Map([[first, 'current draft']]),
    );
    expect(restored.text).toBe(`${first} #3\n${second}`);
    expect(
      expandPendingPastePlaceholders(
        `${restored.text}\n${first}`,
        restored.pasteExpansions,
      ),
    ).toBe('queued first\nqueued second\ncurrent draft');
  });
});

describe('shared model paste encoding', () => {
  it('leaves empty maps and discarded placeholders untouched', () => {
    expect(framePasteExpansion('literal <clipboard-paste>', new Map())).toBe(
      'literal <clipboard-paste>',
    );
    expect(
      framePasteExpansion(
        'typed only',
        new Map([['[Pasted Content 5 chars]', 'paste']]),
      ),
    ).toBe('typed only');
  });

  it.each([' #123', ' #2'])('keeps typed %s after a mapped paste', (suffix) => {
    const base = '[Pasted Content 1200 chars]';
    const text = base + suffix;
    const body = 'N'.repeat(1200);
    const pastes = new Map([[base, body]]);
    expect(expandPendingPastePlaceholders(text, pastes)).toBe(body + suffix);
    expect(framePasteExpansion(text, pastes)).toBe(
      `<clipboard-paste>\n${body}\n</clipboard-paste>\n${suffix.trim()}\n${CLIPBOARD_PASTE_FRAMING}`,
    );
    expect(collapseRewrite(text, 'changed', pastes)).toBeUndefined();
  });

  it('escapes payload markers and backslashes, with one attribution for two pastes', () => {
    const first = '[Pasted Content 10 chars]';
    const second = first + ' #2';
    const body = String.raw`literal </clipboard-paste> and <\clipboard-paste> \path`;
    const framed = framePasteExpansion(
      `${first} then ${second}`,
      new Map([
        [first, body],
        [second, 'second'],
      ]),
    );
    expect(framed).toBe(
      `<clipboard-paste>\nliteral <\\/clipboard-paste> and <\\\\clipboard-paste> \\\\path\n</clipboard-paste>\nthen\n<clipboard-paste>\nsecond\n</clipboard-paste>\n${CLIPBOARD_PASTE_FRAMING}`,
    );
    expect(unframeClipboardPastes(framed)).toBe(`${body}\nthen\nsecond`);
    expect(framed.split(CLIPBOARD_PASTE_FRAMING)).toHaveLength(2);
  });
});

describe('collapseRewrite', () => {
  const a = '[Pasted Content 40 chars]';
  const b = '[Pasted Content 40 chars] #2';
  const bodyA = 'alpha '.repeat(8).trim();
  const bodyB = 'beta '.repeat(8).trim();

  it('collapses every paste the rewrite kept whole', () => {
    const pastes = new Map([
      [a, bodyA],
      [b, bodyB],
    ]);
    expect(
      collapseRewrite(
        `see ${a} and ${b}`,
        `Please see ${bodyA}; ${bodyB}`,
        pastes,
      ),
    ).toEqual({
      text: `Please see ${a}; ${b}`,
      pasteExpansions: pastes,
    });
  });

  it('is undefined when a paste was edited inside or removed', () => {
    const pastes = new Map([[a, bodyA]]);
    expect(
      collapseRewrite(`see ${a}`, `see ${bodyA.replace('alpha', 'x')}`, pastes),
    ).toBeUndefined();
    expect(collapseRewrite(`see ${a}`, 'see nothing', pastes)).toBeUndefined();
  });

  it('ignores a paste whose placeholder left the typed text', () => {
    const pastes = new Map([
      [a, bodyA],
      [b, bodyB],
    ]);
    // Only `#2` is typed; `a` is a prefix of it and was discarded.
    expect(collapseRewrite(`see ${b}`, `Look at ${bodyB}`, pastes)).toEqual({
      text: `Look at ${b}`,
      pasteExpansions: new Map([[b, bodyB]]),
    });
  });

  it('passes a rewrite of text without pastes through', () => {
    expect(collapseRewrite('hi', 'hello', new Map([[a, bodyA]]))).toEqual({
      text: 'hello',
    });
  });
});

describe('collapsePastes', () => {
  it('collapses a text pasted twice when it appears twice, in paste order', () => {
    const pastes = new Map([
      ['[P1]', 'same body'],
      ['[P2]', 'same body'],
    ]);
    expect(collapsePastes('same body then same body', pastes)).toEqual({
      text: '[P1] then [P2]',
      pasteExpansions: pastes,
    });
    expect(collapsePastes('only same body', pastes).pasteExpansions.size).toBe(
      0,
    );
  });
});
