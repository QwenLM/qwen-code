/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { writeFileSync, rmSync, readFileSync } from 'node:fs';
import { wasmLoader } from 'esbuild-plugin-wasm';
import { buildQwenNextBundle } from './scripts/build-qwen-next-bundle.mjs';
import { isStubbedSdkNodeExporterImport } from './scripts/sdk-node-exporter-stub.js';

let esbuild;
try {
  esbuild = (await import('esbuild')).default;
} catch (_error) {
  console.warn('esbuild not available, skipping bundle step');
  process.exit(0);
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);
const pkg = require(path.resolve(__dirname, 'package.json'));

// Clean dist directory (cross-platform)
rmSync(path.resolve(__dirname, 'dist'), { recursive: true, force: true });

/**
 * Resolve `import X from '*.wasm?binary'` imports to an inline Uint8Array.
 *
 * The `?binary` suffix is a build-time hint: at bundle time (esbuild) the WASM
 * bytes are embedded as base64 and exported as a default Uint8Array, so no
 * external vendor files are needed at runtime.  In source / transpiled mode
 * the dynamic import throws and the caller falls back to reading from
 * node_modules via `require.resolve`.
 */
const wasmBinaryPlugin = {
  name: 'wasm-binary',
  setup(build) {
    build.onResolve({ filter: /\.wasm\?binary$/ }, (args) => {
      const specifier = args.path.replace(/\?binary$/, '');
      const localRequire = createRequire(
        path.resolve(args.resolveDir || __dirname, '_dummy_.js'),
      );
      return {
        path: localRequire.resolve(specifier),
        namespace: 'wasm-binary',
      };
    });
    build.onLoad({ filter: /.*/, namespace: 'wasm-binary' }, (args) => {
      const contents = readFileSync(args.path);
      return { contents, loader: 'binary' };
    });
  },
};

// OpenCC's prebuilt converter has no license banner for esbuild to preserve.
const openccLicensePlugin = {
  name: 'opencc-license',
  setup(build) {
    build.onLoad(
      { filter: /[/\\]opencc-js[/\\]dist[/\\]esm[/\\]t2cn\.js$/ },
      ({ path: source }) => {
        const packageDir = path.resolve(path.dirname(source), '../..');
        const license = readFileSync(path.join(packageDir, 'LICENSE'), 'utf8');
        const notices = readFileSync(
          path.join(packageDir, 'THIRD_PARTY_LICENSES.md'),
          'utf8',
        );
        return {
          contents:
            '/** @license opencc-js\n' +
            (license + '\n' + notices).replaceAll('*/', '* /') +
            '\n*/\n' +
            readFileSync(source, 'utf8'),
          loader: 'js',
        };
      },
    );
  },
};

// `@opentelemetry/sdk-node` eagerly require()s every exporter package to
// support `OTEL_*_EXPORTER` env-based auto-configuration, which would drag
// both OTLP protocol chains (~2 MiB) back into the sdk-impl static closure
// and defeat the per-protocol dynamic imports in
// `packages/core/src/telemetry/sdk-{impl,exporters-grpc,exporters-http}.ts`
// (issue #7264). From sdk-node 0.221 the env auto-configuration helpers were
// additionally extracted into `@opentelemetry/configuration` and the two
// `otlp-*exporter-base` packages, which sdk-node requires eagerly; they get
// the same treatment. qwen-code always passes explicit `spanProcessors` /
// `logRecordProcessors` to NodeSDK, so those env code paths are unreachable
// for traces and logs. Stub the packages ONLY when imported by
// sdk-node itself — our own protocol modules keep resolving the real ones.
// The stubbed constructors throw so an unexpectedly reached env path (e.g.
// `OTEL_METRICS_EXPORTER=otlp`) fails loudly instead of exporting nowhere;
// NodeSDK.start() is wrapped in try/catch in `sdk.ts`. The resolve decision
// lives in scripts/sdk-node-exporter-stub.js so it stays unit-testable.
const sdkNodeExporterStubPlugin = {
  name: 'sdk-node-exporter-stub',
  setup(build) {
    build.onResolve(
      {
        filter:
          /^@opentelemetry\/(exporter-|configuration$|otlp-(grpc-)?exporter-base$)/,
      },
      (args) => {
        if (!isStubbedSdkNodeExporterImport(args.path, args.importer)) {
          return null;
        }
        return { path: args.path, namespace: 'sdk-node-exporter-stub' };
      },
    );
    build.onLoad(
      { filter: /.*/, namespace: 'sdk-node-exporter-stub' },
      (args) => ({
        contents: `
          const throwStubbed = (name) => {
            throw new Error(
              'qwen-code bundles @opentelemetry/sdk-node without ' +
                ${JSON.stringify(args.path)} + ' (env-based exporter ' +
                'selection is unsupported; configure telemetry via ' +
                'qwen-code settings instead). Attempted to construct: ' + name,
            );
          };
          const handler = {
            // Module interop and thenable probes must see a plain, non-callable
            // namespace: a bundler or await import() reads then and __esModule
            // (Symbol.* keys are already covered by the typeof check), and
            // constructing those as "exporters" would throw a confusing error.
            get: (_t, prop) => {
              if (
                typeof prop !== 'string' ||
                prop === 'then' ||
                prop === '__esModule'
              ) {
                return undefined;
              }
              return function stubbedExporter() {
                throwStubbed(prop);
              };
            },
          };
          module.exports = new Proxy({}, handler);
        `,
        loader: 'js',
      }),
    );
  },
};

