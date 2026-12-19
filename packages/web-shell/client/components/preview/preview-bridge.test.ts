import { describe, expect, it } from 'vitest';
import {
  MAX_PREVIEW_DIAGNOSTICS,
  PREVIEW_BRIDGE_CHANNEL,
  appendPreviewDiagnostic,
  formatDiagnosticsForComposer,
  formatPickedElementForComposer,
  isLoopbackPreviewUrl,
  parsePreviewBridgeMessage,
  type PreviewDiagnosticEvent,
} from './preview-bridge';

describe('preview-bridge helpers', () => {
  it('identifies loopback preview URLs accurately', () => {
    expect(isLoopbackPreviewUrl(new URL('http://localhost:3000/'))).toBe(true);
    expect(isLoopbackPreviewUrl(new URL('http://127.0.0.1:5173/'))).toBe(true);
    expect(isLoopbackPreviewUrl(new URL('http://127.0.1.1:8080/'))).toBe(true);
    expect(isLoopbackPreviewUrl(new URL('https://example.com/'))).toBe(false);
    expect(isLoopbackPreviewUrl(new URL('http://192.168.1.5:3000/'))).toBe(
      false,
    );
  });

  it('accepts only postMessage events matching origin, source, channel, and nonce', () => {
    const source = {} as MessageEventSource;
    const otherSource = {} as MessageEventSource;
    const valid = {
      origin: 'http://localhost:54321',
      source,
      data: {
        channel: PREVIEW_BRIDGE_CHANNEL,
        nonce: 'abc123',
        type: 'bridge-ready',
        payload: { href: 'http://localhost:54321/', title: 'App' },
      },
    };

    expect(
      parsePreviewBridgeMessage(
        valid,
        'http://localhost:54321',
        'abc123',
        source,
      ),
    ).toEqual({
      type: 'bridge-ready',
      payload: { href: 'http://localhost:54321/', title: 'App' },
    });
    expect(
      parsePreviewBridgeMessage(
        valid,
        'http://localhost:9999',
        'abc123',
        source,
      ),
    ).toBeUndefined();
    expect(
      parsePreviewBridgeMessage(
        valid,
        'http://localhost:54321',
        'wrong-nonce',
        source,
      ),
    ).toBeUndefined();
    expect(
      parsePreviewBridgeMessage(
        valid,
        'http://localhost:54321',
        'abc123',
        otherSource,
      ),
    ).toBeUndefined();
  });

  it('rejects payloads whose fields do not match the declared shape', () => {
    const source = {} as MessageEventSource;
    const parse = (payload: unknown, type = 'element-picked') =>
      parsePreviewBridgeMessage(
        {
          origin: 'http://localhost:54321',
          source,
          data: {
            channel: PREVIEW_BRIDGE_CHANNEL,
            nonce: 'abc123',
            type,
            payload,
          },
        },
        'http://localhost:54321',
        'abc123',
        source,
      );
    const picked = {
      url: 'http://localhost:54321/settings',
      selector: '#save-btn',
      tagName: 'button',
      textPreview: 'Save',
      outerHtmlSnippet: '<button id="save-btn">Save</button>',
      bounds: { x: 10, y: 20, width: 120, height: 36 },
      viewport: { width: 1280, height: 800 },
    };

    expect(parse(picked)).toEqual({ type: 'element-picked', payload: picked });
    expect(parse({ ...picked, bounds: undefined })).toBeUndefined();
    expect(
      parse({ ...picked, bounds: { x: 10, y: 20, width: 120 } }),
    ).toBeUndefined();
    expect(parse({ ...picked, selector: 42 })).toBeUndefined();
    expect(parse({ ...picked, textPreview: 'x'.repeat(5000) })).toBeUndefined();
    expect(parse(picked, 'not-a-bridge-type')).toBeUndefined();
    expect(parse(undefined)).toBeUndefined();
    expect(
      parse({ href: 'http://localhost:54321/' }, 'bridge-ready'),
    ).toBeUndefined();
    expect(
      parse({ href: 7, title: 'App' }, 'navigation-changed'),
    ).toBeUndefined();
    expect(parse({ enabled: 'yes' }, 'inspect-mode-changed')).toBeUndefined();
    expect(parse({ enabled: true }, 'inspect-mode-changed')).toBeUndefined();
    expect(parse({ enabled: false }, 'inspect-mode-changed')).toEqual({
      type: 'inspect-mode-changed',
      payload: { enabled: false },
    });
    expect(
      parse(
        { id: 'd-1', kind: 'console-log', timestamp: 1, message: 'x' },
        'diagnostic-event',
      ),
    ).toBeUndefined();
    expect(
      parse(
        { id: 'd-1', kind: 'console-error', timestamp: 'now', message: 'x' },
        'diagnostic-event',
      ),
    ).toBeUndefined();
  });

  it('caps the diagnostics ring buffer at MAX_PREVIEW_DIAGNOSTICS', () => {
    let list: PreviewDiagnosticEvent[] = [];
    for (let i = 0; i < MAX_PREVIEW_DIAGNOSTICS + 10; i += 1) {
      list = appendPreviewDiagnostic(list, {
        id: `d-${i}`,
        kind: 'console-error',
        timestamp: i,
        message: `err ${i}`,
      });
    }
    expect(list).toHaveLength(MAX_PREVIEW_DIAGNOSTICS);
    expect(list[0]?.id).toBe('d-10');
    expect(list.at(-1)?.id).toBe(`d-${MAX_PREVIEW_DIAGNOSTICS + 9}`);
  });

  it('formats picked elements and diagnostics cleanly for the composer', () => {
    const picked = formatPickedElementForComposer(
      {
        url: 'http://localhost:54321/settings',
        selector: '#save-btn',
        tagName: 'button',
        role: 'button',
        accessibleName: 'Save changes',
        textPreview: 'Save',
        outerHtmlSnippet: '<button id="save-btn">Save</button>',
        bounds: { x: 10, y: 20, width: 120, height: 36 },
        viewport: { width: 1280, height: 800 },
      },
      'http://localhost:3000/settings',
    );
    expect(picked).toContain('[Web Preview Element]');
    expect(picked).toContain('http://localhost:3000/settings');
    expect(picked).toContain('`#save-btn`');
    expect(picked).toContain('<button id="save-btn">Save</button>');

    const diag = formatDiagnosticsForComposer(
      [
        {
          id: 'd-1',
          kind: 'runtime-error',
          timestamp: 1,
          message: 'TypeError: cannot read properties of undefined',
          stack: 'TypeError\n  at App.tsx:42',
        },
      ],
      'http://localhost:3000/',
    );
    expect(diag).toContain('[Web Preview Console Diagnostics (1)]');
    expect(diag).toContain('[runtime-error] TypeError');
    expect(diag).toContain('App.tsx:42');
  });
});
