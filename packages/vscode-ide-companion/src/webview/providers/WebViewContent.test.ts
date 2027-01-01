/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WebViewContent } from './WebViewContent.js';

// `vscode.env.language` is `readonly` in @types/vscode, so the tests mutate this
// holder instead of the namespace member. It has to be hoisted because the
// vi.mock factory runs at module load, before anything in this file.
const envMock = vi.hoisted(() => ({
  language: 'en',
  remoteName: undefined as string | undefined,
}));

vi.mock('vscode', () => ({
  env: envMock,
  Uri: {
    joinPath: vi.fn((_base: unknown, ...parts: string[]) => ({
      fsPath: `/ext/${parts.join('/')}`,
    })),
  },
}));

/**
 * Helper: create a minimal mock vscode.Webview
 */
function createMockWebview() {
  return {
    asWebviewUri: vi.fn((uri: { fsPath: string }) => {
      const toString = () => `https://webview/${uri.fsPath}`;
      return {
        toString,
        with: ({ query }: { query?: string } = {}) => ({
          toString: () => (query ? `${toString()}?${query}` : toString()),
        }),
      };
    }),
    cspSource: 'https://csp.source',
  };
}

describe('WebViewContent', () => {
  const fakeExtensionUri = { fsPath: '/ext' } as never;

  // envMock is shared across the whole file, so reset it or a test that sets a
  // language leaks into whatever runs next.
  beforeEach(() => {
    envMock.language = 'en';
    envMock.remoteName = undefined;
  });

  it('generates HTML when given a raw Webview', () => {
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('Qwen Code');
    expect(html).toContain(webview.cspSource);
    expect(webview.asWebviewUri).toHaveBeenCalled();
  });

  it('generates HTML when given a WebviewPanel (has .webview property)', () => {
    const webview = createMockWebview();
    const panel = { webview };

    const html = WebViewContent.generate(panel as never, fakeExtensionUri);

    expect(html).toContain('<!DOCTYPE html>');
    expect(webview.asWebviewUri).toHaveBeenCalled();
  });

  it('generates HTML when given a WebviewView (has .webview property)', () => {
    const webview = createMockWebview();
    const view = { webview, viewType: 'sidebar' };

    const html = WebViewContent.generate(view as never, fakeExtensionUri);

    expect(html).toContain('<!DOCTYPE html>');
    expect(webview.asWebviewUri).toHaveBeenCalled();
  });

  it('includes the script tag with the correct URI', () => {
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    expect(html).toContain('<script type="module" src=');
    expect(html).toContain('webview.js');
  });

  it('sets extension-uri data attribute on the body', () => {
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    expect(html).toContain('data-extension-uri=');
  });

  it('grants wasm-unsafe-eval to script-src unconditionally', () => {
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    expect(html).toContain("script-src https://csp.source 'wasm-unsafe-eval';");
  });

  it('allows only blob workers without broadening script execution', () => {
    const html = WebViewContent.generate(
      createMockWebview() as never,
      fakeExtensionUri,
    );
    expect(html).toContain('worker-src blob:;');
    expect(html).toContain("script-src https://csp.source 'wasm-unsafe-eval';");
    expect(html).toContain("default-src 'none';");
  });

  it('allows blob-backed artifact images and PDF previews', () => {
    const html = WebViewContent.generate(
      createMockWebview() as never,
      fakeExtensionUri,
    );

    // ArtifactPanel previews render through URL.createObjectURL (#9727), so
    // both the image element and the PDF iframe need blob: in the policy.
    expect(html).toContain('img-src https://csp.source data: blob:;');
    expect(html).toContain('frame-src blob:;');
  });

  it('allows the WebShell transcript to use its inlined fonts', () => {
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    expect(html).toContain('font-src data:;');
  });

  it('limits connect-src to the loopback in a local window', () => {
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    expect(html).toContain('connect-src http://127.0.0.1:* ws://127.0.0.1:*;');
  });

  it('grants the tunnelled localhost origins in a remote window', () => {
    envMock.remoteName = 'ssh-remote';
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    // The loopback pair stays alongside the tunnelled one: the extension host
    // is still co-located with the daemon.
    expect(html).toContain(
      'connect-src http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*;',
    );
  });

  it('fills the VS Code webview without inherited body padding', () => {
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    expect(html).toContain('html, body, #root {');
    expect(html).toContain('height: 100%;');
    expect(html).toContain('margin: 0;');
    expect(html).toContain('padding: 0;');
    expect(html).toContain('box-sizing: border-box;');
    expect(html).toContain('#root {\n      display: flex;');
  });

  it('does not set data-web-shell-transcript on the body', () => {
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    expect(html).not.toContain('data-web-shell-transcript');
  });

  it('injects the VS Code locale into the html lang attribute', () => {
    envMock.language = 'zh-cn';
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    expect(html).toContain('<html lang="zh-cn">');
  });

  it('falls back to en when the VS Code locale is empty', () => {
    envMock.language = '';
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    expect(html).toContain('<html lang="en">');
  });

  it('escapes the language value in the html lang attribute', () => {
    envMock.language = '"><script>alert(1)</script>';
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    expect(html).toContain(
      '<html lang="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;">',
    );
    expect(html).not.toContain('<html lang=""><script>');
  });
});