const syncFileEncodingTreeShakePlugin = {
  name: 'sync-file-encoding-tree-shake',
  setup(build) {
    build.onResolve(
      { filter: /^\.\/services\/sync-file-encoding\.js$/ },
      (args) => {
        if (
          !/[\\/]packages[\\/]core[\\/](?:src|dist[\\/]src)[\\/]index\.(?:ts|js)$/.test(
            args.importer,
          )
        ) {
          return null;
        }
        const sourceExtension = args.importer.endsWith('.ts') ? '.ts' : '.js';
        return {
          path: path.resolve(
            args.resolveDir,
            args.path.replace(/\.js$/, sourceExtension),
          ),
          sideEffects: false,
        };
      },
    );
  },
};

// `managed-runtime-tool-executor.ts` re-exports `createManagedToolSet` from
// `./managed-runtime-toolset.js` solely for unit tests and external interop
// scripts running against unbundled `packages/serve/dist/`. Production bundled
// code always loads `./managed-runtime-toolset.js` via dynamic `import()`.
// Because `managed-runtime-toolset.ts` pulls core tool modules with top-level
// side effects, esbuild cannot drop that unused static re-export via
// `sideEffects: false` alone; isolate the static re-export edge in the bundle
// while keeping dynamic `import('./managed-runtime-toolset.js')` untouched.
const managedToolsetTreeShakePlugin = {
  name: 'managed-toolset-tree-shake',
  setup(build) {
    build.onResolve({ filter: /^\.\/managed-runtime-toolset\.js$/ }, (args) => {
      if (
        args.kind !== 'import-statement' ||
        !/[\\/]packages[\\/]serve[\\/](?:src|dist)[\\/]managed-runtime-tool-executor\.(?:ts|js)$/.test(
          args.importer,
        )
      ) {
        return null;
      }
      return {
        path: 'managed-runtime-toolset-reexport-stub',
        namespace: 'managed-toolset-reexport-stub',
        sideEffects: false,
      };
    });
    build.onLoad(
      { filter: /.*/, namespace: 'managed-toolset-reexport-stub' },
      () => ({
        contents:
          'export function createManagedToolSet() { throw new Error("createManagedToolSet must be loaded lazily via managed-runtime-toolset.js in the bundled CLI"); }',
        loader: 'js',
      }),
    );
  },
};

const external = [
  '@lydell/node-pty',
  'node-pty',
  '@lydell/node-pty-darwin-arm64',
  '@lydell/node-pty-darwin-x64',
  '@lydell/node-pty-linux-arm64',
  '@lydell/node-pty-linux-x64',
  '@lydell/node-pty-win32-arm64',
  '@lydell/node-pty-win32-x64',
  '@qwen-code/audio-capture',
  '@teddyzhu/clipboard',
  '@teddyzhu/clipboard-darwin-arm64',
  '@teddyzhu/clipboard-darwin-x64',
  '@teddyzhu/clipboard-linux-x64-gnu',
  '@teddyzhu/clipboard-linux-arm64-gnu',
  '@teddyzhu/clipboard-win32-x64-msvc',
  '@teddyzhu/clipboard-win32-arm64-msvc',
  'sharp',
];

