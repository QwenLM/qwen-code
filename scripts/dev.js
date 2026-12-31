#!/usr/bin/env node
/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Development entry point for Qwen Code CLI.
 *
 * Runs the CLI from TypeScript source with prebuilt workspace dependencies.
 * Changes to packages/core or packages/cli are reflected immediately.
 *
 * Usage: npm run dev -- [args]
 * Example: npm run dev -- help
 */

import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  writeFileSync,
  mkdtempSync,
  rmSync,
  existsSync,
  symlinkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
} from 'node:fs';
import { tmpdir, platform } from 'node:os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');

// Options that consume the token after them as their value, so the engine scan
// never reads a value such as `--prompt '--engine=legacy'` as a second
// selector. Mirrors VALUE_OPTIONS in packages/qwen/src/legacy-argv.ts plus the
// -p/--print prompt aliases; kept in step with the identical table in
// scripts/cli-entry.js so both entries parse the same argv the same way.
const VALUE_OPTION_ARGS = new Set(
  `
  -m --model --proxy --reasoning-effort --thinking --thinking-budget
  --context-window --prompt -p --print -i --prompt-interactive -w --cwd
  --config-dir --workspace --permission-mode --messaging-socket-path
  --allowed-mcp-server-names --permission-prompt-tool --attachment -e
  --extensions --plugin-dir --resume-session-at --resume-drops-turn -n --name
  --session-id --delete-session --add-dir -o --output-format -f --input-format
  --max-output-tokens --fake-responses --record-responses --agent --agents
  --append-system-prompt --append-system-prompt-file --system-prompt
  --system-prompt-file --output-style --max-turns --max-model-request-retries
  --mcp-config --setting-sources --enable-builtin-skills --settings --remote
`
    .split(/\s+/)
    .filter(Boolean),
);

export function parseDevEngineArgs(
  rawArgs,
  envEngine = process.env.QWEN_ENGINE,
) {
  let explicitEngine;
  const args = [];
  let afterDoubleDash = false;
  let isOptionValue = false;
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (afterDoubleDash) {
      args.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      args.push(arg);
      continue;
    }
    if (isOptionValue) {
      isOptionValue = false;
      args.push(arg);
      continue;
    }
    if (arg === '--engine' || arg.startsWith('--engine=')) {
      let val;
      if (arg === '--engine') {
        const nextArg = rawArgs[i + 1];
        if (nextArg === undefined || nextArg === '--' || nextArg === '') {
          throw new Error(
            'dev: --engine requires a value (expected "next" or "legacy").',
          );
        }
        val = nextArg;
        i += 1;
      } else {
        val = arg.slice('--engine='.length);
        if (!val) {
          throw new Error(
            'dev: --engine requires a value (expected "next" or "legacy").',
          );
        }
      }
      if (val !== 'next' && val !== 'legacy') {
        throw new Error(
          `dev: invalid --engine value "${val}". Expected "next" or "legacy".`,
        );
      }
      explicitEngine = val;
      continue;
    }
    args.push(arg);
    isOptionValue = VALUE_OPTION_ARGS.has(arg);
  }
  if (explicitEngine === undefined) {
    const trimmedEnv = envEngine?.trim();
    if (trimmedEnv) {
      if (trimmedEnv !== 'next' && trimmedEnv !== 'legacy') {
        throw new Error(
          `dev: invalid QWEN_ENGINE value "${trimmedEnv}". Expected "next" or "legacy".`,
        );
      }
      explicitEngine = trimmedEnv;
    }
  }
  return {
    engine: explicitEngine ?? 'legacy',
    args,
  };
}

