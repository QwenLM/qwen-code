import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = fileURLToPath(new URL('..', import.meta.url));
const mac = process.platform === 'darwin';
const windows = process.platform === 'win32' && process.arch === 'x64';

function run(executable, args, options = {}) {
  const result = spawnSync(executable, args, {
    cwd: desktop,
    stdio: 'inherit',
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      executable + ' failed with ' + (result.signal ?? result.status),
    );
}

function stageRoomPublisher(staging) {
  const service = path.resolve(desktop, '../skydive-service');
  const build = path.join(staging, 'room-build');
  const room = path.join(staging, 'skydive-room');
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error('Run the Skydive build through npm.');

  mkdirSync(build);
  for (const name of ['package.json', 'package-lock.json', 'tsconfig.json']) {
    copyFileSync(path.join(service, name), path.join(build, name));
  }
  cpSync(path.join(service, 'src'), path.join(build, 'src'), {
    recursive: true,
  });
  const installFlags = [
    '--workspaces=false',
    '--include=optional',
    '--ignore-scripts',
    '--no-bin-links',
    '--no-audit',
    '--no-fund',
  ];
  run(process.execPath, [npm, 'ci', '--include=dev', ...installFlags], {
    cwd: build,
  });
  run(
    process.execPath,
    ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json'],
    {
      cwd: build,
    },
  );
  run(process.execPath, [npm, 'prune', '--omit=dev', ...installFlags], {
    cwd: build,
  });

  mkdirSync(path.join(room, 'dist'), { recursive: true });
  copyFileSync(
    path.join(build, 'package.json'),
    path.join(room, 'package.json'),
  );
  for (const name of [
    'action-feedback.js',
    'device-main.js',
    'device.js',
    'protocol.js',
    'room-observation.js',
  ]) {
    copyFileSync(path.join(build, 'dist', name), path.join(room, 'dist', name));
  }
  renameSync(path.join(build, 'node_modules'), path.join(room, 'node_modules'));
  return room;
}

if (!mac && !windows) throw new Error('Build Skydive on macOS or Windows x64.');
if (mac && !path.isAbsolute(process.env.QWEN_SKYDIVE_WEBRTC_ARCHIVE ?? ''))
  throw new Error('Set QWEN_SKYDIVE_WEBRTC_ARCHIVE to the verified archive.');

const target = mac
  ? (process.arch === 'arm64' ? 'aarch64' : 'x86_64') + '-apple-darwin'
  : 'x86_64-pc-windows-msvc';
const bundle = { createUpdaterArtifacts: false };
const config = {
  productName: 'Qwen Code Desktop Skydive',
  identifier: 'com.alibaba.qwen-code.skydive.acceptance',
  bundle,
  plugins: { updater: { endpoints: [] } },
};
const staging = mkdtempSync(path.join(tmpdir(), 'qwen-skydive-bundle-'));

try {
  if (mac) {
    const helper = path.join(staging, 'Skydive.app');
    run('/bin/sh', ['skydive/macos/build-preview.sh', helper]);
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', helper]);
    bundle.macOS = {
      files: { 'Helpers/Skydive.app': helper },
    };
  } else {
    bundle.windows = { nsis: { installerHooks: null } };
    const crate = path.join(desktop, 'skydive/windows');
    const buildRoot = path.join(crate, 'target');
    run(
      'cargo',
      [
        'build',
        '--release',
        '--locked',
        '--target',
        target,
        '--target-dir',
        buildRoot,
      ],
      { cwd: crate },
    );
    bundle.externalBin = ['qwen-skydive-preview', 'qwen-skydive-hotkeys'].map(
      (name) => {
        copyFileSync(
          path.join(buildRoot, target, 'release', name + '.exe'),
          path.join(staging, name + '-' + target + '.exe'),
        );
        return path.join(staging, name);
      },
    );
  }
  run(process.execPath, ['scripts/prepare-runtime.js'], {
    env: { ...process.env, QWEN_DESKTOP_TARGET: target },
  });
  const room = stageRoomPublisher(staging);
  const node = path.join(
    desktop,
    'runtime/qwen-code/node',
    mac ? 'bin/node' : 'node.exe',
  );
  const env =
    windows && process.env.SystemRoot
      ? { SystemRoot: process.env.SystemRoot }
      : {};
  run(
    node,
    [
      '--input-type=module',
      '-e',
      [
        'import "./dist/device.js";',
        'import { VideoSource, VideoFrame, VideoBufferType, dispose } from "@livekit/rtc-node";',
        'const source = new VideoSource(64, 32);',
        'source.captureFrame(new VideoFrame(new Uint8Array(3072), 64, 32, VideoBufferType.NV12));',
        'await dispose();',
      ].join('\n'),
    ],
    { cwd: room, env },
  );
  run(process.execPath, [
    'scripts/prepare-runtime.js',
    '--refresh-checksums',
    room,
  ]);
  bundle.resources = { [room]: 'runtime/skydive-room' };
  run(process.execPath, [
    'node_modules/@tauri-apps/cli/tauri.js',
    'build',
    '--ci',
    '--no-sign',
    '--target',
    target,
    '--bundles',
    mac ? 'app' : 'nsis',
    '--features',
    'skydive-bundle',
    '--config',
    JSON.stringify(config),
  ]);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
