#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The move of block M in QwenLM/qwen-code#19476
 * (docs/design/2026-12-08-serve-package.md): `packages/cli/src/serve` becomes
 * `packages/serve/src`, and the CLI modules that only the daemon still needs
 * move to `packages/serve/src/support`.
 *
 * Run it from the repository root on a clean tree. It is idempotent: on a
 * branch that merged the move, it moves only what the branch added at the old
 * paths and repoints what the branch added that names them.
 *
 * What it does:
 *   - `git mv` every tracked file under `packages/cli/src/serve` to the same
 *     relative path under `packages/serve/src`, and every module listed in
 *     MOVES_WITH_M, with the CLI modules only they import, to
 *     `packages/serve/src/support`. A support module that files outside serve
 *     still import keeps a re-export at its old path.
 *   - Repoint module specifiers (imports, re-exports, dynamic imports,
 *     `import()` types, `require`, the `vi.mock` family) in every tracked
 *     source file. Outside serve, the CLI and the integration tests name a
 *     moved file by its package path (`@qwen-code/serve/<path>.js`), except
 *     that an import of a support module that keeps its re-export keeps its
 *     path; other trees use a relative path. Inside serve, a moved file names
 *     another file of the package by a relative path.
 *   - In moved files, rewrite path literals built from the file's own location
 *     (`new URL('../x', import.meta.url)`, `resolve(import.meta.dirname,
 *     '../..')`, and the same with `__dirname` or a variable that holds the
 *     file's directory), since the package sits one directory higher.
 *   - Replace `cli/src/serve` with `serve/src` in every other tracked text file
 *     but documentation (Markdown and `docs/`).
 *   - Declare in the serve package's manifest the third-party packages the
 *     moved files import, at the version the CLI declares.
 *
 * What it leaves to the person running it is printed at the end: path
 * literals it could not attribute to a location, CLI-relative paths
 * (`src/serve/...` in the CLI's own configuration), and imports from serve
 * into the CLI that remain.
 *
 * Usage: node scripts/codemod/move-serve.mjs [--dry-run] [--report <file>]
 *        [--rehearsal]
 *   --dry-run    print what would change, write nothing
 *   --report     write the full report as JSON
 *   --rehearsal  proceed although the boundary allowlist holds modules other
 *                than those in MOVES_WITH_M (they are reported and left in
 *                place)
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { posix } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('typescript');

const OLD = 'packages/cli/src/serve';
const NEW = 'packages/serve/src';
const CLI_SRC = 'packages/cli/src';
const SUPPORT = 'packages/serve/src/support';
const SERVE_PACKAGE = '@qwen-code/serve';
const ALLOWLIST = 'scripts/serve-boundary-allowlist.json';

// The CLI modules on the boundary allowlist that cannot move before serve
// does, because they import serve's own files. They move with it, together
// with the CLI modules that only they import.
const MOVES_WITH_M = [
  'commands/channel/daemon-worker.ts',
  'test-utils/hosted-approval-hold.ts',
  'test-utils/worktree-session-retention-fixtures.ts',
];

// Every module the move puts in support/. On a branch that merged the move
// the old paths hold re-exports, or nothing, so the closure below no longer
// finds them; new files on that branch may still name them.
const SUPPORT_MODULES = [
  'commands/channel/daemon-worker.ts',
  'commands/channel/disconnect-channels.ts',
  'commands/channel/loop-runtime.ts',
  'commands/channel/memory-intent-classifier.ts',
  'commands/channel/proxy.ts',
  'test-utils/hosted-approval-hold.ts',
  'test-utils/worktree-session-retention-fixtures.ts',
];

// Trees whose files may name a moved file by the serve package's name.
const PACKAGE_SPECIFIER_TREES = ['packages/cli/', 'integration-tests/'];

const CODE_EXT = /\.(?:[cm]?[jt]s|tsx|jsx)$/;
// Files that describe the move itself and keep naming the old directory.
const KEEP = new Set([
  'scripts/check-serve-boundary.mjs',
  'scripts/tests/check-serve-boundary.test.js',
  'scripts/tests/move-serve.test.js',
]);
// The documentation tree moves in its own pull request; Markdown elsewhere
// (skills, package notes) is read by tools and tests, and moves now.
const TEXT_SKIP = [
  /^docs\//,
  /^pnpm-lock\.yaml$/,
  /^scripts\/codemod\//,
  /\.(?:png|jpe?g|gif|webp|ico|svg|woff2?|ttf|otf|wasm|node|zip|gz|tgz|br|mp3|mp4|wav|pdf|jar)$/i,
];
const CODE_SKIP = [
  /(^|\/)node_modules\//,
  /(^|\/)dist\//,
  /^scripts\/codemod\//,
];

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const rehearsal = args.includes('--rehearsal');
const reportIndex = args.indexOf('--report');
const reportPath = reportIndex >= 0 ? args[reportIndex + 1] : undefined;

const report = {
  moved: 0,
  supportMoves: [],
  stubs: [],
  specifiers: {},
  pathLiterals: [],
  pathLiteralsToReview: [],
  textReplacements: {},
  cliRelativePaths: [],
  remainingCliImports: [],
  unresolvedSpecifiers: [],
  dependencies: { added: {}, missing: [] },
  allowlistLeft: [],
};

const git = (...a) =>
  execFileSync('git', a, { encoding: 'utf8', maxBuffer: 1 << 28 });
const lsFiles = (...paths) =>
  git('ls-files', '-z', '--', ...paths)
    .split('\0')
    .filter(Boolean);

const read = (file) => readFileSync(file, 'utf8');
const isUnder = (file, dir) => file === dir || file.startsWith(dir + '/');
const toRel = (fromDir, to) => {
  const rel = posix.relative(fromDir, to);
  return rel.startsWith('.') ? rel : './' + rel;
};

// --- What moves ------------------------------------------------------------

const allTracked = lsFiles('.');
const tracked = new Set(allTracked);

/** Map a specifier target (`x.js`, `x.ts`, `x`, `x/index.js`) to a file. */
function resolveFile(target) {
  if (tracked.has(target)) return target;
  const stem = target.replace(/\.(?:[cm]?js|jsx)$/, '');
  for (const ext of ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs']) {
    if (tracked.has(stem + ext)) return stem + ext;
  }
  for (const ext of ['/index.ts', '/index.tsx', '/index.js']) {
    if (tracked.has(target + ext)) return target + ext;
  }
  return undefined;
}

/** The `.ts` file a `.js` specifier target names, whether it exists or not. */
const sourceName = (target) => target.replace(/\.(?:[cm]?js|jsx)$/, '') + '.ts';

const STUB_RE =
  /^export \* from '(@qwen-code\/(?:serve|settings)\/[^']+)';\s*$/m;
