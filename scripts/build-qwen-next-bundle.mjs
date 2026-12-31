/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { wasmLoader } from 'esbuild-plugin-wasm';

function patchOnce(source, from, to) {
  if (source.split(from).length !== 2) {
    throw new Error(`Expected exactly one ${JSON.stringify(from)}.`);
  }
  return source.replace(from, () => to);
}

function isHarnessSource(harnessDir, file) {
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

  return new Map([
    kernelVersion(coreDist),
    kernelVersion(cliDist),
    patched(path.join(coreDist, 'config-service', 'features', 'pdfWasm.js'), [
      'remoteEnabled : false',
      'remoteEnabled : true',
    ]),
    patched(
      path.join(coreDist, 'utils', 'ripgrep.js'),
      // The single-file bundle sits at the package root, two levels above the original module.
      [
        "const packageRoot = path.resolve(__dirname, '../../');",
        "import { resolveNativePlatformBinary } from '@qwen-code/qwen-code-core/utils/native-platform-package.js';\nconst packageRoot = __dirname;",
      ],
      [
        'const npmRipgrepCommand = resolveNpmRipgrepBinary();',
        "const npmRipgrepCommand = resolveNativePlatformBinary(__dirname, 'ripgrep', rgBinaryName);",
      ],
    ),
    patched(
      path.join(coreDist, 'services', 'terminal', 'terminalPtyProcess.js'),
      [
        "requireFromHere.resolve('@lydell/node-pty/package.json')",
        "requireFromHere.resolve('@lydell/node-pty')",
      ],
    ),
    patched(path.join(cliDist, 'ui', 'utils', 'nativeModifierDetector.js'), [
      '../../native-modifiers/',
      './native-modifiers/',
    ]),
  ]);
}

const YOGA_VIRTUAL_MODULES = {
  '#yoga-wasm-loader': path.join('dist', 'binaries', 'yoga-wasm-base64-esm.js'),
  '#yoga-wrap-assembly': path.join('dist', 'src', 'wrapAssembly.js'),
  '#yoga-enums': path.join('dist', 'src', 'generated', 'YGEnums.js'),
};

export function createHarnessPlugin({ rootDir, replacements, unused }) {
  const harnessDir = path.join(rootDir, 'packages', 'harness');
  const coreDir = path.join(harnessDir, 'core');
  const yogaLazyShimPath = path.normalize(
    path.join(harnessDir, 'cli', 'src', 'patches', 'yoga-layout-lazy.ts'),
  );
  let cachedYogaLayoutDir;
  const resolveYogaLayoutDir = () => {
    if (!cachedYogaLayoutDir) {
      const cliRequire = createRequire(
        path.join(harnessDir, 'cli', 'package.json'),
      );
      cachedYogaLayoutDir = path.resolve(
        path.dirname(cliRequire.resolve('yoga-layout')),
        '../..',
      );
    }
    return cachedYogaLayoutDir;
  };

  return {
    name: 'qwen-next-harness',
    setup(build) {
      // Replace yoga-layout's TLA entry with harness's lazy shim so esbuild
      // emits no async __esm wrappers (which deadlock on circular UI imports).
      build.onResolve({ filter: /^yoga-layout$/ }, (args) => {
        if (!isUnderDir(args.resolveDir, harnessDir)) {
          return null;
        }
        return { path: yogaLazyShimPath };
      });

      build.onResolve(
        { filter: /^#yoga-(wasm-loader|wrap-assembly|enums)$/ },
        (args) => ({
          path: path.join(
            resolveYogaLayoutDir(),
            YOGA_VIRTUAL_MODULES[args.path],
          ),
        }),
      );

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
          return { path: createRequire(args.importer).resolve(args.path) };
        },
      );

      build.onLoad({ filter: /[\\/]packages[\\/]harness[\\/]/ }, (args) => {
        const normalized = path.normalize(args.path);
        if (
          normalized !== yogaLazyShimPath &&
          isHarnessSource(harnessDir, args.path)
        ) {
          throw new Error(
            `${args.path} is a source file of harness; only its dist may be bundled.`,
          );
        }
        const contents = replacements.get(normalized);
        if (contents === undefined) return;
        unused.delete(normalized);
        return { contents, loader: 'js', resolveDir: path.dirname(args.path) };
      });
    },
  };
}

export async function buildQwenNextBundle({
  esbuild,
  rootDir,
  version,
  external,
  plugins,
  wasmBinaryPlugin,
}) {
  const outDir = path.join(rootDir, 'dist');
  const harnessDir = path.join(rootDir, 'packages', 'harness');
  const coreDistSrc = path.join(harnessDir, 'core', 'dist', 'src');
  const cliDistSrc = path.join(harnessDir, 'cli', 'dist', 'src');

  if (!existsSync(coreDistSrc) || !existsSync(cliDistSrc)) {
    throw new Error(
      'packages/harness/*/dist not found; run npm run build first',
    );
  }

  const rootRequire = createRequire(path.join(rootDir, 'package.json'));
  const replacements = createHarnessReplacements({ rootDir, version });
  const unused = new Set(replacements.keys());
  const harnessPlugin = createHarnessPlugin({ rootDir, replacements, unused });

  const sharedOptions = {
    bundle: true,
    splitting: false,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'bundle',
    minify: true,
    keepNames: true,
    inject: [path.join(rootDir, 'scripts/esbuild-shims.js')],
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
  };

  await Promise.all([
    esbuild.build({
      ...sharedOptions,
      entryPoints: [path.join(rootDir, 'packages/qwen/src/main.ts')],
      outfile: path.join(outDir, 'qwen-next.js'),
      external: [
        ...external,
        '@silvia-odwyer/photon-node',
        '@crosscopy/clipboard',
        '@crosscopy/clipboard-*',
        'keytar',
      ],
      loader: { '.node': 'file' },
      alias: {
        'is-in-ci': path.join(rootDir, 'packages/cli/src/patches/is-in-ci.ts'),
        'jsonc-parser': rootRequire.resolve('jsonc-parser/lib/esm/main.js'),
        punycode: rootRequire.resolve('punycode/'),
        '@qwen-code/web-templates': path.join(
          rootDir,
          'packages/web-templates/src/index.ts',
        ),
      },
      define: {
        ...sharedOptions.define,
        'process.env.DEV': '"false"',
        'process.env.CLI_VERSION': JSON.stringify(version),
        __CODE_MODE_WORKER__: '"bundled"',
        __PDF_PROCESS__: '"bundled"',
      },
      plugins: [harnessPlugin, ...plugins],
    }),
    esbuild.build({
      ...sharedOptions,
      entryPoints: [path.join(coreDistSrc, 'codemode', 'worker.js')],
      outfile: path.join(outDir, 'codemode-worker.mjs'),
    }),
    esbuild.build({
      ...sharedOptions,
      entryPoints: [path.join(coreDistSrc, 'utils', 'pdfProcessEntry.js')],
      outfile: path.join(outDir, 'pdf-process.mjs'),
      external: ['@silvia-odwyer/photon-node', 'sharp'],
    }),
  ]);

  if (unused.size > 0) {
    throw new Error(
      `Replaced but not loaded in next bundle: ${[...unused].join(', ')}`,
    );
  }
}
