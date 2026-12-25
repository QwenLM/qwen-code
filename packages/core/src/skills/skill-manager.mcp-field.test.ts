/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { SkillManager } from './skill-manager.js';
import type { Config } from '../config/config.js';

const FILE = '/test/project/.qwen/skills/test-skill/SKILL.md';

const manager = new SkillManager({
  isSafeMode: () => false,
  getBareMode: () => false,
  getProjectRoot: () => '/test/project',
  getActiveExtensions: () => [],
} as unknown as Config);

/** SKILL.md with the default frontmatter plus `mcp` lines. */
const skillMd = (mcp: string) =>
  [
    '---',
    'name: test-skill',
    'description: A test skill',
    ...mcp.split('\n'),
    '---',
    '',
    'Body.',
    '',
  ].join('\n');

const mcpServers = (mcp: string) =>
  manager.parseSkillContent(skillMd(mcp), FILE, 'project').mcpServers;

// skill-manager.test.ts mocks the YAML parser, so the values only the real
// one produces are pinned here, through the same parser skill-load uses.
describe('SkillManager.parseSkillContent: the mcp field through the real YAML parser', () => {
  it('keeps a comma that belongs to one server name', () => {
    expect(mcpServers('mcp: ["jira, cloud"]')).toEqual(['jira, cloud']);
    expect(mcpServers('mcp:\n  - "jira, cloud"')).toEqual(['jira, cloud']);
  });

  it('keeps the comma shorthand of a string', () => {
    expect(mcpServers('mcp: "jira, confluence"')).toEqual([
      'jira',
      'confluence',
    ]);
  });

  it('parses a flow list the simple parser hands over as one string', () => {
    // A tab used for indentation makes the full parser give up on the whole
    // frontmatter, so `mcp` arrives as the raw text of its line.
    const tabIndented = 'x:\n\ty: 1';
    expect(mcpServers('mcp: ["jira", "confluence"]\n' + tabIndented)).toEqual([
      'jira',
      'confluence',
    ]);
    expect(mcpServers("mcp: ['jira', 'confluence']\n" + tabIndented)).toEqual([
      'jira',
      'confluence',
    ]);
    expect(mcpServers('mcp: [jira, confluence]\n' + tabIndented)).toEqual([
      'jira',
      'confluence',
    ]);
  });

  it('strips the quotes of a scalar the simple parser hands over verbatim', () => {
    const tabIndented = 'x:\n\ty: 1';
    expect(mcpServers("mcp: 'jira'\n" + tabIndented)).toEqual(['jira']);
    expect(mcpServers('mcp: "jira"\n' + tabIndented)).toEqual(['jira']);
    // The comma shorthand keeps working under the fallback too: the quotes
    // go before the comma split, not into the names.
    expect(mcpServers('mcp: "jira, confluence"\n' + tabIndented)).toEqual([
      'jira',
      'confluence',
    ]);
  });

  it('reads a name the simple parser was handed with quotes or a comment', () => {
    // #17323 R16-1: the fallback parser splits a value off its line as text,
    // so it has to decode a quoted scalar and drop a comment itself.
    const tabIndented = 'x:\n\ty: 1';
    expect(mcpServers("mcp:\n  - 'jira'\n" + tabIndented)).toEqual(['jira']);
    expect(mcpServers('mcp: jira # note\n' + tabIndented)).toEqual(['jira']);
    expect(mcpServers('mcp: "jira" # note\n' + tabIndented)).toEqual(['jira']);
    expect(
      mcpServers('mcp: \'["jira", "confluence"]\'\n' + tabIndented),
    ).toEqual(['jira', 'confluence']);
    expect(mcpServers('mcp: # note\n' + tabIndented)).toBeUndefined();
    expect(
      mcpServers('mcp: ["jira", "confluence"] # note\n' + tabIndented),
    ).toEqual(['jira', 'confluence']);
  });

  it('keeps a quoted hash in a flow list the simple parser was handed', () => {
    // #17323 R18-1: a `#` inside the quotes of a list is part of a name;
    // only a `#` after the list opens the comment.
    const tabIndented = 'x:\n\ty: 1';
    expect(mcpServers('mcp: ["jira #1"]\n' + tabIndented)).toEqual(['jira #1']);
    expect(mcpServers("mcp: ['a # b', c]\n" + tabIndented)).toEqual([
      'a # b',
      'c',
    ]);
  });
  it('reads a flow list the fallback hands over with an anchor in it', () => {
    // #17323 R18-1: the list arrives as written, anchor and comment
    // included, and the YAML parser reads it whole.
    const tabIndented = 'x:\n\ty: 1';
    expect(
      mcpServers('mcp: [&a "jira #1", confluence] # note\n' + tabIndented),
    ).toEqual(['jira #1', 'confluence']);
    expect(mcpServers('mcp: ["a \\" # b", c] # note\n' + tabIndented)).toEqual([
      'a " # b',
      'c',
    ]);
  });
  it('ignores a value the fallback hands over that names no servers', () => {
    // #17323 R21-7, R21-8, R23-1: a flow mapping, a block scalar header, an
    // anchored, tagged or aliased node, a mapping, a reserved first
    // character, an unclosed quote and an unclosed list all arrive as text —
    // commas included, so a clean-looking element between two broken ones is
    // not a declared server either.
    const tabIndented = 'x:\n\ty: 1';
    expect(
      mcpServers('mcp: {jira: {command: npx}}\n' + tabIndented),
    ).toBeUndefined();
    expect(mcpServers('mcp: {a, jira, b}\n' + tabIndented)).toBeUndefined();
    expect(
      mcpServers('mcp: {a: 1, jira, b: 2}\n' + tabIndented),
    ).toBeUndefined();
    expect(mcpServers('mcp: |\n' + tabIndented)).toBeUndefined();
    expect(mcpServers('mcp: &a [jira]\n' + tabIndented)).toBeUndefined();
    expect(mcpServers('mcp: |-\n' + tabIndented)).toBeUndefined();
    expect(mcpServers('mcp: >+\n' + tabIndented)).toBeUndefined();
    expect(mcpServers('mcp: !!seq [jira]\n' + tabIndented)).toBeUndefined();
    expect(mcpServers('mcp: !!seq &a [jira]\n' + tabIndented)).toBeUndefined();
    expect(
      mcpServers('refs: &ops jira\nmcp: [*ops]\n' + tabIndented),
    ).toBeUndefined();
    expect(
      mcpServers('mcp: &a {command: npx}\n' + tabIndented),
    ).toBeUndefined();
    expect(mcpServers('mcp: *ops\n' + tabIndented)).toBeUndefined();
    expect(mcpServers('mcp: *a, jira\n' + tabIndented)).toBeUndefined();
    expect(mcpServers('mcp: @ops\n' + tabIndented)).toBeUndefined();
    expect(mcpServers('mcp: a: b\n' + tabIndented)).toBeUndefined();
    expect(mcpServers('mcp: "jira\n' + tabIndented)).toBeUndefined();
    expect(
      mcpServers('mcp: "jira, confluence\n' + tabIndented),
    ).toBeUndefined();
    expect(
      mcpServers('mcp: - jira, confluence\n' + tabIndented),
    ).toBeUndefined();
    // The fallback cuts a comment after a plain value, an apostrophe in it
    // being a character of the value (#17323 R18-1); what is left is then
    // read by the rule for the shorthand.
    expect(
      mcpServers("mcp: jira, 'brien # note\n" + tabIndented),
    ).toBeUndefined();
    expect(
      mcpServers("mcp: o'brien, jira # don't\n" + tabIndented),
    ).toBeUndefined();
    expect(mcpServers('mcp: [unclosed\n' + tabIndented)).toBeUndefined();
    expect(mcpServers('mcp: []')).toBeUndefined();
    expect(mcpServers('mcp: [jira, 42]')).toEqual(['jira']);
  });
  it('keeps a name the full parser decoded as it is', () => {
    // #17323 R16-1: a `#` or a quote inside a decoded name is data, so the
    // repair for the fallback must not touch it.
    expect(mcpServers('mcp: ["jira #1"]')).toEqual(['jira #1']);
    expect(mcpServers('mcp: ["#ops"]')).toEqual(['#ops']);
    expect(mcpServers('mcp: ["&ops", "jira #1"]')).toEqual(['&ops', 'jira #1']);
  });
  it('reads the shorthand only when every element that is not empty is a name', () => {
    // #17323 R23-1: a string is split on commas, and an element is a name
    // only with the characters a server is registered with at runtime. One
    // element that is not a name makes the whole string another shape —
    // dropped element by element, `"{ops}, jira"` would still name `jira`,
    // and so would the mapping `{a, jira, b}` above. An empty element is
    // padding and never part of a name (#17323 F4, R14-1).
    expect(mcpServers('mcp: jira, confluence-2')).toEqual([
      'jira',
      'confluence-2',
    ]);
    expect(mcpServers('mcp: "jira, "')).toEqual(['jira']);
    expect(mcpServers('mcp: " ,, "')).toBeUndefined();
    expect(mcpServers('mcp: "{ops}, jira"')).toBeUndefined();
    expect(mcpServers('mcp: "&ops, jira"')).toBeUndefined();
    expect(mcpServers('mcp: "jira #1"')).toBeUndefined();
    expect(mcpServers('mcp: "my server"')).toBeUndefined();
    expect(mcpServers('mcp: "!ops"')).toBeUndefined();
    expect(mcpServers('mcp: ">ops"')).toBeUndefined();
  });
  it('reads a list across lines only in the block form the fallback knows', () => {
    // #17323 R23-1: the fallback parser reads a value one line at a time and
    // knows one list that spans lines, a block list indented by two spaces.
    // A flow list across lines and a block list indented otherwise are not
    // read from frontmatter the YAML parser rejected; the same lists read
    // correctly — and in full — from frontmatter the YAML parser accepts.
    const tabIndented = 'x:\n\ty: 1';
    expect(
      mcpServers('mcp: [\n  jira,\n  confluence\n]\n' + tabIndented),
    ).toBeUndefined();
    expect(mcpServers('mcp:\n    - jira\n' + tabIndented)).toBeUndefined();
    expect(mcpServers('mcp:\n\t- jira\n' + tabIndented)).toBeUndefined();
    expect(
      mcpServers('mcp:\n  - jira\n  - confluence\n' + tabIndented),
    ).toEqual(['jira', 'confluence']);
    expect(mcpServers('mcp: [\n  jira,\n  confluence\n]')).toEqual([
      'jira',
      'confluence',
    ]);
  });
});