function runDev() {
  let engine;
  let devArgs;
  try {
    ({ engine, args: devArgs } = parseDevEngineArgs(process.argv.slice(2)));
  } catch (err) {
    process.stderr.write(
      `${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
    return;
  }

  const cliPackageDir =
    engine === 'next'
      ? join(root, 'packages', 'qwen')
      : join(root, 'packages', 'cli');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8'));

  // Ensure qc-helper bundled skill can find user docs in dev mode.
  // In dev, import.meta.url resolves to the source tree, so the bundled skill
  // directory is packages/core/src/skills/bundled/qc-helper/. We create a
  // symlink from there to docs/users/ so the skill can read docs at runtime.
  const qcHelperDocsLink = join(
    root,
    'packages',
    'core',
    'src',
    'skills',
    'bundled',
    'qc-helper',
    'docs',
  );
  const userDocsTarget = join(root, 'docs', 'users');
  if (existsSync(userDocsTarget) && !existsSync(qcHelperDocsLink)) {
    mkdirSync(dirname(qcHelperDocsLink), { recursive: true });
    try {
      symlinkSync(userDocsTarget, qcHelperDocsLink);
    } catch {
      // Symlink may fail on some systems; non-critical for dev
    }
  }

  // Entry point for the CLI
  const cliEntry =
    engine === 'next'
      ? join(cliPackageDir, 'src', 'main.ts')
      : join(cliPackageDir, 'index.ts');

  // Create a temporary loader file
  const tmpDir = mkdtempSync(join(tmpdir(), 'qwen-dev-'));
  const loaderPath = join(tmpDir, 'loader.mjs');

  const coreDir = join(root, 'packages', 'core');
  const coreSpecifier = '@qwen-code/qwen-code-core';
  const coreSourceUrl = pathToFileURL(join(coreDir, 'index.ts')).href;
  const coreSrcUrl = pathToFileURL(join(coreDir, 'src') + '/').href;

  const coreExports = JSON.parse(
    readFileSync(join(coreDir, 'package.json'), 'utf-8'),
  ).exports;

  const coreSubpathSourceUrls = {};
  for (const [subpath, conditions] of Object.entries(coreExports ?? {})) {
    const distEntry = conditions?.import;
    // Skips the root (handled below) and the string-valued entries — `./dist/*`,
    // `./src/*`, `./package.json` — whose target is not one fixed source file.
    if (subpath === '.' || typeof distEntry !== 'string') continue;
    if (!distEntry.startsWith('./dist/')) continue;
    const sourcePath = join(
      coreDir,
      distEntry.slice('./dist/'.length).replace(/\.js$/, '.ts'),
    );
    if (existsSync(sourcePath)) {
      coreSubpathSourceUrls[`${coreSpecifier}/${subpath.slice(2)}`] =
        pathToFileURL(sourcePath).href;
    }
  }

  // Shared node_modules may resolve the bridge from another checkout. Keep the
  // daemon and its ACP children on this checkout's protocol without a build.
  const bridgeDir = join(root, 'packages', 'acp-bridge');
  // `?? {}` rather than a bare read: a manifest without an `exports` map means
  // there is nothing to remap, and `Object.entries(undefined)` would throw at
  // module load — taking the launcher down for every caller, not just this
  // remapping.
  const bridgeExports =
    JSON.parse(readFileSync(join(bridgeDir, 'package.json'), 'utf-8'))
      .exports ?? {};
  for (const [subpath, conditions] of Object.entries(bridgeExports)) {
    const entry = conditions?.import;
    if (typeof entry !== 'string' || !entry.startsWith('./dist/')) continue;
    const sourcePath = join(
      bridgeDir,
      'src',
      entry.slice('./dist/'.length).replace(/\.js$/, '.ts'),
    );
    if (!existsSync(sourcePath)) continue;
    const specifier =
      subpath === '.'
        ? '@qwen-code/acp-bridge'
        : `@qwen-code/acp-bridge/${subpath.slice(2)}`;
    coreSubpathSourceUrls[specifier] = pathToFileURL(sourcePath).href;
  }

  // Keep shared worktree installs from mixing another checkout's channel build.
  for (const name of readdirSync(join(root, 'packages', 'channels'))) {
    const directory = join(root, 'packages', 'channels', name);
    const manifest = join(directory, 'package.json');
    const entry = join(directory, 'src', 'index.ts');
    if (!existsSync(manifest) || !existsSync(entry)) continue;
    const channel = JSON.parse(readFileSync(manifest, 'utf8'));
    coreSubpathSourceUrls[channel.name] = pathToFileURL(entry).href;
  }

  coreSubpathSourceUrls['@qwen-code/channel-base/markdown-chunks'] =
    pathToFileURL(
      join(root, 'packages/channels/base/src/markdown-chunks.ts'),
    ).href;

  const harnessWildcardRoots = [];
  if (engine === 'next') {
    for (const [pkgName, dirName] of [
      ['@qwen-code/core', 'core'],
      ['@qwen-code/cli', 'cli'],
      ['@qwen-code/resource', 'resource'],
    ]) {
      const pkgDir = join(root, 'packages', 'harness', dirName);
      const manifestPath = join(pkgDir, 'package.json');
      const pkgExports =
        JSON.parse(readFileSync(manifestPath, 'utf-8')).exports ?? {};
      for (const [subpath, conditions] of Object.entries(pkgExports)) {
        const entry =
          typeof conditions === 'string'
            ? conditions
            : (conditions?.default ?? conditions?.import);
        if (subpath === './*') {
          if (entry === './*') {
            harnessWildcardRoots.push([
              `${pkgName}/`,
              pathToFileURL(pkgDir + '/').href,
            ]);
          }
          continue;
        }
        if (typeof entry !== 'string' || !entry.startsWith('./')) continue;
        const specifier =
          subpath === '.' ? pkgName : `${pkgName}/${subpath.slice(2)}`;
        coreSubpathSourceUrls[specifier] = pathToFileURL(
          join(pkgDir, entry.slice(2)),
        ).href;
      }
    }
  }

  // Packages imported by deep path (`<package>/<path under src>.js`), each with
  // its source directory.
  const deepSourceRoots = [
    [`${coreSpecifier}/`, coreSrcUrl],
    [
      '@qwen-code/serve/',
      pathToFileURL(join(root, 'packages', 'serve', 'src') + '/').href,
    ],
    [
      '@qwen-code/settings/',
      pathToFileURL(join(root, 'packages', 'settings', 'src') + '/').href,
    ],
    [
      '@qwen-code/acp-protocol/',
      pathToFileURL(join(root, 'packages', 'acp-protocol', 'src') + '/').href,
    ],
  ];

  const loaderCode = `
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const coreSourceUrl = '${coreSourceUrl}';
const coreSubpathSourceUrls = ${JSON.stringify(coreSubpathSourceUrls, null, 2)};
const deepSourceRoots = ${JSON.stringify(deepSourceRoots)};
const harnessWildcardRoots = ${JSON.stringify(harnessWildcardRoots)};

export function resolve(specifier, context, nextResolve) {
  const url =
    specifier === '${coreSpecifier}'
      ? coreSourceUrl
      : coreSubpathSourceUrls[specifier];
  if (url) {
    return {
      shortCircuit: true,
      url,
      format: url.endsWith('.json') ? 'json' : 'module',
    };
  }
  for (const [prefix, pkgRootUrl] of harnessWildcardRoots) {
    if (!specifier.startsWith(prefix)) continue;
    const sub = specifier.slice(prefix.length);
    const candidate = new URL(sub, pkgRootUrl);
    if (existsSync(fileURLToPath(candidate))) {
      return {
        shortCircuit: true,
        url: candidate.href,
        format: candidate.href.endsWith('.json') ? 'json' : 'module',
      };
    }
  }
  for (const [prefix, srcUrl] of deepSourceRoots) {
    if (!specifier.startsWith(prefix)) continue;
    // Deep paths mirror the package's src; leave missing files to Node.
    const sub = specifier.slice(prefix.length).replace(/\\.js$/, '');
    for (const ext of ['.ts', '.tsx']) {
      const candidate = new URL(sub + ext, srcUrl);
      if (existsSync(fileURLToPath(candidate))) {
        return { shortCircuit: true, url: candidate.href, format: 'module' };
      }
    }
  }
  return nextResolve(specifier, context);
}
`;

  writeFileSync(loaderPath, loaderCode);

  // Create the register script that uses the new register() API
  const registerPath = join(tmpDir, 'register.mjs');
  const loaderUrl = pathToFileURL(loaderPath).href;
  const registerCode = `
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

register('${loaderUrl}', pathToFileURL('./'));
`;
  writeFileSync(registerPath, registerCode);

  // Preserve existing NODE_OPTIONS (e.g. VS Code debugger injects --inspect flags via NODE_OPTIONS)
  const existingNodeOptions = process.env.NODE_OPTIONS || '';
  const localTsxEsm = join(
    root,
    'node_modules',
    'tsx',
    'dist',
    'esm',
    'index.mjs',
  );
  const localTsxEsmUrl = pathToFileURL(localTsxEsm).href;
  const tsxImportFlag =
    existsSync(localTsxEsm) && !existingNodeOptions.includes(localTsxEsmUrl)
      ? `--import ${localTsxEsmUrl}`
      : '';
  const importFlag = `--import ${pathToFileURL(registerPath).href}`;

  const env = {
    ...process.env,
    DEV: 'true',
    QWEN_ENGINE: engine,
    // Report the real package version (like scripts/start.js) so the UI shows
    // e.g. "v0.19.4" instead of "dev". DEV=true / NODE_ENV=development remain
    // the signals that distinguish a dev build.
    CLI_VERSION: pkg.version,
    NODE_ENV: 'development',
    NODE_OPTIONS: [
      existingNodeOptions,
      '--expose-gc',
      tsxImportFlag,
      importFlag,
    ]
      .filter(Boolean)
      .join(' ')
      .trim(),
    // The entry a `qwen …` subprocess should call to reach THIS build — without
    // it, a skill that shells out to `qwen` gets whatever PATH resolves, which
    // on a dev machine is routinely an older global install. Assignment, not
    // `??` or `||=`: an inherited value is another session's CLI (a dev CLI
    // started from inside an outer qwen session's shell — the usual dogfooding
    // flow), and honouring it re-points every subprocess at the outer build —
    // the same skew, one level up, and silent. Each entry stamps itself; nested
    // sessions each call their own build. This one line also covers
    // `npm run dev:daemon`, which launches serve through this file.
    QWEN_CODE_CLI: fileURLToPath(import.meta.url),
  };

  // On Windows, use tsx.cmd; on Unix, use tsx directly
  const isWin = platform() === 'win32';
  const tsxBinName = isWin ? 'tsx.cmd' : 'tsx';
  const localTsxCli = join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const localTsxCmd = join(root, 'node_modules', '.bin', tsxBinName);
  const hasLocalTsxCli = existsSync(localTsxCli);
  const tsxCmd = hasLocalTsxCli
    ? process.execPath
    : existsSync(localTsxCmd)
      ? localTsxCmd
      : tsxBinName;
  const tsxArgs = [
    ...(hasLocalTsxCli ? [localTsxCli] : []),
    '--tsconfig',
    join(cliPackageDir, 'tsconfig.json'),
    cliEntry,
    ...devArgs,
  ];
  const useShell = isWin && !hasLocalTsxCli;

  const child = spawn(tsxCmd, tsxArgs, {
    stdio: 'inherit',
    env,
    cwd: process.cwd(),
    shell: useShell, // Needed only when falling back to tsx.cmd on Windows.
  });

  child.on('error', (err) => {
    console.error('Failed to start dev server:', err.message);
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
    process.exit(1);
  });

  child.on('close', (code, signal) => {
    // Cleanup temp directory
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
    // A signal-killed child reports `code === null`, and `code ?? 0` read that
    // as success. This launcher is a QWEN_CODE_CLI entry now: a review gate
    // command OOM-killed mid-run must not come back green. Re-raise the signal
    // the way cli-entry.js does, so the caller sees the same death; fall back
    // to a non-zero exit if the signal cannot be re-raised.
    if (signal) {
      try {
        process.kill(process.pid, signal);
        return;
      } catch {
        process.exit(1);
      }
    }
    process.exit(code ?? 1);
  });
}

if (
  typeof process.argv[1] === 'string' &&
  /(?:^|[/\\])dev\.js$/.test(process.argv[1])
) {
  runDev();
}