/** The specifier a re-export stub left by an earlier move points at. */
function stubTarget(file) {
  if (!file || !CODE_EXT.test(file) || !existsSync(file)) return undefined;
  const code = read(file)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .trim();
  const match = code.match(STUB_RE);
  return match && code === match[0].trim() ? match[1] : undefined;
}

function scan(file, source) {
  const kind = file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
}

const VI_METHODS = new Set([
  'mock',
  'doMock',
  'unmock',
  'doUnmock',
  'importActual',
  'importMock',
]);

/** Every statically named module specifier, with the literal's position. */
function findSpecifiers(sf) {
  const found = [];
  const mockedImports = new Set();
  const add = (kind, lit) => {
    if (
      lit &&
      (ts.isStringLiteral(lit) || ts.isNoSubstitutionTemplateLiteral(lit))
    ) {
      found.push({
        kind,
        text: lit.text,
        start: lit.getStart(sf) + 1,
        end: lit.getEnd() - 1,
      });
    }
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) add('import', node.moduleSpecifier);
    else if (ts.isExportDeclaration(node) && node.moduleSpecifier)
      add('export', node.moduleSpecifier);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
      add('import-type', node.argument.literal);
    else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    )
      add('import-equals', node.moduleReference.expression);
    else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const first = node.arguments[0];
      if (callee.kind === ts.SyntaxKind.ImportKeyword) {
        if (!mockedImports.has(node)) add('dynamic-import', first);
      } else if (ts.isIdentifier(callee) && callee.text === 'require')
        add('require', first);
      else if (ts.isPropertyAccessExpression(callee)) {
        const obj = callee.expression;
        const name = callee.name.text;
        if (ts.isIdentifier(obj) && obj.text === 'vi' && VI_METHODS.has(name)) {
          // `vi.mock(import('./x.js'), ...)` names the module to mock too.
          const imported =
            first &&
            ts.isCallExpression(first) &&
            first.expression.kind === ts.SyntaxKind.ImportKeyword;
          if (imported) mockedImports.add(first);
          add(`vi.${name}`, imported ? first.arguments[0] : first);
        } else if (
          ts.isIdentifier(obj) &&
          obj.text === 'require' &&
          name === 'resolve'
        )
          add('require.resolve', first);
        else if (ts.isMetaProperty(obj) && name === 'resolve')
          add('import.meta.resolve', first);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

// Support moves: MOVES_WITH_M and the CLI modules only they import.
function supportClosure() {
  // On a branch that merged the move, these paths hold re-exports already.
  const queue = MOVES_WITH_M.map((p) => `${CLI_SRC}/${p}`).filter(
    (f) => tracked.has(f) && !stubTarget(f),
  );
  const seen = new Set();
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of findSpecifiers(scan(file, read(file)))) {
      if (!spec.text.startsWith('.') || spec.kind.startsWith('vi.')) continue;
      const target = resolveFile(
        posix.join(posix.dirname(file), spec.text.split('?')[0]),
      );
      if (
        target &&
        isUnder(target, CLI_SRC) &&
        !isUnder(target, OLD) &&
        !stubTarget(target) &&
        !/\.test\.[cm]?tsx?$/.test(target)
      ) {
        queue.push(target);
      }
    }
  }
  return [...seen];
}

