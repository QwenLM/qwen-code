/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { parse, tokTypes, type Pattern } from 'acorn';
import type { QuickJSContext } from 'quickjs-emscripten-core';

function* patternNames(pattern: Pattern): Generator<string> {
  switch (pattern.type) {
    case 'Identifier':
      yield pattern.name;
      break;
    case 'ArrayPattern':
      for (const element of pattern.elements) {
        if (element) yield* patternNames(element);
      }
      break;
    case 'ObjectPattern':
      for (const prop of pattern.properties) {
        yield* patternNames(
          prop.type === 'Property' ? prop.value : prop.argument,
        );
      }
      break;
    case 'RestElement':
      yield* patternNames(pattern.argument);
      break;
    case 'AssignmentPattern':
      yield* patternNames(pattern.left);
      break;
    default:
      break;
  }
}

function* lexicalNames(source: string): Generator<string> {
  let program;
  try {
    program = parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowAwaitOutsideFunction: true,
    });
  } catch {
    return;
  }
  for (const statement of program.body) {
    if (statement.type === 'ClassDeclaration' && statement.id) {
      yield statement.id.name;
    } else if (
      statement.type === 'VariableDeclaration' &&
      statement.kind !== 'var'
    ) {
      for (const decl of statement.declarations) yield* patternNames(decl.id);
    }
  }
}

const reserved = new Set([
  ...Object.values(tokTypes).map((token) => token.keyword),
  'await',
  'enum',
]);

function cappedList(names: Set<string>): string {
  const sorted = [...names].sort();
  const listed: string[] = [];
  let bytes = 0;
  for (const name of sorted) {
    if (listed.length === 200) break;
    const extra = Buffer.byteLength(name) + (listed.length ? 2 : 0);
    const remaining = sorted.length - listed.length - 1;
    if (bytes + extra + (remaining ? `, +${remaining} more`.length : 0) > 4096)
      continue;
    listed.push(name);
    bytes += extra;
  }
  const omitted = sorted.length - listed.length;
  if (omitted) listed.push(`+${omitted} more`);
  return listed.join(', ');
}

export function createBindingInventory(vm: QuickJSContext) {
  // Marshal only the native array of own keys. A null prototype keeps guest
  // toJSON hooks out of this operation, and JSON preserves embedded NULs.
  const listKeys = vm.unwrapResult(
    vm.evalCode(`(() => {
    const root = globalThis, keys = Object.getOwnPropertyNames;
    const setProto = Object.setPrototypeOf, stringify = JSON.stringify;
    return () => stringify(setProto(keys(root), null));
  })()`),
  );
  const ownNames = (): string[] => {
    const json = vm.unwrapResult(vm.callFunction(listKeys, vm.undefined));
    try {
      return JSON.parse(vm.getString(json)) as string[];
    } finally {
      json.dispose();
    }
  };
  const builtins = new Set(ownNames());
  const lexical = new Set<string>();
  // A missing QuickJS lexical can fall through to an accessor on the global
  // object or its prototype. Only probe names with no such fallback.
  const canProbe = vm.unwrapResult(
    vm.evalCode(`(() => {
    const root = globalThis, proto = Object.prototype, getProto = Object.getPrototypeOf;
    return name => getProto(root) === proto && getProto(proto) === null && !(name in root);
  })()`),
  );
  return (source: string, reachedEnd: boolean): string => {
    const globals = ownNames().filter(
      (name) =>
        !builtins.has(name) &&
        !reserved.has(name) &&
        /^[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*$/u.test(name),
    );
    // QuickJS keeps initialized lexical bindings for the life of the guest.
    // Inspect the names in this cell only, including cells that threw or exited.
    for (const name of lexicalNames(source)) {
      if (reachedEnd) {
        lexical.add(name);
        continue;
      }
      if (lexical.has(name)) continue;
      const key = vm.newString(name);
      const safe = vm.callFunction(canProbe, vm.undefined, key);
      key.dispose();
      if (safe.error) {
        safe.error.dispose();
        continue;
      }
      const probe = vm.eq(safe.value, vm.true);
      safe.value.dispose();
      if (!probe) continue;
      const result = vm.evalCode(`void ${name}`, 'binding.js', {
        type: 'global',
      });
      if (result.error) result.error.dispose();
      else {
        result.value.dispose();
        lexical.add(name);
      }
    }
    return cappedList(new Set([...globals, ...lexical]));
  };
}
