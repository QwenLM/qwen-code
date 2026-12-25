#!/usr/bin/env node

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveLogRoot, sliceNewLog } from './resolve-log-root.js';
import {
  verifyBundledRipgrep,
  verifyRuntimeIntegrity,
} from './runtime-smoke-checks.js';
import {
  findLinuxInstallers,
  findRuntimeRoot,
  parseInstallerArgs,
  verifyAppImageClosure,
  verifyRpmDependencies,
  verifyExtractedRuntime,
} from './smoke-linux-installers.js';

const packageDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const repoRoot = path.resolve(packageDir, '../..');
const manifestScript = path.join(
  repoRoot,
  '.github',
  'scripts',
  'create-desktop-update-manifest.mjs',
);
const electronBridgeScript = path.join(
  repoRoot,
  '.github',
  'scripts',
  'create-electron-bridge-manifest.mjs',
);
const versionScript = path.join(packageDir, 'scripts', 'version.js');
const tauriConfig = JSON.parse(
  fs.readFileSync(
    path.join(packageDir, 'src-tauri', 'tauri.conf.json'),
    'utf8',
  ),
);

const root = fs.mkdtempSync(
  path.join(os.tmpdir(), 'qwen-desktop-release-test-'),
);
try {
  const canSpawnShebang = probeShebangExecution(path.join(root, 'exec-probe'));
  testBootstrapBridgeConfiguration();
  testZoomHotkeyScript();
  await testBootstrapWorkspaceVisibility();
  testLegacyApplicationIdentity();
  testWindowsInstallerStopsBundledRuntime();
  testElectronBridgeWorkflow();
  testReleaseMatrixCoversUpdaterPlatforms();
  testLinuxReleaseLegsHaveGlibcContracts();
  testDesktopReleaseSigningWorkflow();
  testDesktopReleaseHardening();
  testImmutableRuntimePatchelf(path.join(root, 'patchelf'), canSpawnShebang);
  testLinuxInstallerSmokeDiscovery(path.join(root, 'linux-installers'));
  testLinuxInstallerSmokeArguments();
  testRpmDependencyVerification();
  testAppImageDependencyClosure(
    path.join(root, 'appimage-closure'),
    canSpawnShebang,
  );
  testRuntimeSmokeChecks(path.join(root, 'runtime-smoke'), canSpawnShebang);
  testRuntimeTargetMappings();
  testUpdaterMirrorConfiguration();
  testResolveLogRoot();
  testSliceNewLog();
  testUpdateManifest(path.join(root, 'manifest'));
  testElectronBridgeManifest(path.join(root, 'electron-bridge'));
  testVersionSynchronization(path.join(root, 'version'));
  testRuntimePreparation(path.join(root, 'runtime'));
  console.log('Desktop release helper checks passed.');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

function probeShebangExecution(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '#!/usr/bin/env sh\nexit 0\n');
  fs.chmodSync(file, 0o755);
  const result = spawnSync(file, [], { stdio: 'ignore' });
  return !result.error && result.status === 0;
}

async function testBootstrapWorkspaceVisibility() {
  const bootstrapHtml = fs.readFileSync(
    path.join(packageDir, 'bootstrap', 'index.html'),
    'utf8',
  );
  assert.match(bootstrapHtml, /class="mark" src="qwen-code-logo\.svg"/);
  assert.ok(
    fs.existsSync(path.join(packageDir, 'bootstrap', 'qwen-code-logo.svg')),
    'The bootstrap splash mark must ship with the frontendDist directory.',
  );
  assert.doesNotMatch(bootstrapHtml, /class="mark">Q</);
  const reducedMotionBlock = bootstrapHtml.match(
    /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)(?:@media|<\/style>)/,
  );
  assert.ok(
    reducedMotionBlock,
    'The bootstrap splash must keep a reduced-motion media block.',
  );
  for (const centeringRule of [
    /body\[data-state='starting'\] \.brand \{[^}]*justify-content: center;[^}]*\}/,
    /body\[data-state='starting'\] \.status \{[^}]*text-align: center;[^}]*\}/,
  ]) {
    assert.match(
      reducedMotionBlock[1],
      centeringRule,
      'The reduced-motion startup view must keep the logo and status text on the same horizontal center.',
    );
  }
  assert.match(
    bootstrapHtml,
    /#error \{[^}]*max-height:\s*\d+px;[^}]*overflow:\s*auto;/,
    'The bootstrap error log must scroll in place so long crash output cannot push action buttons off-screen.',
  );
  assert.match(
    bootstrapHtml,
    /id="download"/,
    'The bootstrap markup must keep the #download button: bootstrap.js wires its click listener at load time.',
  );
  const runtimeSource = fs.readFileSync(
    path.join(packageDir, 'src-tauri', 'src', 'runtime.rs'),
    'utf8',
  );
  assert.match(
    runtimeSource,
    /let mut child = spawn_runtime_group\(&mut command\)/,
    'DesktopRuntime::start must spawn the runtime through the hidden-console helper.',
  );
  const primary = await createBootstrapHarness();
  const { body, commands, element, listeners, resolveBootstrapState } = primary;

  listeners['runtime-starting']({
    payload: '/Users/example/Projects/qwen-code',
  });
  assert.equal(body.dataset.state, 'starting');
  assert.equal(element('#workspace').hidden, true);

  listeners['runtime-failed']({ payload: 'runtime failed' });
  assert.equal(body.dataset.state, 'error');
  assert.equal(element('#workspace').hidden, false);
  assert.equal(
    element('#workspace').textContent,
    '/Users/example/Projects/qwen-code',
  );
  await element('#logs').listeners.click();
  assert.equal(element('#workspace').hidden, false);

  element('#retry').listeners.click();
  assert.equal(commands.at(-1), 'restart_runtime');
  assert.equal(body.dataset.state, 'starting');
  assert.equal(element('#workspace').hidden, true);

  resolveBootstrapState({
    desktopVersion: '0.2.0',
    status: 'starting',
    workspace: '/Users/example/Documents',
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(element('#title').textContent, 'Restarting Qwen Code');
  assert.equal(
    element('#workspace').hidden,
    true,
    'A stale bootstrap snapshot must not overwrite a newer recovery action.',
  );

  const failed = await createBootstrapHarness();
  failed.listeners['runtime-failed']({ payload: 'runtime failed' });
  failed.resolveBootstrapState({
    desktopVersion: '0.2.0',
    status: 'idle',
    workspace: '/Users/example/Documents/Qwen',
    error: 'runtime failed',
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(failed.element('#workspace').hidden, false);
  assert.equal(
    failed.element('#workspace').textContent,
    '/Users/example/Documents/Qwen',
  );

  const cancelled = await createBootstrapHarness();
  cancelled.listeners['runtime-starting']({
    payload: '/Users/example/Documents/Qwen',
  });
  cancelled.listeners['runtime-failed']({ payload: 'runtime failed' });
  await cancelled.element('#choose').listeners.click();
  assert.equal(cancelled.body.dataset.state, 'idle');
  assert.equal(cancelled.element('#workspace').hidden, false);
  assert.equal(
    cancelled.element('#workspace').textContent,
    '/Users/example/Documents/Qwen',
  );

  // When an Intel (x64) build runs under Rosetta 2 on Apple Silicon and the
  // bundled runtime fails to start, the bootstrap screen guides the user to
  // download the native Apple Silicon build — both when failure arrives via an
  // event before bootstrap_state resolves and when it arrives via the initial
  // snapshot.
  const rosettaEarlyFailure = await createBootstrapHarness();
  rosettaEarlyFailure.listeners['runtime-failed']({
    payload: {
      message: 'Check failed: 12 == (*__error()).',
      kind: 'rosetta-mismatch',
    },
  });
  assert.equal(
    rosettaEarlyFailure.element('#title').textContent,
    'Intel version installed on Apple Silicon',
  );
  assert.equal(rosettaEarlyFailure.element('#download').hidden, false);
  rosettaEarlyFailure.resolveBootstrapState({
    desktopVersion: '0.2.0',
    status: 'idle',
    workspace: '/Users/example/Documents/Qwen',
    error: 'Check failed: 12 == (*__error()).',
    errorKind: 'rosetta-mismatch',
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    rosettaEarlyFailure.element('#title').textContent,
    'Intel version installed on Apple Silicon',
  );
  assert.match(
    rosettaEarlyFailure.element('#detail').textContent,
    /Rosetta 2.*Apple Silicon \(arm64\)/,
  );
  assert.equal(rosettaEarlyFailure.element('#download').hidden, false);
  assert.equal(rosettaEarlyFailure.element('#choose').hidden, false);
  assert.equal(rosettaEarlyFailure.element('#retry').hidden, false);
  assert.equal(
    rosettaEarlyFailure.element('#error').textContent,
    'Check failed: 12 == (*__error()).',
  );
  await rosettaEarlyFailure.element('#download').listeners.click();
  assert.equal(rosettaEarlyFailure.commands.at(-1), 'open_download_page');

  const rosettaSnapshotFailure = await createBootstrapHarness();
  rosettaSnapshotFailure.resolveBootstrapState({
    desktopVersion: '0.2.0',
    status: 'idle',
    workspace: '/Users/example/Documents/Qwen',
    error: 'runtime failed',
    errorKind: 'rosetta-mismatch',
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    rosettaSnapshotFailure.element('#title').textContent,
    'Intel version installed on Apple Silicon',
  );
  assert.equal(rosettaSnapshotFailure.element('#download').hidden, false);
  assert.equal(rosettaSnapshotFailure.element('#choose').hidden, false);
  assert.equal(rosettaSnapshotFailure.element('#retry').hidden, false);

  const genericSnapshotFailure = await createBootstrapHarness();
  genericSnapshotFailure.resolveBootstrapState({
    desktopVersion: '0.2.0',
    status: 'idle',
    workspace: '/Users/example/Documents/Qwen',
    error: 'runtime failed',
    errorKind: 'generic',
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    genericSnapshotFailure.element('#title').textContent,
    'Qwen Code could not start',
  );
  assert.equal(genericSnapshotFailure.element('#download').hidden, true);
  assert.equal(genericSnapshotFailure.element('#choose').hidden, false);
  assert.equal(genericSnapshotFailure.element('#retry').hidden, false);

  // A generic (e.g. workspace) failure keeps the generic card and the recovery
  // buttons (R1-1).
  const genericEventFailure = await createBootstrapHarness();
  genericEventFailure.listeners['runtime-failed']({
    payload: {
      message: 'EACCES: permission denied, mkdir ~/Documents/Qwen',
      kind: 'generic',
    },
  });
  genericEventFailure.resolveBootstrapState({
    desktopVersion: '0.2.0',
    status: 'idle',
    workspace: '/Users/example/Documents/Qwen',
    error: 'EACCES: permission denied, mkdir ~/Documents/Qwen',
    errorKind: 'generic',
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    genericEventFailure.element('#title').textContent,
    'Qwen Code could not start',
  );
  assert.equal(genericEventFailure.element('#download').hidden, true);
  assert.equal(genericEventFailure.element('#choose').hidden, false);
  assert.equal(genericEventFailure.element('#retry').hidden, false);

  // A failed "Open logs" click must keep the download button and recovery
  // buttons available on the Rosetta card (R1-2).
  const rosettaLogsFailure = await createBootstrapHarness();
  rosettaLogsFailure.listeners['runtime-failed']({
    payload: {
      message: 'Check failed: 12 == (*__error()).',
      kind: 'rosetta-mismatch',
    },
  });
  rosettaLogsFailure.resolveBootstrapState({
    desktopVersion: '0.2.0',
    status: 'idle',
    workspace: '/Users/example/Documents/Qwen',
    error: 'Check failed: 12 == (*__error()).',
    errorKind: 'rosetta-mismatch',
  });
  await new Promise((resolve) => setImmediate(resolve));
  await rosettaLogsFailure.element('#logs').listeners.click();
  assert.equal(
    rosettaLogsFailure.element('#title').textContent,
    'Logs could not open',
  );
  assert.match(
    rosettaLogsFailure.element('#error').textContent,
    /Check failed: 12 == \(\*__error\(\)\)\./,
  );
  assert.match(
    rosettaLogsFailure.element('#error').textContent,
    /no file handler/,
  );
  assert.equal(rosettaLogsFailure.element('#download').hidden, false);
  assert.equal(rosettaLogsFailure.element('#retry').hidden, false);
  assert.equal(rosettaLogsFailure.element('#choose').hidden, false);

  // Cancelling the workspace picker from the Rosetta card clears the prior
  // error kind so a later failed "Open logs" click does not re-show the
  // download button (F4).
  const rosettaCancelThenLogs = await createBootstrapHarness();
  rosettaCancelThenLogs.listeners['runtime-failed']({
    payload: {
      message: 'Check failed: 12 == (*__error()).',
      kind: 'rosetta-mismatch',
    },
  });
  rosettaCancelThenLogs.resolveBootstrapState({
    desktopVersion: '0.2.0',
    status: 'idle',
    workspace: '/Users/example/Documents/Qwen',
    error: 'Check failed: 12 == (*__error()).',
    errorKind: 'rosetta-mismatch',
  });
  await new Promise((resolve) => setImmediate(resolve));
  await rosettaCancelThenLogs.element('#choose').listeners.click();
  assert.equal(rosettaCancelThenLogs.body.dataset.state, 'idle');
  await rosettaCancelThenLogs.element('#logs').listeners.click();
  assert.equal(
    rosettaCancelThenLogs.element('#title').textContent,
    'Logs could not open',
  );
  assert.equal(rosettaCancelThenLogs.element('#download').hidden, true);
  assert.equal(rosettaCancelThenLogs.element('#retry').hidden, false);
  assert.equal(rosettaCancelThenLogs.element('#choose').hidden, false);

  // Conversely, when showing a generic failure, a failed "Open logs" click
  // must NOT switch the card to the download guidance or hide Retry/Choose
  // (R3-1).
  const genericLogsFailure = await createBootstrapHarness();
  genericLogsFailure.listeners['runtime-failed']({
    payload: {
      message: 'EACCES: permission denied, mkdir ~/Documents/Qwen',
      kind: 'generic',
    },
  });
  genericLogsFailure.resolveBootstrapState({
    desktopVersion: '0.2.0',
    status: 'idle',
    workspace: '/Users/example/Documents/Qwen',
    error: 'EACCES: permission denied, mkdir ~/Documents/Qwen',
    errorKind: 'generic',
  });
  await new Promise((resolve) => setImmediate(resolve));
  await genericLogsFailure.element('#logs').listeners.click();
  assert.equal(
    genericLogsFailure.element('#title').textContent,
    'Logs could not open',
  );
  assert.equal(genericLogsFailure.element('#download').hidden, true);
  assert.equal(genericLogsFailure.element('#retry').hidden, false);
  assert.equal(genericLogsFailure.element('#choose').hidden, false);

  // A failed download keeps the crash output and shows the release address
  // instead of repainting them away (R1-4).
  const rosettaDownloadFailure = await createBootstrapHarness({
    rejectDownload: true,
  });
  rosettaDownloadFailure.listeners['runtime-failed']({
    payload: {
      message: 'Check failed: 12 == (*__error()).',
      kind: 'rosetta-mismatch',
    },
  });
  rosettaDownloadFailure.resolveBootstrapState({
    desktopVersion: '0.2.0',
    status: 'idle',
    workspace: '/Users/example/Documents/Qwen',
    error: 'Check failed: 12 == (*__error()).',
    errorKind: 'rosetta-mismatch',
  });
  await new Promise((resolve) => setImmediate(resolve));
  await rosettaDownloadFailure.element('#download').listeners.click();
  assert.match(
    rosettaDownloadFailure.element('#error').textContent,
    /Check failed: 12 == \(\*__error\(\)\)\./,
  );
  assert.match(
    rosettaDownloadFailure.element('#error').textContent,
    /releases\/tag\/desktop-latest/,
  );
  assert.equal(rosettaDownloadFailure.element('#download').hidden, false);

  // A pending update must not offer reinstalling the same x64 build on the
  // Rosetta card, but stays available elsewhere (R1-5).
  const rosettaUpdate = await createBootstrapHarness();
  rosettaUpdate.listeners['runtime-failed']({
    payload: {
      message: 'Check failed: 12 == (*__error()).',
      kind: 'rosetta-mismatch',
    },
  });
  rosettaUpdate.resolveBootstrapState({
    desktopVersion: '0.2.0',
    status: 'idle',
    workspace: '/Users/example/Documents/Qwen',
    error: 'Check failed: 12 == (*__error()).',
    errorKind: 'rosetta-mismatch',
  });
  await new Promise((resolve) => setImmediate(resolve));
  rosettaUpdate.listeners['update-available']({ payload: '0.28.4' });
  assert.equal(rosettaUpdate.element('#update').hidden, true);
  const plainUpdate = await createBootstrapHarness();
  plainUpdate.resolveBootstrapState({
    desktopVersion: '0.2.0',
    status: 'idle',
    workspace: '/Users/example/Documents/Qwen',
    error: null,
    errorKind: null,
  });
  await new Promise((resolve) => setImmediate(resolve));
  plainUpdate.listeners['update-available']({ payload: '0.28.4' });
  assert.equal(plainUpdate.element('#update').hidden, false);
}

async function createBootstrapHarness({ rejectDownload = false } = {}) {
  const elements = {};
  const element = (selector) => {
    elements[selector] ??= {
      addEventListener(event, listener) {
        this.listeners ??= {};
        this.listeners[event] = listener;
      },
      style: {},
    };
    return elements[selector];
  };
  const listeners = {};
  const commands = [];
  const body = { dataset: {} };
  let resolveBootstrapState;
  const tauri = {
    core: {
      invoke: async (command) => {
        commands.push(command);
        if (command === 'bootstrap_state') {
          return new Promise((resolve) => {
            resolveBootstrapState = resolve;
          });
        }
        if (command === 'open_download_page') {
          if (rejectDownload) {
            throw new Error(
              'Failed to open download page: no handler. Open https://github.com/QwenLM/qwen-code/releases/tag/desktop-latest in your browser.',
            );
          }
          return undefined;
        }
        if (command === 'open_logs') throw new Error('no file handler');
        if (command === 'choose_workspace') return null;
        if (command === 'restart_runtime') return new Promise(() => {});
        throw new Error(`Unexpected desktop command: ${command}`);
      },
    },
    event: {
      listen: async (event, listener) => {
        listeners[event] = listener;
      },
    },
  };
  vm.runInNewContext(
    fs.readFileSync(path.join(packageDir, 'bootstrap', 'bootstrap.js'), 'utf8'),
    {
      document: { body, querySelector: element },
      window: { __TAURI__: tauri },
    },
    { timeout: 5000 },
  );
  await new Promise((resolve) => setImmediate(resolve));
  return {
    body,
    commands,
    element,
    listeners,
    resolveBootstrapState: (state) => resolveBootstrapState(state),
  };
}

function testLegacyApplicationIdentity() {
  const config = JSON.parse(
    fs.readFileSync(
      path.join(packageDir, 'src-tauri', 'tauri.conf.json'),
      'utf8',
    ),
  );
  assert.equal(config.productName, 'Qwen Code Desktop');
  assert.equal(config.identifier, 'com.alibaba.qwen-code');
  assert.equal(
    config.bundle.windows.nsis.installerHooks,
    'windows/electron-migration.nsh',
  );
  const migrationHook = fs.readFileSync(
    path.join(packageDir, 'src-tauri', 'windows', 'electron-migration.nsh'),
    'utf8',
  );
  assert.match(migrationHook, /Software\\821b18a9-7c63-5bb4-9e20-51ba63d5ecc3/);
  assert.match(migrationHook, /!macro NSIS_HOOK_PREINSTALL/);
  assert.match(
    migrationHook,
    /StrCpy \$R1 \$R1 17\s*\n\s*\$\{If\} \$R0 != ""\s*\n\s*\$\{AndIf\} \$R1 == "Qwen Code Desktop"/,
  );
  assert.match(
    migrationHook,
    /\$\{AndIf\} \$\{FileExists\} "\$R0\\Uninstall Qwen Code Desktop\.exe"/,
  );
  assert.match(
    migrationHook,
    /ExecWait '"\$R0\\Uninstall Qwen Code Desktop\.exe" \/currentuser \/S --updated _\?=\$R0'/,
  );
  assert.match(migrationHook, /\$\{If\} \$R2 != 0\s*\n\s*Abort/);
}

function testWindowsInstallerStopsBundledRuntime() {
  const hook = fs.readFileSync(
    path.join(packageDir, 'src-tauri', 'windows', 'electron-migration.nsh'),
    'utf8',
  );
  const macroBody = (name) => {
    const match = hook.match(
      new RegExp(`!macro ${name}\\s([\\s\\S]*?)!macroend`),
    );
    assert.ok(match, `${name} must define the installer step`);
    return match[1];
  };
  // An update driven by a build that predates the app-side runtime stop can
  // only be unlocked by the installer, and the pre-install stage is the only
  // hook that runs before the copy stage (#15933).
  assert.match(
    macroBody('NSIS_HOOK_PREINSTALL'),
    /!insertmacro StopBundledRuntime/,
  );
  assert.ok(
    hook.indexOf('!macro StopBundledRuntime') <
      hook.indexOf('!insertmacro StopBundledRuntime'),
    'StopBundledRuntime must be defined before the hook inserts it',
  );
  const stop = macroBody('StopBundledRuntime');
  assert.match(
    stop,
    /StrCpy \$R0 "\$INSTDIR\\runtime\\qwen-code\\node\\node\.exe"/,
  );
  // Matching the image path, not the process name, is what keeps a node.exe
  // the user runs elsewhere alive; a name-only kill has to redden the gate.
  assert.match(stop, /Get-CimInstance Win32_Process/);
  assert.match(
    stop,
    /\$\$_\.ExecutablePath\.StartsWith\(\$\$root,\[StringComparison\]::OrdinalIgnoreCase\)/,
  );
  assert.match(stop, /Stop-Process -Id \$\$_\.ProcessId -Force/);
  assert.doesNotMatch(stop, /KillProcess|taskkill/i);
  // Killing is not unlocking: the step has to wait for the image to become
  // writable instead of running into the copy while a handle lingers.
  assert.match(
    stop,
    /\[IO\.File\]::Open\(\$\$exe,\[IO\.FileMode\]::Open,\[IO\.FileAccess\]::Write,/,
  );
  assert.match(stop, /if\(\$\$locked\)\{exit 1\}/);
  // Only an explicit zero continues. A lock that survives the wait, or
  // nsExec failing to run PowerShell, must abort before the copy rather than
  // falling through to the Ignore dialog. The message gives the user an
  // actionable recovery path; a silent install must not show a dialog.
  assert.match(
    stop,
    /\$\{If\} \$R1 != "0"\s*\n\s*\$\{If\} \$\{Silent\}\s*\n\s*Abort\s*\n\s*\$\{Else\}\s*\n\s*Abort "/,
  );
}

function testElectronBridgeWorkflow() {
  const workflow = fs.readFileSync(
    path.join(repoRoot, '.github', 'workflows', 'desktop-release.yml'),
    'utf8',
  );
  assert.match(workflow, /^ {6}electron_bridge:$/m);
  assert.match(workflow, /create-electron-bridge-manifest\.mjs/);
  assert.match(workflow, /macos:latest-mac\.yml/);
  assert.match(workflow, /windows:latest\.yml/);
  assert.match(workflow, /linux:latest-linux\.yml/);
  assert.match(
    workflow,
    /windows_installers=\(release-assets\/\*-setup\.exe\)/,
  );
  assert.match(
    workflow,
    /linux_appimages=\(release-assets\/\*_amd64\.AppImage\)/,
  );
  assert.match(workflow, /^\s+release-assets\/latest\.yml$/m);
  assert.match(workflow, /^\s+release-assets\/latest-linux\.yml$/m);
  assert.match(workflow, /^\s+"\$\{windows_installers\[0\]\}"$/m);
  assert.match(workflow, /^\s+"\$\{linux_appimages\[0\]\}"$/m);
  assert.match(
    workflow,
    /if \[ "\$ELECTRON_BRIDGE" = 'true' \]; then\s+echo "::error::Electron bridge \$RELEASE_VERSION cannot replace newer stable feed \$current\."\s+exit 1/,
  );
  for (const artifact of [
    'Qwen-Code-Desktop-arm64.zip',
    'Qwen-Code-Desktop-x64.zip',
    'Qwen-Code-Desktop-arm64.dmg',
    'Qwen-Code-Desktop-x64.dmg',
  ]) {
    assert.match(workflow, new RegExp(artifact.replaceAll('.', '\\.')));
  }
}

function testReleaseMatrixCoversUpdaterPlatforms() {
  const workflow = fs.readFileSync(
    path.join(repoRoot, '.github', 'workflows', 'desktop-release.yml'),
    'utf8',
  );
  const manifestSource = fs.readFileSync(manifestScript, 'utf8');
  // The matrix speaks in rust targets and the updater feed in Tauri's
  // `${os}-${arch}` keys, so this table is the only thing tying them together.
  // A leg nobody taught the manifest about still ships its artifact while the
  // feed omits it, and nothing downstream fails loudly: that is how an arm64
  // Linux installer ends up pulling the x86_64 AppImage (#12806).
  const updaterPlatformByRustTarget = {
    'aarch64-apple-darwin': 'darwin-aarch64',
    'x86_64-apple-darwin': 'darwin-x86_64',
    'x86_64-pc-windows-msvc': 'windows-x86_64',
    'x86_64-unknown-linux-gnu': 'linux-x86_64',
    'aarch64-unknown-linux-gnu': 'linux-aarch64',
  };
  const built = new Set();
  for (const [, target] of workflow.matchAll(
    /^ +rust_target: '([^']+)'\s*$/gm,
  )) {
    const platform = updaterPlatformByRustTarget[target];
    assert.ok(
      platform,
      `build matrix target ${target} has no updater platform mapping`,
    );
    built.add(platform);
  }
  assert.ok(built.size > 0, 'the build matrix must declare rust targets');
  // Keyed on the `[platform, selectArtifact(` entry shape, so commenting out
  // one of the multi-line entries stops it counting as published.
  const published = new Set();
  for (const [, platform] of manifestSource.matchAll(
    /\[\s*'((?:darwin|linux|windows)-(?:x86_64|aarch64))'\s*,/g,
  )) {
    published.add(platform);
  }
  assert.deepEqual(
    [...built].sort(),
    [...published].sort(),
    'every build matrix leg needs an updater feed entry, and every feed entry ' +
      'needs a leg that produces it',
  );
}

function testLinuxReleaseLegsHaveGlibcContracts() {
  const workflow = fs.readFileSync(
    path.join(repoRoot, '.github', 'workflows', 'desktop-release.yml'),
    'utf8',
  );
  const linuxImageFloor = 'ubuntu-22.04';
  assert.match(
    workflow,
    /^ {4}runs-on: '\$\{\{ matrix\.os \}\}'$/m,
    'the build job must run on the matrix `os:` image',
  );
  assert.match(
    workflow,
    /^ {4}container: \$\{\{ matrix\.container \|\| null \}\}[ ]# yamllint disable-line rule:quoted-strings$/m,
    'the build job must only add a container when the matrix leg names one',
  );
  const legs = [];
  for (const [, name, body] of workflow.matchAll(
    /^ {10}- name: '([^']+)'[ \t]*\n((?: {12}\w+: '[^']*'[ \t]*\n)+)/gm,
  )) {
    const field = (key) =>
      body.match(new RegExp(`^ {12}${key}: '([^']*)'[ \\t]*$`, 'm'))?.[1];
    legs.push({
      name,
      os: field('os'),
      container: field('container'),
      artifactSuffix: field('artifact_suffix'),
      glibcFloor: field('glibc_floor'),
      rpm: field('rpm'),
      epel: field('epel'),
      rustTarget: field('rust_target'),
    });
  }
  // The parity check above keys on `rust_target:` lines alone; this walk keys
  // on whole matrix entries, so a shape drift that hides an `os:` from the
  // entry regex has to surface as a count mismatch rather than as silence.
  const targetLines = workflow.match(/^ +rust_target: '[^']+'\s*$/gm) ?? [];
  assert.equal(
    legs.length,
    targetLines.length,
    'every build matrix entry must be readable as a `- name:` block with its ' +
      'own `os:` and `rust_target:` fields',
  );
  for (const leg of legs) {
    assert.ok(
      leg.os && leg.rustTarget,
      `build matrix entry ${leg.name} must carry both \`os:\` and ` +
        '`rust_target:` as adjacent quoted fields',
    );
  }
  const linuxLegs = legs.filter((leg) =>
    leg.rustTarget?.endsWith('-unknown-linux-gnu'),
  );
  assert.ok(
    linuxLegs.length >= 2,
    'the build matrix must declare both Linux legs',
  );
  for (const leg of linuxLegs) {
    assert.ok(leg.artifactSuffix, `${leg.name} must declare artifact_suffix`);
    assert.match(
      leg.glibcFloor,
      /^\d+\.\d+$/,
      `${leg.name} must declare its glibc floor`,
    );
    assert.ok(
      leg.rpm === 'true' || leg.rpm === 'false',
      `${leg.name} must declare whether it builds rpm`,
    );
    assert.ok(
      leg.epel === 'true' || leg.epel === 'false',
      `${leg.name} must declare whether it enables EPEL`,
    );
    if (leg.rpm === 'true') {
      assert.match(
        leg.container,
        /^(?:docker\.io|quay\.io|ghcr\.io\/qwenlm\/qwen-code-mirror)\/[^@]+@sha256:[0-9a-f]{64}$/,
        `${leg.name} must use a digest-pinned container`,
      );
      assert.doesNotMatch(
        leg.container,
        /^docker:\/\//,
        `${leg.name} must not use a docker:// container ref`,
      );
      assert.equal(
        leg.epel,
        leg.artifactSuffix.endsWith('rhel10') ? 'true' : 'false',
        `${leg.name} must declare EPEL for the target root`,
      );
    } else {
      assert.equal(leg.container, '', `${leg.name} must not use a container`);
      assert.equal(leg.epel, 'false', `${leg.name} must not enable EPEL`);
      assert.ok(
        leg.os === linuxImageFloor || leg.os === `${linuxImageFloor}-arm`,
        `${leg.name} (${leg.rustTarget}) builds on '${leg.os}', but the Linux ` +
          `artifacts must link against the glibc of ${linuxImageFloor}; raise ` +
          'the floor for both Linux legs together, or keep this leg on the ' +
          'pinned image',
      );
      assert.equal(leg.glibcFloor, '2.35');
    }
  }
}

function testDesktopReleaseSigningWorkflow() {
  const workflow = fs.readFileSync(
    path.join(repoRoot, '.github', 'workflows', 'desktop-release.yml'),
    'utf8',
  );
  const primaryIncomplete =
    '$primaryIncomplete = ([bool]$env:WINDOWS_CERTIFICATE) -ne ' +
    '([bool]$env:WINDOWS_CERTIFICATE_PASSWORD)';
  const legacyIncomplete =
    '$legacyIncomplete = ([bool]$env:LEGACY_WIN_CSC_LINK) -ne ' +
    '([bool]$env:LEGACY_WIN_CSC_KEY_PASSWORD)';
  assert.ok(
    workflow.includes(primaryIncomplete),
    'Windows signing must fail closed when the primary certificate pair is incomplete',
  );
  assert.ok(
    workflow.includes(legacyIncomplete),
    'Windows signing must fail closed when the legacy certificate pair is incomplete',
  );
  assert.ok(
    workflow.includes(
      'elif [ "$RUNNER_OS" = \'Windows\' ] && [ -n "$WINDOWS_CONFIG" ]; then',
    ),
    'Windows builds must only pass a Tauri config when signing config exists',
  );
  assert.ok(
    workflow.includes(
      "$signature.Status -eq 'NotSigned' -and -not $env:WINDOWS_CONFIG",
    ),
    'Unsigned Windows installers are only allowed when no signing config exists',
  );
  // The step used to name the binaries it signed. It now discovers them,
  // because the runtime is a copy of the CLI's dist tree and gains native
  // payload without this package changing — an unsigned renderer library
  // reached the notary service that way. These assertions pin the discovery
  // and the properties the old list guaranteed by construction.
  assert.match(
    workflow,
    /if \[ "\$\(file -b --mime-type "\$file"\)" = 'application\/x-mach-binary' \]; then/,
    'the vendor signing step must discover Mach-O binaries rather than list them',
  );
  assert.match(
    workflow,
    /done < <\(find "\$runtime_dir" -type f -print0\)/,
    'Mach-O discovery must cover the whole staged runtime',
  );
  assert.ok(
    workflow.includes(
      '--entitlements src-tauri/NodeEntitlements.plist "$file"',
    ),
    'Node.js must use its minimal helper entitlements',
  );
  const entitlementFlags = workflow
    .slice(
      workflow.indexOf("name: 'Sign bundled vendor binaries (macOS)'"),
      workflow.indexOf(
        "name: 'Refresh bundled runtime checksums after signing",
      ),
    )
    .match(/--entitlements/g);
  assert.deepStrictEqual(
    entitlementFlags,
    ['--entitlements'],
    'only the Node.js branch may pass entitlements; everything else signs without them',
  );
  assert.match(
    workflow,
    /codesign --verify --strict "\$file"/,
    'the signing step must verify what it signed instead of leaving it to the notary service',
  );
  const nodeEntitlements = fs.readFileSync(
    path.join(packageDir, 'src-tauri', 'NodeEntitlements.plist'),
    'utf8',
  );
  const appEntitlements = fs.readFileSync(
    path.join(packageDir, 'src-tauri', 'Entitlements.plist'),
    'utf8',
  );
  assert.match(
    appEntitlements,
    /<key>com\.apple\.security\.device\.audio-input<\/key>\s*<true\/>/,
    'the app bundle must keep microphone access for voice dictation',
  );
  const infoPlist = fs.readFileSync(
    path.join(packageDir, 'src-tauri', 'Info.plist'),
    'utf8',
  );
  assert.match(
    infoPlist,
    /NSMicrophoneUsageDescription<\/key>\s*<string>.+<\/string>/,
    'the app bundle must declare a non-empty microphone usage description',
  );
  assert.match(
    nodeEntitlements,
    /<key>com\.apple\.security\.cs\.allow-jit<\/key>\s*<true\/>/,
    'the bundled Node.js runtime must keep its JIT entitlement',
  );
  assert.match(
    nodeEntitlements,
    /<key>com\.apple\.security\.cs\.allow-unsigned-executable-memory<\/key>\s*<true\/>/,
    'the bundled Node.js runtime must allow unsigned executable memory for V8 on Intel macOS',
  );
  assert.doesNotMatch(
    nodeEntitlements,
    /com\.apple\.security\.device\.audio-input/,
    'Node.js must not receive microphone access',
  );
  assert.doesNotMatch(
    nodeEntitlements,
    /com\.apple\.security\.get-task-allow/,
    'Node.js must not carry get-task-allow in notarized releases',
  );
  assert.match(
    workflow,
    /No Mach-O binary found under \$runtime_dir/,
    'a runtime with no native binary must fail rather than silently sign nothing',
  );
  assert.match(
    workflow,
    /Node\.js runtime binary not found at \$node_bin/,
    'missing Node.js runtime binary must be visible in release logs',
  );
  assert.match(
    workflow,
    /Print :com\.apple\.security\.device\.audio-input/,
    'the macOS signature check must keep verifying the audio-input entitlement',
  );
  assert.match(
    workflow,
    /Print :com\.apple\.security\.cs\.allow-jit/,
    'the macOS signature check must verify allow-jit on the packaged Node.js binary',
  );
  assert.match(
    workflow,
    /Print :com\.apple\.security\.cs\.allow-unsigned-executable-memory/,
    'the macOS signature check must verify allow-unsigned-executable-memory on the packaged Node.js binary',
  );
  assert.match(
    workflow,
    /Print :NSMicrophoneUsageDescription/,
    'the packaged smoke must keep verifying the microphone usage description',
  );
  assert.ok(
    workflow.indexOf("name: 'Prepare bundled runtime'") <
      workflow.indexOf("name: 'Sign bundled vendor binaries (macOS)'"),
    'vendor binaries must be signed after the runtime is prepared',
  );
  assert.ok(
    workflow.indexOf("name: 'Sign bundled vendor binaries (macOS)'") <
      workflow.indexOf("name: 'Build desktop installers'"),
    'vendor binaries must be signed before Tauri builds installers',
  );
}

function testDesktopReleaseHardening() {
  const workflow = fs.readFileSync(
    path.join(repoRoot, '.github', 'workflows', 'desktop-release.yml'),
    'utf8',
  );
  assert.match(
    workflow,
    /IS_PRERELEASE" = 'true' \] && \[\[ ! "\$version" =~ \^\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+-/,
    'prerelease builds must not reuse a stable Desktop version',
  );
  assert.match(
    workflow,
    /\*-setup\.exe\|\*-setup\.exe\.sig/,
    'Windows release collection must allow only installer executables',
  );
  assert.doesNotMatch(
    workflow.slice(
      workflow.indexOf('elif [ "$RUNNER_OS" = \'Windows\' ]'),
      workflow.indexOf('elif [ "$RUNNER_OS" = \'Linux\' ]'),
    ),
    /\*\.exe\)/,
    'Windows release collection must not include embedded executables',
  );
  assert.match(
    workflow,
    /\*\.AppImage\|\*\.AppImage\.sig\|\*\.deb\|\*\.deb\.sig/,
    'Linux release collection must keep allowing AppImage, deb, and signatures',
  );
  assert.match(
    workflow,
    /\*\.rpm\.sig\) name="\$\{name%\.rpm\.sig\}-\$\{\{ matrix\.artifact_suffix \}\}\.rpm\.sig"/,
    'rpm signature artifacts must carry the same unique root suffix as their rpm',
  );
  assert.match(
    workflow,
    /\*\.rpm\) name="\$\{name%\.rpm\}-\$\{\{ matrix\.artifact_suffix \}\}\.rpm"/,
    'rpm artifacts must carry a unique root suffix',
  );
  assert.ok(
    workflow.indexOf('*.rpm.sig)') < workflow.indexOf('*.rpm)'),
    '*.rpm.sig) must appear before *.rpm) in Linux artifact collection',
  );

  const prepareRuntime = fs.readFileSync(
    path.join(packageDir, 'scripts', 'prepare-runtime.js'),
    'utf8',
  );
  assert.match(
    prepareRuntime,
    /QWEN_DESKTOP_NODE_CACHE_DIR/,
    'runtime preparation must cache verified Node.js archives',
  );
  assert.match(
    workflow,
    /desktop-node-v2-\$\{\{ matrix\.artifact_suffix \}\}-\$\{\{ env\.NODE_VERSION \}\}-\$\{\{ inputs\.dry_run \}\}/,
    'release builds must persist the bundled Node.js archive cache',
  );
  assert.match(workflow, /actions\/cache\/restore@/);
  assert.match(workflow, /actions\/cache\/save@/);
  assert.equal(
    (
      workflow.match(
        /path: '\$\{\{ steps\.node-cache-path\.outputs\.path \}\}'/g,
      ) ?? []
    ).length,
    2,
    'cache restore and save must share the configured cache path',
  );
  assert.ok(
    prepareRuntime.indexOf('replaceRuntime();') >
      prepareRuntime.indexOf('writeChecksums();'),
    'runtime replacement must happen only after assembly and checksums finish',
  );
  assert.match(
    workflow,
    /^ {12}PATCHELF="\$GITHUB_WORKSPACE\/packages\/desktop\/scripts\/patchelf-immutable-runtime\.sh"$/m,
    'Linux installer builds must protect the checksummed runtime from post-link rewrites',
  );
  assert.match(
    workflow,
    /^ {12}QWEN_DESKTOP_PATCHELF="\$\(command -v patchelf \|\| true\)"$/m,
    'the rpm path must tolerate a root without patchelf',
  );
  assert.match(
    workflow,
    /^ {12}export QWEN_DESKTOP_PATCHELF PATCHELF$/m,
    'both patchelf variables must be exported to the Tauri build',
  );
  const smokeRuntime = fs.readFileSync(
    path.join(packageDir, 'scripts', 'smoke-runtime.js'),
    'utf8',
  );
  const integrityCheck = smokeRuntime.indexOf(
    'const manifest = verifyRuntimeIntegrity(runtimeRoot);',
  );
  const ripgrepCheck = smokeRuntime.indexOf(
    'verifyBundledRipgrep(runtimeRoot, manifest.target);',
  );
  assert.ok(
    integrityCheck !== -1 && integrityCheck < ripgrepCheck,
    'the pre-bundle gate must probe ripgrep after verifying the runtime',
  );
  const buildIndex = workflow.indexOf("name: 'Build desktop installers'");
  const installerSmokeIndex = workflow.indexOf(
    "name: 'Verify Linux installer runtimes'",
  );
  const collectIndex = workflow.indexOf("name: 'Collect artifacts'");
  assert.ok(
    buildIndex < installerSmokeIndex && installerSmokeIndex < collectIndex,
    'final Linux installer runtimes must be verified before artifacts are collected',
  );
}

function testImmutableRuntimePatchelf(directory, canSpawnShebang) {
  if (!canSpawnShebang) {
    console.log('SKIP patchelf wrapper: shebang execution unavailable');
    return;
  }
  const wrapper = path.join(
    packageDir,
    'scripts',
    'patchelf-immutable-runtime.sh',
  );
  const fakePatchelf = path.join(directory, 'patchelf');
  const log = path.join(directory, 'patchelf.log');
  const runtimeElf = path.join(
    directory,
    'AppDir',
    'usr',
    'lib',
    'Qwen Code Desktop',
    'runtime',
    'qwen-code',
    'lib',
    'vendor',
    'ripgrep',
    'x64-linux',
    'rg',
  );
  const appElf = path.join(directory, 'AppDir', 'usr', 'bin', 'desktop');
  fs.mkdirSync(path.dirname(runtimeElf), { recursive: true });
  fs.mkdirSync(path.dirname(appElf), { recursive: true });
  fs.writeFileSync(runtimeElf, 'runtime');
  fs.writeFileSync(appElf, 'app');
  fs.writeFileSync(log, '');
  fs.writeFileSync(
    fakePatchelf,
    [
      '#!/usr/bin/env sh',
      '{',
      '  printf \'argc=%s\' "$#"',
      '  for arg in "$@"; do printf \'[%s]\' "$arg"; done',
      "  printf '\\n'",
      '} >> "$QWEN_TEST_PATCHELF_LOG"',
      'printf \'%s\\n\' "$QWEN_TEST_PATCHELF_STDOUT"',
      'exit "${QWEN_TEST_PATCHELF_STATUS:-0}"',
      '',
    ].join('\n'),
  );
  fs.chmodSync(fakePatchelf, 0o755);
  const env = {
    ...process.env,
    QWEN_DESKTOP_PATCHELF: fakePatchelf,
    QWEN_TEST_PATCHELF_LOG: log,
    QWEN_TEST_PATCHELF_STDOUT: '$ORIGIN/../lib',
  };

  const skipped = spawnSync(wrapper, ['--set-rpath', '$ORIGIN', runtimeElf], {
    encoding: 'utf8',
    env,
  });
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.equal(
    skipped.stderr,
    `patchelf-immutable-runtime: skipped --set-rpath on ${runtimeElf}\n`,
  );
  assert.equal(fs.readFileSync(log, 'utf8'), '');

  const readOnly = spawnSync(wrapper, ['--print-rpath', runtimeElf], {
    encoding: 'utf8',
    env,
  });
  assert.equal(readOnly.status, 0, readOnly.stderr);
  assert.equal(readOnly.stdout, '$ORIGIN/../lib\n');
  const delegated = spawnSync(wrapper, ['--set-rpath', '$ORIGIN', appElf], {
    encoding: 'utf8',
    env,
  });
  assert.equal(delegated.status, 0, delegated.stderr);
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), [
    `argc=2[--print-rpath][${runtimeElf}]`,
    `argc=3[--set-rpath][$ORIGIN][${appElf}]`,
  ]);

  const failed = spawnSync(wrapper, ['--print-rpath', appElf], {
    encoding: 'utf8',
    env: { ...env, QWEN_TEST_PATCHELF_STATUS: '3' },
  });
  assert.equal(failed.status, 3);

  const missing = spawnSync(
    wrapper,
    ['--set-rpath', '$ORIGIN', path.join(runtimeElf, 'missing')],
    { encoding: 'utf8', env },
  );
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Runtime ELF is missing/);
}