const serveFiles = lsFiles(OLD);
const supportFiles = supportClosure();
const moveMap = new Map();
for (const f of serveFiles) moveMap.set(f, NEW + f.slice(OLD.length));
for (const f of supportFiles) moveMap.set(f, SUPPORT + f.slice(CLI_SRC.length));
const movedSupport = new Map(
  SUPPORT_MODULES.filter((p) => tracked.has(`${SUPPORT}/${p}`)).map((p) => [
    `${CLI_SRC}/${p}`,
    `${SUPPORT}/${p}`,
  ]),
);
report.moved = moveMap.size;
report.supportMoves = supportFiles;

// On disk, not in the index: an untracked file, or one whose name differs only
// in case on a file system that ignores it, would be overwritten.
for (const f of moveMap.values()) {
  if (existsSync(f)) {
    console.error(`move-serve: ${f} exists already; resolve it by hand first.`);
    process.exit(1);
  }
}

if (existsSync(ALLOWLIST)) {
  const { modules = [] } = JSON.parse(read(ALLOWLIST));
  const expected = new Set(MOVES_WITH_M.map((p) => `${CLI_SRC}/${p}`));
  report.allowlistLeft = modules.filter((m) => !expected.has(m));
  if (report.allowlistLeft.length && !rehearsal) {
    console.error(
      'move-serve: the boundary allowlist still holds modules that do not ' +
        'move with serve:\n  ' +
        report.allowlistLeft.join('\n  ') +
        '\nFinish them first, or pass --rehearsal to try the move anyway.',
    );
    process.exit(1);
  }
}

const moved = (file) => moveMap.get(file) ?? file;
const inServe = (file) => isUnder(file, NEW);

// --- Specifiers ------------------------------------------------------------

const codeFiles = allTracked.filter(
  (f) => CODE_EXT.test(f) && !CODE_SKIP.some((re) => re.test(f)),
);

/** Files outside serve that still import a support module after the move. */
const supportImporters = new Map(supportFiles.map((f) => [f, new Set()]));

function count(kind) {
  report.specifiers[kind] = (report.specifiers[kind] ?? 0) + 1;
}

/** Where a file of the serve package was before Git moved it in a merge. */
const beforeMove = (file) =>
  isUnder(file, SUPPORT)
    ? CLI_SRC + file.slice(SUPPORT.length)
    : OLD + file.slice(NEW.length);