// Name of the directory under `dist/` that esbuild emits shared chunks into.
// MUST stay in sync with `BUNDLE_CHUNK_DIR` in
// `packages/core/src/utils/bundlePaths.ts`, whose `resolveBundleDir` helper
// strips this exact segment when modules look up sibling assets at runtime.
// Renaming here without renaming there silently breaks bundled-binary lookup
// in skill-manager / ripgrepUtils / i18n / extensions/new.
const BUNDLE_CHUNK_DIR = 'chunks';

// Tool dispatch and error handling inspect constructor names at runtime.
const minification = { minify: true, keepNames: true };

const cliPlugins = [
  sdkNodeExporterStubPlugin,
  syncFileEncodingTreeShakePlugin,
  managedToolsetTreeShakePlugin,
  wasmBinaryPlugin,
  openccLicensePlugin,
  wasmLoader({ mode: 'embedded' }),
];

const withNextBundle =
  process.argv.includes('--with-next') || process.env.QWEN_BUNDLE_NEXT === '1';
const bundleVersion =
  withNextBundle && process.env.QWEN_NEXT_VERSION
    ? process.env.QWEN_NEXT_VERSION
    : pkg.version;

const mainBuild = esbuild.build({
  entryPoints: {
    cli: 'packages/cli/src/cli.ts',
    'execution-worker': 'packages/core/src/services/execution-worker-main.ts',
  },
  bundle: true,
  outdir: 'dist',
  entryNames: '[name]',
  chunkNames: `${BUNDLE_CHUNK_DIR}/[name]-[hash]`,
  splitting: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external,
  packages: 'bundle',
  inject: [path.resolve(__dirname, 'scripts/esbuild-shims.js')],
  banner: {
    js: `// Force strict mode and setup for ESM
"use strict";`,
  },
  alias: {
    'is-in-ci': path.resolve(__dirname, 'packages/cli/src/patches/is-in-ci.ts'),
    'jsonc-parser': require.resolve('jsonc-parser/lib/esm/main.js'),
    '@qwen-code/web-templates': path.resolve(
      __dirname,
      'packages/web-templates/src/index.ts',
    ),
    // Resolve to userland punycode instead of deprecated node:punycode built-in
    punycode: require.resolve('punycode/'),
  },
  define: {
    'process.env.CLI_VERSION': JSON.stringify(bundleVersion),
    __QWEN_GITHUB_IDENTITY_WORKER__: 'true',
    'process.env.CLI_SANDBOX_IMAGE_URI': JSON.stringify(
      pkg.config.sandboxImageUri,
    ),
    // react-reconciler ≥0.33 (ink 7) gates its dev build behind NODE_ENV
    // and calls performance.measure() on every render, leaking
    // PerformanceMeasure objects into the global measureEntryBuffer.
    // Setting production here tree-shakes the entire dev build (~15k lines).
    'process.env.NODE_ENV': JSON.stringify('production'),
    // Make global available for compatibility
    global: 'globalThis',
    // Redirect free __dirname/__filename references to the shim so that
    // vendored libraries that emit their own `var __dirname` locals don't
    // collide with our injected bindings when code-splitting is enabled.
    //
    // CONTRIBUTOR WARNING: this rewrite applies to *all* source files, so
    // any bare `__dirname` / `__filename` in our own code resolves to the
    // shim chunk's on-disk location (i.e. `dist/chunks/`), NOT the source
    // file's own directory. To get a per-file path, declare a local shadow
    // at the top of the module:
    //
    //   import { fileURLToPath } from 'node:url';
    //   const __filename = fileURLToPath(import.meta.url);
    //   const __dirname  = path.dirname(__filename);
    //
    // esbuild leaves the local binding alone (it's a declared identifier,
    // not a free reference). For sibling-asset lookups in modules that may
    // be hoisted into a shared chunk, prefer
    // `resolveBundleDir(import.meta.url)` from
    // `packages/core/src/utils/bundlePaths.ts` — it both produces a
    // per-file path and strips the chunk segment when the module ends up
    // under `dist/chunks/`.
    __dirname: '__qwen_dirname',
    __filename: '__qwen_filename',
  },
  loader: { '.node': 'file' },
  plugins: cliPlugins,
  metafile: true,
  write: true,
  ...minification,
});