function testLinuxInstallerSmokeDiscovery(directory) {
  const bundleRoot = path.join(directory, 'bundle');
  const appImage = path.join(bundleRoot, 'appimage', 'Desktop.AppImage');
  const deb = path.join(bundleRoot, 'deb', 'desktop.deb');
  const rpm = path.join(
    bundleRoot,
    'rpm',
    'Qwen-Code-Desktop-0.1.0-1.x86_64.rpm',
  );
  fs.mkdirSync(path.dirname(appImage), { recursive: true });
  fs.mkdirSync(path.dirname(deb), { recursive: true });
  fs.mkdirSync(path.dirname(rpm), { recursive: true });
  fs.writeFileSync(appImage, 'appimage');
  fs.writeFileSync(deb, 'deb');
  fs.writeFileSync(rpm, 'rpm');
  assert.deepEqual(findLinuxInstallers(bundleRoot), { appImage, deb });
  assert.deepEqual(findLinuxInstallers(bundleRoot, ['rpm']), { rpm });

  const extractedRoot = path.join(directory, 'extracted');
  const runtimeRoot = path.join(
    extractedRoot,
    'usr',
    'lib',
    'Qwen Code Desktop',
    'runtime',
    'qwen-code',
  );
  fs.mkdirSync(runtimeRoot, { recursive: true });
  fs.writeFileSync(path.join(runtimeRoot, 'manifest.json'), '{}');
  assert.equal(findRuntimeRoot(extractedRoot), runtimeRoot);

  fs.writeFileSync(path.join(bundleRoot, 'duplicate.AppImage'), 'duplicate');
  assert.throws(
    () => findLinuxInstallers(bundleRoot),
    /Expected one AppImage, found 2/,
  );
}

function testLinuxInstallerSmokeArguments() {
  assert.deepEqual(parseInstallerArgs(['bundle']), {
    bundleRoot: 'bundle',
    required: ['appImage', 'deb'],
    expectGlibc: '',
  });
  assert.deepEqual(
    parseInstallerArgs([
      'bundle',
      '--require',
      'rpm',
      '--expect-glibc',
      '2.43',
    ]),
    {
      bundleRoot: 'bundle',
      required: ['rpm'],
      expectGlibc: '2.43',
    },
  );
  for (const [argv, message] of [
    [['bundle', '--require'], /--require needs/],
    [['bundle', '--require', 'msi'], /--require accepts/],
    [['bundle', '--expect-glibc'], /--expect-glibc needs/],
    [['bundle', '--expect-glibc', 'latest'], /--expect-glibc needs/],
    [['bundle', '--unknown'], /Unknown installer smoke option/],
    [['first', 'second'], /Expected one bundle root/],
    [['bundle', '--require', 'rpm'], /RPM smoke checks require --expect-glibc/],
    [
      ['bundle', '--expect-glibc', '2.43'],
      /--expect-glibc is only valid with --require rpm/,
    ],
  ]) {
    assert.throws(() => parseInstallerArgs(argv), message);
  }
}