function newSpecifier(file, spec, kind) {
  const [text, query = ''] = spec.text.split(/(?=\?)/);
  const from = moved(file);
  const fromDir = posix.dirname(from);
  const suffix = query;

  // A bare `@qwen-code/serve/...` inside the package becomes relative.
  if (text.startsWith(SERVE_PACKAGE + '/') && inServe(from)) {
    count(`${kind} (package path inside serve)`);
    return (
      toRel(fromDir, `${NEW}/${text.slice(SERVE_PACKAGE.length + 1)}`) + suffix
    );
  }
  if (!text.startsWith('.')) return undefined;

  let target = posix.join(posix.dirname(file), text);
  let targetFile = resolveFile(target);
  if (!targetFile && isUnder(file, NEW) && !existsSync(target)) {
    // Git moved the file in a merge, but an import the branch had added to it
    // still counts from the old directory.
    const oldTarget = posix.join(posix.dirname(beforeMove(file)), text);
    if (resolveFile(oldTarget) || movedSupport.has(sourceName(oldTarget))) {
      target = oldTarget;
      targetFile = resolveFile(oldTarget);
    }
  }

  // Where the target ends up, keeping the specifier's own extension.
  let newTarget = target;
  if (isUnder(target, OLD)) newTarget = NEW + target.slice(OLD.length);
  else {
    const oldFile = targetFile ?? sourceName(target);
    const dest = moveMap.get(oldFile) ?? movedSupport.get(oldFile);
    if (dest)
      newTarget = posix.join(posix.dirname(dest), posix.basename(target));
  }

  if (inServe(from)) {
    if (!inServe(newTarget)) {
      const stub = stubTarget(targetFile);
      if (stub?.startsWith(SERVE_PACKAGE + '/')) {
        count(`${kind} (re-export resolved)`);
        return (
          toRel(fromDir, `${NEW}/${stub.slice(SERVE_PACKAGE.length + 1)}`) +
          suffix
        );
      }
      if (stub) {
        count(`${kind} (re-export resolved)`);
        return stub + suffix;
      }
      if (isUnder(newTarget, 'packages/cli')) {
        report.remainingCliImports.push(`${from}: ${spec.text}`);
      } else if (!targetFile && !existsSync(target)) {
        report.unresolvedSpecifiers.push(`${file}: ${spec.text}`);
      }
    }
    const rel = toRel(fromDir, newTarget) + suffix;
    if (rel !== spec.text) count(`${kind} (relative, from serve)`);
    return rel === spec.text ? undefined : rel;
  }

  // Outside serve.
  if (newTarget === target) return undefined;
  const isMock = kind.startsWith('vi.');
  if (targetFile && !isMock && !isUnder(target, OLD)) {
    // The module keeps a re-export at its old path for importers like this.
    supportImporters.get(targetFile)?.add(file);
    return undefined;
  }
  if (PACKAGE_SPECIFIER_TREES.some((t) => from.startsWith(t))) {
    count(`${kind} (package path)`);
    return `${SERVE_PACKAGE}/${posix.relative(NEW, newTarget)}${suffix}`;
  }
  count(`${kind} (relative)`);
  return toRel(fromDir, newTarget) + suffix;
}

// --- Path literals built from a moved file's location -----------------------

const PATH_CALLEES = new Set(['resolve', 'join']);

