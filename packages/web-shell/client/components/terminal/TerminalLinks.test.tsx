/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import type { Terminal } from '@xterm/xterm';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { isLocalDaemon } from '../../config/daemon';
import { I18nProvider } from '../../i18n';
import type { DaemonCapabilities } from '@qwen-code/sdk/daemon';
import {
  TerminalLinks,
  terminalLinks,
  type TerminalLinkActions,
} from './TerminalLinks';

vi.mock('../../config/daemon', async (original) => ({
  ...(await original<typeof import('../../config/daemon')>()),
  isLocalDaemon: vi.fn(),
}));

const openWeb = vi.fn();
const openFile = vi.fn();
const getSelection = vi.fn();
const term = { getSelection } as unknown as Terminal;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.mocked(isLocalDaemon).mockReturnValue(true);
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function render(
  selection: string,
  overrides: Partial<TerminalLinkActions> = {},
) {
  getSelection.mockReturnValue(selection);
  act(() =>
    root.render(
      <I18nProvider language="en">
        <TerminalLinks
          selection={selection}
          term={term}
          links={{
            baseUrl: 'http://localhost:4171',
            cwd: '/work',
            remote: false,
            openWeb,
            openFile,
            ...overrides,
          }}
        />
      </I18nProvider>,
    ),
  );
  expect(openFile).not.toHaveBeenCalled();
  expect(openWeb).not.toHaveBeenCalled();
  return host.querySelector('button');
}

it('shows the workspace interpretation and opens the current selection only', () => {
  const button = render('./src/文件.ts:20:7')!;
  expect(button.textContent).toContain('/work/src/文件.ts:20:7');
  getSelection.mockReturnValue('other');
  button.click();
  expect(openFile).not.toHaveBeenCalled();
  getSelection.mockReturnValue('./src/文件.ts:20:7');
  button.click();
  expect(openFile).toHaveBeenCalledExactlyOnceWith('src/文件.ts', {
    line: 20,
    column: 7,
  });
});

it.each([
  ['/work/src/a.ts:9', '/work', 'src/a.ts', { line: 9 }],
  ['C:\\work\\a.ts', 'C:\\work', 'a.ts', undefined],
  ['src\\a.ts', 'C:\\work', 'src/a.ts', undefined],
  ['src\\a.ts:12', '\\\\server\\share\\repo', 'src/a.ts', { line: 12 }],
  ['127.ts:12', '/work', '127.ts', { line: 12 }],
  ['c:\\repo\\src\\a.ts', 'C:\\Repo', 'src/a.ts', undefined],
  ['README.md', '/work', 'README.md', undefined],
  ['src/Makefile', '/work', 'src/Makefile', undefined],
  [
    'app/routes/users.$id.tsx:120',
    '/work',
    'app/routes/users.$id.tsx',
    { line: 120 },
  ],
  ['pages/[id]/page.tsx:4', '/work', 'pages/[id]/page.tsx', { line: 4 }],
] as const)(
  'resolves %s without passing positions in paths',
  (text, cwd, path, location) => {
    render(text, { cwd })!.click();
    expect(openFile).toHaveBeenCalledWith(path, location);
  },
);

it('requires the same trusted owner and file root and forwards scoped preview identity', () => {
  const owner = { cwd: '/work', id: 'w', trusted: true, primary: false };
  const capabilities: DaemonCapabilities = {
    v: 1,
    mode: 'http-bridge',
    modelServices: [],
    features: [],
    workspaceCwd: '/main',
    workspaces: [owner],
  };
  const workspace = { baseUrl: window.location.origin, capabilities };
  const scope = {
    cwd: '/work',
    workspaceCwd: '/work',
    workspaceId: 'w',
    id: 'files:w',
    writable: false,
  };
  expect(
    terminalLinks(workspace, undefined, scope, openFile, openWeb),
  ).toBeUndefined();
  expect(
    terminalLinks(workspace, '/work', { ...scope, cwd: '/other' }, openFile),
  ).toBeUndefined();
  expect(
    terminalLinks(
      workspace,
      '/work',
      { ...scope, workspaceId: 'other' },
      openFile,
      openWeb,
    )?.openFile,
  ).toBeUndefined();
  const links = terminalLinks(workspace, '/work', scope, openFile)!;
  expect(links.remote).toBe(false);
  links.openFile!('a.ts', { line: 7 });
  expect(openFile).toHaveBeenCalledExactlyOnceWith(
    'a.ts',
    '/work',
    'w',
    'files:w',
    { line: 7 },
  );
  capabilities.workspaces = [
    { ...owner, ssh: { host: 'remote.example', directory: '/work' } },
  ];
  expect(
    terminalLinks(workspace, '/work', null, openFile, openWeb)?.remote,
  ).toBe(true);
  capabilities.workspaces = [owner, owner];
  expect(
    terminalLinks(workspace, '/work', scope, openFile, openWeb),
  ).toBeUndefined();
});