function rpmOverlayFloors() {
  const workflow = fs.readFileSync(
    path.join(repoRoot, '.github', 'workflows', 'desktop-release.yml'),
    'utf8',
  );
  const manifestSource = fs.readFileSync(manifestScript, 'utf8');
  const pairs = [];
  for (const [, name, body] of workflow.matchAll(
    /^ {10}- name: '([^']+)'[ \t]*\n((?: {12}\w+: '[^']*'[ \t]*\n)+)/gm,
  )) {
    const field = (key) =>
      body.match(new RegExp(`^ {12}${key}: '([^']*)'[ \\t]*$`, 'm'))?.[1];
    if (field('rpm') !== 'true') continue;
    const overlay = field('tauri_config');
    assert.ok(
      overlay,
      `${name} builds an rpm but declares no tauri_config overlay`,
    );
    const artifactSuffix = field('artifact_suffix');
    const glibcFloor = field('glibc_floor');
    const config = JSON.parse(
      fs.readFileSync(path.join(packageDir, overlay), 'utf8'),
    );
    const updaterTarget = config.plugins?.qwenDesktop?.updaterTarget;
    assert.equal(
      typeof updaterTarget,
      'string',
      `${overlay} must declare plugins.qwenDesktop.updaterTarget`,
    );
    assert.ok(
      updaterTarget.trim().length > 0,
      `${overlay} must declare a non-empty plugins.qwenDesktop.updaterTarget`,
    );
    assert.equal(
      config.plugins?.updater,
      undefined,
      `${overlay} must not place custom keys inside plugins.updater`,
    );
    const escapedTarget = updaterTarget.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const escapedSuffix = artifactSuffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(
      manifestSource,
      new RegExp(
        `\\[\\s*'${escapedTarget}'\\s*,\\s*selectArtifact\\(\\s*assets\\s*,\\s*/-${escapedSuffix}\\\\\\.rpm\\$/i\\s*,\\s*'${escapedTarget}'\\s*,?\\s*\\)`,
      ),
      `${overlay} updaterTarget '${updaterTarget}' must match a manifest entry for -${artifactSuffix}.rpm`,
    );
    const declaredFloor = config.bundle.linux.rpm.depends
      .flatMap((dep) => {
        const symbol = dep.match(
          /^libc\.so\.6\(GLIBC_(\d+\.\d+(?:\.\d+)?)\)\(64bit\)$/,
        )?.[1];
        return symbol ? [symbol] : [];
      })
      .sort((left, right) =>
        left.localeCompare(right, undefined, { numeric: true }),
      )
      .at(-1);
    assert.equal(
      declaredFloor,
      glibcFloor,
      `${overlay} must declare the same glibc floor as the release matrix`,
    );
    pairs.push([overlay, glibcFloor]);
  }
  assert.ok(
    pairs.length >= 2,
    'the release matrix must declare the rpm overlay legs',
  );
  return pairs;
}

function testRpmDependencyVerification() {
  const installer = '/tmp/qwen-code.rpm';
  const runWith =
    ({ arch = 'x86_64', dependencies, files }) =>
    (command, args) => {
      assert.equal(command, 'rpm');
      if (args[0] === '-qpl') return `${files.join('\n')}\n`;
      if (args[1] !== '--qf') {
        throw new Error(`Unexpected rpm arguments: ${args.join(' ')}`);
      }
      if (args[2] === '%{ARCH}\n') return `${arch}\n`;
      assert.equal(
        args[2],
        '[%{REQUIRENAME}\t%{REQUIREFLAGS:depflags}\t%{REQUIREVERSION}\n]',
      );
      return `${dependencies.map((name) => `${name}\t\t`).join('\n')}\n`;
    };
  const valid = {
    dependencies: [
      'libwebkit2gtk-4.1.so.0()(64bit)',
      'libc.so.6(GLIBC_2.39)(64bit)',
      'rpmlib(FileDigests)',
    ],
    files: [
      '/usr/bin/qwen-code-desktop',
      '/usr/lib/Qwen Code Desktop/runtime/qwen-code/lib/cli-entry.js',
    ],
  };

  verifyRpmDependencies(installer, '2.39', runWith(valid));
  verifyRpmDependencies(installer, '2.43', runWith(valid));

  // The two overlays are the actual fix; drive the verifier with each leg's
  // real depends list so reverting one fails here, not in the release build.
  // The leg → overlay → floor binding comes from the release matrix, not a
  // hand-copied table, so a root bump that forgets one side fails here too.
  for (const [overlay, expectGlibc] of rpmOverlayFloors()) {
    const config = JSON.parse(
      fs.readFileSync(path.join(packageDir, overlay), 'utf8'),
    );
    verifyRpmDependencies(
      installer,
      expectGlibc,
      runWith({
        dependencies: [
          ...config.bundle.linux.rpm.depends,
          'rpmlib(FileDigests)',
        ],
        files: valid.files,
      }),
    );
  }

  for (const [overrides, message] of [
    [{ arch: 'noarch' }, /native architecture/],
    [
      {
        ...valid,
        dependencies: ['libc.so.6(GLIBC_2.39)(64bit)'],
      },
      /must require libwebkit2gtk-4\.1\.so\.0\(\)\(64bit\)/,
    ],
    [
      {
        ...valid,
        // The unqualified soname resolves on no architecture, and the
        // versioned string Tauri stores verbatim resolves on none either.
        dependencies: ['libwebkit2gtk-4.1.so.0', 'glibc >= 2.39'],
      },
      /requires names no package provides: libwebkit2gtk-4\.1\.so\.0, glibc >= 2\.39/,
    ],
    [
      {
        ...valid,
        dependencies: [...valid.dependencies, 'libwebkit2gtk-4.1.so.0'],
      },
      /requires names no package provides: libwebkit2gtk-4\.1\.so\.0/,
    ],
    [
      {
        ...valid,
        // A symbol version without its `libc.so.6(...)` wrapper is provided by
        // no package, even though the floor matcher below ignores it.
        dependencies: [...valid.dependencies, 'GLIBC_2.43()(64bit)'],
      },
      /requires names no package provides: GLIBC_2\.43\(\)\(64bit\)/,
    ],
    [
      {
        ...valid,
        dependencies: valid.dependencies.filter(
          (name) => !name.startsWith('libc.so.6(GLIBC_'),
        ),
      },
      /must declare a glibc requirement/,
    ],
    [
      {
        ...valid,
        files: [
          ...valid.files,
          '/usr/lib/Qwen Code Desktop/libwebkit2gtk-4.1.so.0',
        ],
      },
      /must not carry its own WebKitGTK library/,
    ],
    [
      {
        ...valid,
        dependencies: [...valid.dependencies, 'libc.so.6(GLIBC_2.43)(64bit)'],
      },
      /no newer than 2\.39/,
    ],
  ]) {
    assert.throws(
      () => verifyRpmDependencies(installer, '2.39', runWith(overrides)),
      message,
    );
  }
}

function testAppImageDependencyClosure(directory, canSpawnShebang) {
  if (!canSpawnShebang) {
    console.log('SKIP AppImage dependency closure: shebang unavailable');
    return;
  }
  const extractedRoot = path.join(directory, 'extracted');
  const binaryDirectory = path.join(directory, 'bin');
  const fakeReadelf = path.join(binaryDirectory, 'readelf');
  fs.mkdirSync(path.join(extractedRoot, 'usr', 'lib'), { recursive: true });
  fs.mkdirSync(binaryDirectory, { recursive: true });
  const writeElf = (relative) => {
    const file = path.join(extractedRoot, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.rmSync(file, { force: true });
    fs.writeFileSync(file, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
    return file;
  };
  const executable = writeElf('usr/bin/qwen-code-desktop');
  const bundledLibrary = writeElf('usr/lib/libbundled.so');
  fs.writeFileSync(path.join(extractedRoot, 'README'), 'not an ELF');
  fs.writeFileSync(
    fakeReadelf,
    [
      '#!/usr/bin/env sh',
      'case "$2" in',
      '  *qwen-code-desktop)',
      "    printf '  (NEEDED) Shared library: [libbundled.so]\\\\n'",
      "    printf '  (NEEDED) Shared library: [libc.so.6]\\\\n'",
      '    ;;',
      '  *libbundled.so)',
      "    printf '  (NEEDED) Shared library: [libmystery.so.1]\\\\n'",
      '    ;;',
      'esac',
      '',
    ].join('\n'),
  );
  fs.chmodSync(fakeReadelf, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${binaryDirectory}:${previousPath}`;
  try {
    assert.equal(fs.existsSync(executable), true);
    assert.equal(fs.existsSync(bundledLibrary), true);
    assert.throws(
      () => verifyAppImageClosure(extractedRoot),
      /AppImage dependency closure is incomplete: libmystery\.so\.1/,
    );
    fs.writeFileSync(
      path.join(extractedRoot, 'usr', 'lib', 'libmystery.so.1'),
      '',
    );
    verifyAppImageClosure(extractedRoot);
    // libwayland-client.so.0 is host-baseline, so an image that passes it
    // through shadows the host copy under the AppImage's LD_LIBRARY_PATH,
    // breaking the host libEGL_mesa.so.0 (issue #18486). The copy is filed
    // under the Debian multiarch directory rather than usr/lib, so the error
    // has to name where it sits: the extraction tree is deleted before anyone
    // reads the message.
    writeElf('usr/lib/x86_64-linux-gnu/libwayland-client.so.0');
    assert.throws(
      () => verifyAppImageClosure(extractedRoot),
      /AppImage must not bundle host-baseline libraries: usr\/lib\/x86_64-linux-gnu\/libwayland-client\.so\.0\./,
    );
    fs.rmSync(
      path.join(
        extractedRoot,
        'usr/lib/x86_64-linux-gnu/libwayland-client.so.0',
      ),
    );
    fs.rmdirSync(path.join(extractedRoot, 'usr/lib/x86_64-linux-gnu'));
    // The wayland siblings resolve from the host too, so a GTK or WebKitGTK
    // library can depend on them without carrying a copy; that image passes
    // closure only because nothing else is missing.
    fs.rmSync(bundledLibrary);
    const gdk = writeElf('usr/lib/libgdk-3.so.0');
    fs.writeFileSync(
      fakeReadelf,
      [
        '#!/usr/bin/env sh',
        'case "$2" in',
        `  ${gdk})`,
        "    printf '  (NEEDED) Shared library: [libwayland-egl.so.1]\\n'",
        "    printf '  (NEEDED) Shared library: [libportal.so.0]\\n'",
        '    ;;',
        'esac',
        '',
      ].join('\n'),
    );
    assert.throws(
      () => verifyAppImageClosure(extractedRoot),
      /AppImage dependency closure is incomplete: libportal\.so\.0$/,
    );
    fs.writeFileSync(
      path.join(extractedRoot, 'usr', 'lib', 'libportal.so.0'),
      '',
    );
    verifyAppImageClosure(extractedRoot);
    // Every sibling must resolve from the host on its own, and a copy inside
    // the image shadows it just like a bundled libwayland-client.so.0 does.
    // Listed literally rather than looped over HOST_PROVIDED_SONAMES, so an
    // entry dropped from that set fails here instead of at release time.
    fs.rmSync(gdk);
    for (const soname of [
      'libwayland-cursor.so.0',
      'libwayland-egl.so.1',
      'libwayland-server.so.0',
    ]) {
      fs.writeFileSync(
        fakeReadelf,
        [
          '#!/usr/bin/env sh',
          'case "$2" in',
          `  ${executable})`,
          `    printf '  (NEEDED) Shared library: [${soname}]\\\\n'`,
          '    ;;',
          'esac',
          '',
        ].join('\n'),
      );
      verifyAppImageClosure(extractedRoot);
      const library = writeElf(`usr/lib/${soname}`);
      assert.throws(
        () => verifyAppImageClosure(extractedRoot),
        new RegExp(
          `AppImage must not bundle host-baseline libraries: usr/lib/${soname.replaceAll('.', '\\.')}\\. ` +
            'Stop linuxdeploy from copying them at packaging time, e\\.g\\. `linuxdeploy --exclude-library=<soname>`',
        ),
      );
      fs.rmSync(library);
    }
  } finally {
    process.env.PATH = previousPath;
  }
}

function testRuntimeSmokeChecks(directory, canSpawnShebang) {
  const runtimeRoot = path.join(directory, 'runtime', 'qwen-code');
  const manifest = {
    name: '@qwen-code/qwen-code',
    desktopVersion: '0.0.0-test',
    qwenCodeVersion: '0.0.0-test',
    qwenCodeCommit: 'test-commit',
    target: 'linux-x64',
    node: process.version,
    builtAt: '2026-10-08T00:00:00.000Z',
  };
  const files = new Map([
    ['manifest.json', `${JSON.stringify(manifest)}\n`],
    ['LICENSE', 'license\n'],
    ['NOTICE', 'notice\n'],
    ['node/LICENSE', 'node license\n'],
    ['node/bin/node', "#!/usr/bin/env sh\nprintf 'v22.0.0\\n'\n"],
    ['lib/cli-entry.js', ''],
    ['lib/web-shell/index.html', '<div id="root"></div>\n'],
    ['lib/generated-ui/main.js', '// bundled Generated UI\n'],
    ['lib/generated-ui/app.html', '<html></html>\n'],
    ['lib/generated-ui/skills/generated-ui/SKILL.md', '# Generated UI\n'],
    ['lib/generated-ui/THIRD_PARTY_NOTICES.txt', 'third-party licenses\n'],
    [
      'lib/vendor/ripgrep/x64-linux/rg',
      "#!/usr/bin/env sh\nprintf 'ripgrep 15.0.0\\n'\n",
    ],
  ]);
  for (const [relative, contents] of files) {
    const file = path.join(runtimeRoot, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
  const ripgrep = path.join(
    runtimeRoot,
    'lib',
    'vendor',
    'ripgrep',
    'x64-linux',
    'rg',
  );
  const node = path.join(runtimeRoot, 'node', 'bin', 'node');
  fs.chmodSync(node, 0o755);
  fs.chmodSync(ripgrep, 0o755);
  const checksums = Object.fromEntries(
    [...files.keys()].map((relative) => [
      relative,
      crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(runtimeRoot, relative)))
        .digest('hex'),
    ]),
  );
  fs.writeFileSync(
    path.join(runtimeRoot, 'checksums.json'),
    `${JSON.stringify(checksums)}\n`,
  );

  assert.deepEqual(verifyRuntimeIntegrity(runtimeRoot), manifest);

  const checksumsPath = path.join(runtimeRoot, 'checksums.json');
  const webShell = path.join(runtimeRoot, 'lib', 'web-shell', 'index.html');
  const hiddenWebShell = `${webShell}.missing`;
  const checksumsWithoutWebShell = { ...checksums };
  delete checksumsWithoutWebShell['lib/web-shell/index.html'];
  fs.writeFileSync(
    checksumsPath,
    `${JSON.stringify(checksumsWithoutWebShell)}\n`,
  );
  fs.renameSync(webShell, hiddenWebShell);
  assert.throws(
    () => verifyRuntimeIntegrity(runtimeRoot),
    /Bundled runtime file is missing: lib\/web-shell\/index\.html/,
  );
  fs.renameSync(hiddenWebShell, webShell);
  fs.writeFileSync(checksumsPath, `${JSON.stringify(checksums)}\n`);

  const generatedUiAssets = [
    'lib/generated-ui/main.js',
    'lib/generated-ui/app.html',
    'lib/generated-ui/skills/generated-ui/SKILL.md',
    'lib/generated-ui/THIRD_PARTY_NOTICES.txt',
  ];
  for (const relative of generatedUiAssets) {
    const asset = path.join(runtimeRoot, relative);
    fs.renameSync(asset, `${asset}.missing`);
    assert.throws(
      () => verifyRuntimeIntegrity(runtimeRoot),
      /Bundled runtime file is missing: lib\/generated-ui\//,
    );
    fs.renameSync(`${asset}.missing`, asset);
    const incompleteChecksums = { ...checksums };
    delete incompleteChecksums[relative];
    fs.writeFileSync(checksumsPath, `${JSON.stringify(incompleteChecksums)}\n`);
    assert.throws(
      () => verifyRuntimeIntegrity(runtimeRoot),
      /Bundled runtime checksum is missing: lib\/generated-ui\//,
    );
    fs.writeFileSync(checksumsPath, `${JSON.stringify(checksums)}\n`);
  }

  const hiddenNode = `${node}.missing`;
  fs.renameSync(node, hiddenNode);
  assert.throws(
    () => verifyRuntimeIntegrity(runtimeRoot),
    /Checksummed runtime file is missing: node\/bin\/node/,
  );
  fs.renameSync(hiddenNode, node);

  const incompleteManifest = { ...manifest };
  delete incompleteManifest.desktopVersion;
  fs.writeFileSync(
    path.join(runtimeRoot, 'manifest.json'),
    `${JSON.stringify(incompleteManifest)}\n`,
  );
  assert.throws(
    () => verifyRuntimeIntegrity(runtimeRoot),
    /Runtime manifest is missing desktopVersion/,
  );
  fs.writeFileSync(
    path.join(runtimeRoot, 'manifest.json'),
    files.get('manifest.json'),
  );

  fs.writeFileSync(path.join(runtimeRoot, 'LICENSE'), 'mutated license\n');
  fs.writeFileSync(path.join(runtimeRoot, 'NOTICE'), 'mutated notice\n');
  assert.throws(
    () => verifyRuntimeIntegrity(runtimeRoot),
    /Bundled runtime checksum mismatch: LICENSE, NOTICE/,
  );
  fs.writeFileSync(path.join(runtimeRoot, 'LICENSE'), files.get('LICENSE'));
  fs.writeFileSync(path.join(runtimeRoot, 'NOTICE'), files.get('NOTICE'));

  const ripgrepHidden = `${ripgrep}.missing`;
  fs.renameSync(ripgrep, ripgrepHidden);
  assert.throws(
    () => verifyBundledRipgrep(runtimeRoot, manifest.target),
    /Bundled ripgrep is missing for linux-x64/,
  );
  fs.renameSync(ripgrepHidden, ripgrep);
  assert.throws(
    () => verifyBundledRipgrep(runtimeRoot, 'linux-x64-musl'),
    /Unsupported desktop target/,
  );

  if (!canSpawnShebang) {
    console.log('SKIP runtime executables: shebang execution unavailable');
    return;
  }
  verifyExtractedRuntime(directory);

  fs.chmodSync(node, 0o644);
  assert.throws(
    () => verifyExtractedRuntime(directory),
    /Bundled runtime node is not runnable/,
  );
  fs.chmodSync(node, 0o755);

  fs.writeFileSync(ripgrep, "#!/usr/bin/env sh\nprintf 'unexpected\\n'\n");
  assert.throws(
    () => verifyBundledRipgrep(runtimeRoot, manifest.target),
    /Bundled ripgrep failed its version probe/,
  );
}

function testRuntimeTargetMappings() {
  const prepareRuntime = fs.readFileSync(
    path.join(packageDir, 'scripts', 'prepare-runtime.js'),
    'utf8',
  );
  // indexOf() answers -1 for a marker that is gone, and -1 sorts before
  // every position: an unguarded comparison passes vacuously once a marker
  // on its left disappears. Every marker must exist, and must sit where the
  // behavioural arms below need it.
  const positionOf = (marker, what) => {
    const index = prepareRuntime.indexOf(marker);
    assert.notStrictEqual(
      index,
      -1,
      `${what} must exist in prepare-runtime.js`,
    );
    return index;
  };
  const firstRefusal = positionOf('QWEN_DESKTOP_OFFLINE', 'the offline flag');
  const buildStage = positionOf('if (!skipBuild)', 'the build stage');
  const stagingRootCreation = positionOf(
    "mkdtempSync(path.join(runtimeDir, '.prepare-'))",
    'the staging root creation',
  );
  const recovery = positionOf(
    'recoverInterruptedRuntime();',
    'the stranded-runtime recovery',
  );
  // Every site that can refuse — the target lookup, each gate, the build
  // stage, the staging creation — must sit behind the recovery, not only
  // the first one.
  for (const [marker, what] of [
    ['const target = desktopTarget();', 'the target lookup'],
    ['QWEN_DESKTOP_PTY_TARBALLS', 'the PTY-tarball gate'],
    ['assertNodeMatchesNvmrc();', 'the .nvmrc check'],
    ['assertOfflineNodeCache(target);', 'the Node-cache gate'],
  ]) {
    assert.ok(
      recovery < positionOf(marker, what),
      `a stranded runtime must be repaired before ${what} can refuse`,
    );
  }
  assert.ok(
    recovery < firstRefusal,
    'a stranded runtime must be repaired before any refusal',
  );
  assert.ok(
    recovery < buildStage && recovery < stagingRootCreation,
    'a stranded runtime must be repaired before anything is built or staged',
  );
  // The build stage itself, not the line that reads the skip-build switch:
  // that read may sit anywhere above the gates without moving the stage.
  assert.ok(
    firstRefusal < buildStage,
    'the offline cache precondition must precede the build stage',
  );
  assert.ok(
    positionOf('QWEN_DESKTOP_PTY_TARBALLS', 'the PTY-tarball gate') <
      buildStage,
    'the offline PTY-tarball gate must precede the build stage',
  );
  assert.ok(
    positionOf('assertNodeMatchesNvmrc();', 'the .nvmrc check') <
      positionOf('assertOfflineNodeCache(target);', 'the Node-cache gate') &&
      positionOf('assertOfflineNodeCache(target);', 'the Node-cache gate') <
        buildStage,
    'the .nvmrc check and the Node-cache precondition must precede the build stage',
  );
  assert.ok(
    positionOf('QWEN_DESKTOP_PTY_TARBALLS', 'the PTY-tarball gate') <
      stagingRootCreation &&
      positionOf('assertOfflineNodeCache(target);', 'the Node-cache gate') <
        stagingRootCreation,
    'the staging root must be created only after the offline gates refuse',
  );
  const literal =
    /const NODE_PTY_PREBUILD_PACKAGE = new Map\(\[([\s\S]*?)\]\);/.exec(
      prepareRuntime,
    );
  assert.ok(
    literal,
    'runtime preparation must map desktop targets to node-pty prebuild packages',
  );
  const mapping = vm.runInNewContext(`new Map([${literal[1]}])`);
  const allowList = /!\[\s*([\s\S]*?)\]\.includes\(resolved\)/.exec(
    prepareRuntime,
  );
  assert.ok(allowList, 'desktopTarget() must keep validating its targets');
  const supported = vm.runInNewContext(`[${allowList[1]}]`);
  assert.deepEqual(
    [...mapping.keys()].sort(),
    [...supported].sort(),
    'every target desktopTarget() accepts needs a node-pty prebuild package',
  );
  for (const target of supported) {
    // The wrapper requires `@lydell/node-pty-${process.platform}-${process.arch}`
    // at runtime, and the standalone packager keys Windows as 'win-x64': reusing
    // that map here would stage '@lydell/node-pty-undefined' for 'win32-x64'.
    assert.equal(
      mapping.get(target),
      `@lydell/node-pty-${target}`,
      `${target} must stage the prebuild package its own wrapper requires`,
    );
  }

  const assetFilter =
    /const opentuiScope =[\s\S]*?(?=\n {2}stageNodePty\(target\);)/.exec(
      prepareRuntime,
    )?.[0];
  assert.ok(
    assetFilter,
    'the final copied runtime must filter OpenTUI native targets',
  );
  for (const target of supported) {
    const libDir = path.join(root, 'opentui-targets', target);
    const scope = path.join(libDir, 'opentui-assets', '@opentui');
    for (const candidate of supported) {
      const directory = path.join(scope, `core-${candidate}`);
      fs.mkdirSync(directory, { recursive: true });
      const library = candidate.startsWith('darwin')
        ? 'libopentui.dylib'
        : candidate.startsWith('win32')
          ? 'opentui.dll'
          : 'libopentui.so';
      fs.writeFileSync(path.join(directory, library), candidate);
    }
    fs.mkdirSync(path.join(scope, 'core'), { recursive: true });
    fs.writeFileSync(path.join(scope, 'core', 'parser.worker.js'), 'common');
    // Run the actual preparation block against disk for every release target;
    // the full cross-build preparation fixture below verifies its call site.
    vm.runInNewContext(assetFilter, { fs, path, libDir, target });
    assert.deepEqual(fs.readdirSync(scope).sort(), ['core', `core-${target}`]);
    assert.equal(
      fs.readFileSync(path.join(scope, 'core', 'parser.worker.js'), 'utf8'),
      'common',
    );
    assert.equal(fs.readdirSync(path.join(scope, `core-${target}`)).length, 1);
  }

  const runtimeSmokeChecks = fs.readFileSync(
    path.join(packageDir, 'scripts', 'runtime-smoke-checks.js'),
    'utf8',
  );
  const ripgrepLiteral =
    /const ripgrepByTarget = new Map\(\[([\s\S]*?)\]\);/.exec(
      runtimeSmokeChecks,
    );
  assert.ok(
    ripgrepLiteral,
    'runtime smoke checks must map desktop targets to bundled ripgrep binaries',
  );
  const ripgrepMapping = vm.runInNewContext(`new Map([${ripgrepLiteral[1]}])`);
  assert.deepEqual(
    [...ripgrepMapping.keys()].sort(),
    [...supported].sort(),
    'every target desktopTarget() accepts needs a bundled ripgrep binary',
  );
  for (const target of supported) {
    const targetPath = ripgrepMapping.get(target);
    assert.ok(
      fs
        .statSync(
          path.join(
            repoRoot,
            'packages',
            'core',
            'vendor',
            'ripgrep',
            ...targetPath,
          ),
          { throwIfNoEntry: false },
        )
        ?.isFile(),
      `${target} must point to a bundled ripgrep binary`,
    );
  }

  // Cross-built prebuilds must stay exact so staging fetches the same version
  // that the frozen root install verified (#11872).
  const rootPackage = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
  );
  assert.match(
    rootPackage.optionalDependencies?.['@lydell/node-pty-darwin-x64'],
    /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
    'the darwin-x64 prebuild must stay pinned so a cross-building leg can fetch its locked version',
  );
}

function testRuntimePreparation(directory) {
  const testPackageDir = path.join(directory, 'packages', 'desktop');
  const testScript = path.join(testPackageDir, 'scripts', 'prepare-runtime.js');
  const sourceRoot = path.join(directory, 'source');
  const runtimeDir = path.join(testPackageDir, 'runtime');
  const cacheRoot = path.join(directory, 'cache');
  const nodeVersion = process.versions.node;
  // darwin-x64 on purpose: this test runs on a linux-x64 CI host, so the
  // target's prebuild can never come from a host node_modules — the same shape
  // as the release matrix's x86_64-apple-darwin leg, which cross-builds on an
  // arm64 macos-15 runner (#11872).
  const archiveName = `node-v${nodeVersion}-darwin-x64.tar.gz`;
  const cacheDir = path.join(cacheRoot, `v${nodeVersion}`);
  const cachedArchivePath = path.join(cacheDir, archiveName);
  const archivePath = path.join(directory, archiveName);
  const checksumsPath = path.join(directory, 'SHASUMS256.txt');
  const fetchLog = path.join(directory, 'fetch.log');
  const fetchMock = path.join(directory, 'mock-fetch.mjs');
  const npmLog = path.join(directory, 'npm.log');
  const npmStub = path.join(directory, 'mock-npm.mjs');
  const extractedRoot = path.join(directory, `node-v${nodeVersion}-darwin-x64`);

  fs.mkdirSync(path.join(sourceRoot, 'dist', 'web-shell', 'assets'), {
    recursive: true,
  });
  // The exact pins staging resolves its package specs from.
  const nodePtyPins = {
    '@lydell/node-pty': '0.0.0-test',
    '@lydell/node-pty-darwin-x64': '0.0.0-test',
  };
  fs.writeFileSync(
    path.join(sourceRoot, 'package.json'),
    JSON.stringify({
      version: '0.0.0-test',
      optionalDependencies: nodePtyPins,
    }),
  );
  fs.mkdirSync(path.dirname(testScript), { recursive: true });
  fs.copyFileSync(
    path.join(packageDir, 'scripts', 'prepare-runtime.js'),
    testScript,
  );
  fs.writeFileSync(
    path.join(directory, '.nvmrc'),
    `${process.versions.node.split('.')[0]}\n`,
  );
  fs.writeFileSync(
    path.join(testPackageDir, 'package.json'),
    JSON.stringify({ version: '0.0.0-test' }),
  );
  fs.writeFileSync(path.join(testPackageDir, 'NOTICE'), 'test notice');
  fs.writeFileSync(path.join(sourceRoot, 'LICENSE'), 'test license');
  for (const file of [
    'cli.js',
    'cli-entry.js',
    path.join('web-shell', 'index.html'),
    path.join('web-shell', 'assets', 'app.js'),
    path.join('generated-ui', 'main.js'),
    path.join('generated-ui', 'app.html'),
    path.join('generated-ui', 'skills', 'generated-ui', 'SKILL.md'),
    path.join('generated-ui', 'THIRD_PARTY_NOTICES.txt'),
  ]) {
    fs.mkdirSync(path.dirname(path.join(sourceRoot, 'dist', file)), {
      recursive: true,
    });
    fs.writeFileSync(path.join(sourceRoot, 'dist', file), 'test');
  }
  const sourceRipgrep = path.join(
    sourceRoot,
    'dist',
    'vendor',
    'ripgrep',
    'x64-darwin',
    'rg',
  );
  fs.mkdirSync(path.dirname(sourceRipgrep), { recursive: true });
  fs.writeFileSync(sourceRipgrep, 'test ripgrep');
  const sourceOpenTui = path.join(
    sourceRoot,
    'dist',
    'opentui-assets',
    '@opentui',
  );
  for (const target of [
    'darwin-arm64',
    'darwin-x64',
    'linux-arm64',
    'linux-x64',
    'win32-x64',
  ]) {
    const directory = path.join(sourceOpenTui, `core-${target}`);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'native-library'), target);
  }
  fs.mkdirSync(path.join(sourceOpenTui, 'core'), { recursive: true });
  fs.writeFileSync(
    path.join(sourceOpenTui, 'core', 'parser.worker.js'),
    'shared-worker',
  );
  // Staging installs the target's pinned packages into a throwaway prefix
  // instead of reading a host node_modules that cannot hold a cross-built
  // target's addon (#11872), so npm is stubbed: it records the argv it is
  // given and materializes those packages under --prefix. Nothing here creates
  // sourceRoot/node_modules, and the assertions below check it stays absent.
  fs.writeFileSync(
    npmStub,
    `import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const args = process.argv.slice(2);
fs.appendFileSync(process.env.QWEN_TEST_NPM_LOG, JSON.stringify(args) + '\\n');
// An arm may change the fixture between two stages of the child run. The
// guard below runs after the hook, so a hook that removes a tarball is
// caught as well.
if (process.env.QWEN_TEST_NPM_HOOK) {
  await import(pathToFileURL(process.env.QWEN_TEST_NPM_HOOK).href);
}
// Real npm fails on a tarball operand it cannot read; a stub that installed
// anything would hide a missing-tarball path behind a green run.
for (const operand of args) {
  if (operand.endsWith('.tgz') && !fs.existsSync(operand)) {
    console.error('npm error Could not read ' + operand + ': ENOENT');
    process.exit(1);
  }
}
const modules = path.join(args[args.indexOf('--prefix') + 1], 'node_modules');
for (const spec of args.filter((arg) => arg.includes('@lydell'))) {
  // Accept registry specs (@lydell/name@version) and the staged tarball
  // file paths the offline gate passes (@lydell__name-version.tgz).
  let name;
  let version;
  if (spec.endsWith('.tgz')) {
    const match = path
      .basename(spec)
      .match(/^@lydell__(.+?)-(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?)\\.tgz$/);
    if (!match) continue;
    name = '@lydell/' + match[1];
    version = match[2];
  } else {
    const at = spec.lastIndexOf('@');
    name = spec.slice(0, at);
    version = spec.slice(at + 1);
  }
  const dir = path.join(modules, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name }));
  fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = {};\\n');
  const prebuild = name.slice('@lydell/node-pty-'.length);
  if (!prebuild) continue;
  const addonDir = path.join(dir, 'prebuilds', prebuild);
  fs.mkdirSync(addonDir, { recursive: true });
  fs.writeFileSync(path.join(addonDir, 'pty.node'), 'test addon');
  fs.writeFileSync(path.join(addonDir, 'pty.pdb'), 'test symbols');
}
`,
  );
  // The stub itself refuses a tarball operand it cannot read (the guard in
  // its source above) — witnessed directly, so a missing-tarball path can
  // never hide behind it.
  {
    const guardLog = path.join(directory, 'npm-guard.log');
    const guardRefused = spawnSync(
      process.execPath,
      [npmStub, 'install', path.join(directory, 'missing.tgz')],
      {
        encoding: 'utf8',
        env: { ...process.env, QWEN_TEST_NPM_LOG: guardLog },
      },
    );
    assert.equal(guardRefused.status, 1, guardRefused.stderr);
    assert.match(
      guardRefused.stderr,
      /npm error Could not read .*missing\.tgz: ENOENT/,
    );
  }
  fs.mkdirSync(path.join(extractedRoot, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(extractedRoot, 'bin', 'node'), 'node');
  fs.writeFileSync(path.join(extractedRoot, 'LICENSE'), 'node license');
  execFileSync('tar', [
    '-czf',
    archivePath,
    '-C',
    directory,
    path.basename(extractedRoot),
  ]);
  const archiveHash = crypto
    .createHash('sha256')
    .update(fs.readFileSync(archivePath))
    .digest('hex');
  fs.writeFileSync(checksumsPath, `${archiveHash}  ${archiveName}\n`);
  fs.writeFileSync(
    fetchMock,
    `import fs from 'node:fs';
