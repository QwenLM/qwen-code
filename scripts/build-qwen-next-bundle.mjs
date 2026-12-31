/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { wasmLoader } from 'esbuild-plugin-wasm';
import { isStubbedSdkNodeExporterImport } from './sdk-node-exporter-stub.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const defaultRootDir = path.resolve(__dirname, '..');

export const NEXT_BUNDLE_EXTERNALS = [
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
  '@silvia-odwyer/photon-node',
  '@crosscopy/clipboard',
  '@crosscopy/clipboard-*',
  'keytar',
];

export function patchOnce(source, from, to) {
  if (source.split(from).length !== 2) {
    throw new Error(`Expected exactly one ${JSON.stringify(from)}.`);
  }
  return source.replace(from, () => to);
}

export function isHarnessSource(harnessDir, file) {
  const rel = path.relative(harnessDir, file);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return false;
  }
  const [name, dir] = rel.split(path.sep);
  if (!name || !dir) {
    return false;
  }
  return dir !== 'dist' && dir !== 'node_modules' && dir !== 'package.json';
}

function isUnderDir(targetPath, baseDir) {
  if (!targetPath) return false;
  const rel = path.relative(baseDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveExportTarget(entry) {
  if (typeof entry === 'string') return entry;
  if (!entry || typeof entry !== 'object') return undefined;
  for (const key of ['import', 'node', 'default', 'module', 'require']) {
    if (key in entry) {
      const resolved = resolveExportTarget(entry[key]);
      if (resolved) return resolved;
    }
  }
  return undefined;
}

function resolveFromInstalledNodeModules(specifier, fromDir) {
  const match = /^((?:@[^/]+\/)?[^/]+)(?:\/(.*))?$/.exec(specifier);
  if (!match) return undefined;
  const [, pkgName, subpath] = match;
  let dir = existsSync(fromDir) ? realpathSync(fromDir) : fromDir;
  while (true) {
    const pkgDir = path.join(dir, 'node_modules', pkgName);
    const pkgJsonPath = path.join(pkgDir, 'package.json');
    if (existsSync(pkgJsonPath)) {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
      const realPkgDir = realpathSync(pkgDir);
      if (subpath) {
        const exportEntry = pkg.exports?.[`./${subpath}`];
        const target = resolveExportTarget(exportEntry) ?? subpath;
        return path.join(realPkgDir, target);
      }
      const rootExport =
        typeof pkg.exports === 'string'
          ? pkg.exports
          : (pkg.exports?.['.'] ?? pkg.exports);
      const target =
        resolveExportTarget(rootExport) ?? pkg.module ?? pkg.main ?? 'index.js';
      return path.join(realPkgDir, target);
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export function createHarnessReplacements({ rootDir, version }) {
  const harnessDir = path.join(rootDir, 'packages', 'harness');
  const coreDist = path.join(harnessDir, 'core', 'dist', 'src');
  const cliDist = path.join(harnessDir, 'cli', 'dist', 'src');
  const harnessSource = JSON.parse(
    readFileSync(path.join(harnessDir, 'harness-source.json'), 'utf8'),
  );

  const patched = (file, ...edits) => {
    try {
      const contents = edits.reduce(
        (source, [from, to]) => patchOnce(source, from, to),
        readFileSync(file, 'utf8'),
      );
      return [path.normalize(file), contents];
    } catch (cause) {
      throw new Error(`Cannot patch ${path.relative(rootDir, file)}`, {
        cause,
      });
    }
  };

  const kernelVersion = (dist) =>
    patched(path.join(dist, 'generated', 'git-commit.js'), [
      `CLI_VERSION = '${harnessSource.version}'`,
      `CLI_VERSION = ${JSON.stringify(version)}`,
    ]);

  const ripgrepFrom =
    'const command = resolvePackage(`${packageName}/bin/${binaryName}`);';
  const ripgrepTo = [
    'const command = (() => {',
    '  try {',
    '    const candidate = resolvePackage(`${packageName}/bin/${binaryName}`);',
    '    if (fileExists(candidate)) return candidate;',
    '  } catch {}',
    '  const nativePkgJson = resolvePackage(`@qwen-code/native-${platform}-${arch}/package.json`);',
    "  return path.join(path.dirname(nativePkgJson), 'vendor', 'ripgrep', `${arch}-${platform}`, binaryName);",
    '})();',
  ].join('\n');

  return new Map([
    kernelVersion(coreDist),
    kernelVersion(cliDist),
    patched(path.join(coreDist, 'config-service', 'features', 'pdfWasm.js'), [
      'remoteEnabled : false',
      'remoteEnabled : true',
    ]),
    patched(path.join(coreDist, 'utils', 'ripgrep.js'), [
      ripgrepFrom,
      ripgrepTo,
    ]),
    patched(path.join(cliDist, 'ui', 'utils', 'nativeModifierDetector.js'), [
      '../../native-modifiers/',
      './native-modifiers/',
    ]),
  ]);
}

export function createHarnessPlugin({ rootDir, replacements, loaded }) {
  const harnessDir = path.join(rootDir, 'packages', 'harness');
  const coreDir = path.join(harnessDir, 'core');

  return {
    name: 'qwen-next-harness',
    setup(build) {
      build.onResolve(
        { filter: /^@qwen-code\/(core|cli|resource)(\/|$)/ },
        (args) => {
          const [, name, subpath] = /^@qwen-code\/(\w+)(?:\/(.*))?$/.exec(
            args.path,
          );
          const dir = path.join(harnessDir, name);
          const { exports: pkgExports } = JSON.parse(
            readFileSync(path.join(dir, 'package.json'), 'utf8'),
          );
          const key = subpath ? `./${subpath}` : '.';
          const exportEntry = pkgExports?.[key];
          const entry =
            typeof exportEntry === 'string'
              ? exportEntry
              : (exportEntry?.default ?? exportEntry?.import);
          return { path: path.join(dir, entry ?? subpath) };
        },
      );

      build.onResolve({ filter: /^(\.\.\/)+core\/src\// }, (args) => {
        if (args.resolveDir && !isUnderDir(args.resolveDir, harnessDir)) {
          return null;
        }
        return {
          path: path.join(
            coreDir,
            'dist',
            args.path.replace(/^(\.\.\/)+core\//, ''),
          ),
        };
      });

      // Bypass packages/harness/cli/tsconfig.json vendor-types/*.d.ts paths so
      // esbuild bundles the real runtime dependencies from node_modules.
      build.onResolve(
        {
          filter: /^(react-reconciler(?:\/.*)?|bidi-js|stack-utils|wrap-ansi)$/,
        },
        (args) => {
          if (!isUnderDir(args.resolveDir, harnessDir)) {
            return null;
          }
          const resolved = resolveFromInstalledNodeModules(
            args.path,
            args.resolveDir,
          );
          return resolved ? { path: resolved } : null;
        },
      );

      build.onLoad({ filter: /[\\/]packages[\\/]harness[\\/]/ }, (args) => {
        if (isHarnessSource(harnessDir, args.path)) {
          throw new Error(
            `${args.path} is a source file of harness; only its dist may be bundled.`,
          );
        }
        const normalized = path.normalize(args.path);
        loaded.add(normalized);
        const contents = replacements.get(normalized);
        return contents === undefined
          ? undefined
          : { contents, loader: args.path.endsWith('.ts') ? 'ts' : 'js' };
      });
    },
  };
}

function createWasmBinaryPlugin(rootDir) {
  return {
    name: 'wasm-binary',
    setup(build) {
      build.onResolve({ filter: /\.wasm\?binary$/ }, (args) => {
        const specifier = args.path.replace(/\?binary$/, '');
        const localRequire = createRequire(
          path.resolve(args.resolveDir || rootDir, '_dummy_.js'),
        );
        return {
          path: localRequire.resolve(specifier),
          namespace: 'wasm-binary',
        };
      });
      build.onLoad({ filter: /.*/, namespace: 'wasm-binary' }, (args) => ({
        contents: readFileSync(args.path),
        loader: 'binary',
      }));
    },
  };
}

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

function resolveAliasOrFallback(localRequire, specifier) {
  try {
    return localRequire.resolve(specifier);
  } catch {
    return specifier;
  }
}

export async function buildQwenNextBundle({
  esbuild: providedEsbuild,
  rootDir = defaultRootDir,
  outDir,
  version: providedVersion,
} = {}) {
  const resolvedRootDir = path.resolve(rootDir);
  const resolvedOutDir = path.resolve(
    outDir ?? path.join(resolvedRootDir, 'dist'),
  );
  const coreDistSrc = path.join(
    resolvedRootDir,
    'packages',
    'harness',
    'core',
    'dist',
    'src',
  );
  const cliDistSrc = path.join(
    resolvedRootDir,
    'packages',
    'harness',
    'cli',
    'dist',
    'src',
  );

  if (!existsSync(coreDistSrc) || !existsSync(cliDistSrc)) {
    throw new Error(
      'packages/harness/*/dist not found; run npm run build first',
    );
  }

  const esbuild = providedEsbuild ?? (await import('esbuild')).default;
  const rootPkg = JSON.parse(
    readFileSync(path.join(resolvedRootDir, 'package.json'), 'utf8'),
  );
  const version =
    providedVersion || process.env.QWEN_NEXT_VERSION || rootPkg.version;
  const rootRequire = createRequire(path.join(resolvedRootDir, 'package.json'));
  const shimsPath = path.join(resolvedRootDir, 'scripts', 'esbuild-shims.js');

  mkdirSync(resolvedOutDir, { recursive: true });

  const replacements = createHarnessReplacements({
    rootDir: resolvedRootDir,
    version,
  });
  const loaded = new Set();
  const harnessPlugin = createHarnessPlugin({
    rootDir: resolvedRootDir,
    replacements,
    loaded,
  });
  const wasmBinaryPlugin = createWasmBinaryPlugin(resolvedRootDir);

  const sharedOptions = {
    bundle: true,
    splitting: false,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'bundle',
    minify: true,
    keepNames: true,
    write: true,
  };

  await Promise.all([
    esbuild.build({
      ...sharedOptions,
      entryPoints: [path.join(resolvedRootDir, 'packages/qwen/src/main.ts')],
      outfile: path.join(resolvedOutDir, 'qwen-next.js'),
      inject: [shimsPath],
      external: NEXT_BUNDLE_EXTERNALS,
      loader: { '.node': 'file' },
      alias: {
        'jsonc-parser': resolveAliasOrFallback(
          rootRequire,
          'jsonc-parser/lib/esm/main.js',
        ),
        punycode: resolveAliasOrFallback(rootRequire, 'punycode/'),
        '@qwen-code/web-templates': path.join(
          resolvedRootDir,
          'packages/web-templates/src/index.ts',
        ),
      },
      define: {
        'process.env.NODE_ENV': '"production"',
        'process.env.DEV': '"false"',
        'process.env.CLI_VERSION': JSON.stringify(version),
        global: 'globalThis',
        __dirname: '__qwen_dirname',
        __filename: '__qwen_filename',
        __CODE_MODE_WORKER__: '"bundled"',
        __PDF_PROCESS__: '"bundled"',
      },
      plugins: [
        harnessPlugin,
        sdkNodeExporterStubPlugin,
        managedToolsetTreeShakePlugin,
        wasmBinaryPlugin,
        openccLicensePlugin,
        wasmLoader({ mode: 'embedded' }),
      ],
    }),
    esbuild.build({
      ...sharedOptions,
      entryPoints: [path.join(coreDistSrc, 'codemode', 'worker.js')],
      outfile: path.join(resolvedOutDir, 'codemode-worker.mjs'),
      inject: [shimsPath],
      define: {
        'process.env.NODE_ENV': '"production"',
        global: 'globalThis',
        __dirname: '__qwen_dirname',
        __filename: '__qwen_filename',
      },
      plugins: [
        harnessPlugin,
        wasmBinaryPlugin,
        wasmLoader({ mode: 'embedded' }),
      ],
    }),
    esbuild.build({
      ...sharedOptions,
      entryPoints: [path.join(coreDistSrc, 'utils', 'pdfProcessEntry.js')],
      outfile: path.join(resolvedOutDir, 'pdf-process.mjs'),
      external: ['@silvia-odwyer/photon-node', 'sharp'],
      inject: [shimsPath],
      define: {
        'process.env.NODE_ENV': '"production"',
        global: 'globalThis',
        __dirname: '__qwen_dirname',
        __filename: '__qwen_filename',
      },
      plugins: [
        harnessPlugin,
        wasmBinaryPlugin,
        wasmLoader({ mode: 'embedded' }),
      ],
    }),
  ]);

  if (loaded.size > 0) {
    const unused = [...replacements.keys()].filter((file) => !loaded.has(file));
    if (unused.length > 0) {
      throw new Error(
        `Replaced but not loaded in next bundle: ${unused.join(', ')}`,
      );
    }
  }
}

function parseCliArgs(argv) {
  let version;
  let outDir;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--version') {
      version = argv[++i];
      if (!version || version.startsWith('--')) {
        throw new Error('--version requires a value');
      }
    } else if (arg.startsWith('--version=')) {
      version = arg.slice('--version='.length);
      if (!version) {
        throw new Error('--version requires a value');
      }
    } else if (arg === '--out-dir') {
      outDir = argv[++i];
      if (!outDir || outDir.startsWith('--')) {
        throw new Error('--out-dir requires a directory path');
      }
    } else if (arg.startsWith('--out-dir=')) {
      outDir = arg.slice('--out-dir='.length);
      if (!outDir) {
        throw new Error('--out-dir requires a directory path');
      }
    }
  }
  return { version, outDir };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { version, outDir } = parseCliArgs(process.argv.slice(2));
  buildQwenNextBundle({ version, outDir }).catch((error) => {
    console.error('qwen-next bundle failed:', error);
    process.exitCode = 1;
  });
}