// Worker entries must be self-contained files beside cli.js, included in
// both package layouts, because worker_threads cannot reuse the main chunks.
const workerBuild = esbuild.build({
  entryPoints: {
    fzfWorker: 'packages/core/src/utils/filesearch/fzfWorker.ts',
    'glob-search-worker': 'packages/core/src/tools/glob-search-worker.ts',
    'mod-worker': 'packages/core/src/mods/mod-worker.ts',
  },
  bundle: true,
  outdir: 'dist',
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external,
  packages: 'bundle',
  // Bundled CJS dependencies need the same require()-shim the main bundle uses for
  // CJS interop in ESM output.
  inject: [path.resolve(__dirname, 'scripts/esbuild-shims.js')],
  define: {
    __dirname: '__qwen_dirname',
    __filename: '__qwen_filename',
  },
  banner: {
    js: `"use strict";`,
  },
  write: true,
  ...minification,
});

const codeModeHostBuild = esbuild.build({
  entryPoints: ['packages/core/src/code-mode/host.ts'],
  bundle: true,
  outfile: 'dist/codeModeHost.js',
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'bundle',
  inject: [path.resolve(__dirname, 'scripts/esbuild-shims.js')],
  banner: { js: `"use strict";` },
  write: true,
  ...minification,
});

const githubIdentityBuild = esbuild.build({
  entryPoints: ['packages/serve/src/managed-workspace-github-identity.ts'],
  bundle: true,
  outfile: 'dist/managed-workspace-github-identity.mjs',
  platform: 'node',
  format: 'esm',
  target: 'node22',
});

const sandboxWorkersBuild = esbuild.build({
  entryPoints: {
    sandboxBwrapRelay: 'packages/core/src/sandbox/bwrap-relay.ts',
    sandboxLandlockRelay: 'packages/core/src/sandbox/landlock-relay.ts',
    sandboxFileWorker: 'packages/core/src/sandbox/file-worker.ts',
  },
  bundle: true,
  outdir: 'dist',
  platform: 'node',
  format: 'esm',
  target: 'node22',
});

const mem0Build = esbuild.build({
  entryPoints: {
    main: 'integrations/external-context/src/bundled-mem0.ts',
    'write-confirmation':
      'integrations/external-context/src/write-confirmation.ts',
  },
  bundle: true,
  outdir: 'dist/mem0',
  ...minification,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
});

const workerGatewayBuild = esbuild.build({
  entryPoints: {
    cli: 'packages/worker-gateway/src/cli.ts',
  },
  bundle: true,
  outdir: 'dist/worker-gateway',
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'bundle',
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
  write: true,
  ...minification,
});

const cloneBuild = esbuild.build({
  entryPoints: ['packages/serve/src/managed-git/clone/worker.ts'],
  outfile: 'dist/clone.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  define: { QWEN_CLONE_VERSION: JSON.stringify(pkg.version) },
});

Promise.all([
  mainBuild,
  cloneBuild,
  workerBuild,
  codeModeHostBuild,
  sandboxWorkersBuild,
  githubIdentityBuild,
  mem0Build,
  workerGatewayBuild,
  ...(withNextBundle
    ? [
        buildQwenNextBundle({
          esbuild,
          rootDir: __dirname,
          external,
          plugins: cliPlugins,
          wasmBinaryPlugin,
          version: bundleVersion,
        }),
      ]
    : []),
])
  .then(([{ metafile }]) => {
    if (process.env.DEV === 'true') {
      writeFileSync('./dist/esbuild.json', JSON.stringify(metafile, null, 2));
    }
  })
  .catch((error) => {
    console.error('esbuild build failed:', error);
    process.exitCode = 1;
  });