globalThis.fetch = async (url) => {
  const value = String(url);
  const source = value.endsWith('/SHASUMS256.txt')
    ? process.env.QWEN_TEST_NODE_CHECKSUMS
    : process.env.QWEN_TEST_NODE_ARCHIVE;
  fs.appendFileSync(process.env.QWEN_TEST_FETCH_LOG, value + '\\n');
  const status = value.endsWith('/SHASUMS256.txt')
    ? Number(process.env.QWEN_TEST_NODE_CHECKSUMS_STATUS || 200)
    : 200;
  return new Response(fs.readFileSync(source), { status });
};
`,
  );

  // The child resolves its temp directory from these three names (TMPDIR on
  // POSIX, TEMP/TMP on Windows). Pointing them at a directory of this run
  // keeps its throwaway directories out of the host-wide os.tmpdir(): an
  // assertion that snapshots the shared directory flakes whenever another
  // run creates or removes a directory there at the same time.
  const privateTmp = path.join(directory, 'tmp');
  fs.mkdirSync(privateTmp, { recursive: true });
  const buildEnv = () => ({
    ...process.env,
    TEMP: privateTmp,
    TMP: privateTmp,
    TMPDIR: privateTmp,
    QWEN_DESKTOP_OFFLINE: '1',
    qwen_desktop_offline: '1',
    QWEN_DESKTOP_PTY_TARBALLS: 'one.tgz,two.tgz',
    QWEN_CODE_COMMIT: 'test-commit',
    QWEN_CODE_ROOT: sourceRoot,
    QWEN_DESKTOP_NODE_CACHE_DIR: cacheRoot,
    QWEN_DESKTOP_SKIP_BUILD: '1',
    QWEN_DESKTOP_TARGET: 'x86_64-apple-darwin',
    QWEN_TEST_FETCH_LOG: fetchLog,
    QWEN_TEST_NPM_LOG: npmLog,
    QWEN_TEST_NODE_ARCHIVE: archivePath,
    QWEN_TEST_NODE_CHECKSUMS: checksumsPath,
    NODE_OPTIONS: [
      process.env.NODE_OPTIONS,
      `--import=${pathToFileURL(fetchMock).href}`,
    ]
      .filter(Boolean)
      .join(' '),
    npm_execpath: npmStub,
  });
  // A sandboxed build exports the documented offline setting, so buildEnv()
  // runs with it exported — in both letter cases, since environment names
  // are case-insensitive on Windows: the gate is opt-in and must not switch
  // the networked arms offline. The sanitize loop removes all of it again;
  // the assertion pins the loop (deleting or narrowing it fails here).
  const offlineSetting = /^qwen_desktop_(offline|pty_tarballs)$/i;
  const env = buildEnv();
  for (const name of Object.keys(env)) {
    if (offlineSetting.test(name)) delete env[name];
  }
  assert.equal(
    Object.keys(env).some((name) => offlineSetting.test(name)),
    false,
    'the networked arms must not inherit an exported offline setting',
  );
  const first = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.equal(first.status, 0, first.stderr);
  assert.doesNotMatch(first.stdout, /Using cached Node\.js runtime/);
  assert.ok(fs.existsSync(cachedArchivePath));
  assert.ok(
    fs.existsSync(path.join(runtimeDir, 'qwen-code', 'checksums.json')),
  );
  const stagedOpenTui = path.join(
    runtimeDir,
    'qwen-code',
    'lib',
    'opentui-assets',
    '@opentui',
  );
  assert.deepEqual(fs.readdirSync(stagedOpenTui).sort(), [
    'core',
    'core-darwin-x64',
  ]);
  assert.equal(
    fs.readFileSync(
      path.join(stagedOpenTui, 'core-darwin-x64', 'native-library'),
      'utf8',
    ),
    'darwin-x64',
  );
  assert.equal(
    fs.readFileSync(
      path.join(stagedOpenTui, 'core', 'parser.worker.js'),
      'utf8',
    ),
    'shared-worker',
  );
  assert.equal(
    fs.readdirSync(sourceOpenTui).length,
    6,
    'filter only the owned copied runtime, not the reusable dist',
  );

  // The Web Terminal resolves its PTY backend from lib/, so the runtime has to
  // carry the wrapper and this target's prebuild under lib/node_modules
  // (#11872).
  const stagedLydellDir = path.join(
    runtimeDir,
    'qwen-code',
    'lib',
    'node_modules',
    '@lydell',
  );
  assert.equal(
    fs.readFileSync(path.join(stagedLydellDir, 'node-pty', 'index.js'), 'utf8'),
    'module.exports = {};\n',
  );
  const stagedAddon = path.join(
    stagedLydellDir,
    'node-pty-darwin-x64',
    'prebuilds',
    'darwin-x64',
    'pty.node',
  );
  assert.ok(fs.existsSync(stagedAddon));
  assert.equal(
    fs.existsSync(path.join(path.dirname(stagedAddon), 'pty.pdb')),
    false,
    'debug symbols must not be bundled into the runtime',
  );
  const stagedChecksums = JSON.parse(
    fs.readFileSync(
      path.join(runtimeDir, 'qwen-code', 'checksums.json'),
      'utf8',
    ),
  );
  for (const relative of [
    'lib/generated-ui/main.js',
    'lib/generated-ui/app.html',
    'lib/generated-ui/skills/generated-ui/SKILL.md',
    'lib/generated-ui/THIRD_PARTY_NOTICES.txt',
  ]) {
    assert.equal(
      fs.readFileSync(path.join(runtimeDir, 'qwen-code', relative), 'utf8'),
      'test',
    );
    assert.equal(
      stagedChecksums[relative],
      crypto.createHash('sha256').update('test').digest('hex'),
    );
  }
  assert.equal(
    stagedChecksums[
      'lib/node_modules/@lydell/node-pty-darwin-x64/prebuilds/darwin-x64/pty.node'
    ],
    crypto.createHash('sha256').update('test addon').digest('hex'),
    'the staged prebuild must be checksummed so signing refresh and smoke verification cover it',
  );
  const stagedRipgrep = path.join(
    runtimeDir,
    'qwen-code',
    'lib',
    'vendor',
    'ripgrep',
    'x64-darwin',
    'rg',
  );
  assert.equal(fs.readFileSync(stagedRipgrep, 'utf8'), 'test ripgrep');
  assert.equal(
    stagedChecksums['lib/vendor/ripgrep/x64-darwin/rg'],
    crypto.createHash('sha256').update('test ripgrep').digest('hex'),
    'the target ripgrep binary must be staged and checksummed',
  );

  // ...and it has to get there by fetching the TARGET's pinned package, at the
  // version package.json pins, not out of a host node_modules that cannot
  // contain a darwin-x64 addon.
  const installs = fs
    .readFileSync(npmLog, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(installs.length, 1);
  assert.deepEqual(
    installs[0].filter((arg) => arg.startsWith('@lydell/')),
    ['@lydell/node-pty@0.0.0-test', '@lydell/node-pty-darwin-x64@0.0.0-test'],
  );
  assert.ok(
    installs[0].includes('--force'),
    'npm must be allowed to install a prebuild whose os/cpu do not match this host',
  );
  assert.equal(
    installs[0].includes('--offline'),
    false,
    'a networked PTY install must not pass --offline',
  );
  assert.equal(
    fs.existsSync(path.join(sourceRoot, 'node_modules')),
    false,
    'staging must not read or need a host node_modules',
  );

  const second = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /Using cached Node\.js runtime/);

  fs.appendFileSync(cachedArchivePath, 'tampered');
  const poisonedHash = crypto
    .createHash('sha256')
    .update(fs.readFileSync(cachedArchivePath))
    .digest('hex');
  fs.writeFileSync(
    path.join(cacheDir, 'SHASUMS256.txt'),
    `${poisonedHash}  ${archiveName}\n`,
  );
  const recoveredCache = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.equal(recoveredCache.status, 0, recoveredCache.stderr);
  assert.doesNotMatch(recoveredCache.stdout, /Using cached Node\.js runtime/);
  const fetches = fs.readFileSync(fetchLog, 'utf8').trim().split('\n');
  assert.equal(fetches.filter((url) => url.endsWith(archiveName)).length, 2);
  assert.equal(
    fetches.filter((url) => url.endsWith('SHASUMS256.txt')).length,
    3,
  );
  // The prepared-cache contract persists the fetched checksum list next to
  // the archive (the offline path reuses it; released distributions are
  // immutable), so the poisoned list above ends up replaced by the fresh
  // one — content, not mere existence.
  const cachedListPath = path.join(cacheDir, 'SHASUMS256.txt');
  const freshList = fs.readFileSync(checksumsPath, 'utf8');
  const cachedList = fs.readFileSync(cachedListPath, 'utf8');
  assert.equal(cachedList, freshList);
  assert.equal(
    cachedList.includes(poisonedHash),
    false,
    'the poisoned hash must not survive the networked run',
  );

  // A failed checksum fetch must leave the prepared cache as it was: the
  // offline build reads that list, and the networked run used to delete it
  // before the fetch.
  const failedFetch = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: { ...env, QWEN_TEST_NODE_CHECKSUMS_STATUS: '500' },
  });
  assert.equal(failedFetch.status, 1, failedFetch.stderr);
  assert.match(failedFetch.stderr, /SHASUMS256\.txt: HTTP 500/);
  assert.equal(fs.readFileSync(cachedListPath, 'utf8'), freshList);

  // A cache hit with the list missing must write it back: the download path
  // is skipped, so this is the only run that can prepare the cache for the
  // offline build when the archive is already there. A hit with a STALE list
  // must replace it — the write-back is not gated on the list being absent.
  fs.rmSync(cachedListPath, { force: true });
  const cacheHitWritesList = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.equal(cacheHitWritesList.status, 0, cacheHitWritesList.stderr);
  assert.match(cacheHitWritesList.stdout, /Using cached Node\.js runtime/);
  assert.equal(fs.readFileSync(cachedListPath, 'utf8'), freshList);
  fs.writeFileSync(cachedListPath, `${poisonedHash}  ${archiveName}\n`);
  const cacheHitReplacesList = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.equal(cacheHitReplacesList.status, 0, cacheHitReplacesList.stderr);
  assert.equal(fs.readFileSync(cachedListPath, 'utf8'), freshList);

  // A foreign list in a NETWORKED run aborts before the download as well,
  // and costs neither the good cached archive nor the cached list: without
  // the pre-download guard this run would validate the archive against the
  // foreign list, delete it as "corrupt" and fetch a new one.
  fs.writeFileSync(checksumsPath, 'deadbeef  node-v99.0.0.tar.gz\n');
  fs.rmSync(fetchLog, { force: true });
  const networkedForeign = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.equal(networkedForeign.status, 1, networkedForeign.stderr);
  assert.match(networkedForeign.stderr, /does not list/);
  assert.match(networkedForeign.stderr, /freshly fetched checksum list/);
  assert.equal(fs.existsSync(cachedArchivePath), true);
  assert.equal(fs.readFileSync(cachedListPath, 'utf8'), freshList);
  const foreignFetches = fs.readFileSync(fetchLog, 'utf8').trim().split('\n');
  assert.deepEqual(
    foreignFetches.filter((url) => url.endsWith(archiveName)),
    [],
    'a foreign checksum list must abort before the archive download',
  );
  fs.writeFileSync(checksumsPath, freshList);

  // --- Sandboxed-build contract: QWEN_DESKTOP_OFFLINE=1 (as the Flatpak
  // manifest sets it). Every scenario arms the fetch mock, so any accidental
  // network access shows up as fetch-log entries and fails the assertions.
  const offlineBase = { ...env, QWEN_DESKTOP_OFFLINE: '1' };
  const ptyTarballDir = path.join(directory, 'pty-tarballs');
  fs.mkdirSync(ptyTarballDir, { recursive: true });
  const stagedTarballs = Object.entries(nodePtyPins).map(([name, version]) => {
    const fileName = `@lydell__${name.slice('@lydell/'.length)}-${version}.tgz`;
    const tarball = path.join(ptyTarballDir, fileName);
    fs.writeFileSync(tarball, `tarball for ${name}@${version}`);
    return tarball;
  });
  const offlineArgs = () => ({
    encoding: 'utf8',
    env: {
      ...offlineBase,
      QWEN_DESKTOP_PTY_TARBALLS: stagedTarballs.join(path.delimiter),
    },
  });
  const restoreCache = () => {
    fs.copyFileSync(archivePath, cachedArchivePath);
    fs.copyFileSync(checksumsPath, path.join(cacheDir, 'SHASUMS256.txt'));
  };
  const assertNoStagingLeft = (why) =>
    assert.deepEqual(
      fs
        .readdirSync(runtimeDir)
        .filter((entry) => entry.startsWith('.prepare-')),
      [],
      why,
    );
  // The offline arms run with QWEN_DESKTOP_SKIP_BUILD=1 to stay fast. A
  // refusal that must be shown to happen before the BUILD stage runs
  // without it, so that an unchanged npm log is the proof.
  const offlineFullBuildArgs = () => {
    const options = offlineArgs();
    delete options.env.QWEN_DESKTOP_SKIP_BUILD;
    return options;
  };

  // Networked, the Node stage itself refuses a Node that does not match
  // .nvmrc — the same helper the offline gate calls, at its second site.
  {
    const networkedNvmrcPath = path.join(directory, '.nvmrc');
    const networkedNvmrcBefore = fs.readFileSync(networkedNvmrcPath, 'utf8');
    fs.writeFileSync(
      networkedNvmrcPath,
      `${Number(process.versions.node.split('.')[0]) + 1}\n`,
    );
    try {
      const wrongNodeNetworked = spawnSync(process.execPath, [testScript], {
        encoding: 'utf8',
        env,
      });
      assert.equal(wrongNodeNetworked.status, 1, wrongNodeNetworked.stderr);
      assert.match(
        wrongNodeNetworked.stderr,
        /does not match \.nvmrc major version \d+\. Run the correct Node/,
      );
    } finally {
      fs.writeFileSync(networkedNvmrcPath, networkedNvmrcBefore);
    }
  }

  // Offline without an explicitly named cache is refused before anything is
  // read: the predictable tmp default must not be trusted silently. (The
  // tarball list is valid here so that the run gets as far as the cache.)
  fs.rmSync(fetchLog, { force: true });
  const npmLogBeforeUnnamed = fs.existsSync(npmLog)
    ? fs.readFileSync(npmLog, 'utf8')
    : '';
  const ptyDirsBeforeUnnamed = fs
    .readdirSync(privateTmp)
    .filter((entry) => entry.startsWith('qwen-desktop-node-pty-'))
    .sort();
  // privateTmp belongs to this run alone, so "nothing left behind" is an
  // absolute statement: a baseline taken here would absorb a leak from the
  // networked arms above and never report it.
  assert.deepEqual(
    ptyDirsBeforeUnnamed,
    [],
    'no networked arm may leave a throwaway PTY install directory behind',
  );
  const offlineNoCacheDir = {
    ...offlineBase,
    QWEN_DESKTOP_PTY_TARBALLS: stagedTarballs.join(path.delimiter),
  };
  delete offlineNoCacheDir.QWEN_DESKTOP_NODE_CACHE_DIR;
  const offlineUnnamedCache = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: offlineNoCacheDir,
  });
  assert.equal(offlineUnnamedCache.status, 1, offlineUnnamedCache.stderr);
  assert.match(
    offlineUnnamedCache.stderr,
    /set QWEN_DESKTOP_NODE_CACHE_DIR to a prepared cache instead of falling back/,
  );
  // The precondition fires before the PTY packages are installed: nothing
  // reaches npm and no install directory is created.
  assert.equal(
    fs.existsSync(npmLog) ? fs.readFileSync(npmLog, 'utf8') : '',
    npmLogBeforeUnnamed,
    'the refused offline run must not install the PTY packages first',
  );
  assert.deepEqual(
    fs
      .readdirSync(privateTmp)
      .filter((entry) => entry.startsWith('qwen-desktop-node-pty-'))
      .sort(),
    ptyDirsBeforeUnnamed,
  );
  assert.deepEqual(
    fs.readdirSync(runtimeDir).filter((entry) => entry.startsWith('.prepare-')),
    [],
    'a refused offline run must not leave a staging directory behind',
  );

  // Offline without the tarball list: the actionable count message, not a
  // TypeError from a missing value.
  const offlineNoTarballs = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: offlineBase,
  });
  assert.equal(offlineNoTarballs.status, 1, offlineNoTarballs.stderr);
  assert.match(
    offlineNoTarballs.stderr,
    /requires 2 PTY tarballs in QWEN_DESKTOP_PTY_TARBALLS, got 0/,
  );
  assert.equal(
    fs.existsSync(fetchLog),
    false,
    'refused offline runs must not fetch anything',
  );
  assert.deepEqual(
    fs.readdirSync(runtimeDir).filter((entry) => entry.startsWith('.prepare-')),
    [],
    'a refused offline run must not leave a staging directory behind',
  );

  // Fully populated stores: the whole runtime staging resolves offline, the
  // npm call runs with --offline, and the fetch log stays empty.
  fs.rmSync(fetchLog, { force: true });
  const checksumListBefore = fs.readFileSync(
    path.join(cacheDir, 'SHASUMS256.txt'),
    'utf8',
  );
  const npmLogBeforeHit = fs.readFileSync(npmLog, 'utf8');
  const offlineHit = spawnSync(process.execPath, [testScript], offlineArgs());
  assert.equal(offlineHit.status, 0, offlineHit.stderr);
  assert.match(offlineHit.stdout, /Using cached Node\.js runtime/);
  assert.equal(
    fs.existsSync(fetchLog),
    false,
    'the offline gate must not fetch anything',
  );
  assert.doesNotMatch(
    offlineHit.stderr,
    /Could not refresh the runtime cache/,
    'an offline cache hit has no fresh list to persist and must skip the refresh',
  );
  // The offline contract is read-only: list and archive stay exactly as
  // they were.
  assert.equal(
    fs.readFileSync(path.join(cacheDir, 'SHASUMS256.txt'), 'utf8'),
    checksumListBefore,
    'an offline cache hit must leave the checksum list untouched',
  );
  assert.equal(
    fs.existsSync(cachedArchivePath),
    true,
    'an offline cache hit must leave the cached archive in place',
  );
  // Only what this run appended: the log is append-only, and an earlier arm
  // already wrote a line that would satisfy a whole-log search.
  const offlineHitCalls = fs
    .readFileSync(npmLog, 'utf8')
    .slice(npmLogBeforeHit.length)
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(offlineHitCalls.length, 1, 'the offline hit must call npm once');
  const [offlineHitArgs] = offlineHitCalls;
  assert.ok(
    offlineHitArgs.includes('--offline') &&
      offlineHitArgs.filter((arg) => arg.endsWith('.tgz')).length === 2 &&
      offlineHitArgs
        .filter((arg) => arg.endsWith('.tgz'))
        .every((arg) => stagedTarballs.includes(arg)) &&
      offlineHitArgs.filter((arg) => arg.startsWith('@lydell/')).length === 0,
    'the offline PTY install must use --offline with the staged tarballs only',
  );
  // The install directory lives in this run's own temp directory (see
  // buildEnv): the snapshot assertions compare that one, not os.tmpdir().
  assert.equal(
    path.dirname(offlineHitArgs[offlineHitArgs.indexOf('--prefix') + 1]),
    privateTmp,
    "the throwaway install directory must live in this run's own temp directory",
  );

  const npmLogAfterHit = fs.readFileSync(npmLog, 'utf8');

  // A Node that does not match .nvmrc is reported as exactly that — not as
  // a broken cache, although the cache is keyed by the running Node's
  // version — and before the build stage pays for npm. (The cache is valid
  // here; only .nvmrc disagrees with the Node that runs the script.)
  const nvmrcPath = path.join(directory, '.nvmrc');
  const nvmrcBefore = fs.readFileSync(nvmrcPath, 'utf8');
  fs.writeFileSync(
    nvmrcPath,
    `${Number(process.versions.node.split('.')[0]) + 1}\n`,
  );
  try {
    const wrongNode = spawnSync(process.execPath, [testScript], {
      encoding: 'utf8',
      env: offlineFullBuildArgs().env,
    });
    assert.equal(wrongNode.status, 1, wrongNode.stderr);
    assert.match(
      wrongNode.stderr,
      /does not match \.nvmrc major version \d+\. Run the correct Node/,
    );
    assert.doesNotMatch(
      wrongNode.stderr,
      /is missing|does not list|failed checksum/,
      'a wrong Node must not be misreported as a broken cache',
    );
    assert.equal(
      fs.readFileSync(npmLog, 'utf8'),
      npmLogAfterHit,
      'a wrong Node must be refused before the build stage reaches npm',
    );
    assertNoStagingLeft('a wrong Node must be refused before any staging');
  } finally {
    fs.writeFileSync(nvmrcPath, nvmrcBefore);
  }

  // Missing checksum list: clear instruction, no network attempt.
  fs.rmSync(path.join(cacheDir, 'SHASUMS256.txt'), { force: true });
  const offlineNoList = spawnSync(
    process.execPath,
    [testScript],
    offlineArgs(),
  );
  assert.equal(offlineNoList.status, 1, offlineNoList.stderr);
  assert.match(offlineNoList.stderr, /SHASUMS256\.txt is missing/);
  assert.match(offlineNoList.stderr, /QWEN_DESKTOP_NODE_CACHE_DIR/);
  assert.equal(
    fs.existsSync(cachedArchivePath),
    true,
    'the missing-list arm must leave the cached archive in place',
  );
  assert.equal(
    fs.existsSync(fetchLog),
    false,
    'the missing-list arm must not fetch anything',
  );

  // The cache refusal must happen before the build stage pays for npm: the
  // same broken cache, but without QWEN_DESKTOP_SKIP_BUILD — if the gate
  // let the run pass, the npm build would show up in the stub's log before
  // the Node stage failed on the very same missing list.
  const npmLogBeforeUnbuilt = fs.readFileSync(npmLog, 'utf8');
  const offlineUnbuiltEnv = { ...offlineArgs().env };
  delete offlineUnbuiltEnv.QWEN_DESKTOP_SKIP_BUILD;
  const offlineUnbuilt = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: offlineUnbuiltEnv,
  });
  assert.equal(offlineUnbuilt.status, 1, offlineUnbuilt.stderr);
  assert.match(offlineUnbuilt.stderr, /SHASUMS256\.txt is missing/);
  assert.equal(
    fs.readFileSync(npmLog, 'utf8'),
    npmLogBeforeUnbuilt,
    'the offline gate must refuse a broken cache before the build stage reaches npm',
  );
  assert.deepEqual(
    fs.readdirSync(runtimeDir).filter((entry) => entry.startsWith('.prepare-')),
    [],
    'a refused offline run must not leave a staging directory behind',
  );

  // Missing archive: names the cache and how to fill it. The arm runs
  // without QWEN_DESKTOP_SKIP_BUILD: an unchanged npm log proves the gate's
  // own archive-existence check refused before the build stage — the Node
  // stage would repeat the very same words, but only after npm build,
  // bundle and prepare:package had been paid for.
  fs.copyFileSync(checksumsPath, path.join(cacheDir, 'SHASUMS256.txt'));
  fs.rmSync(cachedArchivePath, { force: true });
  const offlineNoArchive = spawnSync(
    process.execPath,
    [testScript],
    offlineFullBuildArgs(),
  );
  assert.equal(offlineNoArchive.status, 1, offlineNoArchive.stderr);
  assert.match(offlineNoArchive.stderr, /is missing from/);
  assert.equal(
    fs.readFileSync(npmLog, 'utf8'),
    npmLogAfterHit,
    'a missing archive must be refused before the build stage reaches npm',
  );
  assertNoStagingLeft('a missing archive must be refused before any staging');
  assert.ok(
    offlineNoArchive.stderr.includes(cacheDir),
    'the missing-archive error must name the cache directory',
  );
  assert.match(
    offlineNoArchive.stderr,
    /Populate the cache with a networked run/,
  );
  assert.match(offlineNoArchive.stderr, /QWEN_DESKTOP_NODE_CACHE_DIR/);
  assert.equal(
    fs.existsSync(path.join(cacheDir, 'SHASUMS256.txt')),
    true,
    'the missing-archive arm must leave the checksum list in place',
  );
  assert.equal(
    fs.existsSync(fetchLog),
    false,
    'the missing-archive arm must not fetch anything',
  );

  // Corrupt archive: reported as kept, not as missing and not removed — the
  // checksum list may be the faulty side, and offline nothing is replaced.
  const listBeforeCorrupt = fs.readFileSync(
    path.join(cacheDir, 'SHASUMS256.txt'),
    'utf8',
  );
  fs.writeFileSync(cachedArchivePath, 'corrupt bytes');
  const offlineCorrupt = spawnSync(
    process.execPath,
    [testScript],
    offlineArgs(),
  );
  assert.equal(offlineCorrupt.status, 1, offlineCorrupt.stderr);
  assert.match(
    offlineCorrupt.stderr,
    /failed checksum validation \(it was kept/,
  );
  assert.equal(fs.existsSync(cachedArchivePath), true);
  assert.equal(
    fs.existsSync(path.join(cacheDir, 'SHASUMS256.txt')),
    true,
    'the corrupt-archive arm must leave the checksum list in place',
  );
  assert.equal(
    fs.readFileSync(path.join(cacheDir, 'SHASUMS256.txt'), 'utf8'),
    listBeforeCorrupt,
    'the corrupt-archive arm must leave the checksum list untouched',
  );
  assert.equal(
    fs.existsSync(fetchLog),
    false,
    'the corrupt-archive arm must not fetch anything',
  );
  // The gate hashes the archive itself: a corrupt cache is refused before
  // the build stage pays for npm, with the words the Node stage would use.
  const offlineCorruptUnbuilt = spawnSync(
    process.execPath,
    [testScript],
    offlineFullBuildArgs(),
  );
  assert.equal(offlineCorruptUnbuilt.status, 1, offlineCorruptUnbuilt.stderr);
  assert.match(
    offlineCorruptUnbuilt.stderr,
    /failed checksum validation \(it was kept/,
  );
  assert.equal(
    fs.readFileSync(npmLog, 'utf8'),
    npmLogAfterHit,
    'a corrupt cache must be refused before the build stage reaches npm',
  );
  assert.equal(
    fs.existsSync(cachedArchivePath),
    true,
    'the gate must leave the corrupt archive in place',
  );
  assertNoStagingLeft('a corrupt cache must be refused before any staging');

  // Foreign checksum list: the good archive must survive the failure.
  fs.copyFileSync(archivePath, cachedArchivePath);
  fs.writeFileSync(
    path.join(cacheDir, 'SHASUMS256.txt'),
    `deadbeef  node-v99.0.0.tar.gz\n`,
  );
  const foreignListBefore = fs.readFileSync(
    path.join(cacheDir, 'SHASUMS256.txt'),
    'utf8',
  );
  // Without QWEN_DESKTOP_SKIP_BUILD: an unchanged npm log proves the gate's
  // own foreign-list check refused before the build stage — the Node stage
  // would repeat the same words, but only after npm had been paid for.
  const offlineForeign = spawnSync(
    process.execPath,
    [testScript],
    offlineFullBuildArgs(),
  );
  assert.equal(offlineForeign.status, 1, offlineForeign.stderr);
  assert.match(offlineForeign.stderr, /does not list/);
  assert.match(offlineForeign.stderr, /Replace the checksum list in/);
  assert.equal(
    fs.readFileSync(npmLog, 'utf8'),
    npmLogAfterHit,
    'a foreign checksum list must be refused before the build stage reaches npm',
  );
  assertNoStagingLeft(
    'a foreign checksum list must be refused before any staging',
  );
  assert.equal(
    fs.existsSync(cachedArchivePath),
    true,
    'a foreign checksum list must not delete a good archive',
  );
  assert.equal(
    fs.existsSync(path.join(cacheDir, 'SHASUMS256.txt')),
    true,
    'the foreign-list arm must leave its list in place',
  );
  assert.equal(
    fs.readFileSync(path.join(cacheDir, 'SHASUMS256.txt'), 'utf8'),
    foreignListBefore,
    'the foreign-list arm must leave its list untouched',
  );
  assert.equal(
    fs.existsSync(fetchLog),
    false,
    'the foreign-list arm must not fetch anything',
  );

  // The Node stage re-checks the cache at its point of use. The npm stub
  // runs between the gate and that re-check (it installs the PTY packages),
  // so a hook file lets an arm change the cache exactly there. The re-check
  // and the Node stage's own fallbacks answer with the same words on
  // purpose: the first arm below fails without the re-check, the other two
  // fail once the re-check and their fallback are both gone.
  const hookFile = path.join(directory, 'cache-hook.mjs');
  const runWithCacheHook = (statements) => {
    fs.writeFileSync(
      hookFile,
      "import fs from 'node:fs';\nimport path from 'node:path';\n" + statements,
    );
    return spawnSync(process.execPath, [testScript], {
      encoding: 'utf8',
      env: { ...offlineArgs().env, QWEN_TEST_NPM_HOOK: hookFile },
    });
  };
  const assertRuntimeUntouched = (why) => {
    assert.equal(
      fs.existsSync(path.join(runtimeDir, 'qwen-code', 'checksums.json')),
      true,
      `${why} must not replace the finished runtime`,
    );
    assert.equal(fs.existsSync(fetchLog), false, `${why} must not fetch`);
    assertNoStagingLeft(`${why} must not leave a staging directory behind`);
  };
  // A list that disappears after the gate: reported with the gate's own
  // instruction — without the re-check this run dies on a raw ENOENT.
  restoreCache();
  const inStageNoList = runWithCacheHook(
    `fs.rmSync(path.join(${JSON.stringify(cacheDir)}, 'SHASUMS256.txt'), { force: true });\n`,
  );
  assert.equal(inStageNoList.status, 1, inStageNoList.stderr);
  assert.match(inStageNoList.stderr, /SHASUMS256\.txt is missing/);
  assert.doesNotMatch(inStageNoList.stderr, /ENOENT/);
  assertRuntimeUntouched('a cache broken after the gate');
  // An archive that disappears after the gate: the missing-archive refusal.
  restoreCache();
  const inStageNoArchive = runWithCacheHook(
    `fs.rmSync(${JSON.stringify(cachedArchivePath)}, { force: true });\n`,
  );
  assert.equal(inStageNoArchive.status, 1, inStageNoArchive.stderr);
  assert.match(inStageNoArchive.stderr, /is missing from/);
  assert.equal(
    fs.existsSync(path.join(cacheDir, 'SHASUMS256.txt')),
    true,
    'the in-stage missing-archive refusal must leave the list in place',
  );
  assertRuntimeUntouched('a cache broken after the gate');
  // A list swapped for a foreign one after the gate: refused as such, and
  // the good archive survives — offline nothing is deleted.
  restoreCache();
  const inStageForeign = runWithCacheHook(
    `fs.writeFileSync(path.join(${JSON.stringify(cacheDir)}, 'SHASUMS256.txt'), 'deadbeef  node-v99.0.0.tar.gz\\n');\n`,
  );
  assert.equal(inStageForeign.status, 1, inStageForeign.stderr);
  assert.match(inStageForeign.stderr, /does not list/);
  // The offline wording, not the networked one for a freshly fetched list:
  // only the offline fallback and the re-check name the cache's own list.
  assert.match(inStageForeign.stderr, /Replace the checksum list in/);
  assert.doesNotMatch(inStageForeign.stderr, /freshly fetched/);
  assert.equal(
    fs.existsSync(cachedArchivePath),
    true,
    'an in-stage foreign list must not delete a good archive',
  );
  assertRuntimeUntouched('a cache broken after the gate');
  restoreCache();
  // An archive corrupted after the gate: the Node stage validates the copy
  // it makes, keeps the corrupt archive (offline nothing is deleted) and
  // refuses with the words the gate would have used.
  const inStageCorrupt = runWithCacheHook(
    `fs.writeFileSync(${JSON.stringify(cachedArchivePath)}, 'corrupt bytes');\n`,
  );
  assert.equal(inStageCorrupt.status, 1, inStageCorrupt.stderr);
  assert.match(
    inStageCorrupt.stderr,
    /failed checksum validation \(it was kept/,
  );
  assert.equal(
    fs.existsSync(cachedArchivePath),
    true,
    'the Node stage must keep an archive that failed validation offline',
  );
  assert.equal(
    fs.readFileSync(cachedArchivePath, 'utf8'),
    'corrupt bytes',
    'the kept archive must be the corrupt one, untouched',
  );
  assertRuntimeUntouched('a cache broken after the gate');
  restoreCache();

  // PTY tarball validation: count and name/version against the pins. From
  // here on, nothing may reach npm and no throwaway install directory may
  // appear until a list is accepted.
  restoreCache();
  const npmLogBefore = fs.existsSync(npmLog)
    ? fs.readFileSync(npmLog, 'utf8')
    : '';
  const ptyInstallDirs = () =>
    fs
      .readdirSync(privateTmp)
      .filter((entry) => entry.startsWith('qwen-desktop-node-pty-'))
      .sort();
  const ptyInstallDirsBefore = ptyInstallDirs();
  assert.deepEqual(
    ptyInstallDirsBefore,
    [],
    'no offline arm before the tarball checks may leave a throwaway PTY ' +
      'install directory behind',
  );
  const offlineWrongCount = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: {
      ...offlineBase,
      QWEN_DESKTOP_PTY_TARBALLS: stagedTarballs[0],
    },
  });
  assert.equal(offlineWrongCount.status, 1, offlineWrongCount.stderr);
  assert.match(offlineWrongCount.stderr, /requires 2 PTY tarballs/);
  assert.equal(
    fs.existsSync(fetchLog),
    false,
    'the wrong-count arm must not fetch anything',
  );
  // The same refusal without QWEN_DESKTOP_SKIP_BUILD: the build stage's npm
  // calls never show up in the log, so the PTY gate refused before them.
  const offlineWrongCountBuiltEnv = {
    ...offlineBase,
    QWEN_DESKTOP_PTY_TARBALLS: stagedTarballs[0],
  };
  delete offlineWrongCountBuiltEnv.QWEN_DESKTOP_SKIP_BUILD;
  const offlineWrongCountBuilt = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: offlineWrongCountBuiltEnv,
  });
  assert.equal(offlineWrongCountBuilt.status, 1, offlineWrongCountBuilt.stderr);
  assert.match(offlineWrongCountBuilt.stderr, /requires 2 PTY tarballs/);
  assert.equal(
    fs.readFileSync(npmLog, 'utf8'),
    npmLogBefore,
    'the PTY-tarball gate must refuse before the build stage reaches npm',
  );
  // A directory named like an expected tarball exists, but is not a file:
  // the gate says so before the build stage instead of letting npm find out
  // after it. (It carries the expected name, so the set check passes and the
  // entry check is what refuses.)
  const lookalikeDir = path.join(directory, 'tarball-lookalike');
  const tarballLookalike = path.join(
    lookalikeDir,
    path.basename(stagedTarballs[0]),
  );
  fs.mkdirSync(tarballLookalike, { recursive: true });
  try {
    const lookalikeEnv = {
      ...offlineBase,
      QWEN_DESKTOP_PTY_TARBALLS: `${tarballLookalike}${path.delimiter}${stagedTarballs[1]}`,
    };
    delete lookalikeEnv.QWEN_DESKTOP_SKIP_BUILD;
    const offlineLookalike = spawnSync(process.execPath, [testScript], {
      encoding: 'utf8',
      env: lookalikeEnv,
    });
    assert.equal(offlineLookalike.status, 1, offlineLookalike.stderr);
    assert.match(
      offlineLookalike.stderr,
      /QWEN_DESKTOP_PTY_TARBALLS\[0\] does not point at a regular file/,
    );
    assert.equal(
      fs.readFileSync(npmLog, 'utf8'),
      npmLogBefore,
      'a non-file tarball entry must be refused before the build stage reaches npm',
    );
  } finally {
    fs.rmSync(lookalikeDir, { recursive: true, force: true });
  }
  const renamed = path.join(ptyTarballDir, '@lydell__node-pty-9.9.9.tgz');
  fs.renameSync(stagedTarballs[0], renamed);
  const offlineWrongVersion = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: {
      ...offlineBase,
      QWEN_DESKTOP_PTY_TARBALLS: `${renamed}${path.delimiter}${stagedTarballs[1]}`,
    },
  });
  assert.equal(offlineWrongVersion.status, 1, offlineWrongVersion.stderr);
  assert.match(
    offlineWrongVersion.stderr,
    /expects @lydell__node-pty-0\.0\.0-test\.tgz/,
  );
  assert.equal(
    fs.existsSync(fetchLog),
    false,
    'the wrong-version arm must not fetch anything',
  );
  // The same wrong entry in reversed order is blamed at its own index, not
  // at the correct entry that merely sits first.
  const offlineWrongVersionReversed = spawnSync(
    process.execPath,
    [testScript],
    {
      encoding: 'utf8',
      env: {
        ...offlineBase,
        QWEN_DESKTOP_PTY_TARBALLS: `${stagedTarballs[1]}${path.delimiter}${renamed}`,
      },
    },
  );
  assert.equal(
    offlineWrongVersionReversed.status,
    1,
    offlineWrongVersionReversed.stderr,
  );
  assert.match(
    offlineWrongVersionReversed.stderr,
    /QWEN_DESKTOP_PTY_TARBALLS\[1\] holds/,
  );
  assert.doesNotMatch(
    offlineWrongVersionReversed.stderr,
    /QWEN_DESKTOP_PTY_TARBALLS\[0\]/,
  );
  assert.equal(
    fs.existsSync(fetchLog),
    false,
    'the reversed wrong-version arm must not fetch anything',
  );
  fs.renameSync(renamed, stagedTarballs[0]);
  restoreCache();

  // Tarball paths are validated before npm sees them: a relative path, a
  // missing file and an operand npm would parse as an option are each
  // refused by name, and no npm call happens.
  // Not path.relative(process.cwd(), …): on Windows it returns the absolute
  // path unchanged as soon as cwd and the temp directory sit on different
  // drives, and the arm would feed an absolute operand.
  const relativeTarball = path.join(
    'relative-tarballs',
    path.basename(stagedTarballs[0]),
  );
  assert.equal(path.isAbsolute(relativeTarball), false);
  const tarballRelative = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: {
      ...offlineBase,
      QWEN_DESKTOP_PTY_TARBALLS: [relativeTarball, stagedTarballs[1]].join(
        path.delimiter,
      ),
    },
  });
  assert.equal(tarballRelative.status, 1, tarballRelative.stderr);
  assert.match(
    tarballRelative.stderr,
    /QWEN_DESKTOP_PTY_TARBALLS\[0\] must be the absolute path/,
  );
  const tarballElsewhere = path.join(
    directory,
    'elsewhere',
    path.basename(stagedTarballs[0]),
  );
  const tarballMissing = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: {
      ...offlineBase,
      QWEN_DESKTOP_PTY_TARBALLS: [tarballElsewhere, stagedTarballs[1]].join(
        path.delimiter,
      ),
    },
  });
  assert.equal(tarballMissing.status, 1, tarballMissing.stderr);
  assert.match(
    tarballMissing.stderr,
    /QWEN_DESKTOP_PTY_TARBALLS\[0\] points at a missing file/,
  );
  // path.basename() hides a leading option; npm would not.
  const tarballOption = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: {
      ...offlineBase,
      QWEN_DESKTOP_PTY_TARBALLS: [
        `--prefix=${stagedTarballs[0]}`,
        stagedTarballs[1],
      ].join(path.delimiter),
    },
  });
  assert.equal(tarballOption.status, 1, tarballOption.stderr);
  assert.match(
    tarballOption.stderr,
    /QWEN_DESKTOP_PTY_TARBALLS\[0\] must be the absolute path/,
  );
  // Duplicate basenames: the multiset comparison refuses them without a
  // blamable index — both entries are names the pins do expect.
  const offlineDuplicate = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: {
      ...offlineBase,
      QWEN_DESKTOP_PTY_TARBALLS: [stagedTarballs[0], stagedTarballs[0]].join(
        path.delimiter,
      ),
    },
  });
  assert.equal(offlineDuplicate.status, 1, offlineDuplicate.stderr);
  assert.match(offlineDuplicate.stderr, /QWEN_DESKTOP_PTY_TARBALLS holds/);
  assert.doesNotMatch(
    offlineDuplicate.stderr,
    /QWEN_DESKTOP_PTY_TARBALLS\[\d+\]/,
  );
  assert.equal(
    fs.existsSync(fetchLog),
    false,
    'the duplicate arm must not fetch anything',
  );

  assert.equal(
    fs.existsSync(npmLog) ? fs.readFileSync(npmLog, 'utf8') : '',
    npmLogBefore,
    'a rejected tarball list must not reach npm',
  );
  assert.deepEqual(
    ptyInstallDirs(),
    ptyInstallDirsBefore,
    'a rejected tarball list must not leave a throwaway install directory',
  );

  // A temp directory that cannot hold the install directory must surface its
  // own error: the cleanup must not mask it behind a TypeError about a
  // directory that was never created. (Windows ignores TMPDIR.)
  if (process.platform !== 'win32') {
    const tmpdirBlocker = path.join(directory, 'not-a-directory');
    fs.writeFileSync(tmpdirBlocker, '');
    try {
      const tmpdirBlocked = spawnSync(process.execPath, [testScript], {
        encoding: 'utf8',
        env: { ...offlineArgs().env, TMPDIR: tmpdirBlocker },
      });
      assert.equal(tmpdirBlocked.status, 1, tmpdirBlocked.stderr);
      assert.match(tmpdirBlocked.stderr, /ENOTDIR|ENOENT/);
      assert.doesNotMatch(tmpdirBlocked.stderr, /ERR_INVALID_ARG_TYPE/);
    } finally {
      fs.rmSync(tmpdirBlocker, { force: true });
    }
  }

  // The order of the tarball list does not matter.
  fs.rmSync(fetchLog, { force: true });
  const offlineReversed = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: {
      ...offlineBase,
      QWEN_DESKTOP_PTY_TARBALLS: [...stagedTarballs]
        .reverse()
        .join(path.delimiter),
    },
  });
  assert.equal(offlineReversed.status, 0, offlineReversed.stderr);
  assert.match(offlineReversed.stdout, /Using cached Node\.js runtime/);
  assert.equal(fs.existsSync(fetchLog), false);

  // The gate is opt-in, and so are its requirements. Networked without
  // QWEN_DESKTOP_NODE_CACHE_DIR the default cache under the temp directory
  // serves (TMPDIR keeps it inside the fixture) …
  const defaultCacheTmp = fs.mkdtempSync(
    path.join(directory, 'default-cache-'),
  );
  // Windows resolves its temp directory from TEMP/TMP and ignores TMPDIR,
  // so both names are pointed at the fixture as well.
  const networkedDefaultCacheEnv = {
    ...env,
    TMPDIR: defaultCacheTmp,
    TEMP: defaultCacheTmp,
    TMP: defaultCacheTmp,
  };
  delete networkedDefaultCacheEnv.QWEN_DESKTOP_NODE_CACHE_DIR;
  const networkedDefaultCache = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: networkedDefaultCacheEnv,
  });
  assert.equal(networkedDefaultCache.status, 0, networkedDefaultCache.stderr);
  assert.ok(
    fs.existsSync(
      path.join(
        defaultCacheTmp,
        'qwen-desktop-node-cache',
        `v${nodeVersion}`,
        archiveName,
      ),
    ),
    'a networked run must fill the default cache',
  );

  // … and networked with a tarball list present the list is ignored: the
  // registry pins are installed, without --offline.
  fs.rmSync(fetchLog, { force: true });
  const npmLogBeforeList = fs.readFileSync(npmLog, 'utf8');
  const networkedWithList = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: {
      ...env,
      QWEN_DESKTOP_PTY_TARBALLS: stagedTarballs.join(path.delimiter),
    },
  });
  assert.equal(networkedWithList.status, 0, networkedWithList.stderr);
  const networkedWithListCalls = fs
    .readFileSync(npmLog, 'utf8')
    .slice(npmLogBeforeList.length)
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(networkedWithListCalls.length, 1);
  const [networkedWithListArgs] = networkedWithListCalls;
  assert.deepEqual(
    networkedWithListArgs.filter((arg) => arg.startsWith('@lydell/')),
    ['@lydell/node-pty@0.0.0-test', '@lydell/node-pty-darwin-x64@0.0.0-test'],
  );
  assert.equal(networkedWithListArgs.includes('--offline'), false);
  assert.equal(
    networkedWithListArgs.some((arg) => arg.endsWith('.tgz')),
    false,
    'a networked install must not use the staged tarballs',
  );

  // A read-only prepared cache stays usable: a networked run warns instead
  // of failing when it cannot refresh the cache, and a corrupt cached
  // archive is reported rather than masked by a raw permission error.
  // (chmod means nothing to root and little on Windows.)
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    // A copy failure is neither a checksum failure nor a reason to download:
    // the run reports the copy error and the cached archive stays.
    fs.chmodSync(cachedArchivePath, 0o000);
    try {
      const copyFailure = spawnSync(process.execPath, [testScript], {
        encoding: 'utf8',
        env,
      });
      assert.equal(copyFailure.status, 1, copyFailure.stderr);
      assert.match(
        copyFailure.stderr,
        /Could not copy the cached .* into the staging directory/,
      );
      assert.equal(
        fs.existsSync(cachedArchivePath),
        true,
        'a copy failure must keep the cached archive',
      );
    } finally {
      fs.chmodSync(cachedArchivePath, 0o644);
    }
    fs.chmodSync(cacheDir, 0o555);
    try {
      const readOnlyHit = spawnSync(process.execPath, [testScript], {
        encoding: 'utf8',
        env,
      });
      assert.equal(readOnlyHit.status, 0, readOnlyHit.stderr);
      assert.match(readOnlyHit.stdout, /Using cached Node\.js runtime/);
      assert.match(readOnlyHit.stderr, /Could not refresh the runtime cache/);
      fs.chmodSync(cacheDir, 0o755);
      fs.writeFileSync(cachedArchivePath, 'corrupt bytes');
      fs.chmodSync(cacheDir, 0o555);
      // Networked over a read-only cache with a corrupt archive: the bad
      // file stays, the run says so in a warning of its own and downloads a
      // fresh copy.
      const readOnlyCorruptNetworked = spawnSync(
        process.execPath,
        [testScript],
        { encoding: 'utf8', env },
      );
      assert.equal(
        readOnlyCorruptNetworked.status,
        0,
        readOnlyCorruptNetworked.stderr,
      );
      assert.match(
        readOnlyCorruptNetworked.stderr,
        /failed checksum validation and could not be removed/,
      );
      assert.ok(
        fs.readFileSync(fetchLog, 'utf8').includes(archiveName),
        'the networked run must download a fresh copy of the corrupt archive',
      );
      assert.equal(fs.existsSync(cachedArchivePath), true);
      // Offline the same cache is refused, and the archive is kept as well.
      const readOnlyCorrupt = spawnSync(
        process.execPath,
        [testScript],
        offlineArgs(),
      );
      assert.equal(readOnlyCorrupt.status, 1, readOnlyCorrupt.stderr);
      assert.match(
        readOnlyCorrupt.stderr,
        /failed checksum validation \(it was kept/,
      );
      assert.equal(fs.existsSync(cachedArchivePath), true);
    } finally {
      fs.chmodSync(cacheDir, 0o755);
      restoreCache();
    }
  }

  // A target the repo pins nothing for must still produce a runtime: the
  // degrade arm fires on a dropped pin, not on an unknown target, and failing
  // there would trade a missing Web Terminal for no app at all (#11872).
  // Emptying optionalDependencies reproduces that for this fixture's target,
  // which desktopTarget() accepts.
  fs.writeFileSync(
    path.join(sourceRoot, 'package.json'),
    JSON.stringify({ version: '0.0.0-test' }),
  );
  const degraded = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.equal(degraded.status, 0, degraded.stderr);
  assert.match(degraded.stderr, /@lydell\/node-pty is not pinned/);
  assert.equal(
    fs.existsSync(path.join(runtimeDir, 'qwen-code', 'lib', 'node_modules')),
    false,
  );

  // A missing target-specific prebuild pin should identify that package
  // instead of blaming the wrapper package, which remains pinned here.
  fs.writeFileSync(
    path.join(sourceRoot, 'package.json'),
    JSON.stringify({
      version: '0.0.0-test',
      optionalDependencies: { '@lydell/node-pty': '1.2.0-beta.10' },
    }),
  );
  const missingPrebuild = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.equal(missingPrebuild.status, 0, missingPrebuild.stderr);
  assert.match(
    missingPrebuild.stderr,
    /@lydell\/node-pty-darwin-x64 is not pinned/,
  );

  // Offline the gate's skip branch must behave identically: with a dropped
  // pin there is nothing to validate a tarball list against, so the gate
  // must not demand one — the run proceeds and the Node stage degrades
  // exactly as it does networked.
  fs.writeFileSync(
    path.join(sourceRoot, 'package.json'),
    JSON.stringify({ version: '0.0.0-test' }),
  );
  fs.rmSync(fetchLog, { force: true });
  const npmLogBeforeOfflineDegraded = fs.readFileSync(npmLog, 'utf8');
  const offlineDegraded = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: offlineBase,
  });
  assert.equal(offlineDegraded.status, 0, offlineDegraded.stderr);
  assert.match(offlineDegraded.stderr, /@lydell\/node-pty is not pinned/);
  assert.equal(
    fs.existsSync(fetchLog),
    false,
    'the offline degrade arm must not fetch anything',
  );
  assert.equal(
    fs.readFileSync(npmLog, 'utf8'),
    npmLogBeforeOfflineDegraded,
    'the degraded offline run must not reach npm',
  );
  assert.equal(
    fs.existsSync(path.join(runtimeDir, 'qwen-code', 'lib', 'node_modules')),
    false,
    'the offline degrade arm must stage no PTY packages',
  );
  fs.writeFileSync(
    path.join(sourceRoot, 'package.json'),
    JSON.stringify({
      version: '0.0.0-test',
      optionalDependencies: { '@lydell/node-pty': '1.2.0-beta.10' },
    }),
  );

  // QWEN_DESKTOP_SKIP_BUILD=1 reusing an npm-prepared dist/ (where split tools
  // moved out of dist/vendor/ into dist-native/<target>/vendor/) must restore
  // the selected target's binaries, hash them into checksums.json, drop foreign
  // targets, and fail loudly if the target binary is missing altogether.
  fs.rmSync(path.join(sourceRoot, 'dist', 'vendor'), {
    recursive: true,
    force: true,
  });
  const nativeDarwinRg = path.join(
    sourceRoot,
    'dist-native',
    'darwin-x64',
    'vendor',
    'ripgrep',
    'x64-darwin',
    'rg',
  );
  const nativeLinuxRg = path.join(
    sourceRoot,
    'dist-native',
    'linux-x64',
    'vendor',
    'ripgrep',
    'x64-linux',
    'rg',
  );
  const nativeDarwinScan = path.join(
    sourceRoot,
    'dist-native',
    'darwin-x64',
    'vendor',
    'session-scan',
    'x64-darwin',
    'qwen-session-scan',
  );
  fs.mkdirSync(path.dirname(nativeDarwinRg), { recursive: true });
  fs.mkdirSync(path.dirname(nativeLinuxRg), { recursive: true });
  fs.mkdirSync(path.dirname(nativeDarwinScan), { recursive: true });
  fs.writeFileSync(nativeDarwinRg, 'npm-staged-darwin-x64-rg');
  fs.writeFileSync(nativeLinuxRg, 'foreign-linux-rg');
  fs.writeFileSync(nativeDarwinScan, 'npm-staged-darwin-x64-session-scan');

  const reusedNpmDist = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.equal(reusedNpmDist.status, 0, reusedNpmDist.stderr);
  assert.equal(
    fs.readFileSync(stagedRipgrep, 'utf8'),
    'npm-staged-darwin-x64-rg',
  );
  assert.equal(
    fs.existsSync(
      path.join(
        runtimeDir,
        'qwen-code',
        'lib',
        'vendor',
        'ripgrep',
        'x64-linux',
      ),
    ),
    false,
    'foreign target vendor binaries must not be bundled into the runtime',
  );
  const reusedChecksums = JSON.parse(
    fs.readFileSync(
      path.join(runtimeDir, 'qwen-code', 'checksums.json'),
      'utf8',
    ),
  );
  assert.equal(
    reusedChecksums['lib/vendor/ripgrep/x64-darwin/rg'],
    crypto
      .createHash('sha256')
      .update('npm-staged-darwin-x64-rg')
      .digest('hex'),
  );
  assert.equal(
    reusedChecksums['lib/vendor/session-scan/x64-darwin/qwen-session-scan'],
    crypto
      .createHash('sha256')
      .update('npm-staged-darwin-x64-session-scan')
      .digest('hex'),
  );

  fs.rmSync(nativeDarwinRg);
  const missingNative = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.notEqual(missingNative.status, 0);
  assert.match(
    missingNative.stderr,
    /Required vendored binary missing for desktop target darwin-x64: vendor\/ripgrep\/x64-darwin\/rg/,
  );
  fs.writeFileSync(nativeDarwinRg, 'npm-staged-darwin-x64-rg');

  // S3 ships session-scan on darwin-x64 as well, so a split layout missing it
  // must fail closed instead of silently dropping the helper.
  fs.rmSync(nativeDarwinScan);
  const missingNativeScan = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.notEqual(missingNativeScan.status, 0);
  assert.match(
    missingNativeScan.stderr,
    /Required vendored binary missing for desktop target darwin-x64: vendor\/session-scan\/x64-darwin\/qwen-session-scan/,
  );
  fs.writeFileSync(nativeDarwinScan, 'npm-staged-darwin-x64-session-scan');

  // Legacy QWEN_CODE_ROOT (e.g. v0.29.3 darwin-arm64 before session-scan
  // existed) must succeed when rg is present and session-scan does not exist in
  // that checkout, while a split layout (dist-native/darwin-arm64) must fail
  // closed when session-scan is missing.
  const arm64ArchiveName = `node-v${nodeVersion}-darwin-arm64.tar.gz`;
  const arm64ArchivePath = path.join(directory, arm64ArchiveName);
  const arm64ExtractedRoot = path.join(
    directory,
    `node-v${nodeVersion}-darwin-arm64`,
  );
  fs.mkdirSync(path.join(arm64ExtractedRoot, 'bin'), { recursive: true });
  fs.copyFileSync(
    path.join(extractedRoot, 'bin', 'node'),
    path.join(arm64ExtractedRoot, 'bin', 'node'),
  );
  fs.writeFileSync(path.join(arm64ExtractedRoot, 'LICENSE'), 'test\n');
  execFileSync('tar', [
    '-czf',
    arm64ArchivePath,
    '-C',
    directory,
    `node-v${nodeVersion}-darwin-arm64`,
  ]);
  const arm64Hash = crypto
    .createHash('sha256')
    .update(fs.readFileSync(arm64ArchivePath))
    .digest('hex');
  fs.appendFileSync(checksumsPath, `${arm64Hash}  ${arm64ArchiveName}\n`);
  const arm64Env = {
    ...env,
    QWEN_DESKTOP_TARGET: 'aarch64-apple-darwin',
    QWEN_TEST_NODE_ARCHIVE: arm64ArchivePath,
  };
  fs.rmSync(path.join(sourceRoot, 'dist-native'), {
    recursive: true,
    force: true,
  });
  const legacyArm64Rg = path.join(
    sourceRoot,
    'dist',
    'vendor',
    'ripgrep',
    'arm64-darwin',
    'rg',
  );
  const legacyLinuxLandlock = path.join(
    sourceRoot,
    'dist',
    'vendor',
    'landlock-run',
    'x64-linux',
    'qwen-landlock-run',
  );
  fs.mkdirSync(path.dirname(legacyArm64Rg), { recursive: true });
  fs.mkdirSync(path.dirname(legacyLinuxLandlock), { recursive: true });
  fs.writeFileSync(legacyArm64Rg, 'v0.29.3-arm64-rg');
  fs.writeFileSync(legacyLinuxLandlock, 'linux-only-landlock');

  const legacyArm64Res = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: arm64Env,
  });
  assert.equal(legacyArm64Res.status, 0, legacyArm64Res.stderr);
  assert.equal(
    fs.readFileSync(
      path.join(
        runtimeDir,
        'qwen-code',
        'lib',
        'vendor',
        'ripgrep',
        'arm64-darwin',
        'rg',
      ),
      'utf8',
    ),
    'v0.29.3-arm64-rg',
  );
  assert.equal(
    fs.existsSync(
      path.join(runtimeDir, 'qwen-code', 'lib', 'vendor', 'landlock-run'),
    ),
    false,
    'empty foreign tool directories must be pruned from non-Linux Desktop runtimes',
  );

  // Split darwin-arm64 layout missing session-scan must fail closed.
  fs.rmSync(path.join(sourceRoot, 'dist', 'vendor'), {
    recursive: true,
    force: true,
  });
  const splitArm64Rg = path.join(
    sourceRoot,
    'dist-native',
    'darwin-arm64',
    'vendor',
    'ripgrep',
    'arm64-darwin',
    'rg',
  );
  fs.mkdirSync(path.dirname(splitArm64Rg), { recursive: true });
  fs.writeFileSync(splitArm64Rg, 'split-arm64-rg');
  const splitMissingSessionScan = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: arm64Env,
  });
  assert.notEqual(splitMissingSessionScan.status, 0);
  assert.match(
    splitMissingSessionScan.stderr,
    /Required vendored binary missing for desktop target darwin-arm64: vendor\/session-scan\/arm64-darwin\/qwen-session-scan/,
  );

  // A QWEN_CODE_ROOT checkout that predates the x64 session-scan helpers
  // (0.30.8) declares ripgrep only for these targets in its own release
  // matrix, so preparation must not demand a helper that checkout never
  // shipped. The self-contained table stays strict when the matrix is absent
  // or cannot be loaded.
  fs.rmSync(path.join(sourceRoot, 'dist', 'vendor'), {
    recursive: true,
    force: true,
  });
  fs.rmSync(path.join(sourceRoot, 'dist-native'), {
    recursive: true,
    force: true,
  });
  const legacyScanDir = path.join(
    sourceRoot,
    'packages',
    'core',
    'vendor',
    'session-scan',
    'arm64-linux',
  );
  const legacyX64Rg = path.join(
    sourceRoot,
    'packages',
    'core',
    'vendor',
    'ripgrep',
    'x64-darwin',
    'rg',
  );
  fs.mkdirSync(legacyScanDir, { recursive: true });
  fs.mkdirSync(path.dirname(legacyX64Rg), { recursive: true });
  fs.writeFileSync(
    path.join(legacyScanDir, 'qwen-session-scan'),
    'legacy-arm64-scan',
  );
  fs.writeFileSync(legacyX64Rg, 'legacy-x64-rg');
  const legacyReleaseMatrix = path.join(
    sourceRoot,
    'scripts',
    'release-packages.mjs',
  );
  fs.mkdirSync(path.dirname(legacyReleaseMatrix), { recursive: true });
  fs.writeFileSync(
    legacyReleaseMatrix,
    "export const NATIVE_PLATFORM_SPECS = [{ id: 'darwin-x64', requiredTools: ['ripgrep'] }];\n",
  );
  const legacyX64Res = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.equal(legacyX64Res.status, 0, legacyX64Res.stderr);
  assert.equal(
    fs.readFileSync(
      path.join(
        runtimeDir,
        'qwen-code',
        'lib',
        'vendor',
        'ripgrep',
        'x64-darwin',
        'rg',
      ),
      'utf8',
    ),
    'legacy-x64-rg',
  );
  assert.equal(
    fs.existsSync(
      path.join(runtimeDir, 'qwen-code', 'lib', 'vendor', 'session-scan'),
    ),
    false,
  );

  // The same legacy checkout in a split layout is still accepted.
  fs.rmSync(path.join(sourceRoot, 'packages', 'core', 'vendor'), {
    recursive: true,
    force: true,
  });
  const legacyX64SplitRg = path.join(
    sourceRoot,
    'dist-native',
    'darwin-x64',
    'vendor',
    'ripgrep',
    'x64-darwin',
    'rg',
  );
  fs.mkdirSync(path.dirname(legacyX64SplitRg), { recursive: true });
  fs.writeFileSync(legacyX64SplitRg, 'legacy-split-x64-rg');
  const legacyX64SplitRes = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.equal(legacyX64SplitRes.status, 0, legacyX64SplitRes.stderr);

  // If the source matrix cannot be loaded, the self-contained table keeps the
  // fail-closed behavior: this split layout still requires the helper.
  fs.writeFileSync(
    legacyReleaseMatrix,
    "throw new Error('broken release matrix');\n",
  );
  const brokenMatrixRes = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.notEqual(brokenMatrixRes.status, 0);
  assert.match(
    brokenMatrixRes.stderr,
    /Required vendored binary missing for desktop target darwin-x64: vendor\/session-scan\/x64-darwin\/qwen-session-scan/,
  );

  // Early releases (e.g. v0.29.4) load release-packages.mjs but predate
  // NATIVE_PLATFORM_SPECS: their macOS x64 targets shipped ripgrep only.
  fs.rmSync(path.join(sourceRoot, 'dist-native'), {
    recursive: true,
    force: true,
  });
  fs.mkdirSync(path.dirname(legacyX64Rg), { recursive: true });
  fs.writeFileSync(legacyX64Rg, 'early-x64-rg');
  fs.mkdirSync(legacyScanDir, { recursive: true });
  fs.writeFileSync(
    path.join(legacyScanDir, 'qwen-session-scan'),
    'early-arm64-scan',
  );
  fs.writeFileSync(
    legacyReleaseMatrix,
    'export const INDEPENDENT_PACKAGES = [];\n',
  );
  const earlyX64Res = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.equal(earlyX64Res.status, 0, earlyX64Res.stderr);
  assert.equal(
    fs.readFileSync(
      path.join(
        runtimeDir,
        'qwen-code',
        'lib',
        'vendor',
        'ripgrep',
        'x64-darwin',
        'rg',
      ),
      'utf8',
    ),
    'early-x64-rg',
  );

  // When the selected checkout declares session-scan required, a normal layout
  // missing the entire session-scan directory still fails closed instead of
  // skipping the requirement on directory-existence heuristics.
  fs.rmSync(path.join(sourceRoot, 'packages', 'core', 'vendor'), {
    recursive: true,
    force: true,
  });
  fs.mkdirSync(path.dirname(legacyX64Rg), { recursive: true });
  fs.writeFileSync(legacyX64Rg, 'declared-x64-rg');
  fs.writeFileSync(
    legacyReleaseMatrix,
    "export const NATIVE_PLATFORM_SPECS = [{ id: 'darwin-x64', requiredTools: ['ripgrep', 'session-scan'] }];\n",
  );
  const declaredMissingRes = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.notEqual(declaredMissingRes.status, 0);
  assert.match(
    declaredMissingRes.stderr,
    /Required vendored binary missing for desktop target darwin-x64: vendor\/session-scan\/x64-darwin\/qwen-session-scan/,
  );
  // A present but malformed NATIVE_PLATFORM_SPECS export is a broken matrix,
  // not an early release: the strict table still demands the x64 helper.
  fs.mkdirSync(path.dirname(legacyX64Rg), { recursive: true });
  fs.writeFileSync(legacyX64Rg, 'malformed-x64-rg');
  fs.mkdirSync(legacyScanDir, { recursive: true });
  fs.writeFileSync(
    path.join(legacyScanDir, 'qwen-session-scan'),
    'malformed-arm64-scan',
  );
  for (const malformed of ["'not-an-array'", 'null']) {
    fs.writeFileSync(
      legacyReleaseMatrix,
      `export const NATIVE_PLATFORM_SPECS = ${malformed};\n`,
    );
    const malformedRes = spawnSync(process.execPath, [testScript], {
      encoding: 'utf8',
      env,
    });
    assert.notEqual(malformedRes.status, 0, malformed);
    assert.match(
      malformedRes.stderr,
      /Required vendored binary missing for desktop target darwin-x64: vendor\/session-scan\/x64-darwin\/qwen-session-scan/,
    );
  }

  // A broken matrix must fail closed even when no session-scan trace exists
  // anywhere: no vendor dir in the selected checkout, no split layout, and no
  // copy staged from dist/vendor into the runtime lib dir.
  fs.rmSync(path.join(sourceRoot, 'packages', 'core', 'vendor'), {
    recursive: true,
    force: true,
  });
  fs.mkdirSync(path.dirname(legacyX64Rg), { recursive: true });
  fs.writeFileSync(legacyX64Rg, 'broken-no-trace-x64-rg');
  // Every shape that yields no usable declaration for the selected target:
  // non-array export, a module that throws on import, an empty array, an entry
  // without requiredTools, a non-array requiredTools, an empty tool list, a
  // list naming only tools this script cannot stage, a null entry, and a module
  // that exports nothing at all.
  for (const brokenShape of [
    "export const NATIVE_PLATFORM_SPECS = 'not-an-array';",
    "throw new Error('matrix cannot be loaded');",
    'export const NATIVE_PLATFORM_SPECS = [];',
    "export const NATIVE_PLATFORM_SPECS = [{ id: 'darwin-x64' }];",
    "export const NATIVE_PLATFORM_SPECS = [{ id: 'darwin-x64', requiredTools: 'ripgrep' }];",
    "export const NATIVE_PLATFORM_SPECS = [{ id: 'darwin-x64', requiredTools: [] }];",
    "export const NATIVE_PLATFORM_SPECS = [{ id: 'darwin-x64', requiredTools: ['bogus-tool'] }];",
    "export const NATIVE_PLATFORM_SPECS = [{ id: 'darwin-x64', requiredTools: [''] }];",
    "export const NATIVE_PLATFORM_SPECS = [{ id: 'darwin-x64', requiredTools: [123] }];",
    'export const NATIVE_PLATFORM_SPECS = [null];',
    "export const NATIVE_PLATFORM_SPECS = [{ id: 'darwin-arm64' }, null];",
    '',
    '// truncated matrix',
  ]) {
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    fs.writeFileSync(legacyReleaseMatrix, `${brokenShape}\n`);
    const brokenNoTraceRes = spawnSync(process.execPath, [testScript], {
      encoding: 'utf8',
      env,
    });
    const shapeLabel = brokenShape || '(empty module)';
    assert.notEqual(brokenNoTraceRes.status, 0, shapeLabel);
    assert.match(
      brokenNoTraceRes.stderr,
      /Required vendored binary missing for desktop target darwin-x64: vendor\/session-scan\/x64-darwin\/qwen-session-scan/,
      shapeLabel,
    );
  }

  // With no trace of any helper at all — dist/vendor is already gone here, so
  // dropping the checkout's vendor dir leaves neither helper on disk — the same
  // broken shape must still stop packaging instead of staging an empty runtime.
  fs.rmSync(path.join(sourceRoot, 'packages', 'core', 'vendor'), {
    recursive: true,
    force: true,
  });
  fs.rmSync(runtimeDir, { recursive: true, force: true });
  fs.writeFileSync(
    legacyReleaseMatrix,
    "export const NATIVE_PLATFORM_SPECS = [{ id: 'darwin-x64', requiredTools: ['bogus-tool'] }];\n",
  );
  const noHelperAtAllRes = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.notEqual(noHelperAtAllRes.status, 0);
  assert.match(
    noHelperAtAllRes.stderr,
    /Required vendored binary missing for desktop target darwin-x64: vendor\/ripgrep\/x64-darwin\/rg/,
  );

  // A declaration naming a known tool stays usable even when it also lists a
  // tool this script cannot stage: only wholly unusable lists are broken data.
  fs.mkdirSync(path.dirname(legacyX64Rg), { recursive: true });
  fs.writeFileSync(legacyX64Rg, 'mixed-declaration-x64-rg');
  fs.rmSync(runtimeDir, { recursive: true, force: true });
  fs.writeFileSync(
    legacyReleaseMatrix,
    "export const NATIVE_PLATFORM_SPECS = [{ id: 'darwin-x64', requiredTools: ['ripgrep', 'bogus-tool'] }];\n",
  );
  const mixedDeclarationRes = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.equal(mixedDeclarationRes.status, 0, mixedDeclarationRes.stderr);
  assert.equal(
    fs.readFileSync(
      path.join(
        runtimeDir,
        'qwen-code',
        'lib',
        'vendor',
        'ripgrep',
        'x64-darwin',
        'rg',
      ),
      'utf8',
    ),
    'mixed-declaration-x64-rg',
  );

  // An early release (module loads, no NATIVE_PLATFORM_SPECS export) stays
  // accepted on a target whose pre-S3 table already required session-scan:
  // arm64 has no late-target filtering to mask the early-release exclusion.
  fs.rmSync(path.join(sourceRoot, 'packages', 'core', 'vendor'), {
    recursive: true,
    force: true,
  });
  const earlyArm64Rg = path.join(
    sourceRoot,
    'packages',
    'core',
    'vendor',
    'ripgrep',
    'arm64-darwin',
    'rg',
  );
  fs.mkdirSync(path.dirname(earlyArm64Rg), { recursive: true });
  fs.writeFileSync(earlyArm64Rg, 'early-arm64-rg');
  fs.rmSync(runtimeDir, { recursive: true, force: true });
  fs.writeFileSync(
    legacyReleaseMatrix,
    'export const INDEPENDENT_PACKAGES = [];\n',
  );
  const earlyArm64Res = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: arm64Env,
  });
  assert.equal(earlyArm64Res.status, 0, earlyArm64Res.stderr);
  fs.rmSync(path.join(sourceRoot, 'packages', 'core', 'vendor'), {
    recursive: true,
    force: true,
  });
  fs.rmSync(path.join(sourceRoot, 'scripts'), { recursive: true, force: true });

  // Default local packaging (QWEN_CODE_ROOT unset) reads this repository's own
  // manifest, so a missing required helper fails closed there too.
  const repoVendorRg = path.join(
    directory,
    'packages',
    'core',
    'vendor',
    'ripgrep',
    'x64-darwin',
    'rg',
  );
  fs.cpSync(path.join(sourceRoot, 'dist'), path.join(directory, 'dist'), {
    recursive: true,
  });
  fs.cpSync(
    path.join(sourceRoot, 'package.json'),
    path.join(directory, 'package.json'),
  );
  fs.cpSync(path.join(sourceRoot, 'LICENSE'), path.join(directory, 'LICENSE'));
  fs.mkdirSync(path.dirname(repoVendorRg), { recursive: true });
  fs.writeFileSync(repoVendorRg, 'repo-root-x64-rg');
  const repoMatrix = path.join(directory, 'scripts', 'release-packages.mjs');
  fs.mkdirSync(path.dirname(repoMatrix), { recursive: true });
  fs.writeFileSync(
    repoMatrix,
    "export const NATIVE_PLATFORM_SPECS = [{ id: 'darwin-x64', requiredTools: ['ripgrep', 'session-scan'] }];\n",
  );
  const envWithoutRoot = { ...env };
  delete envWithoutRoot.QWEN_CODE_ROOT;
  const repoManifestRes = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: envWithoutRoot,
  });
  assert.notEqual(repoManifestRes.status, 0);
  assert.match(
    repoManifestRes.stderr,
    /Required vendored binary missing for desktop target darwin-x64: vendor\/session-scan\/x64-darwin\/qwen-session-scan/,
  );
  // Without a manifest the older-checkout tolerance still applies.
  fs.rmSync(repoMatrix);
  const noManifestRes = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: envWithoutRoot,
  });
  assert.equal(noManifestRes.status, 0, noManifestRes.stderr);
  for (const rel of ['dist', 'scripts', 'packages/core', 'LICENSE']) {
    fs.rmSync(path.join(directory, rel), { recursive: true, force: true });
  }
  fs.rmSync(path.join(directory, 'package.json'), { force: true });

  // Restore darwin-x64 fixture state for the final LICENSE-failure assertion.
  fs.mkdirSync(path.dirname(nativeDarwinRg), { recursive: true });
  fs.mkdirSync(path.dirname(nativeDarwinScan), { recursive: true });
  fs.writeFileSync(nativeDarwinRg, 'npm-staged-darwin-x64-rg');
  fs.writeFileSync(nativeDarwinScan, 'npm-staged-darwin-x64-session-scan');

  const marker = path.join(runtimeDir, 'qwen-code', 'complete-marker');
  fs.writeFileSync(marker, 'preserve me');
  const strandedRoot = path.join(runtimeDir, '.prepare-stranded');
  fs.mkdirSync(strandedRoot);
  fs.renameSync(
    path.join(runtimeDir, 'qwen-code'),
    path.join(strandedRoot, 'previous'),
  );
  fs.rmSync(path.join(sourceRoot, 'LICENSE'));
  const failed = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.notEqual(failed.status, 0);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'preserve me');
  assert.deepEqual(
    fs.readdirSync(runtimeDir).filter((entry) => entry.startsWith('.prepare-')),
    [],
  );

  // Stranded again, then refused by the very first offline refusal — an
  // unnamed cache. Recovery needs neither cache nor network, so it must
  // have run before that refusal; otherwise a misconfigured offline run
  // would keep the stranded runtime forever.
  fs.mkdirSync(strandedRoot);
  fs.renameSync(
    path.join(runtimeDir, 'qwen-code'),
    path.join(strandedRoot, 'previous'),
  );
  const strandedRefused = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: offlineNoCacheDir,
  });
  assert.equal(strandedRefused.status, 1, strandedRefused.stderr);
  assert.match(
    strandedRefused.stderr,
    /set QWEN_DESKTOP_NODE_CACHE_DIR to a prepared cache/,
  );
  assert.equal(
    fs.existsSync(marker),
    true,
    'a refused offline run must still repair a stranded runtime',
  );
  assert.equal(fs.readFileSync(marker, 'utf8'), 'preserve me');
  assert.deepEqual(
    fs.readdirSync(runtimeDir).filter((entry) => entry.startsWith('.prepare-')),
    [],
  );
}

function testUpdaterMirrorConfiguration() {
  assert.equal(
    tauriConfig.plugins?.updater?.endpoints,
    undefined,
    'Updater feeds must have one source of truth in the client code.',
  );
  assert.equal(
    typeof tauriConfig.plugins?.updater?.pubkey,
    'string',
    'The updater signature trust anchor must remain configured.',
  );
  assert.ok(
    (tauriConfig.plugins?.updater?.pubkey ?? '').length > 0,
    'The updater pubkey must be non-empty.',
  );
  const main = fs.readFileSync(
    path.join(packageDir, 'src-tauri', 'src', 'main.rs'),
    'utf8',
  );
  assert.match(
    main,
    /const UPDATE_CHECK_TIMEOUT: Duration = Duration::from_secs\(3\);/,
  );
  assert.match(
    main,
    /app\.updater_builder\(\)\s*\.timeout\(UPDATE_CHECK_TIMEOUT\)/,
  );
  assert.match(
    main,
    /const UPDATE_FEED_URLS: \[&str; 2\] = \[\s*"https:\/\/qwen-code-assets\.oss-cn-hangzhou\.aliyuncs\.com\/desktop\/latest\/desktop-latest\.json",\s*"https:\/\/github\.com\/QwenLM\/qwen-code\/releases\/download\/desktop-latest\/desktop-latest\.json",\s*\];/,
  );
  assert.match(main, /async fn check_update_feeds<T, F, Fut>\(/);
  assert.match(
    main,
    /resolve_update_endpoints\(configured_updater_endpoints\(&app\)\)/,
  );
  assert.match(main, /check_update_feeds\(&endpoint_refs,/);
  assert.match(main, /for endpoint in endpoints \{/);
  assert.match(main, /\.endpoints\(vec!\[endpoint\]\)/);
  assert.match(main, /configured_updater_target\(&app\)/);
  assert.match(main, /builder\.target\(target\)/);
  assert.match(main, /Ok\(Some\(update\)\) => return Ok\(Some\(update\)\)/);
  assert.match(main, /"QWEN_DESKTOP_DISABLE_UPDATES"/);
  // The adapter must actually read the env var: without this pin, rewiring
  // updates_disabled() to any other source keeps every other gate green.
  assert.match(
    main,
    /fn updates_disabled\(\) -> bool \{\s*updates_disabled_value\(\s*std::env::var_os\(DISABLE_UPDATES_ENV\)\s*\.as_deref\(\)\s*,?\s*\)\s*\}/,
    'updates_disabled() must read DISABLE_UPDATES_ENV so the opt-out env var reaches the parser.',
  );
  // The gate must run before the task is spawned: moving it inside the task,
  // after check_for_update, would still phone home to the update feed.
  assert.match(
    main,
    /fn check_updates_silently\(app: AppHandle\) \{\s*if cfg!\(debug_assertions\) \|\| updates_disabled\(\) \{\s*return;\s*\}\s*tauri::async_runtime::spawn\(/,
  );
  assert.equal((main.match(/check_for_update\(&app\)/g) ?? []).length, 2);
}

function testBootstrapBridgeConfiguration() {
  assert.equal(
    tauriConfig.app?.withGlobalTauri,
    true,
    'The Bootstrap UI requires window.__TAURI__ for desktop commands.',
  );
  assert.deepEqual(
    tauriConfig.app?.security?.capabilities,
    ['bootstrap', 'web-shell-external-url'],
    'The local bootstrap and remote Web Shell capabilities must be enabled.',
  );
  const capability = JSON.parse(
    fs.readFileSync(
      path.join(packageDir, 'src-tauri', 'capabilities', 'bootstrap.json'),
      'utf8',
    ),
  );
  assert.deepEqual(capability.windows, ['main']);
  assert.equal(
    capability.remote,
    undefined,
    'The bootstrap capability must not grant remote IPC access.',
  );
  assert.deepEqual(capability.permissions, [
    'core:event:allow-listen',
    'core:event:allow-unlisten',
    'core:window:allow-start-dragging',
    'allow-bootstrap-state',
    'allow-change-zoom',
    'allow-choose-conversations-dir',
    'allow-choose-workspace',
    'allow-conversations-dir-state',
    'allow-install-update',
    'allow-open-download-page',
    'allow-open-logs',
    'allow-reset-conversations-dir',
    'allow-restart-runtime',
  ]);

  // Declaring an app ACL manifest makes every app command opt-in, so one that
  // is registered but missing from build.rs is denied at runtime with no build
  // error to point at it.
  const build = fs.readFileSync(
    path.join(packageDir, 'src-tauri', 'build.rs'),
    'utf8',
  );
  const main = fs.readFileSync(
    path.join(packageDir, 'src-tauri', 'src', 'main.rs'),
    'utf8',
  );
  // One class shared by both parsers, and wide enough for any Rust identifier.
  // If the two drift, or the class is narrower than the names it parses, a
  // command is dropped from `listed` and `registered` identically: deepEqual
  // still passes and the grant loop below never demands its capability, so a
  // command that is registered but ungranted ships green and is only denied at
  // runtime. Both parses stay bounded to the declaration slices, so the wide
  // class cannot pick up unrelated identifiers elsewhere in the file.
  const COMMAND_NAME = '[A-Za-z0-9_]+';
  const commandsStart = build.indexOf('const COMMANDS');
  const listed = [
    ...build
      .slice(commandsStart, build.indexOf('];', commandsStart))
      .matchAll(new RegExp(`"(${COMMAND_NAME})"`, 'g')),
  ].map(([, command]) => command);
  const handlerStart = main.indexOf('generate_handler![');
  const registered = [
    ...main
      .slice(handlerStart, main.indexOf('])', handlerStart))
      .matchAll(new RegExp(`\\b(${COMMAND_NAME}),`, 'g')),
  ].map(([, command]) => command);
  assert.deepEqual(
    [...listed].sort(),
    [...registered].sort(),
    'build.rs must list exactly the commands main.rs registers.',
  );
  const webShellCapability = JSON.parse(
    fs.readFileSync(
      path.join(
        packageDir,
        'src-tauri',
        'capabilities',
        'web-shell-external-url.json',
      ),
      'utf8',
    ),
  );
  for (const command of listed) {
    const permission = `allow-${command.replaceAll('_', '-')}`;
    assert.ok(
      capability.permissions.includes(permission) ||
        webShellCapability.permissions.includes(permission),
      `A desktop capability must grant ${command}.`,
    );
  }
  assert.ok(
    registered.includes('change_zoom'),
    'The zoom shortcut script invokes change_zoom; renaming the command means renaming it there too.',
  );

  assert.equal(webShellCapability.local, false);
  assert.deepEqual(webShellCapability.remote, {
    urls: ['http://127.0.0.1:*'],
  });
  assert.deepEqual(webShellCapability.windows, ['main']);
  // The daemon-served page reaches the external-URL opener, the zoom
  // shortcut, the desktop Conversations-folder setting (#19428), and the
  // live Web Preview origin registration (#21395). The workspace, updater,
  // and log commands stay bootstrap-only.
  assert.deepEqual(webShellCapability.permissions, [
    'core:window:allow-start-dragging',
    {
      identifier: 'opener:allow-open-url',
      allow: [{ url: 'http://*' }, { url: 'https://*' }, { url: 'mailto:*' }],
    },
    'allow-change-zoom',
    'allow-choose-conversations-dir',
    'allow-conversations-dir-state',
    'allow-reset-conversations-dir',
    'allow-set-web-preview-origin',
  ]);

  assert.match(main, /title_bar_style\(tauri::TitleBarStyle::Overlay\)/);
  assert.match(main, /hidden_title\(true\)/);
  assert.match(main, /initialization_script\(MACOS_TITLEBAR_INIT_SCRIPT\)/);
}

function testZoomHotkeyScript() {
  const main = fs.readFileSync(
    path.join(packageDir, 'src-tauri', 'src', 'main.rs'),
    'utf8',
  );
  const script = /const ZOOM_HOTKEY_SCRIPT: &str = r#"([\s\S]*?)"#;/.exec(
    main,
  )?.[1];
  assert.ok(script, 'main.rs must keep the zoom shortcut script.');
  // Simulating the constant proves nothing if the webview never receives it, so
  // pin the injection the same way the titlebar script is pinned above.
  assert.match(main, /initialization_script\(ZOOM_HOTKEY_SCRIPT\)/);
  // Pinning only the injection would leave the persisted factor free to go
  // unapplied: both application sites discard their Result via `let _ =`, so
  // dropping either - or re-applying on Started, before the document exists -
  // ships green with no runtime error, and the README's "the chosen factor is
  // restored on the next launch" quietly stops being true.
  assert.match(main, /\.on_page_load\(/);
  assert.match(
    main,
    /PageLoadEvent::Finished/,
    'Zoom must be re-applied after the document finishes loading.',
  );
  assert.match(
    main,
    /webview\.set_zoom\(state\.settings\.zoom\(\)\.unwrap_or\(DEFAULT_ZOOM\)\)/,
    'on_page_load must apply the persisted factor to the webview.',
  );
  assert.match(
    main,
    /let _ = window\.set_zoom\(zoom\);/,
    'Startup must apply the persisted factor to the first document.',
  );

  const listeners = [];
  const invoked = [];
  const mainFrame = {};
  vm.runInNewContext(
    script,
    {
      window: {
        self: mainFrame,
        top: mainFrame,
        __TAURI__: {
          core: {
            invoke: async (command, args) => {
              invoked.push({ command, args });
            },
          },
        },
        addEventListener: (event, listener, options) => {
          listeners.push({ event, listener, options });
        },
      },
    },
    { timeout: 5000 },
  );

  const subframeListeners = [];
  vm.runInNewContext(
    script,
    {
      window: {
        self: {},
        top: {},
        addEventListener: (event) => subframeListeners.push(event),
      },
    },
    { timeout: 5000 },
  );
  assert.equal(
    subframeListeners.length,
    0,
    'Preview subframes must not install window zoom listeners.',
  );

  let stopped = false;
  const dispatch = (event, properties) => {
    const registered = listeners.find((entry) => entry.event === event);
    assert.ok(registered, `The script must listen for ${event}.`);
    let prevented = false;
    stopped = false;
    registered.listener({
      preventDefault: () => {
        prevented = true;
      },
      // Spied rather than left unstubbed: without it a stopPropagation() on any
      // path throws a TypeError before send() and the failure names the stub
      // instead of the gesture the script claims.
      stopPropagation: () => {
        stopped = true;
      },
      ...properties,
    });
    return prevented;
  };

  assert.equal(
    listeners.find((entry) => entry.event === 'keydown').options,
    true,
    'The keydown listener must capture, so an editor that stops propagation cannot swallow the shortcut.',
  );
  // Read field by field: the options object comes from the vm realm, so it has
  // a different Object.prototype than a literal here.
  const wheel = listeners.find((entry) => entry.event === 'wheel').options;
  assert.equal(wheel.capture, true);
  assert.equal(
    wheel.passive,
    false,
    'The wheel listener must stay non-passive to suppress the pinch gesture.',
  );

  for (const [properties, action] of [
    [{ metaKey: true, key: '=' }, 'in'],
    [{ ctrlKey: true, key: '+' }, 'in'],
    [{ ctrlKey: true, key: '-' }, 'out'],
    [{ metaKey: true, key: '0' }, 'reset'],
  ]) {
    assert.equal(dispatch('keydown', properties), true);
    assert.equal(invoked.at(-1).command, 'change_zoom');
    assert.equal(invoked.at(-1).args.action, action);
  }

  // Shortcuts the shell does not own must reach the page untouched.
  const owned = invoked.length;
  for (const properties of [
    { ctrlKey: true, key: 'a' },
    { key: '=' },
    { altKey: true, metaKey: true, key: '=' },
  ]) {
    assert.equal(dispatch('keydown', properties), false);
  }
  assert.equal(invoked.length, owned);

  // A trackpad pinch reaches the page as a ctrlKey wheel event, in both
  // directions: one discrete notch stays exactly one zoom step.
  assert.equal(dispatch('wheel', { ctrlKey: true, deltaY: -120 }), true);
  assert.equal(invoked.at(-1).command, 'change_zoom');
  assert.equal(invoked.at(-1).args.action, 'in');
  // Cancelling the default is not enough: the notch keeps propagating, and the
  // page's own wheel consumers then read a scroll that provably will not
  // happen. TranscriptViewport drops the selection and scroll anchor and pages
  // history in; MessageList marks user scroll intent.
  assert.equal(
    stopped,
    true,
    'A committed zoom step must stop propagating to the page wheel consumers.',
  );
  assert.equal(dispatch('wheel', { ctrlKey: true, deltaY: 120 }), true);
  assert.equal(invoked.at(-1).args.action, 'out');
  assert.equal(stopped, true, 'Both pinch directions must stop propagating.');
  // ctrl+shift+wheel is the horizontal-scroll gesture, not a pinch.
  assert.equal(
    dispatch('wheel', { ctrlKey: true, shiftKey: true, deltaY: -120 }),
    false,
    'ctrl+shift+wheel must reach the page instead of zooming.',
  );
  assert.equal(
    stopped,
    false,
    'ctrl+shift+wheel must keep propagating: the shell does not own it.',
  );
  assert.equal(dispatch('wheel', { deltaY: -120 }), false);
  assert.equal(
    stopped,
    false,
    'Plain scrolling must keep propagating, or the desktop shell loses transcript scroll, edge history loading and wheel intent.',
  );
  assert.equal(invoked.length, owned + 2);

  // A real pinch arrives as a burst of small deltas. Steps must follow the
  // accumulated movement, not the event count, or a gentle pinch sweeps the
  // factor to the clamp and the flusher persists it.
  const burst = invoked.length;
  for (let event = 0; event < 30; event += 1) {
    dispatch('wheel', { ctrlKey: true, deltaY: -2 });
  }
  // Exact, not merely bounded from above. An upper bound alone passes both when
  // the threshold is lowered - a third of a mouse notch then buys a full step,
  // which is the clamp-sweeping outcome this comment says the accumulator
  // prevents - and when it is raised past the burst total, where the pinch path
  // is simply dead and emits nothing.
  assert.equal(
    invoked.length - burst,
    1,
    `A 30-event pinch burst (-60) must emit exactly one zoom step, got ${
      invoked.length - burst
    }.`,
  );
  assert.equal(invoked.at(-1).args.action, 'in');

  // No vertical movement means nothing to zoom: the event, and the horizontal
  // scroll it belongs to, must pass through unowned.
  const afterBurst = invoked.length;
  assert.equal(dispatch('wheel', { ctrlKey: true, deltaY: 0 }), false);
  assert.equal(
    dispatch('wheel', { ctrlKey: true, deltaX: 50, deltaY: 0 }),
    false,
  );
  assert.equal(
    stopped,
    false,
    'A horizontal swipe carries no zoom: it and its scroll must pass through.',
  );
  assert.equal(invoked.length, afterBurst);

  // The other side of the threshold, which is what pins it from below: a burst
  // that stops one event short must buy nothing at all. It is already owned
  // though - preventDefault has cancelled its scroll on every event - so it
  // must stop propagating too, or the page's wheel consumers read a scroll that
  // cannot happen once per sub-threshold event while no zoom is emitted.
  const subThreshold = invoked.length;
  for (let event = 0; event < 29; event += 1) {
    assert.equal(
      dispatch('wheel', { ctrlKey: true, deltaY: -2 }),
      true,
      'An owned sub-threshold pinch event must still cancel the native scroll.',
    );
  }
  assert.equal(
    invoked.length,
    subThreshold,
    `A sub-threshold burst (-58) must not zoom, got ${
      invoked.length - subThreshold
    }.`,
  );
  assert.equal(
    stopped,
    true,
    'An owned sub-threshold pinch must stop propagating to the page wheel consumers.',
  );
}

function testResolveLogRoot() {
  const paths = {
    isolatedHome: path.join('/', 'home'),
    isolatedState: path.join('/', 'state'),
    appId: tauriConfig.identifier,
  };

  assert.equal(
    resolveLogRoot('darwin', {}, paths),
    path.join('/', 'home', 'Library', 'Logs', tauriConfig.identifier),
  );
  assert.equal(
    resolveLogRoot('linux', {}, paths),
    path.join('/', 'state', tauriConfig.identifier, 'logs'),
  );
  assert.equal(
    resolveLogRoot('win32', { LOCALAPPDATA: path.join('C:', 'x') }, paths),
    path.join('C:', 'x', tauriConfig.identifier, 'logs'),
  );
  assert.throws(
    () => resolveLogRoot('win32', {}, paths),
    /LOCALAPPDATA is required/,
  );

  // Structural invariants that cannot be tested through the exported helper:
  // the smoke must not override LOCALAPPDATA in the child env, and the
  // pre-spawn snapshot must precede the spawn call.
  const smoke = fs.readFileSync(
    path.join(packageDir, 'scripts', 'smoke-packaged.js'),
    'utf8',
  );
  assert.doesNotMatch(smoke, /^\s*LOCALAPPDATA:/m);
  assert.match(
    smoke,
    /QWEN_DESKTOP_DISABLE_SETTINGS_PERSISTENCE: '1'/,
    'Windows packaged smoke must not persist its temporary desktop state',
  );
  assert.match(
    smoke,
    /const logRoot = resolveLogRoot\(process\.platform, process\.env, \{/,
    'smoke must resolve log root via resolveLogRoot',
  );
  assert.match(
    smoke,
    /const appId = JSON\.parse\(\s*fs\.readFileSync\(\s*path\.join\(packageDir, 'src-tauri', 'tauri\.conf\.json'\),\s*'utf8',\s*\),\s*\)\.identifier;/,
    'smoke appId must be derived from the tauri.conf.json identifier',
  );
  const previousLogIndex = smoke.indexOf(
    'let previousLog = fs.readFileSync(logPath',
  );
  const spawnIndex = smoke.indexOf('const child = spawn(executable');
  assert.notEqual(previousLogIndex, -1, 'smoke must capture previousLog');
  assert.notEqual(spawnIndex, -1, 'smoke must spawn the child');
  assert.ok(
    previousLogIndex < spawnIndex,
    'previousLog must be captured before the child is spawned',
  );
  const readNewLogCalls = smoke.match(/const contents = readNewLog\(\)/g);
  assert.ok(
    readNewLogCalls && readNewLogCalls.length === 1,
    'the polling loop must be the only incremental readNewLog() call site',
  );
  assert.match(
    smoke,
    /console\.warn\([\s\S]*?previousLog = contents;/,
    'a rewritten log must warn and rebase the slice baseline',
  );
  assert.match(
    smoke,
    /const contents = fs\.readFileSync\(logPath, \{\s*encoding: 'utf8',\s*flag: 'a\+',\s*\}\);\s*throw smokeError\('Timed out waiting for packaged desktop runtime\.', contents\);/,
    'the timeout error must embed the full log, not the incremental delta',
  );
  assert.match(
    smoke,
    /sliceNewLog\(/,
    'smoke must slice the log via the tested sliceNewLog helper',
  );
  assert.match(
    smoke,
    /function smokeError[\s\S]*?Log: \$\{logPath\}/,
    'smokeError must embed the log path like the timeout error does',
  );
}

function testSliceNewLog() {
  assert.deepEqual(sliceNewLog('hello', ''), {
    text: 'hello',
    baseline: '',
  });
  assert.deepEqual(sliceNewLog('hello world', 'hello'), {
    text: ' world',
    baseline: 'hello',
  });
  assert.deepEqual(sliceNewLog('new', 'old'), {
    text: 'new',
    baseline: '',
  });
}

function testUpdateManifest(directory) {
  const assets = path.join(directory, 'assets');
  fs.mkdirSync(assets, { recursive: true });
  const artifacts = [
    'Qwen-Code-aarch64-apple-darwin.app.tar.gz',
    'Qwen-Code-x86_64-apple-darwin.app.tar.gz',
    'Qwen-Code_0.1.0_x64-setup.exe',
    'Qwen-Code_0.1.0_amd64.AppImage',
    'Qwen-Code_0.1.0_aarch64.AppImage',
    'Qwen-Code_0.1.0_amd64.deb',
    'Qwen-Code_0.1.0_arm64.deb',
    'Qwen-Code-0.1.0-1.x86_64-linux-x64-rpm-fedora44.rpm',
    'Qwen-Code-0.1.0-1.x86_64-linux-x64-rpm-rhel10.rpm',
  ];
  for (const artifact of artifacts) {
    assert.ok(
      !artifact.includes(' '),
      `Artifact name must not contain spaces: ${artifact}`,
    );
  }
  for (const artifact of artifacts) {
    fs.writeFileSync(path.join(assets, artifact), artifact);
    fs.writeFileSync(
      path.join(assets, `${artifact}.sig`),
      `signature:${artifact}\n`,
    );
  }
  const output = path.join(directory, 'desktop-latest.json');
  execFileSync(process.execPath, [
    manifestScript,
    '--assets',
    assets,
    '--repository',
    'QwenLM/qwen-code',
    '--tag',
    'desktop-v0.1.0',
    '--version',
    '0.1.0',
    '--output',
    output,
  ]);
  const manifest = JSON.parse(fs.readFileSync(output, 'utf8'));
  assert.equal(manifest.version, '0.1.0');
  assert.deepEqual(Object.keys(manifest.platforms).sort(), [
    'darwin-aarch64',
    'darwin-x86_64',
    'linux-aarch64',
    'linux-aarch64-deb',
    'linux-x86_64',
    'linux-x86_64-deb',
    'linux-x86_64-rpm-fedora44',
    'linux-x86_64-rpm-rhel10',
    'windows-x86_64',
  ]);
  for (const [platform, artifact] of [
    ['darwin-aarch64', artifacts[0]],
    ['darwin-x86_64', artifacts[1]],
    ['windows-x86_64', artifacts[2]],
    ['linux-x86_64', artifacts[3]],
    ['linux-aarch64', artifacts[4]],
    ['linux-x86_64-deb', artifacts[5]],
    ['linux-aarch64-deb', artifacts[6]],
    ['linux-x86_64-rpm-fedora44', artifacts[7]],
    ['linux-x86_64-rpm-rhel10', artifacts[8]],
  ]) {
    assert.equal(
      manifest.platforms[platform].signature,
      `signature:${artifact}`,
    );
    assert.equal(
      manifest.platforms[platform].url,
      `https://github.com/QwenLM/qwen-code/releases/download/desktop-v0.1.0/${encodeURIComponent(artifact)}`,
    );
  }

  execFileSync(process.execPath, [
    manifestScript,
    '--assets',
    assets,
    '--repository',
    'QwenLM/qwen-code',
    '--tag',
    'desktop-v0.1.0',
    '--version',
    '0.1.0',
    '--base-url',
    'https://mirror.example/desktop/v0.1.0/',
    '--output',
    output,
  ]);
  const mirrorManifest = JSON.parse(fs.readFileSync(output, 'utf8'));
  for (const [platform, artifact] of [
    ['darwin-aarch64', artifacts[0]],
    ['darwin-x86_64', artifacts[1]],
    ['windows-x86_64', artifacts[2]],
    ['linux-x86_64', artifacts[3]],
    ['linux-aarch64', artifacts[4]],
    ['linux-x86_64-deb', artifacts[5]],
    ['linux-aarch64-deb', artifacts[6]],
    ['linux-x86_64-rpm-fedora44', artifacts[7]],
    ['linux-x86_64-rpm-rhel10', artifacts[8]],
  ]) {
    assert.equal(
      mirrorManifest.platforms[platform].url,
      `https://mirror.example/desktop/v0.1.0/${encodeURIComponent(artifact)}`,
    );
  }

  // Re-mirroring an already-published release has to be able to reproduce the
  // feed that release shipped, so a platform it predates can be named as
  // optional -- by name, and only when it is genuinely absent (#12806).
  // `spawnOptions`/`outputValue` exist for the relative --output spelling both
  // production callers use (`cd`, then `--output desktop-latest.json`); every
  // other run here passes absolute paths and inherits this test's cwd.
  const spawnManifest = (spawnOptions, outputValue, ...extra) =>
    spawnSync(
      process.execPath,
      [
        manifestScript,
        '--assets',
        assets,
        '--repository',
        'QwenLM/qwen-code',
        '--tag',
        'desktop-v0.1.0',
        '--version',
        '0.1.0',
        '--output',
        outputValue,
        ...extra,
      ],
      { encoding: 'utf8', ...spawnOptions },
    );
  const runManifest = (...extra) => spawnManifest({}, output, ...extra);

  // Tolerated-and-present, which is the normal case on the only production
  // caller: sync-desktop-to-oss.yml passes --allow-missing-platform
  // linux-aarch64 on every SOURCE=release re-mirror, and from this release
  // onward that artifact is in the downloaded assets. Without this run the
  // `matches.length === 0 &&` conjunct is unpinned -- dropping it turns the
  // escape hatch into a blanket opt-out that omits the arm64 leg from the
  // mirror feed (the first updater endpoint) while the asset sits in the same
  // bucket, exits 0, and prints a warning that is false. That is #12806 again.
  const toleratedButPresent = runManifest(
    '--allow-missing-platform',
    'linux-aarch64',
  );
  assert.equal(toleratedButPresent.status, 0, toleratedButPresent.stderr);
  assert.deepEqual(
    Object.keys(JSON.parse(fs.readFileSync(output, 'utf8')).platforms).sort(),
    [
      'darwin-aarch64',
      'darwin-x86_64',
      'linux-aarch64',
      'linux-aarch64-deb',
      'linux-x86_64',
      'linux-x86_64-deb',
      'linux-x86_64-rpm-fedora44',
      'linux-x86_64-rpm-rhel10',
      'windows-x86_64',
    ],
    'a tolerated platform whose artifact did upload must still be published',
  );
  assert.doesNotMatch(
    toleratedButPresent.stdout,
    /::warning::/,
    'a tolerated platform that did upload must not be reported missing',
  );

  // Accumulation belongs to --allow-missing-platform alone. A duplicated
  // single-valued flag has to override: comma-joining it would put
  // `"version": "0.1.0,0.1.0"` in the signed feed, which the updater client
  // cannot parse as semver, and for --output it would write a file named
  // `<f>,<f>` so no feed exists at all -- both with the step exiting 0.
  const duplicatedVersion = runManifest('--version', '0.1.0');
  assert.equal(duplicatedVersion.status, 0, duplicatedVersion.stderr);
  assert.equal(
    JSON.parse(fs.readFileSync(output, 'utf8')).version,
    '0.1.0',
    'a repeated --version must override, not comma-join into the feed',
  );
  // Read the feed back the way duplicatedVersion does. On the absolute
  // fixture path a comma-joined --output dies with ENOENT for a parent that
  // does not exist, so `status === 0` only caught it by accident of the
  // fixture; deleting the feed first makes the assertion about where the run
  // wrote rather than about whether the write happened to fail.
  fs.rmSync(output);
  const duplicatedOutput = runManifest('--output', output);
  assert.equal(
    duplicatedOutput.status,
    0,
    `a repeated --output must override, not write a comma-joined filename: ${duplicatedOutput.stderr}`,
  );
  assert.equal(
    JSON.parse(fs.readFileSync(output, 'utf8')).version,
    '0.1.0',
    'a repeated --output must write the feed to the path that was asked for',
  );

  // Both production callers spell --output relatively after a `cd`
  // (sync-desktop-to-oss.yml:135, desktop-release.yml:721), and there the
  // comma-joined value is a legal filename in the cwd: the run exits 0, writes
  // `desktop-latest.json,desktop-latest.json`, and the upload step checksums a
  // path that holds no feed.
  const relativeDir = path.join(directory, 'relative-output');
  fs.mkdirSync(relativeDir, { recursive: true });
  const duplicatedRelativeOutput = spawnManifest(
    { cwd: relativeDir },
    'desktop-latest.json',
    '--output',
    'desktop-latest.json',
  );
  assert.equal(
    duplicatedRelativeOutput.status,
    0,
    duplicatedRelativeOutput.stderr,
  );
  assert.equal(
    JSON.parse(
      fs.readFileSync(path.join(relativeDir, 'desktop-latest.json'), 'utf8'),
    ).version,
    '0.1.0',
    'a repeated relative --output must override, not comma-join in the cwd',
  );
  assert.ok(
    !fs.existsSync(
      path.join(relativeDir, 'desktop-latest.json,desktop-latest.json'),
    ),
    'a repeated relative --output must not leave a comma-joined feed behind',
  );

  fs.rmSync(path.join(assets, artifacts[4]));
  fs.rmSync(path.join(assets, `${artifacts[4]}.sig`));
  const missingLeg = runManifest();
  assert.notEqual(missingLeg.status, 0);
  assert.match(
    missingLeg.stderr,
    /Expected one updater artifact for linux-aarch64, found 0/,
  );
  assert.doesNotMatch(
    missingLeg.stdout,
    /::warning::/,
    'a run that refused to publish must not also report a tolerated platform',
  );
  assert.match(
    runManifest('--allow-missing-platform', 'darwin-x86_64').stderr,
    /linux-aarch64, found 0/,
    'the escape hatch is keyed per platform, not a blanket opt-out',
  );
  const tolerant = runManifest('--allow-missing-platform', 'linux-aarch64');
  assert.equal(tolerant.status, 0, tolerant.stderr);
  assert.deepEqual(
    Object.keys(JSON.parse(fs.readFileSync(output, 'utf8')).platforms).sort(),
    [
      'darwin-aarch64',
      'darwin-x86_64',
      'linux-aarch64-deb',
      'linux-x86_64',
      'linux-x86_64-deb',
      'linux-x86_64-rpm-fedora44',
      'linux-x86_64-rpm-rhel10',
      'windows-x86_64',
    ],
  );
  // A dropped key is otherwise invisible: the run exits 0 and its log is
  // byte-identical to a complete one, so the omission is only discoverable by
  // diffing the published feed against the previous mirror.
  assert.match(
    tolerant.stdout,
    /::warning::no updater artifact for linux-aarch64/,
  );

  // Both spellings of a multi-valued option must mean the same thing: a
  // bash-array caller writes repeated flags, and plain assignment in
  // parseArguments would silently keep only the last one.
  fs.rmSync(path.join(assets, artifacts[0]));
  fs.rmSync(path.join(assets, `${artifacts[0]}.sig`));
  for (const spelling of [
    [
      '--allow-missing-platform',
      'linux-aarch64',
      '--allow-missing-platform',
      'darwin-aarch64',
    ],
    ['--allow-missing-platform', 'linux-aarch64,darwin-aarch64'],
  ]) {
    const both = runManifest(...spelling);
    assert.equal(both.status, 0, both.stderr);
    assert.deepEqual(
      Object.keys(JSON.parse(fs.readFileSync(output, 'utf8')).platforms).sort(),
      [
        'darwin-x86_64',
        'linux-aarch64-deb',
        'linux-x86_64',
        'linux-x86_64-deb',
        'linux-x86_64-rpm-fedora44',
        'linux-x86_64-rpm-rhel10',
        'windows-x86_64',
      ],
    );
  }

  // darwin-aarch64 is tolerated but linux-aarch64 is not, so this run throws
  // and writes no feed. It must not also publish an annotation claiming an
  // incomplete feed went out: GitHub parses workflow commands from stdout, so
  // a warning emitted at selection time turns a red run into a claim that
  // sends oncall looking for a truncated desktop-latest.json that never
  // existed, while the real cause is the other leg named in stderr.
  const refusedAfterTolerating = runManifest(
    '--allow-missing-platform',
    'darwin-aarch64',
  );
  assert.notEqual(refusedAfterTolerating.status, 0);
  assert.match(
    refusedAfterTolerating.stderr,
    /Expected one updater artifact for linux-aarch64, found 0/,
  );
  assert.doesNotMatch(
    refusedAfterTolerating.stdout,
    /::warning::/,
    'a run that refused to publish must not also report a tolerated platform',
  );

  for (const artifact of [artifacts[0], artifacts[4]]) {
    fs.writeFileSync(path.join(assets, artifact), artifact);
    fs.writeFileSync(
      path.join(assets, `${artifact}.sig`),
      `signature:${artifact}\n`,
    );
  }

  fs.rmSync(path.join(assets, `${artifacts[3]}.sig`));
  const failure = runManifest();
  assert.notEqual(failure.status, 0);
  assert.match(failure.stderr, /Missing updater signature/);
}