it('resolves SSH workspace file links against the remote directory', () => {
  const owner = {
    cwd: '/local-mirror',
    id: 'w',
    trusted: true,
    primary: false,
  };
  const capabilities: DaemonCapabilities = {
    v: 1,
    mode: 'http-bridge',
    modelServices: [],
    features: [],
    workspaceCwd: '/main',
    workspaces: [
      { cwd: '/main', id: 'primary', primary: true, trusted: true },
      {
        ...owner,
        ssh: { host: 'remote.example', directory: '/srv/app' },
      },
    ],
  };
  const workspace = { baseUrl: window.location.origin, capabilities };
  const scope = {
    cwd: '/local-mirror',
    workspaceCwd: '/local-mirror',
    workspaceId: 'w',
    id: 'files:w',
    writable: false,
  };
  const links = terminalLinks(workspace, '/local-mirror', scope, openFile)!;
  expect(links.cwd).toBe('/local-mirror');
  expect(links.fileRoot).toBe('/srv/app');
  expect(links.remote).toBe(true);
  links.openFile!('src/a.ts', { line: 4 });
  expect(openFile).toHaveBeenCalledExactlyOnceWith(
    'src/a.ts',
    '/local-mirror',
    'w',
    'files:w',
    { line: 4 },
  );
});

it('labels and resolves SSH targets from the remote ssh directory', () => {
  const overrides = {
    cwd: '/local-mirror',
    fileRoot: '/srv/app',
    remote: true,
  };
  const relative = render('src/a.ts:12:3', overrides)!;
  expect(relative.textContent).toContain('/srv/app/src/a.ts:12:3');
  relative.click();
  expect(openFile).toHaveBeenCalledExactlyOnceWith('src/a.ts', {
    line: 12,
    column: 3,
  });
  openFile.mockClear();
  const absolute = render('/srv/app/src/a.ts:12', overrides)!;
  expect(absolute.textContent).toContain('/srv/app/src/a.ts:12');
  absolute.click();
  expect(openFile).toHaveBeenCalledExactlyOnceWith('src/a.ts', { line: 12 });
  openFile.mockClear();
  expect(render('/etc/passwd', overrides)).toBeNull();
});

it('does not infer missing roots or capabilities', () => {
  expect(render('a.ts', { cwd: '' })).toBeNull();
  expect(render('a.ts', { cwd: 'display' })).toBeNull();
  expect(render('a.ts', { openFile: undefined })).toBeNull();
  expect(render('https://example.org', { openWeb: undefined })).toBeNull();
});

it.each([
  '../a.ts',
  '/worker/a.ts',
  '~/a.ts',
  'a.ts:0',
  'a.ts:1:0',
  'a.ts\nb.ts',
  'a.ts b.ts',
  'text',
  'javascript:alert(1)',
  'file:///work/a.ts',
  'https://user:pass@example.org',
  window.location.href,
  'http://127.0.0.1:4171',
  '//example.org/a.ts',
  '\\\\server\\share.ts:12',
  'http://bad:99999',
  'src/\u202efile.ts',
  'localhost:5173',
  'localhost.:5173',
  'localhost.localdomain:3000',
  'ip6-localhost:3000',
  'localhost4.localdomain4:3000',
  '127.0.0.1:3000',
  '127.0.0.1.:3000',
  '127.1:3000',
  '2130706433:3000',
  '0x7f000001:3000',
  '127.0.0.1',
  '0.0.0.0',
  'app.localhost:5173',
  'api.example.com:8080',
  'example.com:8080',
  'v1.2.3',
  'v1.2.3:4',
  '[1/4]',
  '[1/4]:12',
])('ignores %s', (text) => {
  expect(render(text)).toBeNull();
});

