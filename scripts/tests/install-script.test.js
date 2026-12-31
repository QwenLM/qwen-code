/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { DIST_REQUIRED_PATHS } from '../create-standalone-package.js';

const {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} = await vi.importActual('node:fs');
const { execFileSync, spawnSync } = await vi.importActual('node:child_process');
const crypto = await vi.importActual('node:crypto');
const { tmpdir } = await vi.importActual('node:os');
const path = await vi.importActual('node:path');
const { pathToFileURL } = await vi.importActual('node:url');
const readScript = (path) => readFileSync(path, 'utf8');
const standaloneReleaseScriptUrl = pathToFileURL(
  path.resolve('scripts/build-standalone-release.js'),
).href;
const standalonePackageScriptUrl = pathToFileURL(
  path.resolve('scripts/create-standalone-package.js'),
).href;
const hostedInstallationScriptUrl = pathToFileURL(
  path.resolve('scripts/build-hosted-installation-assets.js'),
).href;
const installationReleaseVerificationScriptUrl = pathToFileURL(
  path.resolve('scripts/verify-installation-release.js'),
).href;
const releaseScriptUtilsUrl = pathToFileURL(
  path.resolve('scripts/release-script-utils.js'),
).href;
// These E2E cases execute the Unix shell installer and POSIX symlink behavior.
// Windows batch behavior has separate Windows-only E2E coverage below.
const itOnUnix = process.platform === 'win32' ? it.skip : it;
const itOnWindows = process.platform === 'win32' ? it : it.skip;
// The POSIX fixture helpers shell out to the `zip` and `unzip` binaries.
// Local minimal images may omit them, but CI must keep the archive-safety
// cases active.
const zipAvailable =
  process.platform === 'win32' ||
  (spawnSync('zip', ['--version']).error === undefined &&
    spawnSync('unzip', ['-v']).error === undefined);
if (process.env.CI && process.platform !== 'win32' && !zipAvailable) {
  throw new Error(
    '`zip`/`unzip` missing on a CI host; archive tests would skip.',
  );
}
const itWithZip = zipAvailable ? it : it.skip;
const itOnUnixWithZip = zipAvailable ? itOnUnix : it.skip;
const runnerAssets = [
  'ephemeral-runner/fleet.mjs',
  'ephemeral-runner/manager.mjs',
];

