// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildPreviewBridgeScript,
  PREVIEW_BRIDGE_CHANNEL,
} from './preview-bridge.js';

const HOST_ORIGIN = 'http://127.0.0.1:49152';
const NONCE = 'nonce-abc';

interface PostedMessage {
  type: string;
  payload: Record<string, unknown>;
}

type Handler = (event: unknown) => void;

const SENSITIVE_MARKUP = `
  <form id="login">
    <input type="hidden" name="csrf" value="csrf-secret-token" />
    <input type="password" name="pw" value="prefilled-password" />
    <div data-sensitive>card 4111 1111 1111 1111</div>
    <textarea data-sensitive>secret note</textarea>
    <button id="go">Submit</button>
  </form>
`;

const SECRETS = [
  'csrf-secret-token',
  'prefilled-password',
  'card 4111 1111 1111 1111',
  'secret note',
];

const NESTED_MARKUP = `
  <div id="vault" data-sensitive data-token="vault token" aria-label="vault label" title="vault title">
    <span id="card-field">card 4111 1111 1111 1111</span>
  </div>
  <input id="pw-field" type="password" aria-label="password label" value="prefilled-password" />
`;

// No whitespace inside the container: its textContent is then genuinely empty,
// which is what let ordinary inputs keep their value attributes.
const MARKED_INPUTS_ONLY =
  '<div id="billing" data-sensitive><input type="text" name="card" value="4111 1111 1111 1111" /><input type="text" name="cvc" value="999" /></div>';

/**
 * The bridge script runs inside the previewed page, so it is executed here
 * against a real jsdom document with a stubbed parent frame. jsdom has no
 * layout engine, hence the explicit elementFromPoint.
 */
function startInspectingPage(markup: string): {
  pick: (element: Element) => PostedMessage | undefined;
} {
  document.body.innerHTML = markup;
  const posted: PostedMessage[] = [];
  const handlers = new Map<string, Handler>();
  const parent = {
    postMessage: (message: PostedMessage) => {
      posted.push(message);
    },
  };
  const pageWindow = {
    self: {},
    top: {},
    parent,
    location: { href: 'http://localhost:55123/checkout' },
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: (type: string, handler: Handler) => {
      handlers.set(type, handler);
    },
  };

  new Function(
    'window',
    'document',
    'console',
    'history',
    'CSS',
    buildPreviewBridgeScript(HOST_ORIGIN, NONCE),
  )(
    pageWindow,
    document,
    { error: () => {}, warn: () => {} },
    { pushState: () => {}, replaceState: () => {} },
    { escape: (value: string) => value },
  );

  handlers.get('message')!({
    source: parent,
    origin: HOST_ORIGIN,
    data: {
      channel: PREVIEW_BRIDGE_CHANNEL,
      nonce: NONCE,
      type: 'set-inspect-mode',
      payload: { enabled: true },
    },
  });

  return {
    pick: (element: Element) => {
      document.elementFromPoint = () => element;
      handlers.get('click')!({
        clientX: 1,
        clientY: 1,
        shiftKey: false,
        preventDefault: () => {},
        stopPropagation: () => {},
        stopImmediatePropagation: () => {},
      });
      return posted.find((message) => message.type === 'element-picked');
    },
  };
}

describe('preview bridge page script redaction', () => {
  it('omits inert template contents from picks without changing the page', () => {
    const page = startInspectingPage(
      '<article>Visible<template><template><input type="hidden" value="private-value"></template><span data-sensitive>private-text</span></template></article>',
    );
    const article = document.querySelector('article')!;
    const payload = page.pick(article)!.payload;
    expect(JSON.stringify(payload)).not.toContain('private-');
    expect(payload['outerHtmlSnippet']).toContain('Visible');
    expect(article.innerHTML).toContain('private-value');
  });

  it('keeps sensitive attributes out of the entire pick, including the selector', () => {
    const page = startInspectingPage(
      '<section data-sensitive id="private-parent"><img data-testid="private-test" alt="private-alt" class="private-class" role="private-role"></section>',
    );
    const image = document.querySelector('img')!;
    const payload = page.pick(image)!.payload;
    expect(JSON.stringify(payload)).not.toContain('private-');
    expect(document.querySelector(String(payload['selector']))).toBe(image);
  });

  it('redacts hidden, password and data-sensitive descendants of the picked element', () => {
    const page = startInspectingPage(SENSITIVE_MARKUP);
    const payload = page.pick(document.getElementById('login')!)!.payload;
    const snippet = String(payload['outerHtmlSnippet']);
    const textPreview = String(payload['textPreview']);

    expect(snippet).toContain('[REDACTED]');
    // Non-sensitive structure must survive, otherwise the snippet is useless.
    expect(snippet).toContain('<button id="go">Submit</button>');
    for (const secret of SECRETS) {
      expect(snippet).not.toContain(secret);
      expect(textPreview).not.toContain(secret);
    }
    expect(textPreview).toContain('Submit');
  });

  it('redacts a picked data-sensitive element that is not an input', () => {
    const page = startInspectingPage(SENSITIVE_MARKUP);
    const payload = page.pick(
      document.querySelector('textarea[data-sensitive]')!,
    )!.payload;

    expect(String(payload['outerHtmlSnippet'])).toContain('[REDACTED]');
    for (const secret of SECRETS) {
      expect(String(payload['outerHtmlSnippet'])).not.toContain(secret);
      expect(String(payload['textPreview'])).not.toContain(secret);
    }
  });

  it('redacts an ordinary descendant picked inside a data-sensitive container', () => {
    const page = startInspectingPage(NESTED_MARKUP);
    const payload = page.pick(document.getElementById('card-field')!)!.payload;

    expect(String(payload['textPreview'])).toBe('[REDACTED]');
    expect(String(payload['outerHtmlSnippet'])).toContain('[REDACTED]');
    expect(String(payload['outerHtmlSnippet'])).not.toContain(
      'card 4111 1111 1111 1111',
    );
  });

  it('redacts the accessible name lifted from a sensitive element', () => {
    const passwordPayload = startInspectingPage(NESTED_MARKUP).pick(
      document.getElementById('pw-field')!,
    )!.payload;
    const containerPayload = startInspectingPage(NESTED_MARKUP).pick(
      document.getElementById('vault')!,
    )!.payload;

    expect(passwordPayload['accessibleName']).toBe('[REDACTED]');
    expect(containerPayload['accessibleName']).toBe('[REDACTED]');
    for (const payload of [passwordPayload, containerPayload]) {
      const snippet = String(payload['outerHtmlSnippet']);
      expect(snippet).not.toContain('password label');
      expect(snippet).not.toContain('vault title');
      expect(snippet).not.toContain('vault token');
    }
  });

  it('redacts ordinary inputs in a marked container that has no text of its own', () => {
    const page = startInspectingPage(MARKED_INPUTS_ONLY);
    const payload = page.pick(document.getElementById('billing')!)!.payload;
    const snippet = String(payload['outerHtmlSnippet']);

    expect(snippet).toContain('[REDACTED]');
    expect(snippet).not.toContain('4111 1111 1111 1111');
    expect(snippet).not.toContain('999');
    expect(String(payload['textPreview'])).toBe('[REDACTED]');
  });
});