function anchorNames(sf) {
  const names = new Set(['__dirname']);
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      const text = node.initializer.getText(sf);
      if (
        /import\.meta\.(?:url|dirname|filename)|__dirname|__filename/.test(
          text,
        ) &&
        !/['"`]\.\.?\//.test(text)
      ) {
        names.add(node.name.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

// The first argument names the file's own location: a variable that holds
// it, or an expression built from `import.meta` or `__dirname` alone.
function isAnchor(node, names, sf) {
  const text = node.getText(sf);
  return (
    (ts.isIdentifier(node) && names.has(node.text)) ||
    (/import\.meta\.(?:dirname|url|filename)|__dirname/.test(text) &&
      !/['"`]/.test(text))
  );
}

let dirSet;
/** Whether `path` is a tracked file or directory. */
const exists = (path) => {
  if (!dirSet) {
    dirSet = new Set(['.']);
    for (const f of allTracked) {
      for (let d = posix.dirname(f); !dirSet.has(d); d = posix.dirname(d)) {
        dirSet.add(d);
      }
    }
  }
  return tracked.has(path) || dirSet.has(path.replace(/\/$/, ''));
};

const plainString = (n) =>
  n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n));

function pathLiteralEdits(file, sf) {
  const moves = moveMap.has(file);
  const edits = [];
  const handled = new Set();
  const names = anchorNames(sf);
  const oldDir = posix.dirname(moves ? file : beforeMove(file));
  const newDir = posix.dirname(moved(file));

  // The path from the new location to what `original` names from the old
  // one, or undefined when it is unchanged.
  const relocate = (original, keepSlash) => {
    const joined = posix.join(oldDir, original);
    const oldFile = resolveFile(joined) ?? '';
    const dest = isUnder(joined, OLD)
      ? NEW + joined.slice(OLD.length)
      : (moveMap.get(oldFile) ?? movedSupport.get(oldFile) ?? joined);
    // In a file Git moved in a merge, only a path the branch had added still
    // counts from the old directory: nothing is there from the new one.
    const found = (path) => exists(path) || resolveFile(path);
    if (
      !moves &&
      (found(posix.join(newDir, original)) || !(found(joined) || found(dest)))
    )
      return undefined;
    if (posix.join(newDir, original) === dest) return undefined;
    let rel = posix.relative(newDir, dest) || '.';
    if (!rel.startsWith('.')) rel = './' + rel;
    if (keepSlash && original.endsWith('/') && !rel.endsWith('/')) rel += '/';
    return rel;
  };

  const rewrite = (lits, keepSlash) => {
    const original = lits.map((l) => l.text).join('/');
    const rel = relocate(original, keepSlash);
    if (rel === undefined) return;
    lits.forEach((l) => handled.add(l));
    const first = lits[0];
    const quote = first.getText(sf)[0];
    const start = first.getStart(sf);
    edits.push({
      start,
      end: lits[lits.length - 1].getEnd(),
      text: quote + rel + quote,
    });
    const line = sf.getLineAndCharacterOfPosition(start).line + 1;
    report.pathLiterals.push(`${moved(file)}:${line}: ${original} -> ${rel}`);
  };

  const visit = (node) => {
    if (ts.isNewExpression(node) && node.expression.getText(sf) === 'URL') {
      const [first, base] = node.arguments ?? [];
      if (
        plainString(first) &&
        base &&
        /import\.meta\.url$/.test(base.getText(sf)) &&
        first.text.startsWith('.')
      ) {
        rewrite([first], true);
      } else if (
        first &&
        ts.isTemplateExpression(first) &&
        base &&
        /import\.meta\.url$/.test(base.getText(sf)) &&
        /^\.\.?\/.*\//.test(first.head.text)
      ) {
        // `new URL(`../../dir/${name}`, import.meta.url)`: the directory
        // part before the first substitution.
        const prefix = first.head.text.slice(
          0,
          first.head.text.lastIndexOf('/') + 1,
        );
        const rel = relocate(prefix, true);
        if (rel !== undefined) {
          const start = first.head.getStart(sf) + 1;
          edits.push({ start, end: start + prefix.length, text: rel });
          const line = sf.getLineAndCharacterOfPosition(start).line + 1;
          report.pathLiterals.push(
            `${moved(file)}:${line}: ${prefix} -> ${rel}`,
          );
        }
      }
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : '';
      const argsList = node.arguments;
      if (
        PATH_CALLEES.has(name) &&
        argsList.length > 1 &&
        isAnchor(argsList[0], names, sf)
      ) {
        const lits = [];
        for (const a of argsList.slice(1)) {
          if (plainString(a)) lits.push(a);
          else break;
        }
        if (lits.length && lits[0].text.startsWith('.')) rewrite(lits, false);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  // Paths relative to the package root, which is the working directory of a
  // package's tests: `src/serve/x.ts` read from packages/cli becomes `src/x.ts`
  // read from packages/serve, and `src/cli.ts` becomes `../cli/src/cli.ts`.
  // Only literals naming a tracked CLI file, or a directory under the old
  // serve directory, are touched; workspace paths in test data are not.
  const packageRelative = (node) => {
    if (plainString(node) && !handled.has(node)) {
      const m = /^(\.\/)?(src\/[\w@./-]*?)(\/?)$/.exec(node.text);
      const target = m && posix.join('packages/cli', m[2]);
      const fromOld = target && isUnder(target, OLD);
      const dest = fromOld
        ? NEW + target.slice(OLD.length)
        : (moveMap.get(target) ?? target);
      // On a branch that merged the move, the target is in the new directory,
      // and so may be the file that names it.
      if (
        fromOld
          ? exists(target) || exists(dest)
          : moves && target && tracked.has(target)
      ) {
        let rel = posix.relative('packages/serve', dest);
        if (m[1] && !rel.startsWith('.')) rel = './' + rel;
        rel += m[3];
        if (rel !== node.text) {
          handled.add(node);
          const start = node.getStart(sf);
          const quote = node.getText(sf)[0];
          edits.push({ start, end: node.getEnd(), text: quote + rel + quote });
          const line = sf.getLineAndCharacterOfPosition(start).line + 1;
          report.pathLiterals.push(
            `${moved(file)}:${line}: ${node.text} -> ${rel}`,
          );
        }
      }
    }
    ts.forEachChild(node, packageRelative);
  };
  packageRelative(sf);

  // Literals that look like paths out of the directory but were not built
  // from a known anchor: left for review.
  const review = (node) => {
    if (
      plainString(node) &&
      !handled.has(node) &&
      /^(?:\.\.\/){3,}/.test(node.text)
    ) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      report.pathLiteralsToReview.push(`${moved(file)}:${line}: ${node.text}`);
    }
    ts.forEachChild(node, review);
  };
  if (moves) review(sf);
  return edits;
}

// --- Apply -----------------------------------------------------------------

function applyEdits(source, edits) {
  let out = source;
  let last = Infinity;
  for (const e of [...edits].sort((a, b) => b.start - a.start)) {
    if (e.end > last) continue;
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
    last = e.start;
  }
  return out;
}

const TEXT_RULES = [
  [/(?<![\w-])cli\/src\/serve(?![\w-])/g, 'serve/src'],
  // Windows separators in test fixtures, escaped once or not at all.
  [/(?<![\w-])cli(\\{1,2})src\1serve(?![\w-])/g, 'serve$1src'],
  // The CLI build put serve under dist/src/serve; the package builds to dist.
  [/(?<![\w-])cli\/dist\/src\/serve(?![\w-])/g, 'serve/dist'],
  [/(?<![\w-])cli\\\/src\\\/serve(?![\w-])/g, 'serve\\/src'],
];
const CLI_RELATIVE = /(?<![\w/-])\.?\/?src\/serve(?![\w-])/;

const outputs = new Map(); // final path -> content

// Only files that can name a moved file are parsed.
const supportNames = [...supportFiles, ...movedSupport.keys()].map((f) =>
  posix.basename(f).replace(/\.[^.]+$/, ''),
);
const mayReference = (file, source) =>
  moveMap.has(file) ||
  isUnder(file, NEW) ||
  source.includes('serve') ||
  supportNames.some((n) => source.includes(n));

const parsed = new Set(); // code files handled here
const movedSpecs = new Map(); // moved file -> bare specifiers, for the manifest
const codeSources = new Map(); // CLI code files, for the CLI-relative scan

for (const file of codeFiles) {
  parsed.add(file);
  if (KEEP.has(file)) continue;
  const source = read(file);
  if (isUnder(file, 'packages/cli') && !moveMap.has(file))
    codeSources.set(file, source);
  if (!mayReference(file, source)) continue;
  const sf = scan(file, source);
  const specs = findSpecifiers(sf);
  if (moveMap.has(file)) {
    movedSpecs.set(
      file,
      specs
        .filter((s) => !s.kind.startsWith('vi.') && !s.text.startsWith('.'))
        .map((s) => s.text),
    );
  }
  const edits = [];
  for (const spec of specs) {
    const next = newSpecifier(file, spec, spec.kind);
    if (next !== undefined && next !== spec.text) {
      edits.push({ start: spec.start, end: spec.end, text: next });
    }
  }
  if (moveMap.has(file) || isUnder(file, NEW))
    edits.push(...pathLiteralEdits(file, sf));
  let content = edits.length ? applyEdits(source, edits) : source;
  for (const [re, to] of TEXT_RULES) {
    const n = (content.match(re) ?? []).length;
    if (n) {
      content = content.replace(re, to);
      report.textReplacements[moved(file)] =
        (report.textReplacements[moved(file)] ?? 0) + n;
    }
  }
  // The old directory spelled as separate path segments, on one line or more.
  for (const m of content.matchAll(
    /['"]cli['"],\s*(?:['"]dist['"],\s*)?['"]src['"],\s*['"]serve['"]/g,
  )) {
    const line = content.slice(0, m.index).split('\n').length;
    report.pathLiteralsToReview.push(
      `${moved(file)}:${line}: ${m[0].replace(/\s+/g, ' ')}`,
    );
  }
  if (content !== source || moveMap.has(file)) outputs.set(file, content);
  if (codeSources.has(file)) codeSources.set(file, content);
}

// Text files that are not source code.
for (const file of allTracked) {
  if (
    parsed.has(file) ||
    KEEP.has(file) ||
    TEXT_SKIP.some((re) => re.test(file))
  )
    continue;
  let source;
  try {
    source = read(file);
  } catch {
    continue;
  }
  if (source.includes('\0')) continue;
  let content = source;
  for (const [re, to] of TEXT_RULES) {
    const n = (content.match(re) ?? []).length;
    if (n) {
      content = content.replace(re, to);
      report.textReplacements[moved(file)] =
        (report.textReplacements[moved(file)] ?? 0) + n;
    }
  }
  if (
    ['packages/cli', '.github', 'scripts'].some((d) => isUnder(file, d)) &&
    !isUnder(file, OLD)
  ) {
    content.split('\n').forEach((line, i) => {
      if (CLI_RELATIVE.test(line))
        report.cliRelativePaths.push(`${file}:${i + 1}: ${line.trim()}`);
    });
  }
  if (content !== source || moveMap.has(file)) outputs.set(file, content);
}
for (const [file, content] of codeSources) {
  content.split('\n').forEach((line, i) => {
    if (CLI_RELATIVE.test(line) && !/@qwen-code\/serve/.test(line)) {
      report.cliRelativePaths.push(`${file}:${i + 1}: ${line.trim()}`);
    }
  });
}

// Re-exports for support modules that outside files still import.
const STUB_HEADER = `/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Moved to the serve package (#19476); the old path keeps working for its
// importers. Mock the module at its new path.
`;
const stubs = new Map();
for (const [file, importers] of supportImporters) {
  if (!importers.size) continue;
  const spec = `${SERVE_PACKAGE}/${posix.relative(NEW, moveMap.get(file)).replace(/\.tsx?$/, '.js')}`;
  stubs.set(file, `${STUB_HEADER}export * from '${spec}';\n`);
  report.stubs.push(file);
}

// Third-party packages the moved files import.
const servePkgPath = 'packages/serve/package.json';
const servePkg = JSON.parse(read(servePkgPath));
const cliPkg = JSON.parse(read('packages/cli/package.json'));
const rootPkg = JSON.parse(read('package.json'));
const declared = { ...servePkg.dependencies, ...servePkg.devDependencies };
const builtins = new Set(require('node:module').builtinModules);
for (const [file, specs] of movedSpecs) {
  for (const t of specs) {
    if (t.startsWith('.') || t.startsWith('node:') || t.startsWith('#'))
      continue;
    const name = t.startsWith('@')
      ? t.split('/').slice(0, 2).join('/')
      : t.split('/')[0];
    if (builtins.has(name) || name === SERVE_PACKAGE || declared[name])
      continue;
    // Declared as the CLI declares it.
    const field = [
      'dependencies',
      'optionalDependencies',
      'devDependencies',
    ].find((f) => cliPkg[f]?.[name]);
    if (field) {
      report.dependencies.added[name] = { field, version: cliPkg[field][name] };
    } else if (
      !rootPkg.devDependencies?.[name] &&
      !rootPkg.dependencies?.[name]
    ) {
      report.dependencies.missing.push(`${moved(file)}: ${name}`);
    }
  }
}
for (const [name, { field, version }] of Object.entries(
  report.dependencies.added,
)) {
  servePkg[field] = servePkg[field] ?? {};
  servePkg[field][name] = version;
}
for (const field of [
  'dependencies',
  'optionalDependencies',
  'devDependencies',
]) {
  if (servePkg[field]) {
    servePkg[field] = Object.fromEntries(
      Object.entries(servePkg[field]).sort(([a], [b]) => a.localeCompare(b)),
    );
  }
}

// --- Write -----------------------------------------------------------------

function printSummary() {
  const lines = [
    `files moved: ${report.moved} (${report.supportMoves.length} to support/)`,
    `re-exports left: ${report.stubs.length}`,
    `specifiers rewritten: ${Object.values(report.specifiers).reduce((a, b) => a + b, 0)}`,
    ...Object.entries(report.specifiers)
      .sort()
      .map(([k, v]) => `    ${v}  ${k}`),
    `path literals rewritten: ${report.pathLiterals.length}`,
    `files with text replacements: ${Object.keys(report.textReplacements).length}`,
    `dependencies added to the serve manifest: ${Object.keys(report.dependencies.added).length}`,
  ];
  const lists = [
    ['Allowlist entries that do not move with serve', report.allowlistLeft],
    ['Imports from serve into the CLI that remain', report.remainingCliImports],
    ['Specifiers that resolve to no file', report.unresolvedSpecifiers],
    ['Path literals to review', report.pathLiteralsToReview],
    ['CLI-relative serve paths to review', report.cliRelativePaths],
    ['Imported packages declared nowhere', report.dependencies.missing],
  ];
  for (const [title, list] of lists) {
    if (!list.length) continue;
    lines.push(
      '',
      `${title} (${list.length}):`,
      ...list.slice(0, 60).map((l) => `  ${l}`),
    );
    if (list.length > 60) lines.push(`  ... ${list.length - 60} more`);
  }
  console.log(lines.join('\n'));
}

if (reportPath)
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');

if (dryRun) {
  printSummary();
  process.exit(0);
}

for (const [from, to] of moveMap) {
  mkdirSync(posix.dirname(to), { recursive: true });
  git('mv', from, to);
}
const written = [servePkgPath];
for (const [file, content] of outputs) {
  writeFileSync(moved(file), content);
  written.push(moved(file));
}
for (const [file, content] of stubs) {
  mkdirSync(posix.dirname(file), { recursive: true });
  writeFileSync(file, content);
  written.push(file);
}
writeFileSync(servePkgPath, JSON.stringify(servePkg, null, 2) + '\n');
// The modules that moved with serve leave the boundary allowlist.
if (existsSync(ALLOWLIST)) {
  const allowlist = JSON.parse(read(ALLOWLIST));
  const left = new Set(MOVES_WITH_M.map((p) => `${CLI_SRC}/${p}`));
  allowlist.modules = (allowlist.modules ?? []).filter((m) => !left.has(m));
  writeFileSync(ALLOWLIST, JSON.stringify(allowlist, null, 2) + '\n');
  written.push(ALLOWLIST);
}
// Rewritten specifiers change line lengths; format what was written so every
// branch that runs the script gets the same bytes.
for (let i = 0; i < written.length; i += 200) {
  execFileSync(
    'node_modules/.bin/prettier',
    [
      '--write',
      '--ignore-unknown',
      '--log-level=warn',
      ...written.slice(i, i + 200),
    ],
    { stdio: 'inherit' },
  );
}
git('add', '-A', '--', NEW, SUPPORT, CLI_SRC);
for (let i = 0; i < written.length; i += 200) {
  git('add', '--', ...written.slice(i, i + 200));
}
printSummary();