describe('installation scripts', () => {
  it('keeps the Linux/macOS installer lightweight', () => {
    const script = readScript(
      'scripts/installation/install-qwen-standalone.sh',
    );

    expect(script).not.toContain('install_nvm');
    expect(script).not.toContain('install_nvm.sh');
    expect(script).not.toContain('nvm install');
    expect(script).not.toContain('NVM_NODEJS_ORG_MIRROR');
    expect(script).not.toContain('npm config set prefix');
    expect(script).not.toContain('clean_npmrc_conflict');
    expect(script).not.toContain('.npmrc');
    expect(script).not.toContain('.npm-global');
    expect(script).not.toMatch(/^\s*exec\s+qwen\s*$/m);
    expect(script).not.toContain('--print-env');
    expect(script).not.toMatch(/brew install node@\d+/);
    expect(script).toContain('brew install node');
    expect(script).toContain(
      '--source may only contain letters, numbers, dot, underscore, or dash',
    );
    expect(script).toContain('Node.js 22 or newer is required');
    expect(script).toContain('npm_package_spec()');
    expect(script).toContain('@qwen-code/qwen-code@latest');
    expect(script).toContain('Installing Qwen Code version:');
    expect(script).toContain('print_logo');
    expect(script).toContain('supports_truecolor()');
    expect(script).toContain('COLORTERM');
    expect(script).toContain('installed successfully, to start:');
    expect(script).toContain('cd <project>');
    expect(script).not.toContain('rm -rf $(shell_quote "${install_dir}")');
  });

  it('supports code-server-style standalone install on Linux/macOS', () => {
    const script = readScript(
      'scripts/installation/install-qwen-standalone.sh',
    );

    expect(script).toContain('--method METHOD');
    expect(script).toContain('--mirror MIRROR');
    expect(script).toContain('--base-url URL');
    expect(script).toContain('--archive PATH');
    expect(script).toContain('install_standalone()');
    expect(script).toContain('install_npm()');
    expect(script).toContain('detect_target()');
    expect(script).toContain('verify_checksum()');
    expect(script).toContain(
      'SHA256SUMS not found at ${checksum_file}; cannot verify archive',
    );
    expect(script).toContain('awk -v archive_name');
    expect(script).not.toContain(
      'grep -E "(^|[[:space:]])[*]?${archive_name}$"',
    );
    expect(script).toContain('validate_archive_contents()');
    expect(script).toContain('Archive contains unsafe path');
    expect(script).toContain('qwen-code-${target}');
    expect(script).toContain('*.tar.xz)');
    expect(script).toContain('METHOD="${METHOD:-detect}"');
    expect(script).toContain('must start with https://');
    expect(script).toContain('Falling back to npm installation');
    expect(script).toContain('standalone_status=$?');
    expect(script).toContain('[[ "${standalone_status}" -eq 2 ]]');
    expect(script).toMatch(
      /Aliyun standalone archive not found; retrying GitHub mirror\.[\s\S]*checksum_source="\$\{base_url\}\/SHA256SUMS"[\s\S]*MIRROR="github"/,
    );
    expect(script).toMatch(
      /archive_url="\$\{github_fallback_base_url\}\/\$\{archive_name\}"[\s\S]*checksum_source="\$\{github_fallback_base_url\}\/SHA256SUMS"[\s\S]*MIRROR="github"[\s\S]*Aliyun standalone archive download failed; retrying GitHub mirror\./,
    );
    expect(script).toContain(
      'Standalone install failed. Retry with --method npm',
    );
    expect(script).not.toContain('ln -sf "${INSTALL_LIB_DIR}/bin/qwen"');
    expect(script).toContain('shell_quote()');
    expect(script).toContain('exec ${quoted_qwen_bin} "\\$@"');
    expect(script).toContain('validate_version()');
    expect(script).toContain('validate_install_path');
    expect(script).toContain('validate_https_url "${NPM_REGISTRY}"');
    expect(script).toContain('qwen-code/node/bin/node');
    expect(script).toContain(
      'Archive contains symlinks or hardlinks; refusing to install',
    );
    expect(script).toContain('not a Qwen Code standalone install');
    expect(script).toContain(
      'Return 2 only when a standalone archive is unavailable',
    );
    expect(script).toContain('npm fallback also failed');
    expect(script).toContain(
      'unzip -q "${archive_path}" -d "${destination}" || return 1',
    );
    expect(script).toContain(
      'tar -xzf "${archive_path}" -C "${destination}" || return 1',
    );
    expect(script).toContain(
      'curl -fL --retry 2 --connect-timeout 15 --max-time 300 --progress-bar "${url}" -o "${destination}"',
    );
    expect(script).not.toContain('--trace-ascii');
    expect(script).not.toContain('mkfifo');
    expect(script).not.toContain('qwen_install_$$');
    expect(script).toContain(
      'curl -fsSL --retry 2 --connect-timeout 10 --max-time 30 "${url}"',
    );
    expect(script).toContain('wget -q "${wget_args[@]}" -O - "${url}"');
    expect(script).toContain(
      'wget --progress=bar:force:noscroll "${wget_args[@]}" "${url}" -O "${destination}"',
    );
    expect(script).toMatch(
      /wget --progress=bar:force:noscroll "\$\{wget_args\[@\]\}" "\$\{url\}" -O "\$\{destination\}" &[\s\S]{0,120}ACTIVE_DOWNLOAD_PID=\$!/,
    );
    expect(script).toMatch(
      /wget "\$\{wget_args\[@\]\}" "\$\{url\}" -O "\$\{destination\}" &[\s\S]{0,120}ACTIVE_DOWNLOAD_PID=\$!/,
    );
    expect(script).toContain('wget_args+=(--read-timeout=300)');
    expect(script).toContain(
      'curl -fsL --retry 1 --connect-timeout 10 --max-time "${timeout}"',
    );
    expect(script).toContain('wget_args+=(--read-timeout=30)');
    expect(script).toContain('Downloading ${archive_name}');
    expect(script).not.toContain(
      'curl -fsSL --retry 2 "${url}" -o "${destination}"',
    );
    expect(script).not.toContain(
      'wget -q --tries=3 "${url}" -O "${destination}"',
    );
    expect(script).toContain('TEMP_DIRS+=');
    expect(script).toContain('validate_github_repo()');
    expect(script).toContain(
      'QWEN_INSTALL_GITHUB_REPO must be in owner/repo format',
    );
    expect(script).toContain('set -gx PATH ${quoted_install_bin_dir} \\$PATH');
    expect(script).toContain('export PATH=${quoted_install_bin_dir}:\\$PATH');
    expect(script).toContain('Unsupported shell for automatic PATH update');
    expect(script).toContain('# Qwen Code PATH block begin');
    expect(script).toContain('# Qwen Code PATH block end');
    expect(script).toContain('probe_url_available()');
    expect(script).toContain('/latest/VERSION');
    expect(script).toContain('resolve_aliyun_version_path()');
    expect(script).toContain('retrying GitHub mirror');
    expect(script).toContain('entry="${entry//\\\\//}"');
    expect(script).toContain('restore_stale_install_backup()');
    expect(script).toContain(
      'restore_stale_install_backup "${old_install_dir}" "${INSTALL_LIB_DIR}"',
    );
    expect(script).toContain('ACTIVE_DOWNLOAD_PID=""');
    expect(script).toContain('restore_cursor >&2');
    expect(script).toContain(
      'kill "${ACTIVE_DOWNLOAD_PID}" 2>/dev/null || true',
    );
    expect(script).not.toContain(
      'rm -rf "${new_install_dir}" "${old_install_dir}" "${wrapper_tmp}"',
    );
    expect(script).not.toContain('-print -quit');
  });

  it('keeps the Windows installer lightweight', () => {
    const script = readScript(
      'scripts/installation/install-qwen-standalone.bat',
    );

    expect(script).not.toContain('InstallNodeJSDirectly');
    expect(script).not.toContain('node-v!NODE_VERSION!');
    expect(script).not.toContain('msiexec');
    expect(script).toContain('Invoke-WebRequest');
    expect(script).toContain(
      '& $curl --connect-timeout 15 --max-time 300 --retry 2 -#fSLo',
    );
    expect(script).toContain(
      '& $curl --connect-timeout 15 --max-time 300 --retry 2 -fsSLo',
    );
    expect(script).toContain('-TimeoutSec 300');
    expect(script).toContain('$request.Timeout = 10000');
    expect(script).toContain('$request.ReadWriteTimeout = 30000');
    expect(script).not.toContain('PowerShell (Administrator)');
    expect(script).not.toContain('echo INFO: Installation source: %SOURCE%');
    expect(script).not.toMatch(/^\s*call\s+qwen\s*$/m);
    expect(script).toContain(':ValidateSource');
    expect(script).toContain(':PrintUsage');
    expect(script).toContain('findstr /R');
    expect(script).toContain(
      '--source may only contain letters, numbers, dot, underscore, or dash',
    );
    expect(script).toContain('Node.js 22 or newer is required');
    expect(script).toContain('Please install Node.js');
    expect(script).toContain(':NpmPackageSpec');
    expect(script).toContain('@qwen-code/qwen-code@latest');
    expect(script).toContain('Installing Qwen Code version:');
    expect(script).toContain('QWEN CODE');
    expect(script).toContain(
      'Qwen Code !INSTALLED_VERSION! installed successfully, to start:',
    );
    expect(script).toContain('cd ^<project^>');
    expect(script).toContain('uninstall-qwen-standalone.ps1');
    expect(script).toContain('QWEN_VERSION_POINTER_FILE');
    expect(script).toContain('QWEN_NORMALIZED_VERSION_FILE');
    expect(script).toContain('NORMALIZED_VERSION_FILE');
    expect(script).toContain(
      '[IO.File]::ReadAllText($env:QWEN_VERSION_POINTER_FILE)',
    );
    expect(script).toContain(
      '[IO.File]::WriteAllText($env:QWEN_NORMALIZED_VERSION_FILE',
    );
    expect(script).toContain('set "QWEN_VERSION_VALUE=!VERSION!"');
    expect(script).toContain(
      "$value -match '^v?[0-9]+\\.[0-9]+\\.[0-9]+([.-][A-Za-z0-9]+)*$'",
    );
    expect(script).not.toContain(
      'findstr /R /C:"^[0-9][0-9]*\\.[0-9][0-9]*\\.[0-9][0-9]*[A-Za-z0-9.-]*$"',
    );
    expect(script).not.toContain('[A-Za-z0-9][A-Za-z0-9.-]*$');
    expect(script).not.toContain('rmdir /S /Q "!SUMMARY_INSTALL_DIR!"');
    expect(script).not.toContain('del /F /Q "!INSTALLED_BIN!"');
  });

  it('supports code-server-style standalone install on Windows', () => {
    const script = readScript(
      'scripts/installation/install-qwen-standalone.bat',
    );
    const verifyChecksum = readBatchRoutine(script, 'VerifyChecksum');

    expect(script).toContain('--method METHOD');
    expect(script).toContain('--mirror MIRROR');
    expect(script).toContain('--base-url URL');
    expect(script).toContain('--archive PATH');
    expect(script).toContain(':InstallStandalone');
    expect(script).toContain(':InstallNpm');
    expect(script).toContain(':VerifyChecksum');
    expect(script).toContain(
      'SHA256SUMS not found at !CHECKSUM_FILE!; cannot verify archive',
    );
    expect(script).not.toContain('Get-FileHash');
    expect(script).toContain('tokens=1,2');
    expect(script).toContain('CHECKSUM_NAME');
    expect(script).toContain('if "!CHECKSUM_NAME!"=="!ARCHIVE_NAME!"');
    expect(script).not.toContain('findstr /C:"!ARCHIVE_NAME!"');
    expect(script).not.toContain('certutil -hashfile');
    expect(script).toContain('qwen-code-!TARGET!.zip');
    expect(script).toContain(
      'if /i "!PROCESSOR_ARCHITECTURE!"=="AMD64" set "TARGET=win-x64"',
    );
    expect(script).not.toContain('if /i "%PROCESSOR_ARCHITECTURE%"=="AMD64"');
    expect(script).toContain('[IO.Compression.ZipFile]::ExtractToDirectory');
    expect(script).not.toContain('Expand-Archive');
    expect(script).toContain('$env:QWEN_DOWNLOAD_URL');
    expect(script).toContain('$env:QWEN_ARCHIVE_FILE');
    expect(script).toContain(
      'if defined QWEN_INSTALL_ROOT set "INSTALL_BASE=!QWEN_INSTALL_ROOT!"',
    );
    expect(script).not.toContain('%QWEN_INSTALL_ROOT%');
    expect(script).toContain('set "QWEN_VALIDATE_INSTALL_BASE=!INSTALL_BASE!"');
    expect(script).toContain(
      'installer options contain unsafe command characters',
    );
    expect(script).not.toContain('-EncodedCommand');
    expect(verifyChecksum).toContain('[IO.File]::OpenRead');
    expect(verifyChecksum).toContain(
      '[Security.Cryptography.SHA256]::Create()',
    );
    expect(verifyChecksum).toContain('.ComputeHash($stream)');
    expect(verifyChecksum).toContain("-cnotmatch '\\A[0-9A-F]{64}\\z'");
    expect(verifyChecksum).toContain('[Console]::Write($hash)');
    expect(verifyChecksum).toContain('SHA-256 calculation failed: ');
    expect(verifyChecksum).not.toMatch(/ReadAllBytes|ReadToEnd/);
    expect(verifyChecksum).toContain(
      'powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command',
    );
    expect(verifyChecksum.indexOf('finally')).toBeGreaterThan(-1);
    expect(verifyChecksum).toContain('$stream.Dispose()');
    expect(verifyChecksum).toContain('$sha256.Dispose()');
    expect(verifyChecksum.indexOf('$stream.Dispose()')).toBeLessThan(
      verifyChecksum.indexOf('$sha256.Dispose()'),
    );
    expect(verifyChecksum).not.toContain('2^>nul');
    expect(script).toContain('QWEN_VALIDATE_OPTIONS_SCRIPT');
    expect(script).toContain('$unsafe = [char[]](10,13,33,34');
    expect(script).toContain(
      'powershell -NoProfile -ExecutionPolicy Bypass -File "!QWEN_VALIDATE_OPTIONS_SCRIPT!"',
    );
    expect(script).toContain('if "!INSTALL_BASE:~1,2!"==":/"');
    expect(script).toContain('if "!INSTALL_DIR:~1,2!"==":/"');
    expect(script).toContain('if "!INSTALL_BIN_DIR:~1,2!"==":/"');
    expect(script).toContain(':ValidateVersion');
    expect(script).toContain(
      'call :ValidateHttpsUrlVar "NPM_REGISTRY" "--registry"',
    );
    expect(script).toContain('$curl = $env:QWEN_INSTALL_CURL_EXE');
    expect(script).toContain('QWEN_INSTALL_CURL_EXE');
    expect(script).toContain('Get-Command curl.exe -CommandType Application');
    expect(script).toContain(
      '--connect-timeout 15 --max-time 300 --retry 2 -#fSLo',
    );
    expect(script).toContain(
      '--connect-timeout 15 --max-time 300 --retry 2 -fsSLo',
    );
    expect(script).toContain('Invoke-WebRequest');
    expect(script).toContain('-TimeoutSec 300');
    expect(script).toContain(
      '[Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls13',
    );
    expect(script).toContain(
      '$request = [Net.WebRequest]::Create($env:QWEN_CHECK_URL)',
    );
    expect(script).toContain("Headers.Add('Range', 'bytes=0-0')");
    expect(script).toContain('must start with https://');
    expect(script).toContain('Falling back to npm installation');
    expect(script).toContain('set "STANDALONE_STATUS=!ERRORLEVEL!"');
    expect(script).toContain('if !STANDALONE_STATUS! EQU 2');
    expect(script).toContain('Archive is empty: %~1');
    expect(script).toContain('set "ARG_KEY=%~1"');
    expect(script).toContain('set "ARG_HAS_INLINE_VALUE=0"');
    expect(script).toContain('if "!ARG_HAS_INLINE_VALUE!"=="1"');
    expect(script).toContain('if /i "!ARG_KEY!"=="--version"');
    expect(script).toContain('$value -match');
    expect(script).toContain('QWEN_INSTALL_GITHUB_REPO');
    expect(script).toContain(
      'QWEN_INSTALL_GITHUB_REPO must be in owner/repo format',
    );
    expect(script).toContain(
      'Standalone install failed. Retry with --method npm',
    );
    expect(script).toContain('qwen-code\\node\\node.exe');
    expect(script).toContain('Archive contains symlinks or reparse points');
    expect(script).toContain('unsafe path with control character');
    expect(script).toContain('Failed to update !PATH_SCOPE! PATH');
    expect(script).toContain("$ErrorActionPreference = 'Stop'; try");
    expect(script).toContain('catch { exit 1 }');
    expect(script).toContain('PRE_INSTALL_QWENS_LIST');
    expect(script).toContain('QWEN_INSTALL_ROOT');
    expect(script).toContain('npm fallback also failed');
    expect(script).toContain('echo Downloading !ARCHIVE_NAME!');
    expect(script).toContain(':CreateTempFile');
    expect(script).toContain('/latest/VERSION');
    expect(script).toContain(':ResolveAliyunVersionPath');
    expect(script).toContain(':UseGithubFallbackBaseUrl');
    expect(script).toContain('retrying GitHub mirror');
    expect(script).toContain('endlocal & set "PATH=%INSTALL_BIN_DIR%;%PATH%"');
    expect(script).not.toContain(
      'endlocal & set "PATH=!INSTALL_BIN_DIR!;%PATH%"',
    );
    expect(script).toContain(
      'if /i "!METHOD!"=="detect" exit /b 2\r\n        exit /b 1',
    );
    expect(script).toContain(':RestoreStaleInstallBackup');
    expect(script).toContain('call :RestoreStaleInstallBackup');
    expect(script).not.toContain(
      'ERROR: Failed to remove stale backup directory',
    );
    expect(script).toContain('call :ValidateRawEnvironmentOptions');
    expect(script).toContain('$rawNames = @(');
    expect(script).toContain("'QWEN_INSTALL_VERSION'");
    expect(script.indexOf('$rawNames = @(')).toBeLessThan(
      script.indexOf('set "QWEN_VALIDATE_VERSION=!VERSION!"'),
    );
    expect(script).toContain('set "ARCHIVE_NAME=qwen-code-!TARGET!.zip"');
    expect(script).toContain('Keep :DetectTarget in sync with RELEASE_TARGETS');
    // ARM64 is intentionally not detected: RELEASE_TARGETS has no win-arm64
    // entry, so we want :DetectTarget to fall through to the unsupported-arch
    // branch and let the caller fall back to npm.
    expect(script).not.toContain(
      'if /i "!PROCESSOR_ARCHITECTURE!"=="ARM64" set "TARGET=win-arm64"',
    );
    expect(script).not.toContain('%RANDOM%');
  });

  it('checks out the Windows standalone batch installer with CRLF line endings', () => {
    const attrs = execFileSync(
      'git',
      [
        'check-attr',
        'eol',
        '--',
        'scripts/installation/install-qwen-standalone.bat',
      ],
      { encoding: 'utf8' },
    );

    expect(attrs).toContain(
      'scripts/installation/install-qwen-standalone.bat: eol: crlf',
    );

    const script = readScript(
      'scripts/installation/install-qwen-standalone.bat',
    );
    const bareLfLines = script
      .split(/(?<=\n)/)
      .filter((line) => line.endsWith('\n') && !line.endsWith('\r\n'));
    expect(bareLfLines).toHaveLength(0);
  });

  it('prepends fake Windows tools to both PATH casings', () => {
    const fakeBin = 'C:\\qwen-test-bin';

    const env = prependWindowsPath(fakeBin);

    expect(env.PATH).toMatch(/^C:\\qwen-test-bin;/);
    expect(env.Path).toMatch(/^C:\\qwen-test-bin;/);
  });

  it('creates a fake Windows curl command script', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-curl-helper-'));

    try {
      const fakeCurl = createFakeWindowsCurlCommand(tmpDir);

      expect(fakeCurl).toBe(path.join(tmpDir, 'curl.cmd'));
      expect(readScript(fakeCurl)).toContain('QWEN_FAKE_CURL_LOG');
      expect(readScript(fakeCurl)).toContain(
        '/releases/qwen-code/latest/VERSION',
      );
      expect(readScript(fakeCurl)).toContain('set "destination=%~2"');
      expect(readScript(fakeCurl)).not.toContain('set "destination=%~1"');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('injects Windows command overrides case-insensitively', () => {
    const prepared = prepareWindowsCommand(
      'call "C:\\tools\\install-qwen-standalone.bat"',
      {
        Path: 'C:\\fake-bin',
        PROCESSOR_ARCHITECTURE: 'AMD64',
        PROCESSOR_ARCHITEW6432: '',
        PSModulePath: 'C:\\PowerShell\\7\\Modules',
      },
      {
        Path: 'C:\\Windows\\System32',
        processor_architecture: 'ARM64',
        PROCESSOR_ARCHITEW6432: 'ARM64',
        psmodulepath: 'C:\\WindowsPowerShell\\Modules',
      },
    );

    expect(prepared.command).toBe(
      'set "PROCESSOR_ARCHITECTURE=AMD64" && set "PROCESSOR_ARCHITEW6432=" && set "PSModulePath=C:\\PowerShell\\7\\Modules" && call "C:\\tools\\install-qwen-standalone.bat"',
    );
    expect(prepared.env).toEqual({
      Path: 'C:\\fake-bin',
      QWEN_NO_MODIFY_PATH: '1',
    });
  });

  it('creates PowerShell validation scripts with a ps1 extension', () => {
    const script = readScript(
      'scripts/installation/install-qwen-standalone.bat',
    );

    expect(script).toContain(
      'call :CreateTempFile "qwen-validate-options" ".ps1"',
    );
    expect(script).toContain(
      "($env:QWEN_TEMP_FILE_PREFIX + '-' + [IO.Path]::GetRandomFileName() + $env:QWEN_TEMP_FILE_EXTENSION)",
    );
  });
});

describe('release-script-utils', () => {
  it('parses SHA256SUMS with BOM, empty lines, and CRLF', async () => {
    const { parseSha256Sums } = await import(releaseScriptUtilsUrl);

    const checksums = parseSha256Sums(
      `\uFEFF${'a'.repeat(64)}  install-qwen-standalone.sh\n\n${'b'.repeat(64)} *install-qwen-standalone.bat\r\n${'c'.repeat(64)}  install-qwen-standalone.ps1\n`,
    );

    expect(checksums.get('install-qwen-standalone.sh')).toBe('a'.repeat(64));
    expect(checksums.get('install-qwen-standalone.bat')).toBe('b'.repeat(64));
    expect(checksums.get('install-qwen-standalone.ps1')).toBe('c'.repeat(64));
  });

  it('rejects malformed SHA256SUMS entries', async () => {
    const { parseSha256Sums } = await import(releaseScriptUtilsUrl);

    expect(() =>
      parseSha256Sums('short-hash  install-qwen-standalone.sh\n'),
    ).toThrow(/Malformed SHA256SUMS line 1/);
  });

  it('rejects duplicate SHA256SUMS entries', async () => {
    const { parseSha256Sums } = await import(releaseScriptUtilsUrl);
    const first = 'a'.repeat(64);
    const second = 'b'.repeat(64);

    expect(() =>
      parseSha256Sums(
        `${first}  install-qwen-standalone.sh\n${second}  install-qwen-standalone.sh\n`,
      ),
    ).toThrow(/Duplicate SHA256SUMS entry for: install-qwen-standalone\.sh/);
  });

  it('supports --key=value form in parseArgs', async () => {
    const { parseArgs } = await import(releaseScriptUtilsUrl);
    const defs = {
      '--out-dir': { key: 'outDir', type: 'value' },
      '--verbose': { key: 'verbose', type: 'flag' },
    };

    const args = parseArgs(['--out-dir=/tmp/build', '--verbose'], defs);
    expect(args.outDir).toBe('/tmp/build');
    expect(args.verbose).toBe(true);
    expect(args.help).toBe(false);
  });

  it('supports --key value form in parseArgs', async () => {
    const { parseArgs } = await import(releaseScriptUtilsUrl);
    const defs = { '--out-dir': { key: 'outDir', type: 'value' } };

    const args = parseArgs(['--out-dir', '/tmp/build'], defs);
    expect(args.outDir).toBe('/tmp/build');
  });

  it('rejects unknown options and missing values', async () => {
    const { parseArgs } = await import(releaseScriptUtilsUrl);
    const defs = { '--out-dir': { key: 'outDir', type: 'value' } };

    expect(() => parseArgs(['--unknown'], defs)).toThrow(
      /Unknown option: --unknown/,
    );
    expect(() => parseArgs(['--out-dir'], defs)).toThrow(
      /--out-dir requires a value/,
    );
    expect(() => parseArgs(['--out-dir='], defs)).toThrow(
      /--out-dir requires a value/,
    );
    expect(() => parseArgs(['--out-dir', '--help'], defs)).toThrow(
      /--out-dir requires a value/,
    );
    expect(() => parseArgs(['--out-dir=-tmp'], defs)).toThrow(
      /--out-dir requires a value/,
    );
  });

  it('rejects --key=value for flag-type options', async () => {
    const { parseArgs } = await import(releaseScriptUtilsUrl);
    const defs = { '--verbose': { key: 'verbose', type: 'flag' } };

    expect(() => parseArgs(['--verbose=true'], defs)).toThrow(
      /--verbose does not accept a value/,
    );
  });

  it('recognises -h and --help without definitions', async () => {
    const { parseArgs } = await import(releaseScriptUtilsUrl);

    expect(parseArgs(['--help'], {}).help).toBe(true);
    expect(parseArgs(['-h'], {}).help).toBe(true);
    expect(() => parseArgs(['--help=anything'], {})).toThrow(
      /--help does not accept a value/,
    );
  });

  it('fail() wraps messages with ERROR: prefix', async () => {
    const { fail } = await import(releaseScriptUtilsUrl);
    expect(() => fail('something went wrong')).toThrow(
      'ERROR: something went wrong',
    );
  });
});

const STUB_BAT_CONTENT =
  '@echo off\r\n' +
  'set "VERSION=%QWEN_INSTALL_VERSION%"\r\n' +
  'set "REPAIR_PATH=%QWEN_INSTALL_REPAIR_PATH%"\r\n' +
  'set "PATH_SCOPE=%QWEN_INSTALL_PATH_SCOPE%"\r\n' +
  'if "%VERSION%"=="" set "VERSION=latest"\r\n' +
  'set "VERSION=latest"\r\n' +
  'if "%~1"=="--version" set "VERSION=%~2"\r\n' +
  'if /i "%~1"=="--repair-path" set "REPAIR_PATH=1"\r\n' +
  'set "ARG_KEY=%~1"\r\n' +
  'if /i "!ARG_KEY!"=="--path-scope" set "PATH_SCOPE=%~2"\r\n';

const STUB_SH_CONTENT =
  '#!/usr/bin/env bash\n' +
  'VERSION="${QWEN_INSTALL_VERSION:-latest}"\n' +
  'case "$1" in --version) shift; VERSION="$1" ;; --version=*) VERSION="${1#*=}" ;; esac\n';

const STUB_UNINSTALL_SH_CONTENT =
  '#!/usr/bin/env bash\n' +
  'is_qwen_standalone_install_dir() { return 0; }\n' +
  'remove_shell_path_entry() { :; }\n' +
  'QWEN_UNINSTALL_PURGE=""\n';

const STUB_UNINSTALL_PS1_CONTENT =
  'function Test-QwenStandaloneInstallDir { return $true }\n' +
  'function Remove-PathEntryFromAllScopes { }\n' +
  'function Remove-CurrentCmdPathShim { }\n' +
  '$env:QWEN_UNINSTALL_PURGE = ""\n';

describe('standalone release packaging', () => {
  it('defines a standalone packaging script', () => {
    const packageJson = JSON.parse(readScript('package.json'));

    expect(packageJson.scripts['package:standalone']).toBe(
      'node scripts/create-standalone-package.js',
    );
    expect(packageJson.scripts['package:standalone:release']).toBe(
      'node scripts/build-standalone-release.js',
    );
    expect(packageJson.scripts['package:hosted-installation']).toBe(
      'node scripts/build-hosted-installation-assets.js',
    );
    expect(packageJson.scripts['verify:installation-release']).toBe(
      'node scripts/verify-installation-release.js',
    );
    expect(packageJson.scripts['package:installation-assets']).toBeUndefined();
    expect(existsSync('scripts/create-standalone-package.js')).toBe(true);
    expect(existsSync('scripts/build-standalone-release.js')).toBe(true);
    expect(existsSync('scripts/build-hosted-installation-assets.js')).toBe(
      true,
    );
    expect(existsSync('scripts/verify-installation-release.js')).toBe(true);
    expect(existsSync('scripts/build-installation-assets.js')).toBe(false);

    const packageScript = readScript('scripts/create-standalone-package.js');
    expect(packageScript).toContain('Copyright 2025 Qwen Team');
    expect(packageScript).toContain("'bundled/qc-helper/docs'");
    expect(packageScript).toContain('DIST_ALLOWED_ENTRIES');
    expect(packageScript).toContain('Unexpected dist asset');
    expect(packageScript).toContain('topLevelDistEntryForPath(outDir)');
    expect(packageScript).toContain("path.join(packageRoot, 'package.json')");
    expect(packageScript).toContain('validateNodeRuntime');
    expect(packageScript).toContain('copyNodeRuntimeEntry');
    expect(packageScript).toContain('symlink cycle');
    expect(packageScript).toContain('refusing to write empty SHA256SUMS');
    expect(packageScript).toContain('--skip-checksums');
    expect(packageScript).toContain('--native-modules-dir');
    expect(packageScript).toContain('dereference: true');
    expect(packageScript).toContain('fs.createReadStream');
    expect(packageScript).toContain('Expand-Archive');
    expect(packageScript).toContain('Compress-Archive');

    const releaseScript = readScript('scripts/build-standalone-release.js');
    expect(releaseScript).toContain('Copyright 2025 Qwen Team');
    expect(releaseScript).toContain('https://nodejs.org/dist/v${nodeVersion}');
    expect(releaseScript).toContain('SHASUMS256.txt');
    expect(releaseScript).toContain('verifyNodeArchive');
    // Archive names come from the shared standaloneArchiveName() helper so the
    // -opentui-preview flavor suffix stays consistent across release scripts.
    expect(releaseScript).toContain(
      'standaloneArchiveName(qwenTarget, runtime)',
    );
    expect(releaseScript).toContain('nodeArchiveExtension');
    expect(releaseScript).toContain('fs.createReadStream');
    expect(releaseScript).toContain('expectedArchiveNames');
    expect(releaseScript).toContain('scripts/create-standalone-package.js');
    expect(releaseScript).toContain('--skip-checksums');
    expect(releaseScript).toContain('writeSha256Sums(outDir)');
    expect(releaseScript).toContain('--include-opentui-preview');

    const hostedInstallScript = readScript(
      'scripts/build-hosted-installation-assets.js',
    );
    expect(hostedInstallScript).toContain('Copyright 2026 Qwen Team');
    expect(hostedInstallScript).toContain('buildHostedInstallationAssets');
    expect(hostedInstallScript).toContain('HOSTED_INSTALLATION_ASSETS');
    expect(hostedInstallScript).toContain(
      "output: 'install-qwen-standalone.sh'",
    );
    expect(hostedInstallScript).toContain(
      "output: 'install-qwen-standalone.bat'",
    );
    expect(hostedInstallScript).toContain(
      "output: 'install-qwen-standalone.ps1'",
    );
    expect(hostedInstallScript).not.toContain("output: 'install'");

    const releaseVerifyScript = readScript(
      'scripts/verify-installation-release.js',
    );
    expect(releaseVerifyScript).toContain('Copyright 2026 Qwen Team');
    expect(releaseVerifyScript).toContain('verifyReleaseDirectory');
    expect(releaseVerifyScript).toContain('verifyReleaseBaseUrl');
    expect(releaseVerifyScript).toContain('EXPECTED_RELEASE_ASSET_NAMES');
    expect(releaseVerifyScript).toContain('EXPECTED_STANDALONE_ARCHIVE_NAMES');
    expect(releaseVerifyScript).toContain('import { RELEASE_TARGETS }');
    expect(releaseVerifyScript).toContain(
      'standaloneArchiveNamesFromReleaseTargets',
    );
    expect(releaseVerifyScript).not.toContain("'qwen-code-win-x64.zip'");
    expect(releaseVerifyScript).not.toContain('INSTALLATION_ASSET_NAMES');
    expect(releaseVerifyScript).not.toContain('assertInstallAliasMatches');
  });

  it('allowlists every npm-published dist entry for standalone packaging', () => {
    // Regression gate for PR #12067 review: prepare-package.js's npm `files`
    // list and create-standalone-package.js's allowlists must not drift
    // apart — an entry missing from both DIST_ALLOWED_ENTRIES (or its
    // patterns) and DIST_NPM_PACKAGE_ONLY_ENTRIES aborts the release build
    // with "Unexpected dist asset" at archive time, and an asset that must
    // ship inside the archive (the sandbox workers) must land in
    // DIST_ALLOWED_ENTRIES specifically, not the npm-only skip list.
    const prepareScript = readScript('scripts/prepare-package.js');
    const packageScript = readScript('scripts/create-standalone-package.js');
    const filesBlock = /files:\s*\[([\s\S]*?)\]/.exec(prepareScript);
    expect(filesBlock).not.toBeNull();
    const entries = [...filesBlock[1].matchAll(/'([^']+)'/g)].map(
      (match) => match[1],
    );
    expect(entries.length).toBeGreaterThan(0);
    const allowedBlock =
      /DIST_ALLOWED_ENTRIES = new Set\(\[([\s\S]*?)\]\)/.exec(packageScript);
    const npmOnlyBlock =
      /DIST_NPM_PACKAGE_ONLY_ENTRIES = new Set\(\[([\s\S]*?)\]\)/.exec(
        packageScript,
      );
    expect(allowedBlock).not.toBeNull();
    expect(npmOnlyBlock).not.toBeNull();
    for (const entry of entries) {
      const topLevelEntry = entry.split('/')[0];
      if (topLevelEntry.includes('*')) {
        // Glob entries (today: '*.sb') are covered by
        // DIST_ALLOWED_ENTRY_PATTERNS rather than a literal name.
        expect(packageScript).toContain('DIST_ALLOWED_ENTRY_PATTERNS');
        continue;
      }
      const known =
        allowedBlock[1].includes(`'${topLevelEntry}'`) ||
        npmOnlyBlock[1].includes(`'${topLevelEntry}'`);
      expect(known, `npm files entry '${entry}' unknown to packager`).toBe(
        true,
      );
    }
    // The sandbox workers are resolved from the installed bundle at
    // execution time, so they must be copied into the archive's lib/ —
    // the npm-only skip list is the wrong home for them — and they must be
    // required, so an archive that somehow lacked them fails at build time
    // rather than at first sandbox launch.
    const requiredBlock = /DIST_REQUIRED_PATHS = \[([\s\S]*?)\]/.exec(
      packageScript,
    );
    expect(requiredBlock).not.toBeNull();
    for (const asset of [
      'managed-workspace-github-identity.mjs',
      'sandboxBwrapRelay.js',
      'sandboxLandlockRelay.js',
      'sandboxFileWorker.js',
    ]) {
      expect(allowedBlock[1]).toContain(`'${asset}'`);
      expect(npmOnlyBlock[1]).not.toContain(`'${asset}'`);
      expect(requiredBlock[1]).toContain(`'${asset}'`);
    }
    expect(allowedBlock[1]).toContain("'generated-ui'");
    expect(npmOnlyBlock[1]).not.toContain("'generated-ui'");
    for (const asset of [
      'main.js',
      'app.html',
      'skills/generated-ui/SKILL.md',
      'THIRD_PARTY_NOTICES.txt',
    ]) {
      expect(requiredBlock[1]).toContain(`'generated-ui/${asset}'`);
    }
    for (const file of ['worker-gateway/cli.js', ...runnerAssets]) {
      const dir = file.split('/')[0];
      expect(allowedBlock[1]).toContain(`'${dir}'`);
      expect(npmOnlyBlock[1]).not.toContain(`'${dir}'`);
      expect(DIST_REQUIRED_PATHS).toContain(file);
    }
  });

  it('loads the standalone release packaging helper', () => {
    const releaseScript = readScript('scripts/build-standalone-release.js');
    expect(releaseScript).toMatch(
      /let pnpmLockedKeys;[\s\S]*if \(isMainModule\(\)\)/,
    );

    const output = execFileSync(
      process.execPath,
      ['scripts/build-standalone-release.js', '--help'],
      { encoding: 'utf8' },
    );

    expect(output).toContain('package:standalone:release');
    expect(output).toContain('--node-version VERSION');
  });

  it('loads the hosted installation release helpers', () => {
    const hostedOutput = execFileSync(
      process.execPath,
      ['scripts/build-hosted-installation-assets.js', '--help'],
      { encoding: 'utf8' },
    );
    const verifierOutput = execFileSync(
      process.execPath,
      ['scripts/verify-installation-release.js', '--help'],
      { encoding: 'utf8' },
    );

    expect(hostedOutput).toContain('package:hosted-installation');
    expect(hostedOutput).toContain('--out-dir PATH');
    expect(verifierOutput).toContain('verify:installation-release');
    expect(verifierOutput).toContain('--dir PATH');
    expect(verifierOutput).toContain('--base-url URL');
  });

  it('rejects invalid installation release verification CLI arguments', () => {
    const expectFail = (args, expectedOutput) => {
      let caughtError;
      try {
        execFileSync(process.execPath, args, {
          encoding: 'utf8',
          stdio: 'pipe',
        });
      } catch (error) {
        caughtError = error;
      }

      expect(caughtError).toBeTruthy();
      expect(
        [
          caughtError?.message,
          caughtError?.stdout?.toString(),
          caughtError?.stderr?.toString(),
        ].join('\n'),
      ).toMatch(expectedOutput);
    };

    expectFail(
      ['scripts/verify-installation-release.js', '--unknown'],
      /Unknown option: --unknown/,
    );
    expectFail(
      ['scripts/verify-installation-release.js', '--dir'],
      /--dir requires a value/,
    );
    expectFail(
      [
        'scripts/verify-installation-release.js',
        '--dir',
        '/tmp',
        '--base-url',
        'https://example.com/r/',
      ],
      /Pass --dir or --base-url, not both/,
    );
    expectFail(
      [
        'scripts/verify-installation-release.js',
        '--dir=/tmp',
        '--base-url=https://example.com/r/',
      ],
      /Pass --dir or --base-url, not both/,
    );
    expectFail(
      ['scripts/verify-installation-release.js', '--unknown=foo'],
      /Unknown option: --unknown/,
    );
  });

  it('parses Node.js SHASUMS entries', async () => {
    const { parseChecksums } = await import(standaloneReleaseScriptUrl);

    const checksums = parseChecksums(
      [
        'a'.repeat(64) + '  node-v22.0.0-linux-x64.tar.xz',
        'b'.repeat(64) + ' *node-v22.0.0-win-x64.zip',
        '',
      ].join('\n'),
    );

    expect(checksums.get('node-v22.0.0-linux-x64.tar.xz')).toBe('a'.repeat(64));
    expect(checksums.get('node-v22.0.0-win-x64.zip')).toBe('b'.repeat(64));
  });

  it('retries a failed standalone runtime download', async () => {
    const { downloadWithRetry } = await import(standaloneReleaseScriptUrl);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-download-retry-'));
    const destination = path.join(tmpDir, 'node-v22.0.0-linux-x64.tar.xz');
    const sleepImpl = vi.fn(async () => {});
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('fetch failed'), {
          cause: new Error('socket hang up'),
        }),
      )
      .mockResolvedValueOnce(new Response('runtime-bytes'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await downloadWithRetry(
        'https://nodejs.org/dist/v22.0.0/node-v22.0.0-linux-x64.tar.xz',
        destination,
        { fetchImpl, sleepImpl },
      );

      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(sleepImpl).toHaveBeenCalledTimes(1);
      expect(sleepImpl).toHaveBeenCalledWith(5_000);
      expect(fetchImpl.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
      // A real undici failure reads only "fetch failed"; the retry warning
      // has to surface error.cause or the log carries no actionable detail.
      expect(warnSpy.mock.calls[0][0]).toContain('socket hang up');
      expect(readFileSync(destination, 'utf8')).toBe('runtime-bytes');
    } finally {
      warnSpy.mockRestore();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('keeps retrying a transient download until a later attempt succeeds', async () => {
    const { downloadWithRetry } = await import(standaloneReleaseScriptUrl);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-download-retry-'));
    const destination = path.join(tmpDir, 'node-v22.0.0-linux-x64.tar.xz');
    const sleepImpl = vi.fn(async () => {});
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockResolvedValueOnce(new Response('runtime-bytes'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await downloadWithRetry(
        'https://nodejs.org/dist/v22.0.0/node-v22.0.0-linux-x64.tar.xz',
        destination,
        { fetchImpl, sleepImpl },
      );

      // A fourth transient failure must still leave one attempt, and a
      // success on the final attempt must still write the destination.
      expect(fetchImpl).toHaveBeenCalledTimes(5);
      expect(sleepImpl.mock.calls.map(([ms]) => ms)).toEqual([
        5_000, 10_000, 20_000, 40_000,
      ]);
      expect(readFileSync(destination, 'utf8')).toBe('runtime-bytes');
    } finally {
      warnSpy.mockRestore();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('re-downloads a runtime archive that fails verification', async () => {
    const { downloadWithRetry } = await import(standaloneReleaseScriptUrl);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-download-retry-'));
    const destination = path.join(tmpDir, 'node-v22.0.0-linux-x64.tar.xz');
    const fetchImpl = vi.fn(async () => new Response('runtime-bytes'));
    const verify = vi
      .fn()
      .mockRejectedValueOnce(new Error('Checksum verification failed'))
      .mockResolvedValueOnce(undefined);

    try {
      await downloadWithRetry(
        'https://nodejs.org/dist/v22.0.0/node-v22.0.0-linux-x64.tar.xz',
        destination,
        { fetchImpl, verify, sleepImpl: async () => {} },
      );

      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(verify).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('fails the download after the final attempt', async () => {
    const { downloadWithRetry } = await import(standaloneReleaseScriptUrl);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-download-retry-'));
    const destination = path.join(tmpDir, 'node-v22.0.0-linux-x64.tar.xz');
    const sleepImpl = vi.fn(async () => {});
    const fetchImpl = vi.fn(
      async () =>
        new Response('boom', {
          status: 500,
          statusText: 'Internal Server Error',
        }),
    );

    try {
      await expect(
        downloadWithRetry(
          'https://nodejs.org/dist/v22.0.0/node-v22.0.0-linux-x64.tar.xz',
          destination,
          { fetchImpl, sleepImpl },
        ),
      ).rejects.toThrow(/Failed to download/);
      expect(fetchImpl).toHaveBeenCalledTimes(5);
      expect(sleepImpl.mock.calls.map(([ms]) => ms)).toEqual([
        5_000, 10_000, 20_000, 40_000,
      ]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('re-downloads a checksum list that omits the runtime archives', async () => {
    const { downloadRuntimeChecksums } = await import(
      standaloneReleaseScriptUrl
    );
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-download-retry-'));
    const checksumsPath = path.join(tmpDir, 'node-SHASUMS256.txt');
    const shasumsUrl = 'https://nodejs.org/dist/v22.0.0/SHASUMS256.txt';
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('<html>gateway interstitial</html>'))
      .mockResolvedValueOnce(
        new Response(`${'a'.repeat(64)}  node-v22.0.0-linux-x64.tar.xz\n`),
      );

    try {
      const checksums = await downloadRuntimeChecksums({
        runtime: 'node',
        distUrl: 'https://nodejs.org/dist/v22.0.0',
        checksumsPath,
        expectedArchives: ['node-v22.0.0-linux-x64.tar.xz'],
        fetchImpl,
        sleepImpl: async () => {},
      });

      expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
        shasumsUrl,
        shasumsUrl,
      ]);
      expect(checksums.get('node-v22.0.0-linux-x64.tar.xz')).toBe(
        'a'.repeat(64),
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.each([
    {
      runtime: 'node',
      label: 'Node.js',
      distUrl: 'https://nodejs.org/dist/v22.0.0',
      listedArchive: 'node-v22.0.0-mac-arm64.tar.gz',
      missingArchives: [
        'node-v22.0.0-linux-x64.tar.xz',
        'node-v22.0.0-win-x64.zip',
      ],
    },
    {
      runtime: 'bun',
      label: 'Bun',
      distUrl: 'https://github.com/oven-sh/bun/releases/download/bun-v1.3.14',
      listedArchive: 'bun-darwin-aarch64.zip',
      missingArchives: ['bun-linux-aarch64.zip', 'bun-linux-x64.zip'],
    },
  ])(
    'reports every missing archive under the $label display label',
    async ({ runtime, label, distUrl, listedArchive, missingArchives }) => {
      const { downloadRuntimeChecksums } = await import(
        standaloneReleaseScriptUrl
      );
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-download-retry-'));
      const checksumsPath = path.join(tmpDir, `${runtime}-SHASUMS256.txt`);
      const fetchImpl = vi.fn(
        async () => new Response(`${'a'.repeat(64)}  ${listedArchive}\n`),
      );

      try {
        await expect(
          downloadRuntimeChecksums({
            runtime,
            distUrl,
            checksumsPath,
            expectedArchives: missingArchives,
            fetchImpl,
            sleepImpl: async () => {},
          }),
        ).rejects.toThrow(
          `ERROR: ${label} SHASUMS256.txt does not list ${missingArchives.join(', ')}`,
        );
        expect(fetchImpl).toHaveBeenCalledTimes(5);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  it('verifies the runtime archive checksum after every download attempt', async () => {
    const { downloadRuntimeArchive } = await import(standaloneReleaseScriptUrl);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-download-retry-'));
    const archivePath = path.join(tmpDir, 'node-v22.0.0-linux-x64.tar.xz');
    const archiveBytes = 'runtime-bytes';
    const checksums = new Map([
      [
        'node-v22.0.0-linux-x64.tar.xz',
        crypto.createHash('sha256').update(archiveBytes).digest('hex'),
      ],
    ]);
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('truncated-bytes'))
      .mockResolvedValueOnce(new Response(archiveBytes));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await downloadRuntimeArchive({
        archiveUrl:
          'https://nodejs.org/dist/v22.0.0/node-v22.0.0-linux-x64.tar.xz',
        archivePath,
        archiveName: 'node-v22.0.0-linux-x64.tar.xz',
        checksums,
        label: 'Node.js',
        fetchImpl,
        sleepImpl: async () => {},
      });

      // The truncated first download fails the checksum verify, so the retry
      // re-fetches: dropping the verify wiring would accept the corrupt
      // bytes after a single fetch and leave them on disk.
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(warnSpy.mock.calls[0][0]).toContain(
        'Checksum verification failed for node-v22.0.0-linux-x64.tar.xz',
      );
      expect(readFileSync(archivePath, 'utf8')).toBe(archiveBytes);
    } finally {
      warnSpy.mockRestore();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('derives the runtime archive name per flavor', async () => {
    const { runtimeArchiveName } = await import(standaloneReleaseScriptUrl);
    const target = {
      nodeTarget: 'linux-x64',
      nodeArchiveExtension: 'tar.xz',
      bunAsset: 'bun-linux-x64',
    };

    expect(
      runtimeArchiveName({ ...target, runtime: 'node', nodeVersion: '22.0.0' }),
    ).toBe('node-v22.0.0-linux-x64.tar.xz');
    expect(
      runtimeArchiveName({ ...target, runtime: 'bun', nodeVersion: '22.0.0' }),
    ).toBe('bun-linux-x64.zip');
  });

  it('routes every standalone runtime download through the retry wrapper', () => {
    const releaseScript = readScript('scripts/build-standalone-release.js');
    // Pin the wiring, not its spelling: strip comments and collapse
    // whitespace so a reflow or an added comment cannot turn a source-text
    // pin red while the wiring is intact. The archive leg's verify wiring is
    // pinned behaviourally by the downloadRuntimeArchive test above.
    const normalised = releaseScript
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '')
      .replace(/\s+/g, ' ');

    // The helpers' own tests stay green even when the release path stops
    // calling them, so pin the call sites and the retry constants by source.
    // Every needle avoids `//` and newlines, so all can match against
    // `normalised`; that transform truncates string literals containing
    // `//`, so a URL-bearing needle here would silently never match.
    expect(normalised.match(/await downloadWithRetry\(/g)).toHaveLength(2);
    expect(normalised.match(/await downloadFile\(/g)).toHaveLength(1);
    // The archive leg: packageTarget must route through the verifying helper
    // with the shared checksum map and label: dropping the call or either
    // argument leaves the helper exercised but the release path unverified.
    expect(normalised.match(/await downloadRuntimeArchive\(/g)).toHaveLength(1);
    expect(normalised).toMatch(
      /await downloadRuntimeArchive\(\{[^;]*checksums,[^;]*label: runtimeLabel\(runtime\)/,
    );
    // The checksum leg: emptying this derivation (expectedArchives: [])
    // leaves the whole suite green while a truncated SHASUMS256.txt is
    // accepted instead of re-downloaded.
    expect(normalised).toMatch(
      /downloadRuntimeChecksums\(\{[^;]*expectedArchives: RELEASE_TARGETS\.map/,
    );
    expect(normalised).toContain('const MAX_DOWNLOAD_ATTEMPTS = 5;');
    expect(normalised).toContain('const INITIAL_DOWNLOAD_BACKOFF_MS = 5_000;');
    expect(normalised).toContain('const DOWNLOAD_TIMEOUT_MS = 120_000;');
    expect(normalised).toContain('AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)');
  });

  it('stages the locked clipboard packages for every release target', async () => {
    const { readClipboardPackageSpecs } = await import(
      standaloneReleaseScriptUrl
    );

    expect(readClipboardPackageSpecs()).toEqual([
      '@teddyzhu/clipboard@0.0.5',
      '@teddyzhu/clipboard-darwin-arm64@0.0.5',
      '@teddyzhu/clipboard-darwin-x64@0.0.5',
      '@teddyzhu/clipboard-linux-arm64-gnu@0.0.5',
      '@teddyzhu/clipboard-linux-x64-gnu@0.0.5',
      '@teddyzhu/clipboard-win32-x64-msvc@0.0.5',
    ]);
  });

  it('stages the locked node-pty packages declared in the root manifest', async () => {
    const { readNodePtyPackageSpecs } = await import(
      standaloneReleaseScriptUrl
    );

    // The list tracks the root package.json optionalDependencies, so a newly
    // pinned platform package is staged automatically.
    expect(readNodePtyPackageSpecs()).toEqual([
      '@lydell/node-pty@1.2.0-beta.10',
      '@lydell/node-pty-darwin-arm64@1.2.0-beta.10',
      '@lydell/node-pty-darwin-x64@1.2.0-beta.10',
      '@lydell/node-pty-linux-arm64@1.2.0-beta.10',
      '@lydell/node-pty-linux-x64@1.2.0-beta.10',
      '@lydell/node-pty-win32-arm64@1.2.0-beta.10',
      '@lydell/node-pty-win32-x64@1.2.0-beta.10',
    ]);
  });

  it('maps every release target to its clipboard native package', async () => {
    const { TARGET_CLIPBOARD_PACKAGE } = await import(
      standalonePackageScriptUrl
    );

    expect([...TARGET_CLIPBOARD_PACKAGE]).toEqual([
      ['darwin-arm64', '@teddyzhu/clipboard-darwin-arm64'],
      ['darwin-x64', '@teddyzhu/clipboard-darwin-x64'],
      ['linux-arm64', '@teddyzhu/clipboard-linux-arm64-gnu'],
      ['linux-x64', '@teddyzhu/clipboard-linux-x64-gnu'],
      ['win-x64', '@teddyzhu/clipboard-win32-x64-msvc'],
    ]);
  });

  it('maps every release target to a pinned node-pty prebuild package', async () => {
    const { readNodePtyPackageSpecs } = await import(
      standaloneReleaseScriptUrl
    );
    const { TARGETS, TARGET_PREBUILD_DIR } = await import(
      standalonePackageScriptUrl
    );

    // Derive the expectation from the pins so the version list stays
    // single-sourced. One-directional on purpose: @lydell/node-pty-win32-arm64
    // is pinned while no target maps to it. The prebuild dir name is not the
    // target name on Windows ('win-x64' -> 'win32-x64'), so the lookup has to
    // go through the map instead of comparing targets to package suffixes.
    // Drive the loop from TARGETS rather than from the map being validated: a
    // target with no map entry would otherwise never be visited, deleting a
    // whole entry would merely remove an iteration, and an emptied map would
    // pass vacuously.
    const specs = readNodePtyPackageSpecs();
    for (const target of TARGETS.keys()) {
      const dir = TARGET_PREBUILD_DIR.get(target);
      expect(
        dir,
        `${target} has no node-pty prebuild dir mapping`,
      ).toBeDefined();
      expect(
        specs.some((spec) => spec.startsWith(`@lydell/node-pty-${dir}@`)),
        `${target} maps to @lydell/node-pty-${dir}, which no manifest pins`,
      ).toBe(true);
    }
  });

  it('validates standalone release checksum output', async () => {
    const { assertStandaloneOutput, RELEASE_TARGETS } = await import(
      standaloneReleaseScriptUrl
    );
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-release-test-'));

    try {
      const lines = RELEASE_TARGETS.map(({ qwenTarget }) => {
        const extension = qwenTarget === 'win-x64' ? 'zip' : 'tar.gz';
        return `${'a'.repeat(64)}  qwen-code-${qwenTarget}.${extension}`;
      });
      writeFileSync(path.join(tmpDir, 'SHA256SUMS'), `${lines.join('\n')}\n`);

      expect(() => assertStandaloneOutput(tmpDir)).not.toThrow();

      writeFileSync(
        path.join(tmpDir, 'SHA256SUMS'),
        `${lines.join('\n')}\n${'b'.repeat(64)}  qwen-code-extra.tar.gz\n`,
      );
      expect(() => assertStandaloneOutput(tmpDir)).toThrow(/Extra/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('accepts opentui-preview archives only for a dual-flavor build', async () => {
    const { assertStandaloneOutput, RELEASE_TARGETS } = await import(
      standaloneReleaseScriptUrl
    );
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-release-test-'));

    try {
      const lines = RELEASE_TARGETS.flatMap(({ qwenTarget }) => {
        const extension = qwenTarget === 'win-x64' ? 'zip' : 'tar.gz';
        return [
          `${'a'.repeat(64)}  qwen-code-${qwenTarget}.${extension}`,
          `${'b'.repeat(64)}  qwen-code-${qwenTarget}-opentui-preview.${extension}`,
        ];
      });
      writeFileSync(path.join(tmpDir, 'SHA256SUMS'), `${lines.join('\n')}\n`);

      expect(() =>
        assertStandaloneOutput(tmpDir, ['node', 'bun']),
      ).not.toThrow();
      expect(() => assertStandaloneOutput(tmpDir)).toThrow(/Extra/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('installer scripts honor --version for hosted entrypoints', () => {
    const installShellSource = readScript(
      'scripts/installation/install-qwen-standalone.sh',
    );
    expect(installShellSource).toContain(
      'VERSION="${QWEN_INSTALL_VERSION:-latest}"',
    );
    expect(installShellSource).toContain('--version)');
    expect(installShellSource).toContain('--version requires a value');

    const installBatchSource = readScript(
      'scripts/installation/install-qwen-standalone.bat',
    );
    expect(installBatchSource).toContain('set "VERSION=latest"');
    expect(installBatchSource).toContain(
      'if defined QWEN_INSTALL_VERSION set "VERSION=!QWEN_INSTALL_VERSION!"',
    );
    expect(installBatchSource).toContain('!ARG_KEY!"=="--version"');
    expect(installBatchSource).toContain('--version requires a value');

    const installPowerShellSource = readScript(
      'scripts/installation/install-qwen-standalone.ps1',
    );
    expect(installPowerShellSource).toContain('install-qwen-standalone.bat');
    expect(installPowerShellSource).toContain('Invoke-WebRequest');
    expect(installPowerShellSource).toContain('Download-File');
    expect(installPowerShellSource).toContain(
      'curl.exe --connect-timeout 15 --max-time 300 --retry 2 -sSfLo',
    );
    expect(installPowerShellSource).toContain('-TimeoutSec 300');
    expect(installPowerShellSource).toContain(
      "$global:ProgressPreference = 'SilentlyContinue'",
    );
    expect(installPowerShellSource).toContain('QWEN_INSTALL_VERSION');
    expect(installPowerShellSource).toContain('--version vX.Y.Z');
    expect(installPowerShellSource).toContain('SHA256SUMS');
    expect(installPowerShellSource).toContain('Get-FileHash');
    expect(installPowerShellSource).toContain('Checksum mismatch');
    expect(installPowerShellSource).toContain('@args');
  });

  it('PowerShell hosted entrypoint refreshes the current Windows shell', () => {
    const installPowerShellSource = readScript(
      'scripts/installation/install-qwen-standalone.ps1',
    );
    const installBatchSource = readScript(
      'scripts/installation/install-qwen-standalone.bat',
    );

    expect(installPowerShellSource).toContain('Update-CurrentSessionPath');
    expect(installPowerShellSource).toContain('Install-CurrentCmdPathShim');
    expect(installPowerShellSource).toContain('Save-CurrentCmdPathShim');
    expect(installPowerShellSource).toContain('current-cmd-shim.txt');
    expect(installPowerShellSource).toContain('Test-WritableDirectory');
    expect(installPowerShellSource).toContain('Qwen Code current-session shim');
    expect(installPowerShellSource).toContain(
      'TEMP environment variable is not set',
    );
    expect(installPowerShellSource).toMatch(
      /function Get-QwenInstallBinDir \{[\s\S]*QWEN_INSTALL_BIN_DIR[\s\S]*return Join-Path \(Get-QwenInstallBase\) 'bin'[\s\S]*\}/,
    );
    expect(installPowerShellSource).toContain(
      'Test-SystemManagedPathDirectory',
    );
    expect(installPowerShellSource).not.toContain(
      "$preferredDirectories += Join-Path $env:LOCALAPPDATA 'Microsoft\\WindowsApps'",
    );
    expect(installPowerShellSource).toContain('QWEN_NO_MODIFY_PATH');
    expect(installPowerShellSource).not.toContain('doskey.exe');

    expect(installBatchSource).toContain('QWEN_INSTALLER_PARENT_POWERSHELL');
    expect(installBatchSource).toContain(
      'Final PATH refresh is handled by the PowerShell entrypoint.',
    );
  });

  it('persists the Windows install bin unless PATH updates are disabled', () => {
    const script = readScript(
      'scripts/installation/install-qwen-standalone.bat',
    );
    const maybeUpdatePath = readBatchRoutine(script, 'MaybeUpdatePath');

    expect(script).toContain(
      'if not "!EXTRA_BIN!"=="" if /i not "!NO_MODIFY_PATH!"=="1" (',
    );
    expect(script).toContain(
      'call :PrintFinalInstructions "!INSTALL_BIN_DIR!" "!INSTALL_DIR!" "standalone"',
    );
    expect(script).toContain('call :MaybeUpdatePath "!EXTRA_BIN!"');
    expect(maybeUpdatePath).toContain('set "QWEN_PATH_SCOPE=!PATH_SCOPE!"');
    expect(maybeUpdatePath).toContain(
      "$target = if ($scope -ieq 'machine') { 'Machine' } else { 'User' }",
    );
    expect(maybeUpdatePath).toContain(
      "[Environment]::SetEnvironmentVariable('Path', $newPath, $target)",
    );
  });

  it('stages hosted installation assets with checksums', async () => {
    const {
      HOSTED_INSTALLATION_ASSET_NAMES,
      HOSTED_INSTALLATION_ASSETS,
      assertHostedInstallationAssetChecksums,
      buildHostedInstallationAssets,
    } = await import(hostedInstallationScriptUrl);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-hosted-install-'));

    try {
      await buildHostedInstallationAssets(tmpDir);

      const installSh = path.join(tmpDir, 'install-qwen-standalone.sh');
      const installBat = path.join(tmpDir, 'install-qwen-standalone.bat');
      const installPs1 = path.join(tmpDir, 'install-qwen-standalone.ps1');
      const uninstallSh = path.join(tmpDir, 'uninstall-qwen-standalone.sh');
      const uninstallPs1 = path.join(tmpDir, 'uninstall-qwen-standalone.ps1');
      const checksums = readScript(path.join(tmpDir, 'SHA256SUMS'));
      const checksumLines = checksums.trim().split('\n');

      expect(HOSTED_INSTALLATION_ASSET_NAMES).toEqual([
        'install-qwen-standalone.sh',
        'install-qwen-standalone.bat',
        'install-qwen-standalone.ps1',
        'uninstall-qwen-standalone.sh',
        'uninstall-qwen-standalone.ps1',
      ]);
      expect(HOSTED_INSTALLATION_ASSETS.map(({ output }) => output)).toEqual(
        HOSTED_INSTALLATION_ASSET_NAMES,
      );
      expect(readScript(installSh)).toBe(
        readScript('scripts/installation/install-qwen-standalone.sh'),
      );
      expect(readScript(installBat)).toBe(
        readScript('scripts/installation/install-qwen-standalone.bat').replace(
          /\r?\n/g,
          '\r\n',
        ),
      );
      expect(readScript(installPs1)).toBe(
        readScript('scripts/installation/install-qwen-standalone.ps1'),
      );
      expect(readScript(uninstallSh)).toBe(
        readScript('scripts/installation/uninstall-qwen-standalone.sh'),
      );
      expect(readScript(uninstallPs1)).toBe(
        readScript('scripts/installation/uninstall-qwen-standalone.ps1'),
      );
      expect(existsSync(path.join(tmpDir, 'install'))).toBe(false);
      expect(checksumLines.map((line) => line.split('  ')[1])).toEqual([
        'install-qwen-standalone.bat',
        'install-qwen-standalone.ps1',
        'install-qwen-standalone.sh',
        'uninstall-qwen-standalone.ps1',
        'uninstall-qwen-standalone.sh',
      ]);
      expect(checksums).toMatch(
        /^[0-9a-f]{64} {2}install-qwen-standalone\.sh$/m,
      );
      expect(checksums).toMatch(
        /^[0-9a-f]{64} {2}install-qwen-standalone\.bat$/m,
      );
      expect(checksums).toMatch(
        /^[0-9a-f]{64} {2}install-qwen-standalone\.ps1$/m,
      );
      expect(checksums).toMatch(
        /^[0-9a-f]{64} {2}uninstall-qwen-standalone\.sh$/m,
      );
      expect(checksums).toMatch(
        /^[0-9a-f]{64} {2}uninstall-qwen-standalone\.ps1$/m,
      );
      if (process.platform !== 'win32') {
        expect(lstatSync(installSh).mode & 0o111).not.toBe(0);
        expect(lstatSync(uninstallSh).mode & 0o111).not.toBe(0);
      }

      writeFileSync(installSh, 'tampered');
      await expect(
        assertHostedInstallationAssetChecksums(tmpDir),
      ).rejects.toThrow(/Checksum mismatch for install-qwen-standalone\.sh/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects hosted installer sources without pinned hosted behavior', async () => {
    const { buildHostedInstallationAssets } = await import(
      hostedInstallationScriptUrl
    );
    const tmpRoot = mkdtempSync(path.join(tmpdir(), 'qwen-hosted-root-'));
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-hosted-install-'));
    const sourceDir = path.join(tmpRoot, 'scripts', 'installation');

    try {
      mkdirSync(sourceDir, { recursive: true });
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.sh'),
        '#!/usr/bin/env bash\n' +
          'VERSION="${QWEN_INSTALL_VERSION:-stable}"\n' +
          'case "$1" in --version) shift; VERSION="$1" ;; esac\n',
      );
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.bat'),
        '@echo off\r\nset "VERSION=latest"\r\n',
      );
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.ps1'),
        "# --version vX.Y.Z\n$env:QWEN_INSTALL_VERSION = 'latest'\n",
      );
      writeFileSync(
        path.join(sourceDir, 'uninstall-qwen-standalone.sh'),
        '#!/usr/bin/env bash\nis_qwen_standalone_install_dir() { return 0; }\n',
      );
      writeFileSync(
        path.join(sourceDir, 'uninstall-qwen-standalone.ps1'),
        'function Test-QwenStandaloneInstallDir { return $true }\n',
      );

      await expect(
        buildHostedInstallationAssets(tmpDir, { root: tmpRoot }),
      ).rejects.toThrow(
        /install-qwen-standalone\.sh default install version must be 'latest'/,
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects hosted installer sources without real version parsing', async () => {
    const { buildHostedInstallationAssets } = await import(
      hostedInstallationScriptUrl
    );
    const tmpRoot = mkdtempSync(path.join(tmpdir(), 'qwen-hosted-root-'));
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-hosted-install-'));
    const sourceDir = path.join(tmpRoot, 'scripts', 'installation');

    try {
      mkdirSync(sourceDir, { recursive: true });
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.sh'),
        '#!/usr/bin/env bash\n' +
          'VERSION="${QWEN_INSTALL_VERSION:-latest}"\n' +
          'echo "Usage: --version VERSION"\n',
      );
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.bat'),
        '@echo off\r\nset "VERSION=latest"\r\n',
      );
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.ps1'),
        '& $qwenInstallerPath @args\n# QWEN_INSTALL_VERSION\n',
      );
      writeFileSync(
        path.join(sourceDir, 'uninstall-qwen-standalone.sh'),
        '#!/usr/bin/env bash\nis_qwen_standalone_install_dir() { return 0; }\n',
      );
      writeFileSync(
        path.join(sourceDir, 'uninstall-qwen-standalone.ps1'),
        'function Test-QwenStandaloneInstallDir { return $true }\n',
      );

      await expect(
        buildHostedInstallationAssets(tmpDir, { root: tmpRoot }),
      ).rejects.toThrow(/install-qwen-standalone\.sh.*--version parser/);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects hosted ps1 shim with a hardcoded version pin', async () => {
    const { buildHostedInstallationAssets } = await import(
      hostedInstallationScriptUrl
    );
    const tmpRoot = mkdtempSync(path.join(tmpdir(), 'qwen-hosted-root-'));
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-hosted-install-'));
    const sourceDir = path.join(tmpRoot, 'scripts', 'installation');

    try {
      mkdirSync(sourceDir, { recursive: true });
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.sh'),
        STUB_SH_CONTENT,
      );
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.bat'),
        STUB_BAT_CONTENT,
      );
      // The ps1 shim has every required behavior pattern but also contains
      // a hardcoded $env:QWEN_INSTALL_VERSION assignment, which must be
      // rejected by the forbidden-patterns guard.
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.ps1'),
        '# QWEN_INSTALL_VERSION documentation\n' +
          '$env:QWEN_INSTALL_VERSION = "v0.1.0"\n' +
          '$tmp = Get-FileHash $env:TEMP\n' +
          '# SHA256SUMS\n' +
          '& $qwenInstallerPath @args\n',
      );
      writeFileSync(
        path.join(sourceDir, 'uninstall-qwen-standalone.sh'),
        STUB_UNINSTALL_SH_CONTENT,
      );
      writeFileSync(
        path.join(sourceDir, 'uninstall-qwen-standalone.ps1'),
        STUB_UNINSTALL_PS1_CONTENT,
      );

      await expect(
        buildHostedInstallationAssets(tmpDir, { root: tmpRoot }),
      ).rejects.toThrow(
        /install-qwen-standalone\.ps1 must not contain.*no hardcoded QWEN_INSTALL_VERSION assignment/,
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('allows hosted ps1 shim that only documents QWEN_INSTALL_VERSION in comments', async () => {
    const { buildHostedInstallationAssets } = await import(
      hostedInstallationScriptUrl
    );
    const tmpRoot = mkdtempSync(path.join(tmpdir(), 'qwen-hosted-root-'));
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-hosted-install-'));
    const sourceDir = path.join(tmpRoot, 'scripts', 'installation');

    try {
      mkdirSync(sourceDir, { recursive: true });
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.sh'),
        STUB_SH_CONTENT,
      );
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.bat'),
        STUB_BAT_CONTENT,
      );
      // ps1 contains the exact docstring shipped in production
      // ("$env:QWEN_INSTALL_VERSION = 'vX.Y.Z'") as a `#` comment; the
      // forbidden-pattern guard must not regress on that documented example.
      writeFileSync(
        path.join(sourceDir, 'install-qwen-standalone.ps1'),
        '# To pin a specific release, set $env:QWEN_INSTALL_VERSION before invoking,\n' +
          "# e.g. $env:QWEN_INSTALL_VERSION = 'vX.Y.Z'. This is equivalent to passing\n" +
          '# --version vX.Y.Z to install-qwen-standalone.bat directly.\n' +
          '$tmp = Get-FileHash $env:TEMP\n' +
          '# SHA256SUMS\n' +
          '& $qwenInstallerPath @args\n',
      );
      writeFileSync(
        path.join(sourceDir, 'uninstall-qwen-standalone.sh'),
        STUB_UNINSTALL_SH_CONTENT,
      );
      writeFileSync(
        path.join(sourceDir, 'uninstall-qwen-standalone.ps1'),
        STUB_UNINSTALL_PS1_CONTENT,
      );

      // Build should succeed (only resolves; throws would fail the test).
      await buildHostedInstallationAssets(tmpDir, { root: tmpRoot });
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects stale hosted installation assets in the output directory', async () => {
    const { buildHostedInstallationAssets } = await import(
      hostedInstallationScriptUrl
    );
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-hosted-install-'));

    try {
      writeFileSync(path.join(tmpDir, 'install'), 'stale alias');

      await expect(buildHostedInstallationAssets(tmpDir)).rejects.toThrow(
        /Unexpected hosted installer asset: install/,
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('verifies release asset directory contents and checksums', async () => {
    const { EXPECTED_STANDALONE_ARCHIVE_NAMES, verifyReleaseDirectory } =
      await import(installationReleaseVerificationScriptUrl);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-release-verify-'));

    try {
      writeStandaloneReleaseAssets(tmpDir, EXPECTED_STANDALONE_ARCHIVE_NAMES);
      await expect(verifyReleaseDirectory(tmpDir)).resolves.not.toThrow();

      appendFileSync(
        path.join(tmpDir, EXPECTED_STANDALONE_ARCHIVE_NAMES[0]),
        'tamper',
      );
      await expect(verifyReleaseDirectory(tmpDir)).rejects.toThrow(
        new RegExp(
          `Checksum mismatch for ${escapeRegExp(EXPECTED_STANDALONE_ARCHIVE_NAMES[0])}`,
        ),
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects missing release archives and unexpected checksum entries', async () => {
    const { EXPECTED_STANDALONE_ARCHIVE_NAMES, verifyReleaseDirectory } =
      await import(installationReleaseVerificationScriptUrl);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-release-verify-'));

    try {
      writeStandaloneReleaseAssets(tmpDir, EXPECTED_STANDALONE_ARCHIVE_NAMES);
      rmSync(path.join(tmpDir, EXPECTED_STANDALONE_ARCHIVE_NAMES[0]));
      await expect(verifyReleaseDirectory(tmpDir)).rejects.toThrow(
        /Missing release asset: qwen-code-/,
      );

      writeStandaloneReleaseAssets(tmpDir, EXPECTED_STANDALONE_ARCHIVE_NAMES);
      writeStandaloneReleaseChecksums(tmpDir, [
        ...EXPECTED_STANDALONE_ARCHIVE_NAMES,
        'qwen-code-extra.tar.gz',
      ]);
      await expect(verifyReleaseDirectory(tmpDir)).rejects.toThrow(
        /Unexpected release asset checksum: qwen-code-extra\.tar\.gz/,
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects unexpected files and non-file release assets', async () => {
    const { EXPECTED_STANDALONE_ARCHIVE_NAMES, verifyReleaseDirectory } =
      await import(installationReleaseVerificationScriptUrl);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-release-verify-'));

    try {
      writeStandaloneReleaseAssets(tmpDir, EXPECTED_STANDALONE_ARCHIVE_NAMES);
      writeFileSync(path.join(tmpDir, '.DS_Store'), '');
      await expect(verifyReleaseDirectory(tmpDir)).rejects.toThrow(
        /Unexpected file\(s\) in release directory: \.DS_Store/,
      );

      rmSync(path.join(tmpDir, '.DS_Store'));
      rmSync(path.join(tmpDir, EXPECTED_STANDALONE_ARCHIVE_NAMES[0]));
      mkdirSync(path.join(tmpDir, EXPECTED_STANDALONE_ARCHIVE_NAMES[0]));
      await expect(verifyReleaseDirectory(tmpDir)).rejects.toThrow(
        /Release asset is not a regular file: qwen-code-/,
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('gates opentui-preview archives behind the preview flag', async () => {
    const { standaloneArchiveNames, verifyReleaseDirectory } = await import(
      installationReleaseVerificationScriptUrl
    );
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-release-preview-'));

    try {
      writeStandaloneReleaseAssets(
        tmpDir,
        standaloneArchiveNames({ includeOpentuiPreview: true }),
      );
      await expect(
        verifyReleaseDirectory(tmpDir, {
          archiveNames: standaloneArchiveNames({ includeOpentuiPreview: true }),
        }),
      ).resolves.not.toThrow();
      await expect(verifyReleaseDirectory(tmpDir)).rejects.toThrow(
        /Unexpected release asset checksum: qwen-code-darwin-arm64-opentui-preview\.tar\.gz/,
      );

      const output = execFileSync(
        process.execPath,
        [
          'scripts/verify-installation-release.js',
          '--dir',
          tmpDir,
          '--list-release-asset-paths',
          '--include-opentui-preview',
        ],
        { encoding: 'utf8' },
      );
      expect(output.trim().split('\n')).toEqual(
        [
          ...standaloneArchiveNames({ includeOpentuiPreview: true }),
          'SHA256SUMS',
        ].map((assetName) => path.join(tmpDir, assetName)),
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnUnix('rejects symlinked release assets and checksum files', async () => {
    const { EXPECTED_STANDALONE_ARCHIVE_NAMES, verifyReleaseDirectory } =
      await import(installationReleaseVerificationScriptUrl);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-release-verify-'));
    let linkedAsset = '';
    let linkedChecksums = '';

    try {
      writeStandaloneReleaseAssets(tmpDir, EXPECTED_STANDALONE_ARCHIVE_NAMES);
      const assetName = EXPECTED_STANDALONE_ARCHIVE_NAMES[0];
      const assetPath = path.join(tmpDir, assetName);
      linkedAsset = path.join(tmpDir, '..', `${assetName}.linked`);
      writeFileSync(linkedAsset, `${assetName}\n`);
      rmSync(assetPath);
      symlinkSync(linkedAsset, assetPath);

      await expect(verifyReleaseDirectory(tmpDir)).rejects.toThrow(
        /Release asset is not a regular file: qwen-code-/,
      );

      rmSync(assetPath);
      writeFileSync(assetPath, `${assetName}\n`);
      const checksumPath = path.join(tmpDir, 'SHA256SUMS');
      linkedChecksums = path.join(tmpDir, '..', 'SHA256SUMS.linked');
      writeFileSync(linkedChecksums, readScript(checksumPath));
      rmSync(checksumPath);
      symlinkSync(linkedChecksums, checksumPath);

      await expect(verifyReleaseDirectory(tmpDir)).rejects.toThrow(
        /SHA256SUMS is not a regular file/,
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      if (linkedAsset) rmSync(linkedAsset, { force: true });
      if (linkedChecksums) rmSync(linkedChecksums, { force: true });
    }
  });

  it('verifies release asset URLs from SHA256SUMS', async () => {
    const { EXPECTED_STANDALONE_ARCHIVE_NAMES, verifyReleaseBaseUrl } =
      await import(installationReleaseVerificationScriptUrl);
    const checksumContent = placeholderChecksumContent(
      EXPECTED_STANDALONE_ARCHIVE_NAMES,
    );
    const fetchedUrls = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await expect(
        verifyReleaseBaseUrl('https://example.com/qwen-code/v0.0.0', {
          fetchImpl: async (url, options = {}) => {
            fetchedUrls.push([url, options.method || 'GET', !!options.signal]);
            if (url.endsWith('/SHA256SUMS')) {
              return new Response(checksumContent);
            }
            const assetName = EXPECTED_STANDALONE_ARCHIVE_NAMES.find((name) =>
              url.endsWith(`/${name}`),
            );
            return new Response(`${assetName}\n`);
          },
        }),
      ).resolves.not.toThrow();
    } finally {
      warnSpy.mockRestore();
    }

    expect(fetchedUrls).toContainEqual([
      'https://example.com/qwen-code/v0.0.0/SHA256SUMS',
      'GET',
      true,
    ]);
    for (const assetName of EXPECTED_STANDALONE_ARCHIVE_NAMES) {
      expect(fetchedUrls).toContainEqual([
        `https://example.com/qwen-code/v0.0.0/${assetName}`,
        'GET',
        true,
      ]);
    }
    expect(warnSpy).not.toHaveBeenCalled();
    for (const [url] of fetchedUrls) {
      expect(url).not.toMatch(/install-qwen\.(sh|bat|ps1)$/);
      expect(url).not.toMatch(/\/install$/);
    }
  });

  it('rejects remote release archives whose downloaded hash differs', async () => {
    const { EXPECTED_STANDALONE_ARCHIVE_NAMES, verifyReleaseBaseUrl } =
      await import(installationReleaseVerificationScriptUrl);
    const checksumContent = placeholderChecksumContent(
      EXPECTED_STANDALONE_ARCHIVE_NAMES,
    );

    await expect(
      verifyReleaseBaseUrl('https://example.com/qwen-code/v0.0.0', {
        fetchImpl: async (url) => {
          if (url.endsWith('/SHA256SUMS')) {
            return new Response(checksumContent);
          }
          const assetName = EXPECTED_STANDALONE_ARCHIVE_NAMES.find((name) =>
            url.endsWith(`/${name}`),
          );
          if (assetName === EXPECTED_STANDALONE_ARCHIVE_NAMES[0]) {
            return new Response('tampered\n');
          }
          return new Response(`${assetName}\n`);
        },
      }),
    ).rejects.toThrow(/Checksum mismatch for qwen-code-/);
  });

  it('rejects a release base URL that is not https', async () => {
    const { verifyReleaseBaseUrl } = await import(
      installationReleaseVerificationScriptUrl
    );

    await expect(verifyReleaseBaseUrl('file:///tmp/release/')).rejects.toThrow(
      /--base-url must use https/,
    );
    await expect(
      verifyReleaseBaseUrl('http://example.com/release/'),
    ).rejects.toThrow(/--base-url must use https/);
  });

  it('does not follow remote release redirects', async () => {
    const { verifyReleaseBaseUrl } = await import(
      installationReleaseVerificationScriptUrl
    );
    const fetchedOptions = [];

    await expect(
      verifyReleaseBaseUrl('https://example.com/qwen-code/v0.0.0', {
        fetchImpl: async (_url, options = {}) => {
          fetchedOptions.push(options);
          return new Response(null, {
            status: 302,
            headers: { Location: 'https://169.254.169.254/latest/meta-data/' },
          });
        },
      }),
    ).rejects.toThrow(/Redirect responses are not allowed/);

    expect(fetchedOptions).toHaveLength(1);
    expect(fetchedOptions[0].redirect).toBe('manual');
  });

  it('does not follow remote archive body redirects', async () => {
    const { EXPECTED_STANDALONE_ARCHIVE_NAMES, verifyReleaseBaseUrl } =
      await import(installationReleaseVerificationScriptUrl);
    const checksumContent = placeholderChecksumContent(
      EXPECTED_STANDALONE_ARCHIVE_NAMES,
    );
    const redirectedAsset = EXPECTED_STANDALONE_ARCHIVE_NAMES[0];

    await expect(
      verifyReleaseBaseUrl('https://example.com/qwen-code/v0.0.0', {
        fetchImpl: async (url) => {
          if (url.endsWith('/SHA256SUMS')) {
            return new Response(checksumContent);
          }
          if (url.endsWith(`/${redirectedAsset}`)) {
            return new Response(null, {
              status: 302,
              headers: {
                Location: 'https://169.254.169.254/latest/meta-data/',
              },
            });
          }
          const assetName = EXPECTED_STANDALONE_ARCHIVE_NAMES.find((name) =>
            url.endsWith(`/${name}`),
          );
          return new Response(`${assetName}\n`);
        },
      }),
    ).rejects.toThrow(/Redirect responses are not allowed/);
  });

  it('rejects private release base URLs at the verification entry point', async () => {
    const { verifyReleaseBaseUrl } = await import(
      installationReleaseVerificationScriptUrl
    );

    await expect(
      verifyReleaseBaseUrl('https://127.0.0.1/releases/'),
    ).rejects.toThrow(/must not target a private network/);
    await expect(
      verifyReleaseBaseUrl('https://169.254.169.254/latest/meta-data/'),
    ).rejects.toThrow(/must not target a private network/);
    await expect(
      verifyReleaseBaseUrl('https://sub.localhost./releases/'),
    ).rejects.toThrow(/must not target a private network/);
    // IPv4-mapped IPv6
    await expect(
      verifyReleaseBaseUrl('https://[::ffff:127.0.0.1]/releases/'),
    ).rejects.toThrow(/must not target a private network/);
    // IPv4-compatible IPv6
    await expect(
      verifyReleaseBaseUrl('https://[::7f00:1]/releases/'),
    ).rejects.toThrow(/must not target a private network/);
  });

  it('downloads release archive bodies instead of relying on HEAD probes', async () => {
    const { EXPECTED_STANDALONE_ARCHIVE_NAMES, verifyReleaseBaseUrl } =
      await import(installationReleaseVerificationScriptUrl);
    const checksumContent = placeholderChecksumContent(
      EXPECTED_STANDALONE_ARCHIVE_NAMES,
    );
    const fetchedUrls = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await expect(
        verifyReleaseBaseUrl('https://example.com/qwen-code/v0.0.0', {
          fetchImpl: async (url, options = {}) => {
            const method = options.method || 'GET';
            const range = options.headers?.Range || '';
            fetchedUrls.push([url, method, range]);
            if (url.endsWith('/SHA256SUMS')) {
              return new Response(checksumContent);
            }
            if (method === 'HEAD') {
              return new Response(null, { status: 405 });
            }
            const assetName = EXPECTED_STANDALONE_ARCHIVE_NAMES.find((name) =>
              url.endsWith(`/${name}`),
            );
            return new Response(`${assetName}\n`);
          },
        }),
      ).resolves.not.toThrow();
    } finally {
      warnSpy.mockRestore();
    }

    for (const assetName of EXPECTED_STANDALONE_ARCHIVE_NAMES) {
      const assetUrl = `https://example.com/qwen-code/v0.0.0/${assetName}`;
      expect(fetchedUrls).toContainEqual([assetUrl, 'GET', '']);
      expect(fetchedUrls).not.toContainEqual([assetUrl, 'HEAD', '']);
    }
  });

  it('reports each unavailable asset with its reason', async () => {
    const { EXPECTED_STANDALONE_ARCHIVE_NAMES, verifyReleaseBaseUrl } =
      await import(installationReleaseVerificationScriptUrl);
    const checksumContent = placeholderChecksumContent(
      EXPECTED_STANDALONE_ARCHIVE_NAMES,
    );
    const unavailableAsset = EXPECTED_STANDALONE_ARCHIVE_NAMES[0];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await expect(
        verifyReleaseBaseUrl('https://example.com/qwen-code/v0.0.0', {
          fetchImpl: async (url) => {
            if (url.endsWith('/SHA256SUMS')) {
              return new Response(checksumContent);
            }
            // The first asset always fails (HEAD and Range); the rest succeed
            // on HEAD. Verifier should list only the failing one in the error.
            if (url.endsWith(`/${unavailableAsset}`)) {
              return new Response(null, { status: 404 });
            }
            const assetName = EXPECTED_STANDALONE_ARCHIVE_NAMES.find((name) =>
              url.endsWith(`/${name}`),
            );
            return new Response(`${assetName}\n`);
          },
        }),
      ).rejects.toThrow(
        new RegExp(
          `Unavailable or invalid release asset\\(s\\): ${escapeRegExp(unavailableAsset)} \\(.*\\)`,
        ),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('reports a single error when every asset URL is unavailable', async () => {
    const { EXPECTED_STANDALONE_ARCHIVE_NAMES, verifyReleaseBaseUrl } =
      await import(installationReleaseVerificationScriptUrl);
    const checksumContent = placeholderChecksumContent(
      EXPECTED_STANDALONE_ARCHIVE_NAMES,
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await expect(
        verifyReleaseBaseUrl('https://example.com/qwen-code/v0.0.0', {
          fetchImpl: async (url) => {
            if (url.endsWith('/SHA256SUMS')) {
              return new Response(checksumContent);
            }
            return new Response(null, { status: 503 });
          },
        }),
      ).rejects.toThrow(
        new RegExp(
          `All ${EXPECTED_STANDALONE_ARCHIVE_NAMES.length} release asset URLs are unavailable; check --base-url: https://example\\.com/qwen-code/v0\\.0\\.0/`,
        ),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('parses SHA256SUMS even when the file starts with a UTF-8 BOM', async () => {
    const { EXPECTED_STANDALONE_ARCHIVE_NAMES, verifyReleaseBaseUrl } =
      await import(installationReleaseVerificationScriptUrl);
    const checksumContent =
      '\uFEFF' + placeholderChecksumContent(EXPECTED_STANDALONE_ARCHIVE_NAMES);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await expect(
        verifyReleaseBaseUrl('https://example.com/qwen-code/v0.0.0', {
          fetchImpl: async (url) => {
            if (url.endsWith('/SHA256SUMS')) {
              return new Response(checksumContent);
            }
            const assetName = EXPECTED_STANDALONE_ARCHIVE_NAMES.find((name) =>
              url.endsWith(`/${name}`),
            );
            return new Response(`${assetName}\n`);
          },
        }),
      ).resolves.not.toThrow();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('prints explicit release asset paths for GitHub release upload', async () => {
    const { EXPECTED_RELEASE_ASSET_NAMES, EXPECTED_STANDALONE_ARCHIVE_NAMES } =
      await import(installationReleaseVerificationScriptUrl);
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-release-list-'));

    try {
      writeStandaloneReleaseAssets(tmpDir, EXPECTED_STANDALONE_ARCHIVE_NAMES);

      const output = execFileSync(
        process.execPath,
        [
          'scripts/verify-installation-release.js',
          '--dir',
          tmpDir,
          '--list-release-asset-paths',
        ],
        { encoding: 'utf8' },
      );

      expect(output.trim().split('\n')).toEqual(
        EXPECTED_RELEASE_ASSET_NAMES.map((assetName) =>
          path.join(tmpDir, assetName),
        ),
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects a runtime archive without a Node executable', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      const target = process.platform === 'win32' ? 'win-x64' : 'linux-x64';
      const fakeRuntimeArchive =
        process.platform === 'win32'
          ? createBadWindowsNodeArchive(tmpDir)
          : createBadUnixNodeArchive(tmpDir);

      expect(() =>
        execFileSync(
          'node',
          [
            fixturePackager,
            '--target',
            target,
            '--node-archive',
            fakeRuntimeArchive,
            '--out-dir',
            path.join(tmpDir, 'out'),
            '--version',
            '0.0.0-test',
          ],
          { stdio: 'pipe' },
        ),
      ).toThrow(/Node\.js runtime for .* must contain/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itWithZip('requires the standalone cli-entry wrapper in dist', () => {
    const createdDist = ensureMinimalDist({ includeCliEntry: false });
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      expect(() =>
        execFileSync(
          'node',
          [
            fixturePackager,
            '--target',
            'win-x64',
            '--node-archive',
            createFakeWindowsNodeArchive(tmpDir),
            '--out-dir',
            path.join(tmpDir, 'out'),
            '--version',
            '0.0.0-test',
          ],
          { stdio: 'pipe' },
        ),
      ).toThrow(
        /Required dist asset missing: .*cli-entry\.js[\s\S]*npm run prepare:package/,
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  it.each([
    'main.js',
    'app.html',
    'skills/generated-ui/SKILL.md',
    'THIRD_PARTY_NOTICES.txt',
  ])('requires the standalone Generated UI asset %s', (asset) => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));
    try {
      rmSync(path.join(packageFixture, 'dist/generated-ui', asset));
      const archive = path.join(tmpDir, 'runtime.tar.gz');
      writeFileSync(
        archive,
        'Not extracted before required assets are checked.',
      );
      expect(() =>
        execFileSync(
          process.execPath,
          [
            fixturePackager,
            '--target',
            'linux-x64',
            '--node-archive',
            archive,
            '--out-dir',
            path.join(tmpDir, 'out'),
          ],
          { stdio: 'pipe' },
        ),
      ).toThrow(/Required dist asset missing: .*generated-ui/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itWithZip('packages a win-x64 standalone archive', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      const outDir = path.join(tmpDir, 'out');
      execFileSync(
        'node',
        [
          fixturePackager,
          '--target',
          'win-x64',
          '--node-archive',
          createFakeWindowsNodeArchive(tmpDir),
          '--out-dir',
          outDir,
          '--version',
          '0.0.0-test',
        ],
        { stdio: 'pipe' },
      );

      const archive = path.join(outDir, 'qwen-code-win-x64.zip');
      const extractDir = path.join(tmpDir, 'extract');
      mkdirSync(extractDir, { recursive: true });
      extractZipForTest(archive, extractDir);

      expect(existsSync(path.join(extractDir, 'qwen-code'))).toBe(true);
      expect(
        existsSync(path.join(extractDir, 'qwen-code', 'bin', 'qwen.cmd')),
      ).toBe(true);
      expect(
        existsSync(path.join(extractDir, 'qwen-code', 'lib', 'cli-entry.js')),
      ).toBe(true);
      expect(
        readScript(path.join(extractDir, 'qwen-code', 'lib', 'mod-worker.js')),
      ).toBe('export {};\n');
      expect(
        existsSync(
          path.join(extractDir, 'qwen-code', 'lib', 'execution-worker.js'),
        ),
      ).toBe(true);
      expect(
        existsSync(path.join(extractDir, 'qwen-code', 'node', 'node.exe')),
      ).toBe(true);
      const shim = readScript(
        path.join(extractDir, 'qwen-code', 'bin', 'qwen.cmd'),
      );
      for (const asset of [
        'main.js',
        'app.html',
        'skills/generated-ui/SKILL.md',
        'THIRD_PARTY_NOTICES.txt',
      ]) {
        expect(
          readScript(
            path.join(extractDir, 'qwen-code/lib/generated-ui', asset),
          ),
        ).toBe('generated-ui asset\n');
      }
      expect(shim).toContain(
        'set "QWEN_CODE_LAUNCHER_PATH=%ROOT%\\bin\\qwen.cmd"',
      );
      expect(shim).toContain(
        '"%ROOT%\\node\\node.exe" "%ROOT%\\lib\\cli-entry.js" %*',
      );
      expect((shim.match(/exit \/b %ERRORLEVEL%/g) || []).length).toBe(1);
      expect(readScript(path.join(outDir, 'SHA256SUMS'))).toContain(
        'qwen-code-win-x64.zip',
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itWithZip('skips npm-only artifacts staged in dist', () => {
    const createdDist = ensureMinimalDist({
      includeNpmPackageArtifacts: true,
    });
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      const outDir = path.join(tmpDir, 'out');
      execFileSync(
        'node',
        [
          fixturePackager,
          '--target',
          'win-x64',
          '--node-archive',
          createFakeWindowsNodeArchive(tmpDir),
          '--out-dir',
          outDir,
          '--version',
          '0.0.0-test',
        ],
        { stdio: 'pipe' },
      );

      const extractDir = path.join(tmpDir, 'extract');
      mkdirSync(extractDir, { recursive: true });
      extractZipForTest(path.join(outDir, 'qwen-code-win-x64.zip'), extractDir);

      expect(
        existsSync(path.join(extractDir, 'qwen-code', 'lib', 'cli-entry.js')),
      ).toBe(true);
      expect(
        existsSync(path.join(extractDir, 'qwen-code', 'lib', 'postinstall.js')),
      ).toBe(false);
      expect(
        existsSync(path.join(extractDir, 'qwen-code', 'lib', 'patches')),
      ).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itWithZip('skips a retired export renderer pair left in dist', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      writeFileSync(
        path.join(packageFixture, 'dist/export-transcript-document.js'),
        'stale\n',
      );
      writeFileSync(
        path.join(packageFixture, 'dist/export-transcript-document.css'),
        'stale\n',
      );
      const outDir = path.join(tmpDir, 'out');
      execFileSync(
        'node',
        [
          fixturePackager,
          '--target',
          'win-x64',
          '--node-archive',
          createFakeWindowsNodeArchive(tmpDir),
          '--out-dir',
          outDir,
          '--version',
          '0.0.0-test',
        ],
        { stdio: 'pipe' },
      );

      const extractDir = path.join(tmpDir, 'extract');
      mkdirSync(extractDir, { recursive: true });
      extractZipForTest(path.join(outDir, 'qwen-code-win-x64.zip'), extractDir);

      expect(
        existsSync(
          path.join(
            extractDir,
            'qwen-code',
            'lib',
            'export-transcript-document.js',
          ),
        ),
      ).toBe(false);
      expect(
        existsSync(
          path.join(
            extractDir,
            'qwen-code',
            'lib',
            'export-transcript-document.css',
          ),
        ),
      ).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  it('requires the native audio prebuild when release packaging opts in', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));
    const target = process.platform === 'win32' ? 'win-x64' : 'linux-x64';
    const prebuildDirName =
      process.platform === 'win32' ? 'win32-x64' : 'linux-x64';
    const fakeRuntimeArchive =
      process.platform === 'win32'
        ? createFakeWindowsNodeArchive(tmpDir)
        : createFakeNodeArchive(tmpDir);

    try {
      expect(() =>
        execFileSync(
          'node',
          [
            fixturePackager,
            '--target',
            target,
            '--node-archive',
            fakeRuntimeArchive,
            '--out-dir',
            path.join(tmpDir, 'out'),
            '--version',
            '0.0.0-test',
          ],
          {
            env: {
              ...process.env,
              QWEN_STANDALONE_REQUIRE_AUDIO_CAPTURE_PREBUILD: '1',
            },
            stdio: 'pipe',
          },
        ),
      ).toThrow(new RegExp(`audio-capture prebuild.*${prebuildDirName}`));
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  it('requires a native audio prebuild file when release packaging opts in', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));
    const target = process.platform === 'win32' ? 'win-x64' : 'linux-x64';
    const prebuildDirName =
      process.platform === 'win32' ? 'win32-x64' : 'linux-x64';
    const fakeRuntimeArchive =
      process.platform === 'win32'
        ? createFakeWindowsNodeArchive(tmpDir)
        : createFakeNodeArchive(tmpDir);
    const prebuildDir = path.join(
      packageFixture,
      'packages',
      'audio-capture',
      'prebuilds',
      prebuildDirName,
    );

    try {
      mkdirSync(prebuildDir, { recursive: true });

      expect(() =>
        execFileSync(
          'node',
          [
            fixturePackager,
            '--target',
            target,
            '--node-archive',
            fakeRuntimeArchive,
            '--out-dir',
            path.join(tmpDir, 'out'),
            '--version',
            '0.0.0-test',
          ],
          {
            env: {
              ...process.env,
              QWEN_STANDALONE_REQUIRE_AUDIO_CAPTURE_PREBUILD: '1',
            },
            stdio: 'pipe',
          },
        ),
      ).toThrow(new RegExp(`audio-capture prebuild.*${prebuildDirName}`));
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itOnUnix(
    'packages a Unix standalone archive through the CLI entry wrapper',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

      try {
        const profile = 'sandbox-macos-permissive-open.sb';
        writeFileSync(path.join(packageFixture, 'dist', profile), 'profile');
        const archive = packageFakeStandalone(tmpDir);
        const extractDir = path.join(tmpDir, 'extract');
        mkdirSync(extractDir, { recursive: true });
        execFileSync('tar', ['-xzf', archive, '-C', extractDir], {
          stdio: 'ignore',
        });

        expect(
          readScript(path.join(extractDir, 'qwen-code', 'lib', profile)),
        ).toBe('profile');
        expect(
          existsSync(path.join(extractDir, 'qwen-code', 'lib', 'cli-entry.js')),
        ).toBe(true);
        expect(
          readScript(
            path.join(extractDir, 'qwen-code', 'lib', 'mod-worker.js'),
          ),
        ).toBe('export {};\n');
        for (const file of runnerAssets) {
          expect(
            readScript(path.join(extractDir, 'qwen-code', 'lib', file)),
          ).toBe(`// ${file}\n`);
        }
        const shim = readScript(
          path.join(extractDir, 'qwen-code', 'bin', 'qwen'),
        );
        expect(shim).toContain(
          'QWEN_CODE_LAUNCHER_PATH="$ROOT/bin/qwen" exec "$ROOT/node/bin/node" "$ROOT/lib/cli-entry.js" "$@"',
        );
      } finally {
        restoreMinimalDist(createdDist);
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  itOnUnix('does not package audio-capture test artifacts', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));
    const prebuildDir = path.join(
      packageFixture,
      'packages',
      'audio-capture',
      'prebuilds',
      'linux-x64',
    );
    const prebuildFile = path.join(
      prebuildDir,
      '@qwen-code+audio-capture.node',
    );

    try {
      mkdirSync(prebuildDir, { recursive: true });
      writeFileSync(prebuildFile, 'fake native addon\n');

      const archive = packageFakeStandalone(tmpDir);
      const extractDir = path.join(tmpDir, 'extract');
      mkdirSync(extractDir, { recursive: true });
      execFileSync('tar', ['-xzf', archive, '-C', extractDir], {
        stdio: 'ignore',
      });

      const addonDist = path.join(
        extractDir,
        'qwen-code',
        'lib',
        'node_modules',
        '@qwen-code',
        'audio-capture',
        'dist',
      );
      expect(existsSync(path.join(addonDist, 'index.js'))).toBe(true);
      expect(existsSync(path.join(addonDist, 'platform.test.js'))).toBe(false);
      expect(existsSync(path.join(addonDist, 'platform.test.d.ts'))).toBe(
        false,
      );
      expect(existsSync(path.join(addonDist, 'platform.test.js.map'))).toBe(
        false,
      );
    } finally {
      restoreMinimalDist(createdDist);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnUnix(
    'packages only the matching target vendored binaries into lib/vendor',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const extractDir = path.join(tmpDir, 'extract');
        mkdirSync(extractDir, { recursive: true });
        execFileSync('tar', ['-xzf', archive, '-C', extractDir], {
          stdio: 'ignore',
        });

        const libVendor = path.join(extractDir, 'qwen-code', 'lib', 'vendor');
        expect(
          existsSync(path.join(libVendor, 'ripgrep', 'x64-linux', 'rg')),
        ).toBe(true);
        expect(
          existsSync(
            path.join(
              libVendor,
              'session-scan',
              'x64-linux',
              'qwen-session-scan',
            ),
          ),
        ).toBe(true);
        expect(
          existsSync(
            path.join(
              libVendor,
              'landlock-run',
              'x64-linux',
              'qwen-landlock-run',
            ),
          ),
        ).toBe(true);
        expect(
          existsSync(path.join(libVendor, 'ripgrep', 'arm64-darwin', 'rg')),
        ).toBe(false);
        expect(
          existsSync(path.join(libVendor, 'ripgrep', 'x64-win32', 'rg.exe')),
        ).toBe(false);
        expect(
          existsSync(
            path.join(
              libVendor,
              'session-scan',
              'arm64-darwin',
              'qwen-session-scan',
            ),
          ),
        ).toBe(false);
      } finally {
        restoreMinimalDist(createdDist);
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  itOnUnix('packages only the matching clipboard native addon', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      const nativeModulesDir = createFakeClipboardModules(tmpDir, [
        '@teddyzhu/clipboard-linux-x64-gnu',
        '@teddyzhu/clipboard-darwin-arm64',
      ]);
      const archive = packageFakeStandalone(tmpDir, {}, { nativeModulesDir });
      const extractDir = path.join(tmpDir, 'extract');
      mkdirSync(extractDir, { recursive: true });
      execFileSync('tar', ['-xzf', archive, '-C', extractDir], {
        stdio: 'ignore',
      });

      const clipboardScope = path.join(
        extractDir,
        'qwen-code',
        'lib',
        'node_modules',
        '@teddyzhu',
      );
      expect(
        existsSync(path.join(clipboardScope, 'clipboard', 'index.js')),
      ).toBe(true);
      expect(
        existsSync(
          path.join(
            clipboardScope,
            'clipboard-linux-x64-gnu',
            'clipboard.linux-x64-gnu.node',
          ),
        ),
      ).toBe(true);
      expect(
        existsSync(path.join(clipboardScope, 'clipboard-darwin-arm64')),
      ).toBe(false);
    } finally {
      restoreMinimalDist(createdDist);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnUnix('does not package node-pty debug symbols', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      const nativeModulesDir = createFakeNodePtyModules(tmpDir);
      const archive = packageFakeStandalone(tmpDir, {}, { nativeModulesDir });
      const extractDir = path.join(tmpDir, 'extract');
      mkdirSync(extractDir, { recursive: true });
      execFileSync('tar', ['-xzf', archive, '-C', extractDir], {
        stdio: 'ignore',
      });

      // win-x64 is the target that ships PDBs, but the prebuild directory is
      // the only thing that varies per target and the filter keys off the file
      // name, so staging them under linux-x64's layout pins the same line
      // without a Windows host.
      const prebuildDir = path.join(
        extractDir,
        'qwen-code',
        'lib',
        'node_modules',
        '@lydell',
        'node-pty-linux-x64',
        'prebuilds',
        'linux-x64',
      );
      expect(existsSync(path.join(prebuildDir, 'pty.node'))).toBe(true);
      expect(existsSync(path.join(prebuildDir, 'pty.pdb'))).toBe(false);
      expect(existsSync(path.join(prebuildDir, 'conpty.pdb'))).toBe(false);
    } finally {
      restoreMinimalDist(createdDist);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnUnix.each(['node', 'bun'])(
    'fails the release build when a node-pty prebuild is missing under %s',
    (runtime) => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

      try {
        const nativeModulesDir = createFakeNodePtyModulesWithoutAddon(tmpDir);

        // `Required ` is what separates the fatal gate from the degrade arm:
        // copyNodePtyAddon emits the same message on both, so a prefix-less
        // match is also satisfied by the warning a build prints before dying
        // for an unrelated reason.
        expect(() =>
          packageFakeStandalone(
            tmpDir,
            {},
            {
              nativeModulesDir,
              runtime,
              env: { QWEN_STANDALONE_REQUIRE_NODE_PTY_PREBUILD: '1' },
            },
          ),
        ).toThrow(/Required node-pty packages for linux-x64/);
      } finally {
        restoreMinimalDist(createdDist);
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  itOnUnix('still builds a PTY-less archive when the gate is off', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      const nativeModulesDir = createFakeNodePtyModulesWithoutAddon(tmpDir);

      // The converse arm: a polarity flip on the gate would throw here instead
      // of building, and degrade still has to ship an archive — just without
      // the addon it could not find.
      const archive = packageFakeStandalone(tmpDir, {}, { nativeModulesDir });
      const extractDir = path.join(tmpDir, 'extract');
      mkdirSync(extractDir, { recursive: true });
      execFileSync('tar', ['-xzf', archive, '-C', extractDir], {
        stdio: 'ignore',
      });

      expect(
        existsSync(
          path.join(
            extractDir,
            'qwen-code',
            'lib',
            'node_modules',
            '@lydell',
            'node-pty-linux-x64',
          ),
        ),
      ).toBe(false);
    } finally {
      restoreMinimalDist(createdDist);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // The two gate arms above stage linux-x64, the one target whose prebuild dir
  // name equals its target name, so neither can tell `prebuildDirName` apart
  // from `target` in copyNodePtyAddon. win-x64 is the dialect where the two
  // diverge ('win-x64' -> 'win32-x64'), and packaging it with the gate on
  // reddens a swap of either name. Nothing here is POSIX-specific — the
  // packager is host-independent — so this arm is live on every lane instead
  // of only on test_windows.
  itWithZip(
    'bundles the win-x64 node-pty prebuild under its win32-x64 dir name',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

      try {
        const nativeModulesDir = createFakeNodePtyModules(tmpDir, {
          prebuildDirName: 'win32-x64',
          clipboard: '@teddyzhu/clipboard-win32-x64-msvc',
        });
        const archive = packageFakeStandalone(
          tmpDir,
          {},
          {
            nativeModulesDir,
            target: 'win-x64',
            nodeArchive: createFakeWindowsNodeArchive(tmpDir),
            env: { QWEN_STANDALONE_REQUIRE_NODE_PTY_PREBUILD: '1' },
          },
        );
        const extractDir = path.join(tmpDir, 'extract');
        mkdirSync(extractDir, { recursive: true });
        extractZipForTest(archive, extractDir);

        const scopedDir = path.join(
          extractDir,
          'qwen-code',
          'lib',
          'node_modules',
          '@lydell',
        );
        expect(
          existsSync(
            path.join(
              scopedDir,
              'node-pty-win32-x64',
              'prebuilds',
              'win32-x64',
              'pty.node',
            ),
          ),
        ).toBe(true);
        // The staged package name comes from the prebuild dir, never from the
        // target name, so the target-spelled directory must not exist.
        const targetSpelled = path.join(scopedDir, 'node-pty-win-x64');
        expect(existsSync(targetSpelled)).toBe(false);
      } finally {
        restoreMinimalDist(createdDist);
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  itWithZip('omits node-pty only from the win-x64 bun archive', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));
    try {
      const profile = 'sandbox-macos-permissive-open.sb';
      writeFileSync(path.join(packageFixture, 'dist', profile), 'profile');
      const nativeModulesDir = createFakeNodePtyModules(tmpDir, {
        prebuildDirName: 'win32-x64',
        clipboard: '@teddyzhu/clipboard-win32-x64-msvc',
      });
      const archive = packageFakeStandalone(
        tmpDir,
        {},
        {
          nativeModulesDir,
          runtime: 'bun',
          target: 'win-x64',
          nodeArchive: createFakeBunArchive(tmpDir, { target: 'win-x64' }),
          env: { QWEN_STANDALONE_REQUIRE_NODE_PTY_PREBUILD: '1' },
        },
      );
      const extractDir = path.join(tmpDir, 'extract');
      mkdirSync(extractDir, { recursive: true });
      extractZipForTest(archive, extractDir);
      const scope = path.join(
        extractDir,
        'qwen-code',
        'lib',
        'node_modules',
        '@lydell',
      );
      expect(
        readScript(path.join(extractDir, 'qwen-code', 'lib', profile)),
      ).toBe('profile');
      expect(existsSync(path.join(scope, 'node-pty'))).toBe(false);
      expect(existsSync(path.join(scope, 'node-pty-win32-x64'))).toBe(false);
      expect(
        existsSync(path.join(extractDir, 'qwen-code', 'bun', 'bun.exe')),
      ).toBe(true);
    } finally {
      restoreMinimalDist(createdDist);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnUnix(
    'packages the bun flavor as an opentui-preview archive with a renderer-default shim',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

      try {
        const nativeModulesDir = createFakeNodePtyModules(tmpDir);
        const bunOutDir = path.join(tmpDir, 'out-bun');
        mkdirSync(bunOutDir, { recursive: true });
        execFileSync(
          'node',
          [
            fixturePackager,
            '--target',
            'linux-x64',
            '--node-archive',
            createFakeBunArchive(tmpDir),
            '--out-dir',
            bunOutDir,
            '--version',
            '0.0.0-smoke',
            '--runtime',
            'bun',
            '--native-modules-dir',
            nativeModulesDir,
          ],
          {
            stdio: 'pipe',
            env: {
              ...process.env,
              QWEN_STANDALONE_REQUIRE_NODE_PTY_PREBUILD: '',
            },
          },
        );

        const archive = path.join(
          bunOutDir,
          'qwen-code-linux-x64-opentui-preview.tar.gz',
        );
        const extractDir = path.join(tmpDir, 'extract');
        mkdirSync(extractDir, { recursive: true });
        execFileSync('tar', ['-xzf', archive, '-C', extractDir], {
          stdio: 'ignore',
        });

        const packageRoot = path.join(extractDir, 'qwen-code');
        const ptyScope = path.join(
          packageRoot,
          'lib',
          'node_modules',
          '@lydell',
        );
        expect(
          existsSync(path.join(ptyScope, 'node-pty', 'lib', 'index.js')),
        ).toBe(true);
        expect(
          readScript(
            path.join(
              ptyScope,
              'node-pty-linux-x64',
              'prebuilds',
              'linux-x64',
              'pty.node',
            ),
          ),
        ).toBe('native\n');
        const shim = readScript(path.join(packageRoot, 'bin', 'qwen'));
        expect(shim).toContain(
          'export QWEN_TUI_RENDERER="${QWEN_TUI_RENDERER:-opentui}"',
        );
        expect(shim).toContain('exec "$ROOT/bun/bin/bun"');
        expect(readScript(path.join(packageRoot, 'manifest.json'))).toContain(
          '"runtime": "bun"',
        );
        // Installer-compat mirror stays a regular file at the Node layout path.
        const compatNode = path.join(packageRoot, 'node', 'bin', 'node');
        expect(existsSync(compatNode)).toBe(true);
        expect(lstatSync(compatNode).isSymbolicLink()).toBe(false);
        expect(readScript(path.join(bunOutDir, 'SHA256SUMS'))).toContain(
          'qwen-code-linux-x64-opentui-preview.tar.gz',
        );

        // The classic flavor keeps a renderer-neutral shim.
        const nodeArchive = packageFakeStandalone(tmpDir);
        expect(nodeArchive).toContain('qwen-code-linux-x64.tar.gz');
        const nodeExtractDir = path.join(tmpDir, 'extract-node');
        mkdirSync(nodeExtractDir, { recursive: true });
        execFileSync('tar', ['-xzf', nodeArchive, '-C', nodeExtractDir], {
          stdio: 'ignore',
        });
        expect(
          readScript(path.join(nodeExtractDir, 'qwen-code', 'bin', 'qwen')),
        ).not.toContain('QWEN_TUI_RENDERER');
      } finally {
        restoreMinimalDist(createdDist);
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  it('ships a thin opentui-preview installer pair', () => {
    const previewInstallShell = readScript(
      'scripts/installation/install-opentui-preview.sh',
    );
    expect(previewInstallShell).toContain('-opentui-preview.tar.gz');
    expect(previewInstallShell).toContain(
      'https://github.com/${REPO}/releases/download/${tag}',
    );
    expect(previewInstallShell).toContain('SHA256SUMS');
    expect(previewInstallShell).toContain('sha256sum');
    expect(previewInstallShell).toContain('shasum -a 256');
    expect(previewInstallShell).toContain('tar -xzf');
    expect(previewInstallShell).toContain(
      'linux-x64 | linux-arm64 | darwin-arm64 | darwin-x64',
    );
    // Scratch-directory install only: never touches PATH or the hosted
    // installer chain.
    expect(previewInstallShell).not.toContain('PATH=');
    expect(previewInstallShell).not.toContain('install-qwen-standalone');

    const previewInstallPs1 = readScript(
      'scripts/installation/install-opentui-preview.ps1',
    );
    expect(previewInstallPs1).toContain('-opentui-preview.zip');
    expect(previewInstallPs1).toContain('releases/download');
    expect(previewInstallPs1).toContain('Get-FileHash -Algorithm SHA256');
    expect(previewInstallPs1).toContain('Expand-Archive');
    expect(previewInstallPs1).not.toContain('$env:PATH');
  });

  itOnUnix('installs a local preview archive with the thin installer', () => {
    const installer = 'scripts/installation/install-opentui-preview.sh';
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-preview-install-'));

    try {
      const archiveRoot = path.join(tmpDir, 'pkg');
      const packageRoot = path.join(archiveRoot, 'qwen-code');
      for (const directory of ['bin', 'bun/bin', 'node/bin', 'lib']) {
        mkdirSync(path.join(packageRoot, directory), { recursive: true });
      }
      writeFileSync(
        path.join(packageRoot, 'manifest.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          version: '0.0.1',
          runtime: 'bun',
          target: `${process.platform}-${process.arch}`,
        }),
      );
      writeFileSync(
        path.join(packageRoot, 'lib/package.json'),
        '{"type":"module"}',
      );
      for (const file of ['lib/cli.js', 'lib/cli-entry.js']) {
        writeFileSync(path.join(packageRoot, file), 'export {};\n');
      }
      for (const file of ['bin/qwen', 'bun/bin/bun', 'node/bin/node']) {
        writeFileSync(path.join(packageRoot, file), '#!/usr/bin/env sh\n');
        chmodSync(path.join(packageRoot, file), 0o755);
      }
      const archive = path.join(
        tmpDir,
        'qwen-code-linux-x64-opentui-preview.tar.gz',
      );
      execFileSync('tar', ['-czf', archive, '-C', archiveRoot, 'qwen-code'], {
        env: { ...process.env, LC_ALL: 'C' },
        stdio: 'ignore',
      });

      const installDir = path.join(tmpDir, 'install');
      const output = execFileSync(
        'sh',
        [installer, '--archive', archive, '--dir', installDir],
        { encoding: 'utf8' },
      );
      expect(output).toContain(`run: ${installDir}/qwen-code/bin/qwen`);
      expect(
        existsSync(path.join(installDir, 'qwen-code', 'bin', 'qwen')),
      ).toBe(true);

      // Reinstalling over an existing directory replaces it cleanly.
      execFileSync(
        'sh',
        [installer, '--archive', archive, '--dir', installDir],
        {
          stdio: 'ignore',
        },
      );
      expect(
        existsSync(path.join(installDir, 'qwen-code', 'bin', 'qwen')),
      ).toBe(true);

      // Malformed tags/targets are rejected before any network access.
      const badTag = spawnSync('sh', [installer, '--tag', '../evil'], {
        encoding: 'utf8',
      });
      expect(badTag.status).not.toBe(0);
      expect(badTag.stderr).toContain('--tag must look like');
      const badTarget = spawnSync(
        'sh',
        [installer, '--tag', 'v0.0.1', '--target', 'win-x64'],
        { encoding: 'utf8' },
      );
      expect(badTarget.status).not.toBe(0);
      expect(badTarget.stderr).toContain('unsupported --target');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnUnix('rejects incomplete explicit clipboard staging', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      const nativeModulesDir = createFakeClipboardModules(tmpDir, []);
      expect(() =>
        packageFakeStandalone(tmpDir, {}, { nativeModulesDir }),
      ).toThrow(/Required clipboard packages for linux-x64/);
    } finally {
      restoreMinimalDist(createdDist);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnUnix('dereferences safe Node.js runtime symlinks', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      const archive = packageFakeStandalone(tmpDir, {
        withSafeNodeSymlink: true,
      });
      const installRoot = path.join(tmpDir, 'install');
      runUnixInstaller(archive, installRoot, path.join(tmpDir, 'home'));

      const npmShim = path.join(
        installRoot,
        'lib',
        'qwen-code',
        'node',
        'bin',
        'npm',
      );
      expect(existsSync(npmShim)).toBe(true);
      expect(lstatSync(npmShim).isSymbolicLink()).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itOnUnix('rejects Node.js runtime symlinks that escape the archive', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      expect(() =>
        execFileSync(
          'node',
          [
            fixturePackager,
            '--target',
            'linux-x64',
            '--node-archive',
            createFakeNodeArchive(tmpDir, {
              withEscapingNodeSymlink: true,
            }),
            '--out-dir',
            path.join(tmpDir, 'out'),
            '--version',
            '0.0.0-test',
          ],
          { stdio: 'pipe' },
        ),
      ).toThrow(/symlink escapes the archive/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itOnUnix('rejects Node.js runtime symlink cycles', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      expect(() =>
        execFileSync(
          'node',
          [
            fixturePackager,
            '--target',
            'linux-x64',
            '--node-archive',
            createFakeNodeArchive(tmpDir, {
              withNodeSymlinkCycle: true,
            }),
            '--out-dir',
            path.join(tmpDir, 'out'),
            '--version',
            '0.0.0-test',
          ],
          { stdio: 'pipe' },
        ),
      ).toThrow(/symlink cycle/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  it('starts with a clean packaging fixture after interrupted cleanup', () => {
    const root = ensureMinimalDist();
    try {
      const stale = path.join(root, 'dist/debug-cache.tmp');
      writeFileSync(stale, 'stale');
      ensureMinimalDist();
      expect(existsSync(stale)).toBe(false);
    } finally {
      restoreMinimalDist(root);
    }
  });

  itWithZip('rejects unexpected dist assets', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-test-'));

    try {
      writeFileSync(
        path.join(packageFixture, 'dist/debug-cache.tmp'),
        'debug\n',
      );

      expect(() =>
        execFileSync(
          'node',
          [
            fixturePackager,
            '--target',
            'win-x64',
            '--node-archive',
            createFakeWindowsNodeArchive(tmpDir),
            '--out-dir',
            path.join(tmpDir, 'out'),
            '--version',
            '0.0.0-test',
          ],
          { stdio: 'pipe' },
        ),
      ).toThrow(/Unexpected dist asset/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  it('syncs standalone and hosted installation assets during release', () => {
    const releaseWorkflow = readScript('.github/workflows/release.yml');
    const releaseStepScript = readScript('.github/scripts/run-release-step.sh');
    const ossWorkflow = readScript('.github/workflows/sync-release-to-oss.yml');

    // The step script builds standalone archives, verifies them, and creates
    // the GitHub Release; release.yml keeps only the env wiring.
    expect(releaseStepScript).toContain(
      'npm run package:standalone:release --',
    );
    expect(releaseWorkflow).toContain(
      'QWEN_STANDALONE_REQUIRE_AUDIO_CAPTURE_PREBUILD',
    );
    // Pin the gate structurally on the step that actually runs the packager:
    // build-standalone-release.js spawns it with no env override, so the value
    // reaches create-standalone-package.js only from this step's env. A
    // whole-file substring stays green when the line is commented out or moved
    // into a neighbouring step's env, and the gate then silently reverts to
    // warn-and-degrade. The value stays the conditional expression because the
    // publish job also runs on forks, where the gate is deliberately off.
    const archiveStep = parse(releaseWorkflow).jobs.publish.steps.find(
      (step) => step.name === 'Build Standalone Archives',
    );
    expect(archiveStep?.env?.QWEN_STANDALONE_REQUIRE_NODE_PTY_PREBUILD).toBe(
      "${{ github.repository == 'QwenLM/qwen-code' && '1' || '' }}",
    );
    expect(releaseStepScript).toContain(
      'npm run verify:installation-release -- --dir dist/standalone',
    );
    // Pin the operator, not just the variable name: these two sites are the
    // build-time decision, and an assertion that accepts either comparison
    // lets the flavor's default polarity flip without the suite noticing.
    expect(releaseWorkflow).toContain(
      "vars.OPENTUI_PREVIEW_RELEASE_ENABLED == 'true'",
    );
    expect(releaseStepScript).toContain(
      '[[ "${OPENTUI_PREVIEW_RELEASE_ENABLED}" == "true" ]]',
    );
    expect(releaseStepScript).toContain('--include-opentui-preview');
    expect(releaseWorkflow).not.toContain('package:installation-assets');
    expect(releaseWorkflow).not.toContain('verify_node_checksum()');
    expect(releaseWorkflow).not.toContain('download_node()');
    expect(releaseStepScript).toContain('dist/standalone/qwen-code-*');
    expect(releaseStepScript).toContain('dist/standalone/SHA256SUMS');
    // OSS upload logic must not remain in release.yml
    expect(releaseWorkflow).not.toContain('secrets.ALIYUN_OSS_ACCESS_KEY_ID');
    expect(releaseWorkflow).not.toContain(
      'node scripts/upload-aliyun-oss-assets.js',
    );
    expect(releaseWorkflow).not.toContain('package:hosted-installation');

    // sync-release-to-oss.yml handles OSS sync triggered by release publish;
    // its job guard is pinned exactly in release-sdk-workflow.test.js.
    expect(ossWorkflow).toContain(
      'node scripts/build-hosted-installation-assets.js --out-dir dist/installation',
    );
    // The prepare job verifies the downloaded directory; the sync job re-derives
    // the upload set from the authoritative SHA256SUMS on the GitHub Release, so
    // no prepare-produced manifest crosses the artifact boundary.
    expect(ossWorkflow).toContain(
      'node scripts/verify-installation-release.js --dir dist/standalone ${PREVIEW_ARGS}',
    );
    expect(ossWorkflow).not.toContain('--list-release-asset-paths');
    expect(ossWorkflow).not.toContain('dist/release-assets.txt');
    expect(ossWorkflow).toContain('if [ -f pnpm-lock.yaml ]');
    expect(ossWorkflow).toContain('corepack pnpm install --frozen-lockfile');
    expect(ossWorkflow).toContain('npm ci --no-audit --progress=false');
    // The sync workflow can be re-dispatched for any tag, and its steps come
    // from the default branch while the checkout and the assets come from that
    // tag, so it derives the flavor from the archives the release actually
    // shipped. A repository variable describes the default branch instead, and
    // asking a pre-flavor tag for preview archives fails the sync.
    expect(ossWorkflow).not.toContain('vars.OPENTUI_PREVIEW_RELEASE_ENABLED');
    expect(ossWorkflow).toContain('dist/standalone/*-opentui-preview.*');
    // The preview flavour is consumed inside prepare via the step output, not
    // advertised as a job output that nothing reads.
    expect(ossWorkflow).toContain(
      "PREVIEW_ARGS: '${{ steps.flavor.outputs.preview_args }}'",
    );
    expect(ossWorkflow).not.toContain(
      "preview_args: '${{ steps.flavor.outputs.preview_args }}'",
    );
    expect(ossWorkflow).toContain('--include-opentui-preview');
    expect(ossWorkflow).toContain("id-token: 'write'");
    const syncJobSection = ossWorkflow.slice(ossWorkflow.indexOf('\n  sync:'));
    expect(syncJobSection).toContain("name: 'production-release'");
    expect(syncJobSection).toContain("id-token: 'write'");
    expect(syncJobSection).not.toContain('pnpm install');
    expect(syncJobSection).not.toContain('npm ci');
    expect(syncJobSection).toContain(
      "name: 'Package Hosted Installation Assets'",
    );
    // The STS session token must reach ossutil config, and the OIDC step must
    // run before the config step consumes its outputs.
    expect(syncJobSection).toContain('-t "${ALIBABA_CLOUD_SECURITY_TOKEN}"');
    expect(
      syncJobSection.indexOf("name: 'Authenticate to Aliyun via OIDC'"),
    ).toBeLessThan(
      syncJobSection.indexOf("name: 'Configure Aliyun OSS Credentials'"),
    );
    const prepareJobSection = ossWorkflow.slice(
      0,
      ossWorkflow.indexOf('\n  sync:'),
    );
    expect(prepareJobSection).not.toContain("id-token: 'write'");
    expect(prepareJobSection).not.toContain("name: 'production-release'");
    expect(prepareJobSection).not.toContain(
      "name: 'Package Hosted Installation Assets'",
    );
    expect(ossWorkflow).toContain(
      'aliyun/configure-aliyun-credentials-action@1e5248c8d5d93a8781ac344a68e19a43341e79e6',
    );
    expect(ossWorkflow).toContain('vars.ALIYUN_OIDC_PROVIDER_ARN');
    expect(ossWorkflow).toContain('vars.ALIYUN_OSS_ROLE_ARN');
    expect(ossWorkflow).not.toContain('secrets.ALIYUN_OSS_ACCESS_KEY_ID');
    expect(ossWorkflow).not.toContain('secrets.ALIYUN_OSS_ACCESS_KEY_SECRET');
    expect(ossWorkflow).toContain('vars.ALIYUN_OSS_BUCKET');
    expect(ossWorkflow).toContain('vars.ALIYUN_OSS_ENDPOINT');
    expect(ossWorkflow).toContain('vars.OSSUTIL_URL');
    expect(ossWorkflow).toContain('vars.OSSUTIL_SHA256');
    expect(ossWorkflow).not.toContain('sudo install');
    expect(ossWorkflow).toContain('${RUNNER_TEMP}/ossutil-bin/ossutil');
    expect(ossWorkflow).toContain('${GITHUB_PATH}');
    expect(existsSync('scripts/upload-aliyun-oss-assets.js')).toBe(true);
    expect(ossWorkflow).toContain('node scripts/upload-aliyun-oss-assets.js');
    expect(ossWorkflow.match(/upload_asset\(\)/g) || []).toHaveLength(0);
    expect(ossWorkflow).toContain('releases/qwen-code/${RELEASE_TAG}');
    expect(ossWorkflow).toContain('releases/qwen-code/latest');
    expect(ossWorkflow).not.toContain(
      'upload_release_assets "releases/qwen-code/latest"',
    );

    const syncStepIndex = ossWorkflow.indexOf(
      "- name: 'Sync Release Assets to Aliyun OSS'",
    );
    const packageHostedStepIndex = ossWorkflow.indexOf(
      "- name: 'Package Hosted Installation Assets'",
    );
    const verifyStepIndex = ossWorkflow.indexOf(
      "- name: 'Verify Aliyun OSS Release Assets'",
    );
    const publishLatestStepIndex = ossWorkflow.indexOf(
      "- name: 'Publish Aliyun OSS Latest VERSION'",
    );
    const syncHostedStepIndex = ossWorkflow.indexOf(
      "- name: 'Sync Hosted Installation Assets to Aliyun OSS'",
    );
    const verifyHostedStepIndex = ossWorkflow.indexOf(
      "- name: 'Verify Aliyun OSS Hosted Installation Assets'",
    );
    expect(syncStepIndex).toBeGreaterThanOrEqual(0);
    expect(packageHostedStepIndex).toBeGreaterThanOrEqual(0);
    expect(verifyStepIndex).toBeGreaterThan(syncStepIndex);
    expect(syncHostedStepIndex).toBeGreaterThan(verifyStepIndex);
    expect(verifyHostedStepIndex).toBeGreaterThan(syncHostedStepIndex);
    // Latest VERSION pointer must flip only after every release asset and
    // hosted installer object is uploaded and verified.
    expect(publishLatestStepIndex).toBeGreaterThan(verifyHostedStepIndex);
    expect(ossWorkflow.slice(syncStepIndex, verifyStepIndex)).not.toContain(
      'releases/qwen-code/latest/VERSION',
    );
    expect(ossWorkflow.slice(publishLatestStepIndex)).toContain(
      'releases/qwen-code/latest/VERSION',
    );
    const syncStep = ossWorkflow.slice(syncStepIndex, verifyStepIndex);
    expect(syncStep).not.toContain('dist/installation/');
    expect(syncStep).not.toContain('installation/install-qwen-standalone.sh');
    // The prepared assets cross the untrusted prepare→sync artifact boundary, so
    // the privileged job re-derives the upload set from the authoritative
    // SHA256SUMS on the GitHub Release and requires the prepared copy to match
    // it byte-for-byte, instead of trusting a prepare-produced manifest.
    expect(syncStep).toContain(
      'gh release download "${RELEASE_TAG}" --dir "${authoritative_dir}" --pattern \'SHA256SUMS\'',
    );
    expect(syncStep).toContain(
      'cmp -s "dist/standalone/SHA256SUMS" "${authoritative_dir}/SHA256SUMS"',
    );
    expect(syncStep).toContain('standalone_root="$(realpath dist/standalone)"');
    expect(syncStep).toContain(
      'release_assets+=( "${standalone_root}/SHA256SUMS" )',
    );
    expect(syncStep).not.toContain('mapfile -t release_assets');
    const syncHostedStep = ossWorkflow.slice(
      syncHostedStepIndex,
      verifyHostedStepIndex,
    );
    expect(syncHostedStep).toContain(
      'dist/installation/install-qwen-standalone.sh',
    );
    expect(syncHostedStep).toContain(
      'dist/installation/install-qwen-standalone.bat',
    );
    expect(syncHostedStep).toContain(
      'dist/installation/install-qwen-standalone.ps1',
    );
    expect(syncHostedStep).toContain(
      'dist/installation/uninstall-qwen-standalone.sh',
    );
    expect(syncHostedStep).toContain(
      'dist/installation/uninstall-qwen-standalone.ps1',
    );
    expect(syncHostedStep).toContain('--prefix "installation/${RELEASE_TAG}"');
    expect(syncHostedStep).toContain('--prefix "installation"');
    const uploadScript = readScript('scripts/upload-aliyun-oss-assets.js');
    expect(uploadScript).toContain("'--acl'");
    expect(uploadScript).toContain("'public-read'");
    expect(ossWorkflow).toContain(
      'curl -fsSL --connect-timeout 15 --max-time 300 "${OSSUTIL_URL}"',
    );
    expect(ossWorkflow).toContain(
      'base_url="${ALIYUN_OSS_PUBLIC_BASE_URL}/releases/qwen-code/${RELEASE_TAG}"',
    );
    // The published HTTPS base must be exercised without a redirect or a
    // plain-http fallback, matching the installers that hardcode that URL.
    expect(ossWorkflow).toContain(
      'curl -fsSL --proto \'=https\' --max-redirs 0 --connect-timeout 15 --max-time 300 "${base_url}/SHA256SUMS"',
    );
    expect(ossWorkflow).toContain(
      'cmp -s "dist/standalone/SHA256SUMS" "${release_tmp_dir}/SHA256SUMS"',
    );
    expect(ossWorkflow).toContain(
      '(cd "${release_tmp_dir}" && sha256sum -c SHA256SUMS)',
    );
    expect(ossWorkflow).toContain(
      'latest_version="$(curl -fsSL --connect-timeout 15 --max-time 300 "${ALIYUN_OSS_PUBLIC_BASE_URL}/releases/qwen-code/latest/VERSION" | tr -d',
    );
    expect(ossWorkflow).not.toContain(
      'npm run verify:installation-release -- --base-url "${ALIYUN_OSS_PUBLIC_BASE_URL}/releases/qwen-code/latest"',
    );
    const verifyStep = ossWorkflow.slice(verifyStepIndex, syncHostedStepIndex);
    expect(verifyStep).not.toContain('hosted_tmp_dir');
    const verifyHostedStep = ossWorkflow.slice(verifyHostedStepIndex);
    expect(ossWorkflow).toContain('hosted_tmp_dir="$(mktemp -d)"');
    expect(verifyHostedStep).toContain(
      'url="${ALIYUN_OSS_PUBLIC_BASE_URL}/installation/${RELEASE_TAG}/${asset}"',
    );
    expect(verifyHostedStep).toContain(
      'global_url="${ALIYUN_OSS_PUBLIC_BASE_URL}/installation/${asset}"',
    );
    expect(verifyHostedStep).toContain(
      'curl -fsSL --connect-timeout 15 --max-time 300 "${url}"',
    );
    expect(verifyHostedStep).toContain(
      'curl -fsSL --connect-timeout 15 --max-time 300 "${global_url}"',
    );
    expect(ossWorkflow).toContain(
      'cmp -s "dist/installation/SHA256SUMS" "${hosted_tmp_dir}/versioned/SHA256SUMS"',
    );
    expect(ossWorkflow).toContain(
      'cmp -s "dist/installation/SHA256SUMS" "${hosted_tmp_dir}/global/SHA256SUMS"',
    );
    expect(ossWorkflow).toContain(
      '(cd "${hosted_tmp_dir}/versioned" && sha256sum -c SHA256SUMS)',
    );
    expect(ossWorkflow).toContain(
      '(cd "${hosted_tmp_dir}/global" && sha256sum -c SHA256SUMS)',
    );
    // Isolated bun-aot-preview-v* releases sync strictly as non-stable
    // prereleases with an allowlisted Bun AOT archive verifier, leaving
    // hosted installation assets and latest/VERSION untouched.
    const parsedOss = parse(ossWorkflow);
    expect(parsedOss.jobs.prepare.if).toContain(
      "startsWith(github.event.release.tag_name, 'bun-aot-preview-v')",
    );
    expect(parsedOss.jobs.sync.if).toContain(
      "startsWith(github.event.release.tag_name, 'bun-aot-preview-v')",
    );
    const aotVerifyStep = parsedOss.jobs.prepare.steps.find(
      (step) => step.name === 'Verify Downloaded Bun AOT Preview Assets',
    );
    expect(aotVerifyStep?.if).toBe(
      "${{ steps.meta.outputs.is_bun_aot_preview == 'true' }}",
    );
    expect(aotVerifyStep?.run).toContain(
      'qwen-code-linux-x64-bun-aot-preview.tar.gz',
    );
    expect(aotVerifyStep?.run).toContain(
      'qwen-code-linux-arm64-bun-aot-preview.tar.gz',
    );
    expect(aotVerifyStep?.run).toContain(
      'qwen-code-darwin-arm64-bun-aot-preview.tar.gz',
    );
    expect(aotVerifyStep?.run).toContain(
      'sha256sum --check --strict SHA256SUMS',
    );
  });

  itOnUnix(
    'uploads only archives matching the GitHub Release checksums',
    () => {
      const workflow = parse(
        readScript('.github/workflows/sync-release-to-oss.yml'),
      );
      const syncStep = workflow.jobs.sync.steps.find(
        (step) => step.name === 'Sync Release Assets to Aliyun OSS',
      ).run;

      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-oss-sync-'));
      const bin = path.join(tmpDir, 'bin');
      mkdirSync(bin, { recursive: true });
      const standaloneDir = path.join(tmpDir, 'dist', 'standalone');
      mkdirSync(standaloneDir, { recursive: true });

      const assetNames = [
        'qwen-code-linux-x64.tar.gz',
        'qwen-code-darwin-x64.tar.gz',
      ];
      const checksumContent = `${assetNames
        .map((name) => {
          writeFileSync(path.join(standaloneDir, name), `${name}\n`);
          const hash = crypto
            .createHash('sha256')
            .update(`${name}\n`)
            .digest('hex');
          return `${hash}  ${name}`;
        })
        .join('\n')}\n`;
      writeFileSync(path.join(standaloneDir, 'SHA256SUMS'), checksumContent);
      // A stray file the untrusted prepare job wrote outside the checksum list.
      writeFileSync(path.join(standaloneDir, 'extra-stray.bin'), 'stray\n');

      const gh = path.join(bin, 'gh');
      writeFileSync(
        gh,
        `#!/bin/sh
dir=''
prev=''
for arg in "$@"; do
  if [ "$prev" = "--dir" ]; then dir="$arg"; fi
  prev="$arg"
done
printf '%s' "$RELEASE_CHECKSUMS" > "$dir/SHA256SUMS"
`,
        { mode: 0o755 },
      );
      const node = path.join(bin, 'node');
      writeFileSync(node, `#!/bin/sh\nprintf '%s\\n' "$@" >> "$ASSET_ARGS"\n`, {
        mode: 0o755,
      });

      const env = {
        HOME: tmpDir,
        BASH_ENV: '/dev/null',
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        RUNNER_TEMP: tmpDir,
        RELEASE_TAG: 'v0.1.11',
        ALIYUN_OSS_BUCKET: 'release-bucket',
        GITHUB_TOKEN: 'fixture-token',
        RELEASE_CHECKSUMS: checksumContent,
        ASSET_ARGS: path.join(tmpDir, 'asset-args'),
      };
      const run = () =>
        spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', syncStep], {
          cwd: tmpDir,
          env: { ...process.env, ...env },
          encoding: 'utf8',
        });

      try {
        const result = run();
        expect(result.status, result.stderr).toBe(0);
        const uploaded = readFileSync(path.join(tmpDir, 'asset-args'), 'utf8')
          .trim()
          .split('\n')
          .filter((arg) => arg.includes('dist/standalone/'));
        expect(uploaded.sort()).toEqual(
          [...assetNames, 'SHA256SUMS']
            .map((name) => path.join(realpathSync(standaloneDir), name))
            .sort(),
        );
        expect(uploaded.join('\n')).not.toContain('extra-stray.bin');

        rmSync(path.join(tmpDir, 'asset-args'), { force: true });
        const archive = path.join(standaloneDir, assetNames[0]);
        writeFileSync(archive, 'modified archive\n');
        const modified = run();
        expect(modified.status).not.toBe(0);
        expect(modified.stdout).toContain(`${assetNames[0]}: FAILED`);
        expect(existsSync(path.join(tmpDir, 'asset-args'))).toBe(false);
        writeFileSync(archive, `${assetNames[0]}\n`);

        // A tampered prepared checksum list must also fail before upload.
        writeFileSync(
          path.join(standaloneDir, 'SHA256SUMS'),
          `${checksumContent}${'e'.repeat(64)}  extra-stray.bin\n`,
        );
        const tampered = run();
        expect(tampered.status).not.toBe(0);
        expect(tampered.stderr).toContain(
          'prepared SHA256SUMS does not match the GitHub Release SHA256SUMS',
        );
        expect(existsSync(path.join(tmpDir, 'asset-args'))).toBe(false);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  it('automatically publishes the VSCode companion after stable CLI releases', () => {
    const workflow = readScript(
      '.github/workflows/release-vscode-companion.yml',
    );

    expect(workflow).toContain("release:\n    types: ['published']");
    expect(workflow).toContain('workflow_dispatch:');
    expect(workflow).toContain("github.event_name != 'release'");
    expect(workflow).toContain(
      "startsWith(github.event.release.tag_name, 'v')",
    );
    expect(workflow).toContain('github.event.release.prerelease == false');
    // The mutable ref resolves only in `prepare`, which pins `release_sha`;
    // `build` checks out that pin and `publish` has no checkout at all.
    expect(
      workflow.match(
        /github\.event\.release\.tag_name \|\| github\.event\.inputs\.ref \|\| github\.sha/g,
      ) || [],
    ).toHaveLength(1);
  });

  it('does not whitelist internal planning documents in gitignore', () => {
    const gitignore = readScript('.gitignore');

    expect(gitignore).not.toContain('!.qwen/design/');
    expect(gitignore).not.toContain('!.qwen/e2e-tests/');
  });

  it('documents optional native module parity for standalone installs', () => {
    const guide = readScript('scripts/installation/INSTALLATION_GUIDE.md');

    expect(guide).toContain('Optional Native Modules');
    expect(guide).toContain('package:hosted-installation');
    expect(guide).toContain('installation/install-qwen-standalone.sh');
    expect(guide).toContain('installation/install-qwen-standalone.bat');
    expect(guide).toContain('installation/install-qwen-standalone.ps1');
    expect(guide).toContain('installation/uninstall-qwen-standalone.sh');
    expect(guide).toContain('installation/uninstall-qwen-standalone.ps1');
    expect(guide).toContain('ALIYUN_OIDC_PROVIDER_ARN');
    expect(guide).toContain('ALIYUN_OSS_ROLE_ARN');
    expect(guide).toContain('sts.aliyuncs.com');
    expect(guide).toContain(
      'repo:QwenLM/qwen-code:environment:production-release',
    );
    expect(guide).toContain('ALIYUN_OSS_ACCESS_KEY_ID');
    expect(guide).toContain('ALIYUN_OSS_ACCESS_KEY_SECRET');
    expect(guide).toContain('ALIYUN_OSS_BUCKET');
    expect(guide).toContain('ALIYUN_OSS_ENDPOINT');
    expect(guide).toContain('hosted entrypoint');
    expect(guide).toContain('node-pty');
    expect(guide).toContain('clipboard');
    // The archives ship the node-pty wrapper plus the target prebuild, and the
    // guide has to say so instead of sending PTY users to an npm install. Bare
    // 'linux-arm64' also occurs in the release-artifact list, so pin the
    // sentence that names it as a covered PTY target (#11872).
    expect(guide).toContain('@lydell/node-pty');
    const flattenedGuide = guide.replace(/\s+/g, ' ');
    expect(flattenedGuide).toContain(
      '`darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64` and `win-x64`',
    );
    expect(flattenedGuide).not.toContain('package is published yet');
    expect(guide).not.toContain(
      'do not currently install every npm optional native module',
    );
  });

  it('provides standalone uninstall scripts that clean install-owned files only', () => {
    const uninstallShellSource = readScript(
      'scripts/installation/uninstall-qwen-standalone.sh',
    );
    const uninstallPowerShellSource = readScript(
      'scripts/installation/uninstall-qwen-standalone.ps1',
    );

    expect(uninstallShellSource).toContain('is_qwen_standalone_install_dir');
    expect(uninstallShellSource).toContain('remove_shell_path_entry');
    expect(uninstallShellSource).toContain('shell_quote');
    expect(uninstallShellSource).toContain('quoted_qwen_bin');
    expect(uninstallShellSource).toContain('QWEN_UNINSTALL_PURGE');
    expect(uninstallShellSource).toContain('Preserving');
    expect(uninstallShellSource).toContain('source.json');

    expect(uninstallPowerShellSource).toContain(
      'Test-QwenStandaloneInstallDir',
    );
    expect(uninstallPowerShellSource).toContain(
      'Remove-PathEntryFromAllScopes',
    );
    expect(uninstallPowerShellSource).toContain('Remove-CurrentCmdPathShim');
    expect(uninstallPowerShellSource).toContain(
      'Remove-RecordedCurrentCmdPathShim',
    );
    expect(uninstallPowerShellSource).toContain('current-cmd-shim.txt');
    expect(uninstallPowerShellSource).toContain(
      'Qwen Code current-session shim',
    );
    expect(uninstallPowerShellSource).toContain('QWEN_UNINSTALL_PURGE');
    expect(uninstallPowerShellSource).toContain('Preserving');
    expect(uninstallPowerShellSource).toMatch(
      /if \(\$installWasManaged\) \{\n\s+Remove-CurrentCmdPathShim\n\s+Remove-Item/,
    );
    expect(uninstallPowerShellSource).not.toMatch(
      /\$installWasManaged = Test-QwenStandaloneInstallDir[^\n]*\n\nRemove-CurrentCmdPathShim\n\nif \(\$installWasManaged\)/,
    );
  });
});

describe('isPrivateOrReservedHost', () => {
  it('rejects empty hostname', async () => {
    const { isPrivateOrReservedHost } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(isPrivateOrReservedHost('')).toBe(true);
  });

  it('rejects localhost variants', async () => {
    const { isPrivateOrReservedHost } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(isPrivateOrReservedHost('localhost')).toBe(true);
    expect(isPrivateOrReservedHost('sub.localhost')).toBe(true);
    expect(isPrivateOrReservedHost('localhost.')).toBe(true);
    expect(isPrivateOrReservedHost('sub.localhost.')).toBe(true);
    expect(isPrivateOrReservedHost('LOCALHOST')).toBe(true);
  });

  it('rejects private IPv4 addresses', async () => {
    const { isPrivateOrReservedHost } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(isPrivateOrReservedHost('127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedHost('10.0.0.1')).toBe(true);
    expect(isPrivateOrReservedHost('192.168.1.1')).toBe(true);
    expect(isPrivateOrReservedHost('172.16.0.1')).toBe(true);
    expect(isPrivateOrReservedHost('169.254.1.1')).toBe(true);
  });

  it('rejects IPv6 loopback and link-local', async () => {
    const { isPrivateOrReservedHost } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(isPrivateOrReservedHost('::1')).toBe(true);
    expect(isPrivateOrReservedHost('[::1]')).toBe(true);
    expect(isPrivateOrReservedHost('fe80::1')).toBe(true);
  });

  it('rejects IPv4-mapped IPv6 addresses (2-part hex)', async () => {
    const { isPrivateOrReservedHost } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(isPrivateOrReservedHost('::ffff:7f00:1')).toBe(true);
    expect(isPrivateOrReservedHost('::ffff:a00:1')).toBe(true);
  });

  it('rejects IPv4-mapped IPv6 addresses (3-part hex from Node normalization)', async () => {
    const { isPrivateOrReservedHost } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(isPrivateOrReservedHost('::ffff:0:7f00:1')).toBe(true);
    expect(isPrivateOrReservedHost('::ffff:0:a00:1')).toBe(true);
    expect(isPrivateOrReservedHost('::ffff:0:c0a8:101')).toBe(true);
  });

  it('does not collapse nonzero 3-part IPv4-mapped IPv6 prefixes', async () => {
    const { isPrivateOrReservedHost } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(isPrivateOrReservedHost('::ffff:abcd:7f00:1')).toBe(false);
  });

  it('blocks IPv4-compatible IPv6 addresses (deprecated but parseable)', async () => {
    const { isPrivateOrReservedHost } = await import(
      installationReleaseVerificationScriptUrl
    );
    // ::7f00:1 → 127.0.0.1 (loopback)
    expect(isPrivateOrReservedHost('::7f00:1')).toBe(true);
    // ::a9fe:a9fe → 169.254.169.254 (cloud metadata)
    expect(isPrivateOrReservedHost('::a9fe:a9fe')).toBe(true);
    // ::a00:1 → 10.0.0.1 (private)
    expect(isPrivateOrReservedHost('::a00:1')).toBe(true);
    // ::c0a8:101 → 192.168.1.1 (private)
    expect(isPrivateOrReservedHost('::c0a8:101')).toBe(true);
  });

  it('allows public IP addresses', async () => {
    const { isPrivateOrReservedHost } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(isPrivateOrReservedHost('8.8.8.8')).toBe(false);
    expect(isPrivateOrReservedHost('142.250.80.46')).toBe(false);
    expect(isPrivateOrReservedHost('example.com')).toBe(false);
    expect(isPrivateOrReservedHost('example.com.')).toBe(false);
    // Public IPv6
    expect(isPrivateOrReservedHost('2607:f8b0:4004:800::200e')).toBe(false);
  });

  it('does not flag decimal or octal encoded IPs (URL API normalizes them before reaching the helper)', async () => {
    const { isPrivateOrReservedHost } = await import(
      installationReleaseVerificationScriptUrl
    );
    // Decimal-encoded 127.0.0.1 — not 4 dotted parts, so parseIpv4Octets
    // returns null and the value is treated as a non-IP hostname (safe).
    expect(isPrivateOrReservedHost('2130706433')).toBe(false);
    // Octal-encoded 127.0.0.1 — parsed as dotted quad but leading zeros
    // are interpreted as decimal by Number(), so 0177 → 177 (not 127).
    // The resulting IP 177.0.0.1 is public, so this returns false.
    // Node's URL API normalizes these before they reach isPrivateOrReservedHost.
    expect(isPrivateOrReservedHost('0177.0.0.1')).toBe(false);
  });

  it('handles IPv6 zone IDs and empty brackets', async () => {
    const { isPrivateOrReservedHost } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(isPrivateOrReservedHost('[]')).toBe(true);
    // Node's URL API rejects URLs with IPv6 zone IDs as invalid, so this
    // value would not normally reach isPrivateOrReservedHost. If it arrives
    // raw, fe80::1%25eth0 contains ':' and is parsed as IPv6 link-local.
    expect(isPrivateOrReservedHost('fe80::1%25eth0')).toBe(true);
  });
});

describe('redactUrlForLog', () => {
  it('strips username and password from URLs', async () => {
    const { redactUrlForLog } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(redactUrlForLog('https://user:pass@example.com/path')).toBe(
      'https://example.com/path',
    );
  });

  it('strips query parameters to prevent credential leakage', async () => {
    const { redactUrlForLog } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(
      redactUrlForLog(
        'https://example.com/path?X-Amz-Signature=secret&token=abc',
      ),
    ).toBe('https://example.com/path');
  });

  it('strips URL fragments to prevent credential leakage', async () => {
    const { redactUrlForLog } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(
      redactUrlForLog('https://example.com/path#access_token=secret'),
    ).toBe('https://example.com/path');
  });

  it('redacts malformed URLs containing @, ?, or #', async () => {
    const { redactUrlForLog } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(redactUrlForLog('not-a-url@with-creds')).toBe('<redacted URL>');
    expect(redactUrlForLog('not-a-url?with-query')).toBe('<redacted URL>');
    expect(redactUrlForLog('not-a-url#with-fragment')).toBe('<redacted URL>');
  });

  it('passes through safe non-URL strings', async () => {
    const { redactUrlForLog } = await import(
      installationReleaseVerificationScriptUrl
    );
    expect(redactUrlForLog('just-a-string')).toBe('just-a-string');
  });
});

describe('Linux/macOS installer end-to-end', () => {
  itOnUnix(
    'installs a local standalone archive with checksum verification',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');
        const output = runUnixInstaller(archive, installRoot, home).toString();

        expect(existsSync(path.join(installRoot, 'bin', 'qwen'))).toBe(true);
        expect(
          existsSync(
            path.join(installRoot, 'lib', 'qwen-code', 'node', 'bin', 'node'),
          ),
        ).toBe(true);
        expect(readScript(path.join(home, '.qwen', 'source.json'))).toContain(
          '"source": "smoke"',
        );

        const version = execFileSync(path.join(installRoot, 'bin', 'qwen'), [
          '--version',
        ])
          .toString()
          .trim();
        expect(version).toBe('0.0.0-smoke');
        expect(output).toContain('Installing Qwen Code version: latest');
        expect(output).toContain('installed successfully, to start:');
        expect(output).toContain('0.0.0-smoke');
        expect(output).toContain('cd <project>');
        expect(output).toContain('github.com/QwenLM/qwen-code');
        expect(output).not.toContain('rm -rf');
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
  );

  itOnUnix(
    'resolves Aliyun latest through a single VERSION pointer before downloading archives',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const checksumFile = path.join(path.dirname(archive), 'SHA256SUMS');
        const fakeBin = path.join(tmpDir, 'bin');
        const curlLog = path.join(tmpDir, 'curl-urls.log');
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');

        mkdirSync(fakeBin, { recursive: true });
        writeFileSync(
          path.join(fakeBin, 'uname'),
          [
            '#!/usr/bin/env sh',
            'case "$1" in',
            '  -s) echo Linux ;;',
            '  -m) echo x86_64 ;;',
            '  *) /usr/bin/uname "$@" ;;',
            'esac',
            '',
          ].join('\n'),
        );
        writeFileSync(
          path.join(fakeBin, 'curl'),
          [
            '#!/usr/bin/env sh',
            'url=',
            'dest=',
            'while [ "$#" -gt 0 ]; do',
            '  case "$1" in',
            '    -o) shift; dest="$1" ;;',
            '    http*) url="$1" ;;',
            '  esac',
            '  shift',
            'done',
            'printf "%s\\n" "$url" >> "$QWEN_FAKE_CURL_LOG"',
            'case "$url" in',
            '  */releases/qwen-code/latest/VERSION)',
            '    if [ -n "$dest" ]; then',
            '      printf "v0.0.0-smoke\\n" > "$dest"',
            '    else',
            '      printf "v0.0.0-smoke\\n"',
            '    fi ;;',
            '  */releases/qwen-code/v0.0.0-smoke/qwen-code-linux-x64.tar.gz)',
            '    cp "$QWEN_FAKE_ARCHIVE" "$dest" ;;',
            '  */releases/qwen-code/v0.0.0-smoke/SHA256SUMS)',
            '    cp "$QWEN_FAKE_SHA256SUMS" "$dest" ;;',
            '  *)',
            '    echo "unexpected url: $url" >&2',
            '    exit 22 ;;',
            'esac',
            '',
          ].join('\n'),
        );
        chmodSync(path.join(fakeBin, 'uname'), 0o755);
        chmodSync(path.join(fakeBin, 'curl'), 0o755);

        const output = execFileSync(
          'bash',
          [
            'scripts/installation/install-qwen-standalone.sh',
            '--method',
            'standalone',
            '--mirror',
            'aliyun',
            '--source',
            'smoke',
          ],
          {
            env: {
              ...process.env,
              HOME: home,
              PATH: `${fakeBin}:${process.env.PATH}`,
              QWEN_FAKE_ARCHIVE: archive,
              QWEN_FAKE_SHA256SUMS: checksumFile,
              QWEN_FAKE_CURL_LOG: curlLog,
              QWEN_INSTALL_ROOT: installRoot,
            },
            stdio: 'pipe',
          },
        ).toString();

        const curlUrls = readScript(curlLog);
        expect(curlUrls).toContain('/releases/qwen-code/latest/VERSION');
        expect(curlUrls).toContain(
          '/releases/qwen-code/v0.0.0-smoke/qwen-code-linux-x64.tar.gz',
        );
        expect(curlUrls).toContain(
          '/releases/qwen-code/v0.0.0-smoke/SHA256SUMS',
        );
        expect(curlUrls).not.toContain(
          '/releases/qwen-code/latest/qwen-code-linux-x64.tar.gz',
        );
        expect(output).toContain('Downloading qwen-code-linux-x64.tar.gz');
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
  );

  itOnUnix(
    'tries GitHub before npm when auto-selected Aliyun archive is unavailable',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const checksumFile = path.join(path.dirname(archive), 'SHA256SUMS');
        const fakeBin = path.join(tmpDir, 'bin');
        const curlLog = path.join(tmpDir, 'curl-urls.log');
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');

        mkdirSync(fakeBin, { recursive: true });
        writeFileSync(
          path.join(fakeBin, 'uname'),
          [
            '#!/usr/bin/env sh',
            'case "$1" in',
            '  -s) echo Linux ;;',
            '  -m) echo x86_64 ;;',
            '  *) /usr/bin/uname "$@" ;;',
            'esac',
            '',
          ].join('\n'),
        );
        writeFileSync(
          path.join(fakeBin, 'curl'),
          [
            '#!/usr/bin/env sh',
            'url=',
            'dest=',
            'is_head=0',
            'while [ "$#" -gt 0 ]; do',
            '  case "$1" in',
            '    -o) shift; dest="$1" ;;',
            '    -*) case "$1" in *I*) is_head=1 ;; esac ;;',
            '    http*) url="$1" ;;',
            '  esac',
            '  shift',
            'done',
            'printf "%s\\n" "$url" >> "$QWEN_FAKE_CURL_LOG"',
            'if [ "$is_head" = "1" ]; then',
            '  case "$url" in',
            '    */releases/qwen-code/latest/VERSION)',
            '      exit 0 ;;',
            '    */releases/latest/download/SHA256SUMS)',
            '      exit 22 ;;',
            '    */releases/qwen-code/v0.0.0-smoke/qwen-code-linux-x64.tar.gz)',
            '      exit 22 ;;',
            '    */releases/download/v0.0.0-smoke/qwen-code-linux-x64.tar.gz)',
            '      exit 0 ;;',
            '    *)',
            '      echo "unexpected HEAD url: $url" >&2',
            '      exit 22 ;;',
            '  esac',
            'fi',
            'case "$url" in',
            '  */releases/qwen-code/latest/VERSION)',
            '    printf "v0.0.0-smoke\\n" ;;',
            '  */releases/download/v0.0.0-smoke/qwen-code-linux-x64.tar.gz)',
            '    cp "$QWEN_FAKE_ARCHIVE" "$dest" ;;',
            '  */releases/download/v0.0.0-smoke/SHA256SUMS)',
            '    cp "$QWEN_FAKE_SHA256SUMS" "$dest" ;;',
            '  *)',
            '    echo "unexpected url: $url" >&2',
            '    exit 22 ;;',
            'esac',
            '',
          ].join('\n'),
        );
        chmodSync(path.join(fakeBin, 'uname'), 0o755);
        chmodSync(path.join(fakeBin, 'curl'), 0o755);

        const output = execFileSync(
          'bash',
          [
            'scripts/installation/install-qwen-standalone.sh',
            '--method',
            'detect',
            '--mirror',
            'auto',
            '--source',
            'smoke',
          ],
          {
            env: {
              ...process.env,
              HOME: home,
              PATH: `${fakeBin}:${process.env.PATH}`,
              QWEN_FAKE_ARCHIVE: archive,
              QWEN_FAKE_SHA256SUMS: checksumFile,
              QWEN_FAKE_CURL_LOG: curlLog,
              QWEN_INSTALL_ROOT: installRoot,
            },
            stdio: 'pipe',
          },
        ).toString();

        const curlUrls = readScript(curlLog);
        expect(curlUrls).toContain('/releases/qwen-code/latest/VERSION');
        expect(curlUrls).toContain(
          '/releases/qwen-code/v0.0.0-smoke/qwen-code-linux-x64.tar.gz',
        );
        expect(curlUrls).toContain(
          '/releases/download/v0.0.0-smoke/qwen-code-linux-x64.tar.gz',
        );
        expect(curlUrls).toContain(
          '/releases/download/v0.0.0-smoke/SHA256SUMS',
        );
        expect(output).toContain(
          'Aliyun standalone archive not found; retrying GitHub mirror.',
        );
        expect(output).toContain('Downloading qwen-code-linux-x64.tar.gz');
        expect(output).not.toContain('Falling back to npm installation');
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
  );

  itOnUnix('uninstalls standalone files while preserving user config', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-uninstall-test-'));

    try {
      const archive = packageFakeStandalone(tmpDir);
      const installRoot = path.join(tmpDir, 'install');
      const home = path.join(tmpDir, 'home');
      runUnixInstaller(archive, installRoot, home);

      const rcFile = path.join(home, '.zshrc');
      writeFileSync(
        rcFile,
        [
          'before',
          '# Qwen Code PATH block begin',
          `export PATH='${installRoot}/bin':$PATH`,
          '# Qwen Code PATH block end',
          'after',
        ].join('\n') + '\n',
      );
      const qwenDir = path.join(home, '.qwen');
      const sourceJson = path.join(qwenDir, 'source.json');
      const settingsJson = path.join(qwenDir, 'settings.json');
      writeFileSync(settingsJson, '{"theme":"dark"}\n');

      runUnixUninstaller(installRoot, home);

      expect(existsSync(path.join(installRoot, 'lib', 'qwen-code'))).toBe(
        false,
      );
      expect(existsSync(path.join(installRoot, 'bin', 'qwen'))).toBe(false);
      expect(readScript(rcFile)).toBe('before\nafter\n');
      expect(existsSync(sourceJson)).toBe(true);
      expect(existsSync(settingsJson)).toBe(true);

      runUnixUninstaller(installRoot, home, { QWEN_UNINSTALL_PURGE: '1' });

      expect(existsSync(sourceJson)).toBe(false);
      expect(existsSync(settingsJson)).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itOnUnix(
    'removes only installer-owned shell rc PATH lines during uninstall',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-uninstall-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');
        runUnixInstaller(archive, installRoot, home);

        const rcFile = path.join(home, '.zshrc');
        writeFileSync(
          rcFile,
          [
            'before',
            '# Added by qwen-code installer (multi-qwen shadow fix)   ',
            `export PATH='${installRoot}/bin':$PATH`,
            'middle',
            '# Added by qwen-code installer (multi-qwen shadow fix)',
            'echo keep-me',
            'after',
          ].join('\n') + '\n',
        );

        runUnixUninstaller(installRoot, home);

        expect(readScript(rcFile)).toBe(
          ['before', 'middle', 'echo keep-me', 'after'].join('\n') + '\n',
        );
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
  );

  itOnUnix(
    'warns when an existing qwen could shadow the standalone install',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const fakeBin = path.join(tmpDir, 'old-bin');
        const existingQwen = path.join(fakeBin, 'qwen');
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');

        mkdirSync(fakeBin, { recursive: true });
        writeFileSync(existingQwen, '#!/usr/bin/env sh\necho old-qwen\n');
        chmodSync(existingQwen, 0o755);

        const output = runUnixInstaller(
          archive,
          installRoot,
          home,
          'standalone',
          {
            PATH: `${fakeBin}:${process.env.PATH}`,
            SHELL: '/bin/bash',
          },
        ).toString();

        const installedBin = path.join(installRoot, 'bin', 'qwen');
        const bashrc = readScript(path.join(home, '.bashrc'));

        expect(output).toContain('installed successfully, to start:');
        expect(output).toContain(
          'Other qwen executables were found and may shadow the new install',
        );
        expect(output).toContain(existingQwen);
        expect(output).toContain('source ~/.bashrc');
        expect(bashrc).toContain('# Qwen Code PATH block begin');
        expect(bashrc).toContain(
          `export PATH='${path.join(installRoot, 'bin')}':$PATH`,
        );

        const resolvedQwen = execFileSync(
          'bash',
          ['-c', 'source "${HOME}/.bashrc"; command -v qwen'],
          {
            env: {
              ...process.env,
              HOME: home,
              PATH: `${fakeBin}:${process.env.PATH}`,
              SHELL: '/bin/bash',
            },
          },
        )
          .toString()
          .trim();
        expect(resolvedQwen).toBe(installedBin);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
  );

  itOnUnix(
    'prints a shell reload hint when the install dir is not on PATH yet',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');

        const output = runUnixInstaller(
          archive,
          installRoot,
          home,
          'standalone',
          // Minimal PATH keeps the fresh install dir off the invoking
          // shell's PATH so the reload hint is always printed. The shadow
          // warning is NOT asserted on either way: PRE_INSTALL_QWENS also
          // scans well-known absolute paths (/usr/local/bin etc.), so its
          // output depends on the host machine.
          { SHELL: '/bin/bash', PATH: '/usr/bin:/bin' },
        ).toString();

        expect(output).toContain('source ~/.bashrc');
        expect(output).toContain('Load new PATH');
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
  );

  itOnUnix(
    'points the reload hint at ~/.bash_profile when it is the rc file written',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');
        const bashProfile = path.join(home, '.bash_profile');

        // Default macOS bash setup: ~/.bash_profile exists, ~/.bashrc does
        // not, so maybe_update_shell_path falls back to ~/.bash_profile.
        mkdirSync(home, { recursive: true });
        writeFileSync(bashProfile, '# existing profile\n');

        const output = runUnixInstaller(
          archive,
          installRoot,
          home,
          'standalone',
          { SHELL: '/bin/bash', PATH: '/usr/bin:/bin' },
        ).toString();

        expect(readFileSync(bashProfile, 'utf8')).toContain(
          '# Qwen Code PATH block begin',
        );
        // An ANSI reset sits between "in" and the rc name, so match the
        // success message and the reload hint on the rc name alone.
        expect(output).toContain('source ~/.bash_profile');
        expect(output).not.toContain('~/.bashrc');
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
  );

  itOnUnix(
    'appends a fresh PATH block when an existing PATH line is not last',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const fakeBin = path.join(tmpDir, 'old-bin');
        const existingQwen = path.join(fakeBin, 'qwen');
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');
        const installBinDir = path.join(installRoot, 'bin');
        const installedBin = path.join(installBinDir, 'qwen');
        const bashrc = path.join(home, '.bashrc');

        mkdirSync(fakeBin, { recursive: true });
        mkdirSync(home, { recursive: true });
        writeFileSync(existingQwen, '#!/usr/bin/env sh\necho old-qwen\n');
        chmodSync(existingQwen, 0o755);
        writeFileSync(
          bashrc,
          [
            `export PATH='${installBinDir}':$PATH`,
            `export PATH='${fakeBin}':$PATH`,
          ].join('\n') + '\n',
        );

        runUnixInstaller(archive, installRoot, home, 'standalone', {
          PATH: `${fakeBin}:${process.env.PATH}`,
          SHELL: '/bin/bash',
        });

        const bashrcContents = readScript(bashrc);
        expect(bashrcContents).toContain('# Qwen Code PATH block begin');
        expect(
          bashrcContents.endsWith(
            [
              '# Qwen Code PATH block begin',
              `export PATH='${installBinDir}':$PATH`,
              '# Qwen Code PATH block end',
              '',
            ].join('\n'),
          ),
        ).toBe(true);

        const resolvedQwen = execFileSync(
          'bash',
          ['-c', 'source "${HOME}/.bashrc"; command -v qwen'],
          {
            env: {
              ...process.env,
              HOME: home,
              PATH: `${fakeBin}:${process.env.PATH}`,
              SHELL: '/bin/bash',
            },
          },
        )
          .toString()
          .trim();
        expect(resolvedQwen).toBe(installedBin);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
  );

  itOnUnix(
    'removes installer-owned shell rc PATH blocks even when extra lines are inserted',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-uninstall-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');
        runUnixInstaller(archive, installRoot, home);

        const rcFile = path.join(home, '.zshrc');
        writeFileSync(
          rcFile,
          [
            'before',
            '# Qwen Code PATH block begin',
            '# inserted by another tool',
            `export PATH='${installRoot}/bin':$PATH`,
            '# Qwen Code PATH block end',
            'after',
          ].join('\n') + '\n',
        );

        runUnixUninstaller(installRoot, home);

        expect(readScript(rcFile)).toBe('before\nafter\n');
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
  );

  itOnUnix(
    'preserves malformed shell rc PATH blocks without an end marker',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-uninstall-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');
        runUnixInstaller(archive, installRoot, home);

        const rcFile = path.join(home, '.zshrc');
        writeFileSync(
          rcFile,
          [
            'before',
            '# Qwen Code PATH block begin',
            `export PATH='${installRoot}/bin':$PATH`,
            'user content that must stay',
            'after',
          ].join('\n') + '\n',
        );

        runUnixUninstaller(installRoot, home);

        expect(readScript(rcFile)).toBe(
          [
            'before',
            '# Qwen Code PATH block begin',
            `export PATH='${installRoot}/bin':$PATH`,
            'user content that must stay',
            'after',
          ].join('\n') + '\n',
        );
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
  );

  itOnUnix('shell-quotes custom install paths in the generated wrapper', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const archive = packageFakeStandalone(tmpDir);
      const installRoot = path.join(tmpDir, 'install');
      const home = path.join(tmpDir, 'home');
      const installLibDir = path.join(
        installRoot,
        'lib',
        'qwen-code$(touch qwen-pwned)',
      );

      runUnixInstaller(archive, installRoot, home, 'standalone', {
        QWEN_INSTALL_LIB_DIR: installLibDir,
      });

      const version = execFileSync(
        path.join(installRoot, 'bin', 'qwen'),
        ['--version'],
        {
          cwd: tmpDir,
        },
      )
        .toString()
        .trim();
      expect(version).toBe('0.0.0-smoke');
      expect(existsSync(path.join(tmpDir, 'qwen-pwned'))).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itOnUnix('shell-quotes PATH updates written to shell rc files', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const archive = packageFakeStandalone(tmpDir);
      const fakeBin = path.join(tmpDir, 'shadow-bin');
      const installRoot = path.join(tmpDir, 'install');
      const home = path.join(tmpDir, 'home');
      const marker = path.join(tmpDir, 'qwen-pwned');
      const unsafeBinDir = path.join(
        installRoot,
        'bin path $(touch qwen-pwned)',
      );

      mkdirSync(fakeBin, { recursive: true });
      writeFileSync(path.join(fakeBin, 'qwen'), '#!/usr/bin/env sh\n');
      chmodSync(path.join(fakeBin, 'qwen'), 0o755);

      runUnixInstaller(archive, installRoot, home, 'standalone', {
        PATH: `${fakeBin}:${process.env.PATH}`,
        SHELL: '/bin/bash',
        QWEN_INSTALL_BIN_DIR: unsafeBinDir,
      });

      const bashrc = path.join(home, '.bashrc');
      expect(readScript(bashrc)).toContain(
        `export PATH='${unsafeBinDir}':$PATH`,
      );
      execFileSync('bash', ['-c', `source "${bashrc}"`], {
        cwd: tmpDir,
        stdio: 'pipe',
      });
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itOnUnix('skips shell rc PATH updates for unsupported shells', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const archive = packageFakeStandalone(tmpDir);
      const fakeBin = path.join(tmpDir, 'shadow-bin');
      const installRoot = path.join(tmpDir, 'install');
      const home = path.join(tmpDir, 'home');

      mkdirSync(fakeBin, { recursive: true });
      writeFileSync(path.join(fakeBin, 'qwen'), '#!/usr/bin/env sh\n');
      chmodSync(path.join(fakeBin, 'qwen'), 0o755);

      const output = runUnixInstaller(
        archive,
        installRoot,
        home,
        'standalone',
        {
          PATH: `${fakeBin}:${process.env.PATH}`,
          SHELL: '/bin/tcsh',
        },
      ).toString();

      expect(output).toContain('Unsupported shell for automatic PATH update');
      expect(output).toContain(path.join(installRoot, 'bin'));
      expect(existsSync(path.join(home, '.profile'))).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itOnUnix('uses ranged GET fallback when archive HEAD probes fail', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const archive = packageFakeStandalone(tmpDir);
      const checksumFile = path.join(path.dirname(archive), 'SHA256SUMS');
      const fakeBin = path.join(tmpDir, 'bin');
      const curlLog = path.join(tmpDir, 'curl-urls.log');
      const installRoot = path.join(tmpDir, 'install');
      const home = path.join(tmpDir, 'home');

      mkdirSync(fakeBin, { recursive: true });
      writeFileSync(
        path.join(fakeBin, 'uname'),
        [
          '#!/usr/bin/env sh',
          'case "$1" in',
          '  -s) echo Linux ;;',
          '  -m) echo x86_64 ;;',
          '  *) /usr/bin/uname "$@" ;;',
          'esac',
          '',
        ].join('\n'),
      );
      writeFileSync(
        path.join(fakeBin, 'curl'),
        [
          '#!/usr/bin/env sh',
          'url=',
          'dest=',
          'is_head=0',
          'is_range=0',
          'while [ "$#" -gt 0 ]; do',
          '  case "$1" in',
          '    -o) shift; dest="$1" ;;',
          '    --range|-r) is_range=1; shift ;;',
          '    -H) shift; case "$1" in Range:*) is_range=1 ;; esac ;;',
          '    -*) case "$1" in *I*) is_head=1 ;; esac ;;',
          '    http*) url="$1" ;;',
          '  esac',
          '  shift',
          'done',
          'printf "%s %s %s\\n" "$url" "$is_head" "$is_range" >> "$QWEN_FAKE_CURL_LOG"',
          'case "$url" in',
          '  */qwen-code-linux-x64.tar.gz)',
          '    if [ "$is_head" = "1" ]; then exit 22; fi',
          '    if [ "$is_range" = "1" ]; then : > "${dest:-/dev/null}"; exit 0; fi',
          '    cp "$QWEN_FAKE_ARCHIVE" "$dest"; exit 0 ;;',
          '  */SHA256SUMS)',
          '    cp "$QWEN_FAKE_SHA256SUMS" "$dest"; exit 0 ;;',
          '  *)',
          '    echo "unexpected url: $url" >&2',
          '    exit 22 ;;',
          'esac',
          '',
        ].join('\n'),
      );
      writeFileSync(
        path.join(fakeBin, 'node'),
        [
          '#!/usr/bin/env sh',
          'if [ "$1" = "-p" ]; then echo 22.0.0; exit 0; fi',
          'exit 0',
          '',
        ].join('\n'),
      );
      writeFileSync(
        path.join(fakeBin, 'npm'),
        '#!/usr/bin/env sh\necho npm fallback should not run >&2\nexit 1\n',
      );
      for (const command of ['uname', 'curl', 'node', 'npm']) {
        chmodSync(path.join(fakeBin, command), 0o755);
      }

      const output = execFileSync(
        'bash',
        [
          'scripts/installation/install-qwen-standalone.sh',
          '--method',
          'detect',
          '--base-url',
          'https://example.com/qwen-code',
          '--source',
          'smoke',
        ],
        {
          env: {
            ...process.env,
            HOME: home,
            PATH: `${fakeBin}:${process.env.PATH}`,
            QWEN_FAKE_ARCHIVE: archive,
            QWEN_FAKE_SHA256SUMS: checksumFile,
            QWEN_FAKE_CURL_LOG: curlLog,
            QWEN_INSTALL_ROOT: installRoot,
          },
          stdio: 'pipe',
        },
      ).toString();

      const curlUrls = readScript(curlLog);
      expect(curlUrls).toContain('qwen-code-linux-x64.tar.gz 1 0');
      expect(curlUrls).toContain('qwen-code-linux-x64.tar.gz 0 1');
      expect(output).toContain('Downloading qwen-code-linux-x64.tar.gz');
      expect(output).not.toContain('Falling back to npm installation');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itOnUnix(
    'adds a new shell rc PATH entry when reinstalling with a different bin dir',
    () => {
      const createdDist = ensureMinimalDist();
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = packageFakeStandalone(tmpDir);
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');
        const firstBinDir = path.join(installRoot, 'bin-one');
        const secondBinDir = path.join(installRoot, 'bin-two');

        runUnixInstaller(archive, installRoot, home, 'standalone', {
          SHELL: '/bin/bash',
          QWEN_INSTALL_BIN_DIR: firstBinDir,
        });
        runUnixInstaller(archive, installRoot, home, 'standalone', {
          SHELL: '/bin/bash',
          QWEN_INSTALL_BIN_DIR: secondBinDir,
        });

        const bashrc = readScript(path.join(home, '.bashrc'));
        expect(bashrc).toContain(`export PATH='${firstBinDir}':$PATH`);
        expect(bashrc).toContain(`export PATH='${secondBinDir}':$PATH`);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        restoreMinimalDist(createdDist);
      }
    },
  );

  itOnUnix('rejects a tampered local archive', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const archive = packageFakeStandalone(tmpDir);
      appendFileSync(archive, 'tamper');

      expect(() =>
        runUnixInstaller(
          archive,
          path.join(tmpDir, 'install'),
          path.join(tmpDir, 'home'),
        ),
      ).toThrow(/Checksum mismatch/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itOnUnix('rejects a local archive when SHA256SUMS is missing', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const archive = packageFakeStandalone(tmpDir);
      rmSync(path.join(path.dirname(archive), 'SHA256SUMS'), { force: true });

      expect(() =>
        runUnixInstaller(
          archive,
          path.join(tmpDir, 'install'),
          path.join(tmpDir, 'home'),
        ),
      ).toThrow(/SHA256SUMS not found/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itOnUnix('rejects standalone archives containing symlinks', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const archive = createSymlinkStandaloneArchive(tmpDir);

      expect(() =>
        runUnixInstaller(
          archive,
          path.join(tmpDir, 'install'),
          path.join(tmpDir, 'home'),
        ),
      ).toThrow(/Archive contains symlinks/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnUnix('rejects empty standalone archives', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const archive = path.join(tmpDir, 'qwen-code-linux-x64.tar.gz');
      execFileSync('tar', ['-czf', archive, '-T', '/dev/null'], {
        stdio: 'ignore',
      });
      writeChecksumFile(tmpDir, path.basename(archive));

      expect(() =>
        runUnixInstaller(
          archive,
          path.join(tmpDir, 'install'),
          path.join(tmpDir, 'home'),
        ),
      ).toThrow(/Archive is empty/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itOnUnixWithZip(
    'rejects standalone archives containing path traversal entries',
    () => {
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = createTraversalStandaloneArchive(tmpDir);

        expect(() =>
          runUnixInstaller(
            archive,
            path.join(tmpDir, 'install'),
            path.join(tmpDir, 'home'),
          ),
        ).toThrow(/Archive contains unsafe path/);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  itOnUnix('backs up and overwrites a non-managed install directory', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const archive = packageFakeStandalone(tmpDir);
      const installRoot = path.join(tmpDir, 'install');
      const installDir = path.join(installRoot, 'lib', 'qwen-code');
      mkdirSync(installDir, { recursive: true });
      writeFileSync(path.join(installDir, 'important.txt'), 'keep me\n');

      const output = runUnixInstaller(
        archive,
        installRoot,
        path.join(tmpDir, 'home'),
      ).toString();

      expect(output).toContain('not a Qwen Code standalone install');
      expect(output).toContain('Backing up to');

      // Original directory should be backed up, not destroyed
      const backups = readdirSync(path.join(installRoot, 'lib')).filter((e) =>
        e.startsWith('qwen-code.backup.'),
      );
      expect(backups.length).toBe(1);
      expect(
        readScript(path.join(installRoot, 'lib', backups[0], 'important.txt')),
      ).toBe('keep me\n');

      // New install should be at the original location
      expect(existsSync(path.join(installDir, 'manifest.json'))).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itOnUnix('does not fall back to npm when detect finds a bad archive', () => {
    const createdDist = ensureMinimalDist();
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const archive = packageFakeStandalone(tmpDir);
      appendFileSync(archive, 'tamper');

      let failureMessage = '';
      try {
        runUnixInstaller(
          archive,
          path.join(tmpDir, 'install'),
          path.join(tmpDir, 'home'),
          'detect',
        );
      } catch (error) {
        failureMessage = error.message;
      }

      expect(failureMessage).toContain('Checksum mismatch');
      expect(failureMessage).toContain('Standalone install failed');
      expect(failureMessage).not.toContain('Falling back to npm installation');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      restoreMinimalDist(createdDist);
    }
  });

  itOnUnix(
    'falls back to npm in detect mode when archive is unavailable',
    () => {
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const fakeBin = path.join(tmpDir, 'bin');
        const home = path.join(tmpDir, 'home');
        const npmLog = path.join(tmpDir, 'npm-args.txt');
        mkdirSync(fakeBin, { recursive: true });
        mkdirSync(home, { recursive: true });

        writeFileSync(
          path.join(fakeBin, 'curl'),
          '#!/usr/bin/env sh\nexit 22\n',
        );
        writeFileSync(
          path.join(fakeBin, 'node'),
          [
            '#!/usr/bin/env sh',
            'if [ "$1" = "-p" ]; then',
            '  case "$2" in',
            '    *split*) echo 22 ;;',
            '    *) echo 22.0.0 ;;',
            '  esac',
            '  exit 0',
            'fi',
            'exit 0',
            '',
          ].join('\n'),
        );
        writeFileSync(
          path.join(fakeBin, 'npm'),
          [
            '#!/usr/bin/env sh',
            'case "$1" in',
            '  -v) echo 10.0.0 ;;',
            '  prefix) echo "$QWEN_FAKE_NPM_PREFIX" ;;',
            '  install) printf "%s\\n" "$*" > "$QWEN_FAKE_NPM_LOG" ;;',
            'esac',
            'exit 0',
            '',
          ].join('\n'),
        );
        writeFileSync(
          path.join(fakeBin, 'qwen'),
          '#!/usr/bin/env sh\necho 0.0.0-npm\n',
        );
        for (const command of ['curl', 'node', 'npm', 'qwen']) {
          chmodSync(path.join(fakeBin, command), 0o755);
        }

        const output = execFileSync(
          'bash',
          [
            'scripts/installation/install-qwen-standalone.sh',
            '--method',
            'detect',
            '--base-url',
            'https://example.invalid/qwen-code',
            '--source',
            'smoke',
          ],
          {
            env: {
              ...process.env,
              HOME: home,
              PATH: `${fakeBin}:${process.env.PATH}`,
              QWEN_FAKE_NPM_LOG: npmLog,
              QWEN_FAKE_NPM_PREFIX: path.join(tmpDir, 'npm-prefix'),
            },
            stdio: 'pipe',
          },
        ).toString();

        expect(output).toContain('Falling back to npm installation');
        expect(readScript(npmLog)).toContain(
          'install -g @qwen-code/qwen-code@latest --registry',
        );
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  itOnUnix('passes pinned versions through to npm fallback', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const fakeBin = path.join(tmpDir, 'bin');
      const home = path.join(tmpDir, 'home');
      const npmLog = path.join(tmpDir, 'npm-args.txt');
      mkdirSync(fakeBin, { recursive: true });
      mkdirSync(home, { recursive: true });

      writeFileSync(path.join(fakeBin, 'curl'), '#!/usr/bin/env sh\nexit 22\n');
      writeFileSync(
        path.join(fakeBin, 'node'),
        [
          '#!/usr/bin/env sh',
          'if [ "$1" = "-p" ]; then',
          '  case "$2" in',
          '    *split*) echo 22 ;;',
          '    *) echo 22.0.0 ;;',
          '  esac',
          '  exit 0',
          'fi',
          'exit 0',
          '',
        ].join('\n'),
      );
      writeFileSync(
        path.join(fakeBin, 'npm'),
        [
          '#!/usr/bin/env sh',
          'case "$1" in',
          '  -v) echo 10.0.0 ;;',
          '  prefix) echo "$QWEN_FAKE_NPM_PREFIX" ;;',
          '  install) printf "%s\\n" "$*" > "$QWEN_FAKE_NPM_LOG" ;;',
          'esac',
          'exit 0',
          '',
        ].join('\n'),
      );
      for (const command of ['curl', 'node', 'npm']) {
        chmodSync(path.join(fakeBin, command), 0o755);
      }

      execFileSync(
        'bash',
        [
          'scripts/installation/install-qwen-standalone.sh',
          '--method',
          'detect',
          '--base-url',
          'https://example.invalid/qwen-code',
          '--version',
          'v0.15.10',
        ],
        {
          env: {
            ...process.env,
            HOME: home,
            PATH: `${fakeBin}:${process.env.PATH}`,
            QWEN_FAKE_NPM_LOG: npmLog,
            QWEN_FAKE_NPM_PREFIX: path.join(tmpDir, 'npm-prefix'),
          },
          stdio: 'pipe',
        },
      );

      expect(readScript(npmLog)).toContain(
        'install -g @qwen-code/qwen-code@0.15.10 --registry',
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnUnix('preserves context when npm fallback also fails', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const fakeBin = path.join(tmpDir, 'bin');
      mkdirSync(fakeBin, { recursive: true });
      writeFileSync(path.join(fakeBin, 'curl'), '#!/usr/bin/env sh\nexit 22\n');
      // Shadow any system Node on PATH (e.g. /usr/bin/node on self-hosted
      // runners) with a stub that fails version detection, so the npm fallback
      // deterministically fails with "Unable to determine Node.js version"
      // regardless of whether the host has Node installed in /usr/bin.
      writeFileSync(path.join(fakeBin, 'node'), '#!/usr/bin/env sh\nexit 1\n');
      chmodSync(path.join(fakeBin, 'curl'), 0o755);
      chmodSync(path.join(fakeBin, 'node'), 0o755);

      let failureMessage = '';
      try {
        execFileSync(
          'bash',
          [
            'scripts/installation/install-qwen-standalone.sh',
            '--method',
            'detect',
            '--base-url',
            'https://example.invalid/qwen-code',
            '--source',
            'smoke',
          ],
          {
            env: {
              HOME: path.join(tmpDir, 'home'),
              PATH: `${fakeBin}:/usr/bin:/bin`,
            },
            stdio: 'pipe',
          },
        );
      } catch (error) {
        failureMessage = [
          error.message,
          error.stdout?.toString() || '',
          error.stderr?.toString() || '',
        ].join('\n');
      }

      expect(failureMessage).toContain('Falling back to npm installation');
      expect(failureMessage).toMatch(
        /Node\.js was not found|Unable to determine Node\.js version/,
      );
      expect(failureMessage).toContain('npm fallback also failed');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Windows installer end-to-end', () => {
  itOnWindows(
    'installs a local standalone archive with checksum verification',
    () => {
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = createFakeWindowsStandaloneArchive(tmpDir);
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');
        runWindowsInstaller(archive, installRoot, home);

        const persistentPaths = runWindowsCommand(
          `powershell -NoProfile -Command "[Environment]::GetEnvironmentVariable('Path', 'User'); [Environment]::GetEnvironmentVariable('Path', 'Machine')"`,
        ).toString();
        expect(persistentPaths.toLowerCase()).not.toContain(
          installRoot.toLowerCase(),
        );

        expect(existsSync(path.join(installRoot, 'bin', 'qwen.cmd'))).toBe(
          true,
        );
        expect(
          existsSync(path.join(installRoot, 'qwen-code', 'node', 'node.exe')),
        ).toBe(true);
        expect(readScript(path.join(home, '.qwen', 'source.json'))).toContain(
          '"source": "smoke"',
        );

        const version = runWindowsCommand(
          `call "${path.join(installRoot, 'bin', 'qwen.cmd')}" --version`,
          { USERPROFILE: home },
        )
          .toString()
          .trim();
        expect(version).toBe('0.0.0-smoke');
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  itOnWindows(
    '#7118 installs when Windows PowerShell cannot resolve Get-FileHash',
    ({ skip }) => {
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const programFiles =
          process.env.ProgramW6432 || process.env.ProgramFiles;
        const systemRoot = process.env.SystemRoot;
        const userProfile = process.env.USERPROFILE;
        if (!programFiles || !systemRoot || !userProfile) {
          throw new Error('Windows environment paths are unavailable.');
        }

        const powerShell7ModuleRoot = path.join(
          programFiles,
          'PowerShell',
          '7',
          'Modules',
        );
        if (!existsSync(powerShell7ModuleRoot)) {
          skip('PowerShell 7 modules are unavailable on this Windows host.');
          return;
        }

        const modulePath = [
          powerShell7ModuleRoot,
          path.join(userProfile, 'Documents', 'WindowsPowerShell', 'Modules'),
          path.join(programFiles, 'WindowsPowerShell', 'Modules'),
          path.join(
            systemRoot,
            'system32',
            'WindowsPowerShell',
            'v1.0',
            'Modules',
          ),
        ].join(path.delimiter);
        const getFileHashState = runWindowsCommand(
          `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$command = Get-Command 'Get-FileHash' -ErrorAction SilentlyContinue; if ($null -eq $command) { [Console]::Write('absent') } else { [Console]::Write('present') }"`,
          { PSModulePath: modulePath },
        )
          .toString()
          .trim();
        expect(['absent', 'present']).toContain(getFileHashState);
        if (getFileHashState === 'present') {
          skip(
            'This Windows host does not reproduce #7118 with PowerShell 7 modules first.',
          );
          return;
        }

        const archive = createFakeWindowsStandaloneArchive(tmpDir);
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');
        const output = runWindowsInstaller(
          archive,
          installRoot,
          home,
          'standalone',
          { PSModulePath: modulePath },
        ).toString();

        expect(output).not.toMatch(
          /Could not calculate SHA-256|SHA-256 calculation failed|Get-FileHash/,
        );
        expect(existsSync(path.join(installRoot, 'bin', 'qwen.cmd'))).toBe(
          true,
        );
        expect(
          existsSync(path.join(installRoot, 'qwen-code', 'node', 'node.exe')),
        ).toBe(true);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  itOnWindows('rejects a tampered local archive', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const archive = createFakeWindowsStandaloneArchive(tmpDir);
      const installRoot = path.join(tmpDir, 'install');
      const home = path.join(tmpDir, 'home');
      appendFileSync(archive, 'tamper');

      expect(() => runWindowsInstaller(archive, installRoot, home)).toThrow(
        /Checksum mismatch/,
      );
      expectNoStandaloneInstallSideEffects(installRoot, home);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnWindows('reports an underlying checksum calculation error', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const archive = path.join(tmpDir, 'qwen-code-win-x64.zip');
      const installRoot = path.join(tmpDir, 'install');
      const home = path.join(tmpDir, 'home');
      mkdirSync(archive);
      writeFileSync(
        path.join(tmpDir, 'SHA256SUMS'),
        `${'0'.repeat(64)}  ${path.basename(archive)}\n`,
      );

      const failureMessage = captureFailure(() =>
        runWindowsInstaller(archive, installRoot, home),
      );
      expect(failureMessage).toContain(
        'ERROR: Could not calculate SHA-256 checksum for archive.',
      );
      expect(failureMessage).toMatch(/SHA-256 calculation failed: .+/);
      expect(failureMessage).not.toContain('Checksum mismatch');
      expect(failureMessage).not.toContain('Failed to inspect archive');
      expect(failureMessage).not.toContain(
        'Failed to extract standalone archive',
      );
      expectNoStandaloneInstallSideEffects(installRoot, home);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnWindows('rejects unsafe environment-derived install paths', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const archive = createFakeWindowsStandaloneArchive(tmpDir);
      const marker = path.join(tmpDir, 'pwned.txt');

      expect(() =>
        runWindowsInstaller(
          archive,
          path.join(tmpDir, 'install'),
          path.join(tmpDir, 'home'),
          'standalone',
          {
            QWEN_INSTALL_ROOT: `${path.join(tmpDir, 'install')}" & echo pwned > "${marker}" & "`,
          },
        ),
      ).toThrow(/unsafe command characters/);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnWindows(
    'resolves Aliyun latest through a single VERSION pointer before downloading archives',
    () => {
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const archive = createFakeWindowsStandaloneArchive(tmpDir);
        const checksumFile = path.join(path.dirname(archive), 'SHA256SUMS');
        const fakeBin = path.join(tmpDir, 'bin');
        const curlLog = path.join(tmpDir, 'curl-urls.log');
        const installRoot = path.join(tmpDir, 'install');
        const home = path.join(tmpDir, 'home');

        const fakeCurl = createFakeWindowsCurlCommand(fakeBin);

        const output = runWindowsCommand(
          [
            `call "${path.resolve('scripts/installation/install-qwen-standalone.bat')}"`,
            '--method',
            'standalone',
            '--mirror',
            'aliyun',
            '--source',
            'smoke',
          ].join(' '),
          {
            USERPROFILE: home,
            QWEN_INSTALL_ROOT: installRoot,
            QWEN_FAKE_ARCHIVE: archive,
            QWEN_FAKE_SHA256SUMS: checksumFile,
            QWEN_FAKE_CURL_LOG: curlLog,
            QWEN_INSTALL_CURL_EXE: fakeCurl,
            ...prependWindowsPath(fakeBin),
            PROCESSOR_ARCHITECTURE: 'AMD64',
            PROCESSOR_ARCHITEW6432: '',
          },
        ).toString();

        const curlUrls = readScript(curlLog);
        expect(curlUrls).toContain('/releases/qwen-code/latest/VERSION');
        expect(curlUrls).toContain(
          '/releases/qwen-code/v0.0.0/qwen-code-win-x64.zip',
        );
        expect(curlUrls).toContain('/releases/qwen-code/v0.0.0/SHA256SUMS');
        expect(curlUrls).not.toContain(
          '/releases/qwen-code/latest/qwen-code-win-x64.zip',
        );
        expect(output).toContain('Downloading qwen-code-win-x64.zip');
        expect(existsSync(path.join(installRoot, 'bin', 'qwen.cmd'))).toBe(
          true,
        );
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  itOnWindows(
    'falls back to npm in detect mode when archive is unavailable',
    () => {
      const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

      try {
        const fakeBin = path.join(tmpDir, 'bin');
        const npmLog = path.join(tmpDir, 'npm-install.log');
        createFakeWindowsNpmTools(fakeBin);

        const output = runWindowsCommand(
          [
            `call "${path.resolve('scripts/installation/install-qwen-standalone.bat')}"`,
            '--method',
            'detect',
            '--source',
            'smoke',
          ].join(' '),
          {
            USERPROFILE: path.join(tmpDir, 'home'),
            QWEN_INSTALL_ROOT: path.join(tmpDir, 'install'),
            QWEN_FAKE_NPM_LOG: npmLog,
            QWEN_FAKE_NPM_PREFIX: path.join(tmpDir, 'npm-prefix'),
            ...prependWindowsPath(fakeBin),
            PROCESSOR_ARCHITECTURE: 'ARM64',
            PROCESSOR_ARCHITEW6432: '',
          },
        ).toString();

        expect(output).toContain('Falling back to npm installation');
        expect(readScript(npmLog)).toContain(
          'install -g @qwen-code/qwen-code@latest --registry',
        );
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  itOnWindows('passes pinned versions through to npm fallback', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const fakeBin = path.join(tmpDir, 'bin');
      const npmLog = path.join(tmpDir, 'npm-install.log');
      createFakeWindowsNpmTools(fakeBin);

      runWindowsCommand(
        [
          `call "${path.resolve('scripts/installation/install-qwen-standalone.bat')}"`,
          '--method',
          'detect',
          '--source',
          'smoke',
          '--version',
          'v0.15.10',
        ].join(' '),
        {
          USERPROFILE: path.join(tmpDir, 'home'),
          QWEN_INSTALL_ROOT: path.join(tmpDir, 'install'),
          QWEN_FAKE_NPM_LOG: npmLog,
          QWEN_FAKE_NPM_PREFIX: path.join(tmpDir, 'npm-prefix'),
          ...prependWindowsPath(fakeBin),
          PROCESSOR_ARCHITECTURE: 'ARM64',
          PROCESSOR_ARCHITEW6432: '',
        },
      );

      expect(readScript(npmLog)).toContain(
        'install -g @qwen-code/qwen-code@0.15.10 --registry',
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnWindows('preserves context when npm fallback also fails', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-install-test-'));

    try {
      const fakeBin = path.join(tmpDir, 'bin');
      mkdirSync(fakeBin, { recursive: true });
      writeFileSync(
        path.join(fakeBin, 'node.cmd'),
        ['@echo off', 'exit /b 1', ''].join('\r\n'),
      );

      let failureMessage = '';
      try {
        runWindowsCommand(
          [
            `call "${path.resolve('scripts/installation/install-qwen-standalone.bat')}"`,
            '--method',
            'detect',
            '--source',
            'smoke',
          ].join(' '),
          {
            USERPROFILE: path.join(tmpDir, 'home'),
            QWEN_INSTALL_ROOT: path.join(tmpDir, 'install'),
            ...prependWindowsPath(fakeBin),
            PROCESSOR_ARCHITECTURE: 'ARM64',
            PROCESSOR_ARCHITEW6432: '',
          },
        );
      } catch (error) {
        failureMessage = [
          error.message,
          error.stdout?.toString() || '',
          error.stderr?.toString() || '',
        ].join('\n');
      }

      expect(failureMessage).toContain('Falling back to npm installation');
      expect(failureMessage).toContain('Unable to determine Node.js version');
      expect(failureMessage).toContain('npm fallback also failed');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Windows PowerShell uninstaller end-to-end', () => {
  itOnWindows('prints help without deleting standalone files', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-uninstall-test-'));

    try {
      const installRoot = path.join(tmpDir, 'install');
      const installDir = path.join(installRoot, 'qwen-code');
      const home = path.join(tmpDir, 'home');
      createFakeWindowsStandaloneInstall(installRoot);

      const output = runWindowsPowerShellScript(
        'scripts/installation/uninstall-qwen-standalone.ps1',
        ['-Help'],
        {
          USERPROFILE: home,
          QWEN_INSTALL_ROOT: installRoot,
        },
      ).toString();

      expect(output).toContain('Usage:');
      expect(output).toContain('-Purge');
      expect(existsSync(installDir)).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  itOnWindows('purges the source marker while preserving other config', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'qwen-uninstall-test-'));

    try {
      const installRoot = path.join(tmpDir, 'install');
      const installDir = path.join(installRoot, 'qwen-code');
      const installBinDir = path.join(installRoot, 'bin');
      const home = path.join(tmpDir, 'home');
      const qwenConfigDir = path.join(home, '.qwen');
      const sourceMarker = path.join(qwenConfigDir, 'source.json');
      const settingsFile = path.join(qwenConfigDir, 'settings.json');

      createFakeWindowsStandaloneInstall(installRoot);
      mkdirSync(qwenConfigDir, { recursive: true });
      writeFileSync(sourceMarker, '{"source":"smoke"}\n');
      writeFileSync(settingsFile, '{"theme":"dark"}\n');

      const output = runWindowsPowerShellScript(
        'scripts/installation/uninstall-qwen-standalone.ps1',
        ['-Purge'],
        {
          USERPROFILE: home,
          QWEN_INSTALL_ROOT: installRoot,
        },
      ).toString();

      expect(output).toContain('Removed');
      expect(existsSync(installDir)).toBe(false);
      expect(existsSync(path.join(installBinDir, 'qwen.cmd'))).toBe(false);
      expect(existsSync(sourceMarker)).toBe(false);
      expect(readScript(settingsFile)).toContain('"theme":"dark"');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// Serve tests launch the real dist/cli.js in parallel. The packager resolves
// its inputs relative to its own script, so give it a private project root.
const packageFixture = path.join(
  realpathSync(tmpdir()),
  `qwen-package-${crypto.randomUUID()}`,
);
const fixturePackager = path.join(
  packageFixture,
  'scripts/create-standalone-package.js',
);

function ensureMinimalDist({
  includeCliEntry = true,
  includeNpmPackageArtifacts = false,
} = {}) {
  restoreMinimalDist(packageFixture);
  for (const file of [
    'package.json',
    'README.md',
    'LICENSE',
    'scripts/create-standalone-package.js',
    'scripts/managed-local-package.js',
    'scripts/runner-assets.mjs',
    'scripts/release-packages.mjs',
    'scripts/workspaces.js',
    'packages/serve/src/managed-runtime-manifest.json',
    'packages/audio-capture/package.json',
  ]) {
    cpSync(file, path.join(packageFixture, file));
  }
  for (const dir of [
    'node_modules',
    'packages/core',
    'packages/audio-capture/dist',
  ]) {
    symlinkSync(path.resolve(dir), path.join(packageFixture, dir), 'junction');
  }
  const distPath = path.join(packageFixture, 'dist');

  mkdirSync(path.join(distPath, 'chunks'), { recursive: true });
  mkdirSync(path.join(distPath, 'mem0'), { recursive: true });
  mkdirSync(path.join(distPath, 'worker-gateway'), { recursive: true });
  for (const file of runnerAssets) {
    const asset = path.join(distPath, file);
    mkdirSync(path.dirname(asset), { recursive: true });
    writeFileSync(asset, `// ${file}\n`);
  }
  for (const file of [
    'main.js',
    'app.html',
    'skills/generated-ui/SKILL.md',
    'THIRD_PARTY_NOTICES.txt',
  ]) {
    const asset = path.join(distPath, 'generated-ui', file);
    mkdirSync(path.dirname(asset), { recursive: true });
    writeFileSync(asset, 'generated-ui asset\n');
  }
  writeFileSync(path.join(distPath, 'mem0/main.js'), 'export {};\n');
  writeFileSync(
    path.join(distPath, 'mem0/write-confirmation.js'),
    'export {};\n',
  );
  writeFileSync(path.join(distPath, 'worker-gateway/cli.js'), 'export {};\n');
  mkdirSync(path.join(distPath, 'vendor'), { recursive: true });
  mkdirSync(path.join(distPath, 'bundled/qc-helper/docs'), {
    recursive: true,
  });
  writeFileSync(path.join(distPath, 'cli.js'), 'console.log("qwen");\n');
  writeFileSync(path.join(distPath, 'codeModeHost.js'), 'export {};\n');
  writeFileSync(path.join(distPath, 'mod-worker.js'), 'export {};\n');
  writeFileSync(
    path.join(distPath, 'managed-workspace-github-identity.mjs'),
    'export {};\n',
  );
  writeFileSync(path.join(distPath, 'sandboxBwrapRelay.js'), 'export {};\n');
  writeFileSync(path.join(distPath, 'sandboxLandlockRelay.js'), 'export {};\n');
  writeFileSync(path.join(distPath, 'sandboxFileWorker.js'), 'export {};\n');
  if (includeCliEntry) {
    writeFileSync(path.join(distPath, 'cli-entry.js'), 'import "./cli.js";\n');
    writeFileSync(path.join(distPath, 'execution-worker.js'), '');
  }
  if (includeNpmPackageArtifacts) {
    writeFileSync(
      path.join(distPath, 'postinstall.js'),
      'console.log("postinstall");\n',
    );
    mkdirSync(path.join(distPath, 'patches'), { recursive: true });
    writeFileSync(
      path.join(distPath, 'patches', 'dependency.patch'),
      'patch\n',
    );
  }
  writeFileSync(path.join(distPath, 'chunks/index.js'), 'export {};\n');
  writeFileSync(
    path.join(distPath, 'package.json'),
    JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.0.0' }),
  );
  return packageFixture;
}

function restoreMinimalDist(root) {
  rmSync(root, { recursive: true, force: true });
}

function createFakeNodeArchive(tmpDir, options = {}) {
  const fakeNodeDir = path.join(tmpDir, 'node-v22.0.0-linux-x64');
  mkdirSync(path.join(fakeNodeDir, 'bin'), { recursive: true });
  writeFileSync(
    path.join(fakeNodeDir, 'bin', 'node'),
    '#!/usr/bin/env sh\necho 0.0.0-smoke\n',
  );
  chmodSync(path.join(fakeNodeDir, 'bin', 'node'), 0o755);

  if (options.withSafeNodeSymlink) {
    mkdirSync(path.join(fakeNodeDir, 'lib'), { recursive: true });
    writeFileSync(path.join(fakeNodeDir, 'lib', 'npm-cli.js'), 'npm cli\n');
    symlinkSync('../lib/npm-cli.js', path.join(fakeNodeDir, 'bin', 'npm'));
  }

  if (options.withEscapingNodeSymlink) {
    const outsideTarget = path.join(tmpDir, 'outside-node-helper.js');
    writeFileSync(outsideTarget, 'outside\n');
    symlinkSync(outsideTarget, path.join(fakeNodeDir, 'bin', 'npm'));
  }

  if (options.withNodeSymlinkCycle) {
    symlinkSync('../bin', path.join(fakeNodeDir, 'bin', 'cycle'));
  }

  const archive = path.join(tmpDir, 'node-v22.0.0-linux-x64.tar.gz');
  execFileSync(
    'tar',
    ['-czf', archive, '-C', tmpDir, path.basename(fakeNodeDir)],
    {
      env: { ...process.env, LC_ALL: 'C' },
      stdio: 'ignore',
    },
  );
  return archive;
}

function createFakeBunArchive(tmpDir, { target = 'linux-x64' } = {}) {
  const fakeBunDir = path.join(
    tmpDir,
    target === 'win-x64' ? 'bun-windows-x64' : 'bun-linux-x64',
  );
  const binary =
    target === 'win-x64'
      ? path.join(fakeBunDir, 'bun.exe')
      : path.join(fakeBunDir, 'bin', 'bun');
  mkdirSync(path.dirname(binary), { recursive: true });
  writeFileSync(binary, '#!/usr/bin/env sh\necho 1.3.14\n');
  chmodSync(binary, 0o755);
  if (target === 'win-x64') {
    const archive = path.join(tmpDir, 'bun-windows-x64.zip');
    createZipForTest(archive, tmpDir, path.basename(fakeBunDir));
    return archive;
  }

  const archive = path.join(tmpDir, 'bun-linux-x64.tar.gz');
  execFileSync(
    'tar',
    ['-czf', archive, '-C', tmpDir, path.basename(fakeBunDir)],
    {
      env: { ...process.env, LC_ALL: 'C' },
      stdio: 'ignore',
    },
  );
  return archive;
}

function createBadUnixNodeArchive(tmpDir) {
  const fakeRuntimeDir = path.join(tmpDir, 'not-node');
  mkdirSync(fakeRuntimeDir, { recursive: true });
  writeFileSync(path.join(fakeRuntimeDir, 'README.txt'), 'not node\n');

  const archive = path.join(tmpDir, 'bad-runtime.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', tmpDir, 'not-node'], {
    env: { ...process.env, LC_ALL: 'C' },
    stdio: 'ignore',
  });
  return archive;
}

function createBadWindowsNodeArchive(tmpDir) {
  const fakeRuntimeDir = path.join(tmpDir, 'not-node');
  mkdirSync(fakeRuntimeDir, { recursive: true });
  writeFileSync(path.join(fakeRuntimeDir, 'README.txt'), 'not node\n');

  const archive = path.join(tmpDir, 'bad-runtime.zip');
  createZipForTest(archive, tmpDir, path.basename(fakeRuntimeDir));
  return archive;
}

function createFakeWindowsNodeArchive(tmpDir) {
  const fakeNodeDir = path.join(tmpDir, 'node-v22.0.0-win-x64');
  mkdirSync(fakeNodeDir, { recursive: true });
  writeFileSync(path.join(fakeNodeDir, 'node.exe'), 'fake node.exe\n');

  const archive = path.join(tmpDir, 'node-v22.0.0-win-x64.zip');
  createZipForTest(archive, tmpDir, path.basename(fakeNodeDir));
  return archive;
}

function createFakeWindowsStandaloneArchive(tmpDir) {
  const packageRoot = path.join(tmpDir, 'qwen-code');
  const outDir = path.join(tmpDir, 'out');
  mkdirSync(path.join(packageRoot, 'bin'), { recursive: true });
  mkdirSync(path.join(packageRoot, 'node'), { recursive: true });
  mkdirSync(outDir, { recursive: true });

  writeFileSync(
    path.join(packageRoot, 'bin', 'qwen.cmd'),
    ['@echo off', 'echo 0.0.0-smoke', ''].join('\r\n'),
  );
  writeFileSync(path.join(packageRoot, 'node', 'node.exe'), 'fake node.exe\n');
  writeFileSync(
    path.join(packageRoot, 'manifest.json'),
    JSON.stringify({ name: '@qwen-code/qwen-code', target: 'win-x64' }),
  );

  const archive = path.join(outDir, 'qwen-code-win-x64.zip');
  createZipForTest(archive, tmpDir, path.basename(packageRoot));
  writeChecksumFile(outDir, path.basename(archive));
  return archive;
}

function createFakeWindowsStandaloneInstall(installRoot) {
  const installDir = path.join(installRoot, 'qwen-code');
  const installBinDir = path.join(installRoot, 'bin');
  mkdirSync(path.join(installDir, 'bin'), { recursive: true });
  mkdirSync(path.join(installDir, 'node'), { recursive: true });
  mkdirSync(installBinDir, { recursive: true });

  writeFileSync(
    path.join(installDir, 'manifest.json'),
    JSON.stringify({ name: '@qwen-code/qwen-code', target: 'win-x64' }),
  );
  writeFileSync(
    path.join(installDir, 'bin', 'qwen.cmd'),
    ['@echo off', 'echo 0.0.0-smoke', ''].join('\r\n'),
  );
  writeFileSync(path.join(installDir, 'node', 'node.exe'), 'fake node.exe\n');
  writeFileSync(
    path.join(installBinDir, 'qwen.cmd'),
    ['@echo off', `"${path.join(installDir, 'bin', 'qwen.cmd')}" %*`, ''].join(
      '\r\n',
    ),
  );
}

function createFakeWindowsNpmTools(fakeBin) {
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(
    path.join(fakeBin, 'node.cmd'),
    ['@echo off', 'if "%~1"=="-p" echo 22.0.0', 'exit /b 0', ''].join('\r\n'),
  );
  writeFileSync(
    path.join(fakeBin, 'npm.cmd'),
    [
      '@echo off',
      'if "%~1"=="-v" echo 10.0.0 & exit /b 0',
      'if "%~1"=="prefix" echo %QWEN_FAKE_NPM_PREFIX% & exit /b 0',
      'if "%~1"=="install" echo %* > "%QWEN_FAKE_NPM_LOG%" & exit /b 0',
      'exit /b 0',
      '',
    ].join('\r\n'),
  );
  writeFileSync(
    path.join(fakeBin, 'qwen.cmd'),
    ['@echo off', 'echo 0.0.0-npm', ''].join('\r\n'),
  );
}

function createFakeWindowsCurlCommand(fakeBin) {
  mkdirSync(fakeBin, { recursive: true });
  const outputPath = path.join(fakeBin, 'curl.cmd');
  writeFileSync(
    outputPath,
    [
      '@echo off',
      'setlocal EnableExtensions EnableDelayedExpansion',
      'set "destination="',
      'set "url="',
      ':parse_args',
      'if "%~1"=="" goto done_parse',
      'set "arg=%~1"',
      'if "!arg:~0,1!"=="-" (',
      '  if /i "!arg!"=="-o" (',
      '    set "destination=%~2"',
      '    shift',
      '    shift',
      '    goto parse_args',
      '  )',
      '  if /i "!arg!"=="--output" (',
      '    set "destination=%~2"',
      '    shift',
      '    shift',
      '    goto parse_args',
      '  )',
      '  if not "!arg:~0,2!"=="--" if /i "!arg:~-1!"=="o" (',
      '    set "destination=%~2"',
      '    shift',
      '    shift',
      '    goto parse_args',
      '  )',
      '  shift',
      '  goto parse_args',
      ')',
      'if /i "!arg:~0,4!"=="http" set "url=!arg!"',
      'shift',
      'goto parse_args',
      ':done_parse',
      '>>"%QWEN_FAKE_CURL_LOG%" echo(!url!',
      'if "!url!"=="" echo missing url or destination 1>&2 & exit /b 2',
      'if "!destination!"=="" echo missing url or destination 1>&2 & exit /b 2',
      'echo(!url! | findstr /I /C:"/releases/qwen-code/latest/VERSION" >nul && (',
      '  > "!destination!" echo 0.0.0',
      '  exit /b 0',
      ')',
      'echo(!url! | findstr /I /C:"/releases/qwen-code/v0.0.0/qwen-code-win-x64.zip" >nul && (',
      '  copy /Y "%QWEN_FAKE_ARCHIVE%" "!destination!" >nul',
      '  exit /b 0',
      ')',
      'echo(!url! | findstr /I /C:"/releases/qwen-code/v0.0.0/SHA256SUMS" >nul && (',
      '  copy /Y "%QWEN_FAKE_SHA256SUMS%" "!destination!" >nul',
      '  exit /b 0',
      ')',
      'echo unexpected url: !url! 1>&2',
      'exit /b 22',
      '',
    ].join('\r\n'),
  );
  return outputPath;
}

function prependWindowsPath(directory) {
  const pathKey =
    Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ||
    'Path';
  const value = `${directory};${process.env[pathKey] || ''}`;
  return {
    PATH: value,
    Path: value,
    [pathKey]: value,
  };
}

function createZipForTest(archive, cwd, entry) {
  if (process.platform === 'win32') {
    execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        'Compress-Archive -LiteralPath $env:QWEN_TEST_ZIP_ENTRY -DestinationPath $env:QWEN_TEST_ZIP_ARCHIVE -Force',
      ],
      {
        env: {
          ...process.env,
          QWEN_TEST_ZIP_ENTRY: path.join(cwd, entry),
          QWEN_TEST_ZIP_ARCHIVE: archive,
        },
        stdio: 'ignore',
      },
    );
    return;
  }

  execFileSync('zip', ['-qr', archive, entry], {
    cwd,
    stdio: 'ignore',
  });
}

function extractZipForTest(archive, destination) {
  if (process.platform === 'win32') {
    execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        'Expand-Archive -LiteralPath $env:QWEN_TEST_ZIP_ARCHIVE -DestinationPath $env:QWEN_TEST_ZIP_DESTINATION -Force',
      ],
      {
        env: {
          ...process.env,
          QWEN_TEST_ZIP_ARCHIVE: archive,
          QWEN_TEST_ZIP_DESTINATION: destination,
        },
        stdio: 'ignore',
      },
    );
    return;
  }

  execFileSync('unzip', ['-q', archive, '-d', destination], {
    stdio: 'ignore',
  });
}

function packageFakeStandalone(
  tmpDir,
  nodeArchiveOptions = {},
  {
    nativeModulesDir,
    env,
    target = 'linux-x64',
    nodeArchive,
    runtime = 'node',
  } = {},
) {
  const outDir = path.join(tmpDir, 'out');
  mkdirSync(outDir, { recursive: true });
  const args = [
    fixturePackager,
    '--target',
    target,
    '--node-archive',
    nodeArchive ||
      (runtime === 'bun'
        ? createFakeBunArchive(tmpDir)
        : createFakeNodeArchive(tmpDir, nodeArchiveOptions)),
    '--out-dir',
    outDir,
    '--version',
    '0.0.0-smoke',
  ];
  if (nativeModulesDir) {
    args.push('--native-modules-dir', nativeModulesDir);
  }
  if (runtime === 'bun') args.push('--runtime', runtime);
  execFileSync('node', args, {
    stdio: 'pipe',
    env: { ...process.env, ...env },
  });
  const extension = target === 'win-x64' ? 'zip' : 'tar.gz';
  const flavor = runtime === 'bun' ? '-opentui-preview' : '';
  return path.join(outDir, `qwen-code-${target}${flavor}.${extension}`);
}

function createFakeClipboardModules(tmpDir, nativePackages) {
  const modulesDir = path.join(tmpDir, 'clipboard-modules');
  const clipboardDir = path.join(modulesDir, '@teddyzhu', 'clipboard');
  mkdirSync(clipboardDir, { recursive: true });
  writeFileSync(
    path.join(clipboardDir, 'package.json'),
    JSON.stringify({ name: '@teddyzhu/clipboard', version: '0.0.5' }),
  );
  writeFileSync(path.join(clipboardDir, 'index.js'), 'module.exports = {};\n');

  for (const packageName of nativePackages) {
    const packageDir = path.join(modulesDir, packageName);
    const binaryName = packageName.replace(
      '@teddyzhu/clipboard-',
      'clipboard.',
    );
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(
      path.join(packageDir, 'package.json'),
      JSON.stringify({ name: packageName, version: '0.0.5' }),
    );
    writeFileSync(path.join(packageDir, `${binaryName}.node`), 'native\n');
  }

  return modulesDir;
}

// The clipboard packages are mandatory for --native-modules-dir, and the
// node-pty prebuild comes from the same directory, so both live here. The
// .pdb files model the win-x64 prebuild package's payload. `prebuildDirName`
// is the prebuildify platform-arch name, which differs from the target name on
// Windows: --target win-x64 stages node-pty-win32-x64/prebuilds/win32-x64.
function createFakeNodePtyModules(
  tmpDir,
  {
    prebuildDirName = 'linux-x64',
    clipboard = '@teddyzhu/clipboard-linux-x64-gnu',
  } = {},
) {
  const modulesDir = createFakeClipboardModules(tmpDir, [clipboard]);
  const wrapperDir = path.join(modulesDir, '@lydell', 'node-pty');
  const prebuildPackageDir = path.join(
    modulesDir,
    '@lydell',
    `node-pty-${prebuildDirName}`,
  );
  const prebuildDir = path.join(
    prebuildPackageDir,
    'prebuilds',
    prebuildDirName,
  );

  mkdirSync(path.join(wrapperDir, 'lib'), { recursive: true });
  writeFileSync(
    path.join(wrapperDir, 'package.json'),
    JSON.stringify({ name: '@lydell/node-pty', version: '1.2.0-beta.10' }),
  );
  writeFileSync(
    path.join(wrapperDir, 'lib', 'index.js'),
    'module.exports = {};\n',
  );

  mkdirSync(prebuildDir, { recursive: true });
  writeFileSync(
    path.join(prebuildPackageDir, 'package.json'),
    JSON.stringify({
      name: `@lydell/node-pty-${prebuildDirName}`,
      version: '1.2.0-beta.10',
    }),
  );
  writeFileSync(path.join(prebuildDir, 'pty.node'), 'native\n');
  writeFileSync(path.join(prebuildDir, 'pty.pdb'), 'debug symbols\n');
  writeFileSync(path.join(prebuildDir, 'conpty.pdb'), 'debug symbols\n');

  return modulesDir;
}

// createFakeNodePtyModules minus the addon, so the packager sees a staged dir
// with valid clipboard packages but no prebuild to copy. Dropping only pty.node
// matters: copyClipboardAddon runs first and hard-fails on a staged dir that
// lacks them, while hasNativePrebuild() keys off a .node entry, so the leftover
// .pdb files do not satisfy it.
function createFakeNodePtyModulesWithoutAddon(tmpDir, options = {}) {
  const { prebuildDirName = 'linux-x64' } = options;
  const modulesDir = createFakeNodePtyModules(tmpDir, options);
  rmSync(
    path.join(
      modulesDir,
      '@lydell',
      `node-pty-${prebuildDirName}`,
      'prebuilds',
      prebuildDirName,
      'pty.node',
    ),
  );
  return modulesDir;
}

function runUnixInstaller(
  archive,
  installRoot,
  home,
  method = 'standalone',
  extraEnv = {},
) {
  mkdirSync(home, { recursive: true });
  try {
    return execFileSync(
      'bash',
      [
        'scripts/installation/install-qwen-standalone.sh',
        '--method',
        method,
        '--archive',
        archive,
        '--source',
        'smoke',
      ],
      {
        env: {
          ...process.env,
          HOME: home,
          QWEN_INSTALL_ROOT: installRoot,
          ...extraEnv,
        },
        stdio: 'pipe',
      },
    );
  } catch (error) {
    const processError = error;
    throw new Error(
      [
        processError.message,
        processError.stdout?.toString() || '',
        processError.stderr?.toString() || '',
      ].join('\n'),
    );
  }
}

function runUnixUninstaller(installRoot, home, extraEnv = {}) {
  mkdirSync(home, { recursive: true });
  try {
    return execFileSync(
      'bash',
      ['scripts/installation/uninstall-qwen-standalone.sh'],
      {
        env: {
          ...process.env,
          HOME: home,
          QWEN_INSTALL_ROOT: installRoot,
          ...extraEnv,
        },
        stdio: 'pipe',
      },
    );
  } catch (error) {
    const processError = error;
    throw new Error(
      [
        processError.message,
        processError.stdout?.toString() || '',
        processError.stderr?.toString() || '',
      ].join('\n'),
    );
  }
}

function runWindowsInstaller(
  archive,
  installRoot,
  home,
  method = 'standalone',
  extraEnv = {},
) {
  mkdirSync(home, { recursive: true });
  try {
    return runWindowsCommand(
      [
        `call "${path.resolve('scripts/installation/install-qwen-standalone.bat')}"`,
        '--method',
        method,
        '--archive',
        `"${archive}"`,
        '--source',
        'smoke',
      ].join(' '),
      {
        USERPROFILE: home,
        QWEN_INSTALL_ROOT: installRoot,
        ...extraEnv,
      },
    );
  } catch (error) {
    const processError = error;
    throw new Error(
      [
        processError.message,
        processError.stdout?.toString() || '',
        processError.stderr?.toString() || '',
      ].join('\n'),
    );
  }
}

function runWindowsCommand(command, env = {}) {
  const prepared = prepareWindowsCommand(command, env);
  try {
    return execFileSync(
      process.env.ComSpec || 'cmd.exe',
      ['/d', '/c', prepared.command],
      {
        env: {
          ...prepared.env,
        },
        stdio: 'pipe',
        // cmd.exe parses the command string itself; preserve quoted paths.
        windowsVerbatimArguments: true,
      },
    );
  } catch (error) {
    const processError = error;
    throw new Error(
      [
        processError.message,
        processError.stdout?.toString() || '',
        processError.stderr?.toString() || '',
      ].join('\n'),
    );
  }
}

function runWindowsPowerShellScript(scriptPath, args = [], env = {}) {
  try {
    return execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        path.resolve(scriptPath),
        ...args,
      ],
      {
        env: {
          ...process.env,
          ...env,
        },
        stdio: 'pipe',
      },
    );
  } catch (error) {
    const processError = error;
    throw new Error(
      [
        processError.message,
        processError.stdout?.toString() || '',
        processError.stderr?.toString() || '',
      ].join('\n'),
    );
  }
}

const WINDOWS_COMMAND_ENV_OVERRIDES = [
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_ARCHITEW6432',
  'PSModulePath',
];

function prepareWindowsCommand(command, env = {}, baseEnv = process.env) {
  // USERPROFILE does not isolate the account's persistent registry PATH.
  const commandEnv = { ...baseEnv, QWEN_NO_MODIFY_PATH: '1', ...env };
  const commandPrefix = [];

  for (const key of WINDOWS_COMMAND_ENV_OVERRIDES) {
    if (!Object.prototype.hasOwnProperty.call(env, key)) {
      continue;
    }

    for (const existingKey of Object.keys(commandEnv)) {
      if (existingKey.toLowerCase() === key.toLowerCase()) {
        delete commandEnv[existingKey];
      }
    }
    commandPrefix.push(`set "${key}=${env[key] ?? ''}"`);
  }

  return {
    command: [...commandPrefix, command].join(' && '),
    env: commandEnv,
  };
}

function captureFailure(action) {
  try {
    action();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('Expected command to fail.');
}

function expectNoStandaloneInstallSideEffects(installRoot, home) {
  const installDir = path.join(installRoot, 'qwen-code');
  const wrapper = path.join(installRoot, 'bin', 'qwen.cmd');
  const unexpectedPaths = [
    installDir,
    `${installDir}.new`,
    `${installDir}.old`,
    wrapper,
    `${wrapper}.new`,
    path.join(installDir, 'bin', 'qwen.cmd'),
    path.join(installDir, 'node', 'node.exe'),
    path.join(home, '.qwen', 'source.json'),
  ];
  for (const unexpectedPath of unexpectedPaths) {
    expect(existsSync(unexpectedPath), unexpectedPath).toBe(false);
  }
}

function readBatchRoutine(script, label) {
  const normalized = script.replaceAll('\r\n', '\n');
  const marker = `:${label}\n`;
  const labelMatch = new RegExp(`(?:^|\\n)${marker}`).exec(normalized);
  if (!labelMatch) throw new Error(`Batch label not found: ${label}`);
  const start = labelMatch.index + (labelMatch[0].startsWith('\n') ? 1 : 0);
  const rest = normalized.slice(start + marker.length);
  const nextLabel = /\n:[A-Za-z0-9_]+\n/.exec(rest);
  if (!nextLabel) throw new Error(`Next batch label not found after: ${label}`);
  return normalized.slice(start, start + marker.length + nextLabel.index);
}

function createSymlinkStandaloneArchive(tmpDir) {
  const packageRoot = path.join(tmpDir, 'malicious', 'qwen-code');
  mkdirSync(path.join(packageRoot, 'bin'), { recursive: true });
  mkdirSync(path.join(packageRoot, 'node', 'bin'), { recursive: true });
  symlinkSync('/usr/bin/env', path.join(packageRoot, 'bin', 'qwen'));
  writeFileSync(
    path.join(packageRoot, 'node', 'bin', 'node'),
    '#!/usr/bin/env sh\necho 0.0.0-smoke\n',
  );
  chmodSync(path.join(packageRoot, 'node', 'bin', 'node'), 0o755);
  writeFileSync(
    path.join(packageRoot, 'manifest.json'),
    JSON.stringify({ name: '@qwen-code/qwen-code', target: 'linux-x64' }),
  );

  const outDir = path.join(tmpDir, 'out');
  mkdirSync(outDir, { recursive: true });
  const archive = path.join(outDir, 'qwen-code-linux-x64.tar.gz');
  execFileSync(
    'tar',
    ['-czf', archive, '-C', path.dirname(packageRoot), 'qwen-code'],
    {
      env: { ...process.env, LC_ALL: 'C' },
      stdio: 'ignore',
    },
  );
  writeChecksumFile(outDir, path.basename(archive));
  return archive;
}

function createTraversalStandaloneArchive(tmpDir) {
  const maliciousRoot = path.join(tmpDir, 'malicious');
  const packageRoot = path.join(maliciousRoot, 'qwen-code');
  mkdirSync(path.join(packageRoot, 'bin'), { recursive: true });
  mkdirSync(path.join(packageRoot, 'node', 'bin'), { recursive: true });
  writeFileSync(
    path.join(packageRoot, 'bin', 'qwen'),
    '#!/usr/bin/env sh\necho 0.0.0-smoke\n',
  );
  chmodSync(path.join(packageRoot, 'bin', 'qwen'), 0o755);
  writeFileSync(
    path.join(packageRoot, 'node', 'bin', 'node'),
    '#!/usr/bin/env sh\necho 0.0.0-smoke\n',
  );
  chmodSync(path.join(packageRoot, 'node', 'bin', 'node'), 0o755);
  writeFileSync(
    path.join(packageRoot, 'manifest.json'),
    JSON.stringify({ name: '@qwen-code/qwen-code', target: 'linux-x64' }),
  );
  writeFileSync(path.join(tmpDir, 'qwen-slip'), 'path traversal\n');

  const outDir = path.join(tmpDir, 'out');
  mkdirSync(outDir, { recursive: true });
  const archive = path.join(outDir, 'qwen-code-linux-x64.zip');
  execFileSync('zip', ['-qr', archive, 'qwen-code', '../qwen-slip'], {
    cwd: maliciousRoot,
    stdio: 'ignore',
  });
  writeChecksumFile(outDir, path.basename(archive));
  return archive;
}

function writeChecksumFile(outDir, archiveName) {
  const archive = path.join(outDir, archiveName);
  const hash = crypto
    .createHash('sha256')
    .update(readFileSync(archive))
    .digest('hex');
  writeFileSync(path.join(outDir, 'SHA256SUMS'), `${hash}  ${archiveName}\n`);
}

function writeStandaloneReleaseAssets(outDir, archiveNames) {
  mkdirSync(outDir, { recursive: true });
  for (const assetName of archiveNames) {
    writeFileSync(path.join(outDir, assetName), `${assetName}\n`);
  }
  writeStandaloneReleaseChecksums(outDir, archiveNames);
}

function writeStandaloneReleaseChecksums(outDir, archiveNames) {
  const lines = archiveNames.map((assetName) => {
    const filePath = path.join(outDir, assetName);
    const hash = existsSync(filePath)
      ? crypto.createHash('sha256').update(readFileSync(filePath)).digest('hex')
      : 'a'.repeat(64);
    return `${hash}  ${assetName}`;
  });
  writeFileSync(path.join(outDir, 'SHA256SUMS'), `${lines.join('\n')}\n`);
}

function placeholderChecksumContent(archiveNames) {
  return `${archiveNames
    .map(
      (assetName) =>
        `${crypto
          .createHash('sha256')
          .update(`${assetName}\n`)
          .digest('hex')}  ${assetName}`,
    )
    .join('\n')}\n`;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
