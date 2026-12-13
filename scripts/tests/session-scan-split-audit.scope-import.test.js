/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { audit } from '../session-scan-split-audit.mjs';

const findings = (baseline, changed, filename = 's.rs') =>
  audit({
    monolithLines: baseline.split('\n'),
    moduleMap: new Map([[filename, changed.split('\n')]]),
    stats: {},
  });

describe('session-scan split audit scopes and imports', () => {
  it('keeps same-named trait method bodies bound to their trait even without attributes', () => {
    const baseline =
      'trait A {\n    fn get(&self) -> u32 { 1 }\n}\ntrait B {\n    fn get(&self) -> u32 { 2 }\n}';
    const changed =
      'trait A {\n    fn get(&self) -> u32 { 2 }\n}\ntrait B {\n    fn get(&self) -> u32 { 1 }\n}';
    expect(findings(baseline, baseline, 'json.rs')).toEqual([]);
    const actual = findings(baseline, changed, 'json.rs');
    expect(actual).toHaveLength(2);
    for (const finding of actual)
      expect(finding).toContain('fn-body: get @ json.rs:');
  });

  it('preserves the whole owner chain in nested namespaces', () => {
    for (const [outer, member] of [
      ['pub mod a', 'pub fn get() -> u8'],
      ['pub trait A', 'fn get(&self) -> u8'],
      ['pub struct A;\n    impl A', 'fn get(&self) -> u8'],
    ]) {
      const nested = (owner, value) =>
        [
          `pub mod ${owner} {`,
          '    pub mod a {',
          `        ${outer} {`,
          `            ${member} { ${value} }`,
          '        }',
          '    }',
          '}',
        ].join('\n');
      const baseline = [nested('x', '1'), nested('y', '2')].join('\n');
      const changed = [nested('x', '2'), nested('y', '1')].join('\n');
      expect(findings(baseline, baseline, 'main.rs')).toEqual([]);
      const actual = findings(baseline, changed, 'main.rs');
      expect(actual).toHaveLength(2);
      for (const finding of actual)
        expect(finding).toContain('fn-body: get @ main.rs:');
    }
  });

  it('binds same-named trait method documentation to its trait', () => {
    const baseline =
      'trait A {\n    /// A contract.\n    fn get(&self) -> u32 { 1 }\n}\ntrait B {\n    /// B contract.\n    fn get(&self) -> u32 { 1 }\n}';
    const changed = baseline
      .replaceAll('/// A contract.', '/// TEMP contract.')
      .replaceAll('/// B contract.', '/// A contract.')
      .replaceAll('/// TEMP contract.', '/// B contract.');
    expect(findings(baseline, baseline)).toEqual([]);
    const actual = findings(baseline, changed);
    expect(actual).toHaveLength(2);
    for (const finding of actual) {
      expect(finding).toContain('fn-body: get');
      expect(finding).toContain('different attribute stack');
    }
  });

  it('binds same-named inline-module documentation to its module', () => {
    const baseline =
      'mod a {\n    /// A contract.\n    pub fn get() -> u32 { 1 }\n}\nmod b {\n    /// B contract.\n    pub fn get() -> u32 { 1 }\n}';
    const changed = baseline
      .replaceAll('/// A contract.', '/// TEMP contract.')
      .replaceAll('/// B contract.', '/// A contract.')
      .replaceAll('/// TEMP contract.', '/// B contract.');
    expect(findings(baseline, baseline)).toEqual([]);
    const actual = findings(baseline, changed);
    expect(actual).toHaveLength(2);
    for (const finding of actual) expect(finding).toContain('fn-body: get');
  });

  it('keeps alias bindings and visibility while accepting identity aliases', () => {
    for (const [visibility, filename] of [
      ['pub ', 'main.rs'],
      ['', 's.rs'],
    ]) {
      const baseline = `${visibility}use std::fs as fs;`;
      expect(
        findings(baseline, `${visibility}use std::fs as renamed;`, filename),
      ).toEqual([`attribute-stack: item use ${visibility}std::fs absent`]);
      expect(findings(`${visibility}use std::fs;`, baseline, filename)).toEqual(
        [],
      );
      expect(findings(baseline, `${visibility}use std::fs;`, filename)).toEqual(
        [],
      );
      const named = `${visibility}use std::fmt::Debug;`;
      const anonymous = `${visibility}use std::fmt::Debug as _;`;
      expect(findings(named, anonymous, filename)).toEqual([
        `attribute-stack: item use ${visibility}std::fmt::Debug absent`,
      ]);
      expect(findings(anonymous, named, filename)).toEqual([
        `attribute-stack: item use ${visibility}std::fmt::Debug as _ absent`,
      ]);
      expect(
        findings(
          `${visibility}use std::fs as r#fs;`,
          `${visibility}use std::fs;`,
          filename,
        ),
      ).toEqual([]);
      expect(
        findings(
          `${visibility}use std::fs;`,
          `${visibility}use std::fs as r#fs;`,
          filename,
        ),
      ).toEqual([]);
      expect(
        findings(
          `${visibility}use std::fs as r#renamed;`,
          `${visibility}use std::fs;`,
          filename,
        ),
      ).toEqual([
        `attribute-stack: item use ${visibility}std::fs as r#renamed absent`,
      ]);
    }
  });

  it('drops multiline public imports from the order comparison', () => {
    const baseline = 'pub use std::{fs, io};\nfn a() {}';
    const changed = 'pub use std::{\n    fs, io,\n};\nfn a() {}';
    expect(findings(baseline, baseline)).toEqual([]);
    expect(findings(baseline, changed)).toEqual([]);
    for (const visibility of ['pub ', 'pub(crate) ']) {
      const module = 'mod a { pub struct A; pub struct B; }\n';
      expect(
        findings(
          `${module}${visibility}use crate::a::{A, B};`,
          `${module}${visibility}use crate::a::{
    A,
    B,
};`,
        ),
      ).toEqual([]);
    }
  });

  it('distinguishes an outer doc comment from an ordinary four-slash comment', () => {
    const baseline = '//// section note\nfn a() {}\nfn b() {}';
    const changed = 'fn a() {}\n//// section note\nfn b() {}';
    expect(findings(baseline, baseline)).toEqual([]);
    expect(findings(baseline, changed)).toEqual([]);
  });

  it('normalizes global std paths without losing the complete root or deletion', () => {
    expect(findings('use std::fs;', 'use ::std::fs;')).toEqual([]);
    expect(findings('use std::fs;', 'use ::std::{fs};')).toEqual([]);
    const baseline = 'use std::fs;\nconst X: usize = 1;';
    expect(findings(baseline, 'const X: usize = 1;')).toEqual([
      'attribute-stack: item use std::fs absent',
      'import-name: std::fs not imported',
    ]);
  });
});
