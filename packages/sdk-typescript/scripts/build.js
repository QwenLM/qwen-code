/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, execSync } from 'node:child_process';
import {
  rmSync,
  mkdirSync,
  existsSync,
  cpSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { serveBridgeBinBuildOptions } from './serve-bridge-bin-build-options.js';
import {
  assertPeerBundle,
  assertPeerDeclarations,
} from './peer-build-assertions.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = join(__dirname, '..');
// Report unexpected growth without blocking normal additions to the public API.
const DAEMON_BROWSER_BUNDLE_WARNING_BYTES = 216 * 1024;
// The opt-in `daemon/transports` browser bundle legitimately ships the concrete
// ACP transports (AcpHttpTransport/AcpWsTransport/AutoReconnect + negotiate), so
// it's larger than the default barrel — but still budgeted so a future PR can't
// silently bloat what browser consumers (agent-web) pull in. Current size ~29KB.
const MAX_TRANSPORTS_BROWSER_BUNDLE_BYTES = 48 * 1024;
// Measured with `npm run build && wc -c dist/daemon/transcript.js`.
// Baseline for the initial projection implementation is ~66 KiB.
const MAX_TRANSCRIPT_BROWSER_BUNDLE_BYTES = 192 * 1024;

rmSync(join(rootDir, 'dist'), { recursive: true, force: true });
mkdirSync(join(rootDir, 'dist'), { recursive: true });

execSync('tsc --build tsconfig.reference.json', {
  stdio: 'inherit',
  cwd: rootDir,
});

// The CI test tree can use tsc's index.d.ts and its relative imports. The
// transcript declaration still needs bundling for the dependency check below.
const bundleRootTypes = process.env['QWEN_CI_TEST_TREE'] !== '1';
let bundledRootTypes = false;
if (bundleRootTypes) {
  // Map `@qwen-code/sdk/daemon/types` back to `src/` while bundling so
  // inlined protocol declarations share the same type nodes as `src/index.ts`
  // instead of colliding against `dist/daemon/types.d.ts`.
  const dtsBundleConfig = join(rootDir, 'tsconfig.dts-bundle.json');
  writeFileSync(
    dtsBundleConfig,
    JSON.stringify({
      extends: './tsconfig.build.json',
      compilerOptions: {
        paths: {
          '@qwen-code/sdk/daemon/types': ['./src/daemon/types.ts'],
        },
      },
    }),
  );
  try {
    execSync(
      'npx dts-bundle-generator --project tsconfig.dts-bundle.json --external-inlines @qwen-code/sdk-protocol --no-check -o dist/index.d.ts src/index.ts',
      {
        stdio: 'inherit',
        cwd: rootDir,
      },
    );
    bundledRootTypes = true;
  } catch (error) {
    console.warn(
      'Could not bundle root type definitions, keeping separate .d.ts files',
      error.message,
    );
    // The bundler writes its output before self-checking, so a failed check
    // leaves a partial declaration behind. Re-emit the tsc declarations from
    // a clean dist so self-imports do not trip TS5055.
    rmSync(join(rootDir, 'dist'), { recursive: true, force: true });
    execSync('tsc --build tsconfig.reference.json --force', {
      stdio: 'inherit',
      cwd: rootDir,
    });
  } finally {
    rmSync(dtsBundleConfig, { force: true });
  }
}

execSync(
  'npx dts-bundle-generator --project tsconfig.build.json --external-inlines @qwen-code/sdk-protocol @qwen-code/sdk -o dist/daemon/transcript.d.ts src/daemon/transcript.ts',
  {
    stdio: 'inherit',
    cwd: rootDir,
  },
);

if (bundledRootTypes) {
  // Keep `dist/types` because `dist/daemon/types.d.ts` imports `../types/permission-mode.js`.
  const dirsToRemove = ['mcp', 'query', 'transport', 'utils'];
  for (const dir of dirsToRemove) {
    const dirPath = join(rootDir, 'dist', dir);
    if (existsSync(dirPath)) {
      rmSync(dirPath, { recursive: true, force: true });
    }
  }
}

inlineProtocolDeclarations(rootDir);

// A green exit code must not hide an unresolvable public declaration: check
// the emitted files themselves with lib checks on (Finding 4, verify r13).
const selfcheckConfig = join(rootDir, 'dist', 'tsconfig.selfcheck.json');
writeFileSync(
  selfcheckConfig,
  JSON.stringify({
    extends: '../tsconfig.build.json',
    compilerOptions: {
      noEmit: true,
      emitDeclarationOnly: false,
      composite: false,
      skipLibCheck: false,
      paths: {},
    },
    include: [
      'index.d.ts',
      'daemon/index.d.ts',
      'daemon/transcript.d.ts',
      'daemon/ui/index.d.ts',
      'daemon/types.d.ts',
    ],
    exclude: [],
  }),
);
try {
  execSync('npx tsc -p dist/tsconfig.selfcheck.json', {
    stdio: 'inherit',
    cwd: rootDir,
  });
} finally {
  rmSync(selfcheckConfig, { force: true });
}

assertTranscriptDeclaration(join(rootDir, 'dist', 'daemon', 'transcript.d.ts'));
assertNoPrivateWorkspaceDeclarations(join(rootDir, 'dist'));

await esbuild.build({
  entryPoints: [join(rootDir, 'src', 'index.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile: join(rootDir, 'dist', 'index.mjs'),
  external: ['@modelcontextprotocol/sdk'],
  sourcemap: false,
  minify: true,
  minifyWhitespace: true,
  minifyIdentifiers: true,
  minifySyntax: true,
  legalComments: 'none',
  keepNames: false,
  treeShaking: true,
});

await esbuild.build({
  entryPoints: [join(rootDir, 'src', 'index.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  outfile: join(rootDir, 'dist', 'index.cjs'),
  external: ['@modelcontextprotocol/sdk'],
  sourcemap: false,
  minify: true,
  minifyWhitespace: true,
  minifyIdentifiers: true,
  minifySyntax: true,
  legalComments: 'none',
  keepNames: false,
  treeShaking: true,
});

await esbuild.build({
  entryPoints: [join(rootDir, 'src', 'daemon', 'index.ts')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  outfile: join(rootDir, 'dist', 'daemon', 'index.js'),
  sourcemap: false,
  minify: true,
  minifyWhitespace: true,
  minifyIdentifiers: true,
  minifySyntax: true,
  legalComments: 'none',
  keepNames: false,
  treeShaking: true,
});

assertBrowserSafeBundle(join(rootDir, 'dist', 'daemon', 'index.js'));

await esbuild.build({
  entryPoints: [join(rootDir, 'src', 'daemon', 'index.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  outfile: join(rootDir, 'dist', 'daemon', 'index.cjs'),
  sourcemap: false,
  minify: true,
  minifyWhitespace: true,
  minifyIdentifiers: true,
  minifySyntax: true,
  legalComments: 'none',
  keepNames: false,
  treeShaking: true,
});

// Lightweight browser-safe subpaths for daemon capability registry and PWA
// asset constants so server-side consumers can read them without pulling in
// DaemonClient or the UI normalizer.
for (const entry of ['capabilities', 'pwa-assets']) {
  for (const [format, platform, target, outfile] of [
    [
      'esm',
      'browser',
      'es2022',
      join(rootDir, 'dist', 'daemon', `${entry}.js`),
    ],
    ['cjs', 'node', 'node22', join(rootDir, 'dist', 'daemon', `${entry}.cjs`)],
  ]) {
    await esbuild.build({
      entryPoints: [join(rootDir, 'src', 'daemon', `${entry}.ts`)],
      bundle: true,
      format,
      platform,
      target,
      outfile,
      sourcemap: false,
      minify: true,
      minifyWhitespace: true,
      minifyIdentifiers: true,
      minifySyntax: true,
      legalComments: 'none',
      keepNames: false,
      treeShaking: true,
    });
  }
  assertNoNodeBuiltins(
    join(rootDir, 'dist', 'daemon', `${entry}.js`),
    `Browser daemon ${entry} bundle`,
  );
}

// UI event normalizer subpath (`@qwen-code/sdk/daemon/ui`). Kept out of the
// default daemon barrel so browser consumers that never render normalized UI
// events do not pay for the normalizer.
for (const [format, platform, target, outfile] of [
  [
    'esm',
    'browser',
    'es2022',
    join(rootDir, 'dist', 'daemon', 'ui', 'index.js'),
  ],
  ['cjs', 'node', 'node22', join(rootDir, 'dist', 'daemon', 'ui', 'index.cjs')],
]) {
  await esbuild.build({
    entryPoints: [join(rootDir, 'src', 'daemon', 'ui', 'index.ts')],
    bundle: true,
    format,
    platform,
    target,
    outfile,
    sourcemap: false,
    minify: true,
    minifyWhitespace: true,
    minifyIdentifiers: true,
    minifySyntax: true,
    legalComments: 'none',
    keepNames: false,
    treeShaking: true,
  });
}

// Opt-in transports subpath (`@qwen-code/sdk/daemon/transports`): the concrete
// ACP transports + negotiateTransport. Kept out of the default daemon barrel
// (and its byte budget) so REST-only consumers stay tree-shaken; consumers who
// want resumable ACP-over-HTTP import this entry explicitly. Built as its own
// bundle for both browser (esm) and node (cjs) targets.
await esbuild.build({
  entryPoints: [join(rootDir, 'src', 'daemon', 'transports.ts')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  outfile: join(rootDir, 'dist', 'daemon', 'transports.js'),
  sourcemap: false,
  minify: true,
  minifyWhitespace: true,
  minifyIdentifiers: true,
  minifySyntax: true,
  legalComments: 'none',
  keepNames: false,
  treeShaking: true,
});

await esbuild.build({
  entryPoints: [join(rootDir, 'src', 'daemon', 'transcript.ts')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  outfile: join(rootDir, 'dist', 'daemon', 'transcript.js'),
  sourcemap: false,
  minify: true,
  minifyWhitespace: true,
  minifyIdentifiers: true,
  minifySyntax: true,
  legalComments: 'none',
  keepNames: false,
  treeShaking: true,
});

assertTranscriptBundle(join(rootDir, 'dist', 'daemon', 'transcript.js'));

await esbuild.build({
  entryPoints: [join(rootDir, 'src', 'daemon', 'transcript.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  outfile: join(rootDir, 'dist', 'daemon', 'transcript.cjs'),
  sourcemap: false,
  minify: true,
  minifyWhitespace: true,
  minifyIdentifiers: true,
  minifySyntax: true,
  legalComments: 'none',
  keepNames: false,
  treeShaking: true,
});

assertTransportsBundle(join(rootDir, 'dist', 'daemon', 'transports.js'));

await esbuild.build({
  entryPoints: [join(rootDir, 'src', 'daemon', 'transports.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  outfile: join(rootDir, 'dist', 'daemon', 'transports.cjs'),
  sourcemap: false,
  minify: true,
  minifyWhitespace: true,
  minifyIdentifiers: true,
  minifySyntax: true,
  legalComments: 'none',
  keepNames: false,
  treeShaking: true,
});

// Opt-in peer subpath (`@qwen-code/sdk/peer`): the cross-session protocol for
// a program that is not a Qwen Code session. Node-only, so it never joins a
// browser bundle, and it must stay free of every runtime dependency.
for (const [format, outfile] of [
  ['esm', join(rootDir, 'dist', 'peer', 'index.js')],
  ['cjs', join(rootDir, 'dist', 'peer', 'index.cjs')],
]) {
  await esbuild.build({
    entryPoints: [join(rootDir, 'src', 'peer', 'index.ts')],
    bundle: true,
    format,
    platform: 'node',
    target: 'node22',
    outfile,
    sourcemap: false,
    minify: true,
    minifyWhitespace: true,
    minifyIdentifiers: true,
    minifySyntax: true,
    legalComments: 'none',
    keepNames: false,
    treeShaking: true,
  });
  assertPeerBundle(outfile);
}
assertPeerDeclarations(join(rootDir, 'dist', 'peer'));

// Build serve-bridge CLI bin entry. The options — including the absence of a
// hashbang `banner`, see `serveBridgeBinBuildOptions` — are shared with the
// test that pins the emitted bytes.
const serveBridgeBinPath = join(
  rootDir,
  'dist',
  'daemon-mcp',
  'serve-bridge',
  'bin.js',
);
await esbuild.build(serveBridgeBinBuildOptions(rootDir, serveBridgeBinPath));
assertExecutableBin(serveBridgeBinPath);

// Copy LICENSE from root directory to dist
const licenseSource = join(rootDir, '..', '..', 'LICENSE');
const licenseTarget = join(rootDir, 'dist', 'LICENSE');
if (existsSync(licenseSource)) {
  try {
    cpSync(licenseSource, licenseTarget);
  } catch (error) {
    console.warn('Could not copy LICENSE:', error.message);
  }
}

/**
 * A published `bin` must be startable. Assert the built entry begins with a
 * hashbang and that node can actually parse it: a duplicated hashbang (from a
 * `banner` stacked on the entry point's own) leaves line 2 as `#!/usr/bin/env
 * node`, which is a `SyntaxError` through both `node <file>` and the shebang —
 * a break the type checker, the unit tests and the byte budgets all miss.
 */
function assertExecutableBin(filePath) {
  const firstLine = readFileSync(filePath, 'utf8').split('\n', 1)[0];
  if (!firstLine.startsWith('#!')) {
    throw new Error(`Bin ${filePath} must start with a hashbang line`);
  }
  try {
    // argv form, not a command string: `execSync` would run this through
    // `/bin/sh -c`, where a checkout path containing `$(…)`, a backtick or
    // `$VAR` still expands — `JSON.stringify` is JSON quoting, not shell
    // quoting.
    execFileSync('node', ['--check', filePath], { stdio: 'pipe' });
  } catch (error) {
    throw new Error(
      `Bin ${filePath} does not parse: ${String(error.stderr ?? error.message).trim()}`,
    );
  }
}

function assertBrowserSafeBundle(filePath) {
  const size = statSync(filePath).size;
  console.log(`Browser daemon SDK bundle is ${size} bytes`);
  if (size > DAEMON_BROWSER_BUNDLE_WARNING_BYTES) {
    console.warn(
      `Browser daemon SDK bundle exceeds the ${DAEMON_BROWSER_BUNDLE_WARNING_BYTES}-byte warning threshold`,
    );
  }
  assertNoNodeBuiltins(filePath, 'Browser daemon SDK bundle');
}

// Browser-safety + size budget for the opt-in `daemon/transports` bundle.
// Larger budget than the default barrel (it ships the concrete transports), but
// still bounded so a future PR can't silently bloat what browser consumers pull.
function assertTransportsBundle(filePath) {
  const size = statSync(filePath).size;
  if (size > MAX_TRANSPORTS_BROWSER_BUNDLE_BYTES) {
    throw new Error(
      `Browser daemon transports bundle is ${size} bytes; expected <= ${MAX_TRANSPORTS_BROWSER_BUNDLE_BYTES}`,
    );
  }
  assertNoNodeBuiltins(filePath, 'Browser daemon transports bundle');
}

function assertTranscriptBundle(filePath) {
  const size = statSync(filePath).size;
  if (size > MAX_TRANSCRIPT_BROWSER_BUNDLE_BYTES) {
    throw new Error(
      `Browser daemon transcript bundle is ${size} bytes; expected <= ${MAX_TRANSCRIPT_BROWSER_BUNDLE_BYTES}`,
    );
  }
  assertNoNodeBuiltins(filePath, 'Browser daemon transcript bundle');
}

// `@qwen-code/sdk-protocol` is private to the workspace; inline its emitted
// declarations in place over the SDK's shim `.d.ts` files so every emitted
// declaration stays 1:1 with `src/` (required by composite project references
// like `packages/cli`) and published consumers never resolve a repo-only
// package.
function readProtocolDts(pkgRoot, relPath, daemonTypesTarget) {
  const srcFile = join(
    pkgRoot,
    '..',
    'sdk-protocol',
    'dist',
    'sdk-protocol',
    'src',
    relPath,
  );
  let content = readFileSync(srcFile, 'utf8').replace(
    /\n?\/\/# sourceMappingURL=.*$/gm,
    '',
  );
  if (daemonTypesTarget === null) {
    content = content.replace(
      /^import type \{[^}]*\} from ['"]@qwen-code\/sdk\/daemon\/types['"];\r?\n?/gm,
      '',
    );
  } else {
    content = content.replaceAll(
      /(['"])@qwen-code\/sdk\/daemon\/types\1/g,
      `'${daemonTypesTarget}'`,
    );
  }
  return content.trim();
}

function inlineProtocolDeclarations(pkgRoot) {
  const daemonDir = join(pkgRoot, 'dist', 'daemon');
  const pureShims = [
    ['events.d.ts', './types.js'],
    ['session-agents.d.ts', './types.js'],
    ['shellResult.d.ts', './types.js'],
    ['ui/utils.d.ts', '../types.js'],
    ['ui/execution-lifecycle.d.ts', '../types.js'],
    ['ui/tool-lifecycle.d.ts', '../types.js'],
    ['ui/hook-lifecycle.d.ts', '../types.js'],
    ['ui/types.d.ts', '../types.js'],
    ['ui/toolPreview.d.ts', '../types.js'],
    ['ui/normalizer.d.ts', '../types.js'],
    ['ui/transcript.d.ts', '../types.js'],
  ];
  for (const [relPath, daemonTypesTarget] of pureShims) {
    let body = readProtocolDts(pkgRoot, relPath, daemonTypesTarget);
    if (relPath === 'events.d.ts') {
      // `acp-bridge` is private to the workspace; splice the four string
      // literal declarations from its built `daemonEventTypes.d.ts` so
      // published consumers with `skipLibCheck: false` resolve `daemon/events`
      // without needing `@qwen-code/acp-bridge`.
      const bridgeEventsPath = join(
        pkgRoot,
        '..',
        'acp-bridge',
        'dist',
        'daemonEventTypes.d.ts',
      );
      const literalDecls = readFileSync(bridgeEventsPath, 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.startsWith('export declare const '))
        .join('\n');
      const bridgeEventsRe =
        /import \{[^}]*\} from ['"]@qwen-code\/acp-bridge\/daemonEventTypes['"];\r?\nexport \{[^}]*\};/;
      if (!bridgeEventsRe.test(body) || !literalDecls) {
        throw new Error(
          'Unexpected dist/daemon/events.d.ts shape during daemonEventTypes inlining',
        );
      }
      body = body.replace(bridgeEventsRe, literalDecls);
    }
    writeFileSync(join(daemonDir, relPath), `${body}\n`);
  }

  // `types-sync.ts` is a compile-time parity check against repo-only workspace
  // packages (already verified by `tsc --build` above) and is not a public
  // export; drop its declaration so the tarball never ships repo-only imports.
  rmSync(join(daemonDir, 'types-sync.d.ts'), { force: true });
  rmSync(join(daemonDir, 'types-sync.d.ts.map'), { force: true });

  // `session-pr.d.ts` already imports `DaemonSessionPrInfo` from `./types.js`
  // and keeps the two client-facing fetchers below the protocol guards.
  const sessionPrPath = join(daemonDir, 'session-pr.d.ts');
  const sessionPrGuards = readProtocolDts(pkgRoot, 'session-pr.d.ts', null);
  const sessionPrOriginal = readFileSync(sessionPrPath, 'utf8');
  const sessionPrRe =
    /import \{ type SessionMetadataInput \} from ['"]@qwen-code\/sdk-protocol\/session-pr['"];\r?\nexport \* from ['"]@qwen-code\/sdk-protocol\/session-pr['"];/;
  if (!sessionPrRe.test(sessionPrOriginal)) {
    throw new Error(
      'Unexpected dist/daemon/session-pr.d.ts shape during protocol inlining',
    );
  }
  writeFileSync(
    sessionPrPath,
    sessionPrOriginal.replace(sessionPrRe, sessionPrGuards),
  );

  // `types.d.ts` already declares `DaemonBackgroundTurn` locally; splice the
  // turns declarations in place of the re-export + type import lines.
  const typesPath = join(daemonDir, 'types.d.ts');
  const turnsBody = readProtocolDts(pkgRoot, 'turns.d.ts', null);
  const typesOriginal = readFileSync(typesPath, 'utf8');
  const typesRe =
    /export \{[\s\S]*?DAEMON_ERROR_KINDS[\s\S]*?parseDaemonBackgroundTurn[\s\S]*?\} from ['"]@qwen-code\/sdk-protocol\/turns['"];\r?\nimport type \{ DAEMON_ERROR_KINDS \} from ['"]@qwen-code\/sdk-protocol\/turns['"];/;
  if (!typesRe.test(typesOriginal)) {
    throw new Error(
      'Unexpected dist/daemon/types.d.ts shape during protocol inlining',
    );
  }
  writeFileSync(typesPath, typesOriginal.replace(typesRe, turnsBody));
}

function walkDtsFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkDtsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.d.ts')) {
      files.push(full);
    }
  }
  return files;
}

function assertNoPrivateWorkspaceDeclarations(distDir) {
  const privateImportRe =
    /(?:from\s+|import\s*\(\s*)(['"])@qwen-code\/(sdk-protocol|acp-bridge|qwen-code-core)(?:\/[^'"]*)?\1/;
  for (const filePath of walkDtsFiles(distDir)) {
    const contents = readFileSync(filePath, 'utf8');
    const match = contents.match(privateImportRe);
    if (match) {
      throw new Error(
        `Declaration ${relative(distDir, filePath)} leaks private workspace package ${match[0]}`,
      );
    }
  }
}

function assertTranscriptDeclaration(filePath) {
  const contents = readFileSync(filePath, 'utf8');
  const forbiddenReferences = [
    '@qwen-code/qwen-code-core',
    '@qwen-code/acp-bridge',
    '@qwen-code/sdk-protocol',
    'reference types="node"',
  ];
  const found = forbiddenReferences.find((token) => contents.includes(token));
  if (found) {
    throw new Error(
      `Daemon transcript declaration leaks an internal dependency: ${found}`,
    );
  }
}

// Node-builtin guard, shared by the budget-checked default daemon barrel and
// the opt-in `daemon/transports` bundle. The transports bundle is allowed to
// be larger (it ships the concrete ACP transports), but must still be
// browser-safe — agent-web consumes it in the browser.
function assertNoNodeBuiltins(filePath, label) {
  const contents = readFileSync(filePath, 'utf8');
  if (contents.includes('node:')) {
    throw new Error(`${label} contains Node-only token node:`);
  }
  const forbiddenBuiltins = [
    'assert',
    'buffer',
    'child_process',
    'cluster',
    'crypto',
    'fs',
    'http',
    'https',
    'module',
    'net',
    'os',
    'path',
    'perf_hooks',
    'process',
    'readline',
    'stream',
    'tls',
    'tty',
    'url',
    'util',
    'worker_threads',
    'zlib',
  ];
  const requirePattern = new RegExp(
    `require\\((["'])(${forbiddenBuiltins.join('|')})(?:/[^"']*)?\\1\\)`,
  );
  const found = contents.match(requirePattern);
  if (found) {
    throw new Error(`${label} contains Node-only token ${found[0]}`);
  }
}