function testElectronBridgeManifest(directory) {
  const assets = path.join(directory, 'assets');
  fs.mkdirSync(assets, { recursive: true });
  const artifacts = [
    'Qwen-Code-Desktop-arm64.zip',
    'Qwen-Code-Desktop-x64.zip',
    'Qwen-Code-Desktop-arm64.dmg',
    'Qwen-Code-Desktop-x64.dmg',
  ];
  for (const artifact of artifacts) {
    fs.writeFileSync(path.join(assets, artifact), `contents:${artifact}`);
  }
  artifacts.push(
    'Qwen-Code-Desktop_0.1.0_x64-setup.exe',
    'Qwen-Code-Desktop_0.1.0_amd64.AppImage',
    // Not selected by any platform: the release matrix builds a second Linux
    // AppImage, and the linux manifest must keep picking the x64 one.
    'Qwen-Code-Desktop_0.1.0_aarch64.AppImage',
  );
  for (const artifact of artifacts.slice(4)) {
    fs.writeFileSync(path.join(assets, artifact), `contents:${artifact}`);
  }
  const macOutput = path.join(directory, 'latest-mac.yml');
  for (const [platform, filename, selected] of [
    ['macos', 'latest-mac.yml', artifacts.slice(0, 4)],
    ['windows', 'latest.yml', artifacts.slice(4, 5)],
    ['linux', 'latest-linux.yml', artifacts.slice(5, 6)],
  ]) {
    const output = path.join(directory, filename);
    execFileSync(process.execPath, [
      electronBridgeScript,
      '--assets',
      assets,
      '--platform',
      platform,
      '--version',
      '0.1.0',
      '--output',
      output,
    ]);
    const manifest = fs.readFileSync(output, 'utf8');
    assert.match(manifest, /^version: 0\.1\.0$/m);
    assert.match(
      manifest,
      /^releaseDate: '\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z'$/m,
    );
    for (const artifact of selected) {
      const contents = fs.readFileSync(path.join(assets, artifact));
      const sha512 = crypto
        .createHash('sha512')
        .update(contents)
        .digest('base64');
      assert.match(
        manifest,
        new RegExp(
          `^  - url: ${artifact.replaceAll('.', '\\.')}\\n    sha512: ${sha512.replaceAll('+', '\\+')}\\n    size: ${contents.length}$`,
          'm',
        ),
      );
      if (artifact === selected[0]) {
        assert.match(
          manifest,
          new RegExp(`^path: ${artifact.replaceAll('.', '\\.')}$`, 'm'),
        );
        assert.match(
          manifest,
          new RegExp(`^sha512: ${sha512.replaceAll('+', '\\+')}$`, 'm'),
        );
      }
    }
    assert.equal(
      (manifest.match(/^ {2}- url:/gm) ?? []).length,
      selected.length,
    );
  }
  const duplicateWindowsArtifact = path.join(
    assets,
    'Qwen-Code-Desktop_0.1.0_arm64-setup.exe',
  );
  fs.writeFileSync(duplicateWindowsArtifact, 'duplicate');
  const ambiguousWindows = spawnSync(
    process.execPath,
    [
      electronBridgeScript,
      '--assets',
      assets,
      '--platform',
      'windows',
      '--version',
      '0.1.0',
      '--output',
      path.join(directory, 'ambiguous-windows.yml'),
    ],
    { encoding: 'utf8' },
  );
  assert.notEqual(ambiguousWindows.status, 0);
  assert.match(ambiguousWindows.stderr, /found 2/);
  fs.rmSync(duplicateWindowsArtifact);

  fs.rmSync(path.join(assets, artifacts[1]));
  const failure = spawnSync(
    process.execPath,
    [
      electronBridgeScript,
      '--assets',
      assets,
      '--platform',
      'macos',
      '--version',
      '0.1.0',
      '--output',
      macOutput,
    ],
    { encoding: 'utf8' },
  );
  assert.notEqual(failure.status, 0);
  assert.match(failure.stderr, /Expected one Electron bridge artifact/);

  const invalidVersion = spawnSync(
    process.execPath,
    [
      electronBridgeScript,
      '--assets',
      assets,
      '--platform',
      'macos',
      '--version',
      '0.1',
      '--output',
      macOutput,
    ],
    { encoding: 'utf8' },
  );
  assert.notEqual(invalidVersion.status, 0);
  assert.match(invalidVersion.stderr, /Invalid --version/);

  const missingOutput = spawnSync(
    process.execPath,
    [
      electronBridgeScript,
      '--assets',
      assets,
      '--platform',
      'macos',
      '--version',
      '0.1.0',
    ],
    { encoding: 'utf8' },
  );
  assert.notEqual(missingOutput.status, 0);
  assert.match(missingOutput.stderr, /Missing --output/);
}

function testVersionSynchronization(directory) {
  fs.mkdirSync(path.join(directory, 'src-tauri'), { recursive: true });
  fs.copyFileSync(
    path.join(packageDir, 'package.json'),
    path.join(directory, 'package.json'),
  );
  fs.copyFileSync(
    path.join(packageDir, 'src-tauri', 'Cargo.toml'),
    path.join(directory, 'src-tauri', 'Cargo.toml'),
  );
  fs.copyFileSync(
    path.join(packageDir, 'src-tauri', 'tauri.conf.json'),
    path.join(directory, 'src-tauri', 'tauri.conf.json'),
  );
  execFileSync(process.execPath, [versionScript, '1.2.3'], {
    cwd: directory,
    env: { ...process.env, QWEN_DESKTOP_PACKAGE_DIR: directory },
  });
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'))
      .version,
    '1.2.3',
  );
  assert.equal(
    JSON.parse(
      fs.readFileSync(
        path.join(directory, 'src-tauri', 'tauri.conf.json'),
        'utf8',
      ),
    ).version,
    '1.2.3',
  );
  assert.match(
    fs.readFileSync(path.join(directory, 'src-tauri', 'Cargo.toml'), 'utf8'),
    /^version = "1\.2\.3"$/m,
  );
}