it('offers bare source files only through the closed extension set', () => {
  for (const text of ['README.md', 'main.ts:4', 'package.json']) {
    expect(render(text)).not.toBeNull();
    vi.clearAllMocks();
  }
});

it('keeps POSIX containment case-sensitive', () => {
  expect(render('/work/Repo/a.ts', { cwd: '/work/repo' })).toBeNull();
});

it('rejects drive-relative targets under Windows and UNC roots', () => {
  expect(render('C:123', { cwd: 'C:\\work' })).toBeNull();
  expect(render('C:12:34', { cwd: 'C:\\work' })).toBeNull();
  expect(render('C:foo\\a.ts', { cwd: 'C:\\work' })).toBeNull();
  expect(render('C:123', { cwd: '\\\\server\\share\\repo' })).toBeNull();
});

it('keeps POSIX single-letter filenames with line suffixes', () => {
  const button = render('x:12')!;
  expect(button.textContent).toContain('/work/x:12');
  button.click();
  expect(openFile).toHaveBeenCalledExactlyOnceWith('x', { line: 12 });
});

it('keeps public 127-prefixed hostnames allowed for remote workspaces', () => {
  const url = 'http://127.example.com:3000';
  render(url, { remote: true })!.click();
  expect(openWeb).toHaveBeenCalledExactlyOnceWith(`${url}/`);
});

it('formats Windows and UNC file labels with matching separators', () => {
  const win = render('src\\a.ts:12', { cwd: 'C:\\work' })!;
  expect(win.textContent).toContain('C:\\work\\src\\a.ts:12');
  const unc = render('src\\a.ts', { cwd: '\\\\server\\share\\repo' })!;
  expect(unc.textContent).toContain('\\\\server\\share\\repo\\src\\a.ts');
});

it.each([
  'localhost.localdomain:4171',
  'ip6-localhost:4171',
  'localhost4.localdomain4:4171',
])('rejects the protected daemon origin through local alias %s', (host) => {
  expect(render(`http://${host}`)).toBeNull();
});

it.each([
  ['src/foo\\bar.ts:12', '/work', 'src/foo\\bar.ts'],
  ['/work\\/src/foo\\bar.ts:12', '/work\\', 'src/foo\\bar.ts'],
  ['\\a.ts:12', '/work', '\\a.ts'],
])('preserves POSIX backslashes in %s', (text, cwd, path) => {
  const button = render(text, { cwd })!;
  expect(button.textContent).toContain(`${cwd}/${path}:12`);
  button.click();
  expect(openFile).toHaveBeenCalledExactlyOnceWith(path, {
    line: 12,
  });
});

it('keeps public HTTPS query and fragment for a remote workspace', () => {
  const url = 'https://example.org/a?q=1#frag';
  render(url, { remote: true })!.click();
  expect(openWeb).toHaveBeenCalledExactlyOnceWith(url);
});

it.each([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'localhost4.localdomain4',
  'localhost6.localdomain6',
  '127.1',
  '127.0.0.2',
  'app.localhost',
  '0.0.0.0',
  'host.docker.internal',
])('does not map remote %s onto this browser', (host) => {
  const url = `http://${host}:31857`;
  expect(render(url, { remote: true })).toBeNull();
  expect(render(url, { baseUrl: 'https://remote.example.org' })).toBeNull();
  vi.mocked(isLocalDaemon).mockReturnValue(false);
  expect(render(url)).toBeNull();
});

it('uses the preview callback for a local development server', () => {
  render('http://localhost:31857')!.click();
  expect(openWeb).toHaveBeenCalledExactlyOnceWith('http://localhost:31857/');
});
