/**
 * @vitest-environment jsdom
 */
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  TranscriptRenderModeProvider,
  type TranscriptRenderMode,
} from '../../transcriptRenderMode';
import {
  ImageProxyContext,
  isSameSiteOrigin,
  type ImageProxyConfig,
} from './image-proxy-auth';
import { Markdown } from './Markdown';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const originalCreateObjectURL = Object.getOwnPropertyDescriptor(
  URL,
  'createObjectURL',
);
const originalRevokeObjectURL = Object.getOwnPropertyDescriptor(
  URL,
  'revokeObjectURL',
);

afterEach(() => {
  vi.restoreAllMocks();
  if (originalCreateObjectURL) {
    Object.defineProperty(URL, 'createObjectURL', originalCreateObjectURL);
  } else {
    Reflect.deleteProperty(URL, 'createObjectURL');
  }
  if (originalRevokeObjectURL) {
    Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectURL);
  } else {
    Reflect.deleteProperty(URL, 'revokeObjectURL');
  }
});

function stubObjectUrls() {
  let seq = 0;
  const createObjectURL = vi.fn(() => `blob:test-image-${++seq}`);
  const revokeObjectURL = vi.fn();
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: createObjectURL,
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    writable: true,
    value: revokeObjectURL,
  });
  return { createObjectURL, revokeObjectURL };
}

function renderMd(
  content: string,
  mode: TranscriptRenderMode = 'interactive',
  proxyConfig?: ImageProxyConfig,
  assistant = false,
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (nextContent: string, nextConfig?: ImageProxyConfig) => {
    const inner = createElement(
      TranscriptRenderModeProvider,
      { value: mode },
      createElement(Markdown, {
        content: nextContent,
        source: assistant ? 'assistant' : undefined,
      }),
    );
    const wrapped =
      nextConfig !== undefined
        ? createElement(
            ImageProxyContext.Provider,
            { value: nextConfig },
            inner,
          )
        : inner;
    act(() => {
      root.render(createElement(I18nProvider, { language: 'en' }, wrapped));
    });
  };
  render(content, proxyConfig);
  return {
    container,
    rerender: render,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

it('relays remote images through the same-origin proxy in interactive chat', () => {
  const { container, unmount } = renderMd('![shot](https://example.com/a.png)');
  const img = container.querySelector('img');
  expect(img).not.toBeNull();
  expect(img?.getAttribute('src')).toBe(
    `/image-proxy?url=${encodeURIComponent('https://example.com/a.png')}`,
  );
  expect(img?.getAttribute('data-markdown-image-src')).toBe(
    'https://example.com/a.png',
  );
  unmount();
});

it('keeps direct same-origin proxy img when ImageProxyContext has no bearer token', () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  const { container, unmount } = renderMd(
    '![shot](https://example.com/a.png)',
    'interactive',
    { baseUrl: window.location.origin },
  );
  const img = container.querySelector('img');
  expect(img).not.toBeNull();
  expect(img?.getAttribute('src')).toBe(
    `/image-proxy?url=${encodeURIComponent('https://example.com/a.png')}`,
  );
  expect(fetchSpy).not.toHaveBeenCalled();
  unmount();
});

it('fetches /image-proxy with Authorization Bearer and renders a blob URL when a token is configured', async () => {
  const { createObjectURL, revokeObjectURL } = stubObjectUrls();
  let resolveFetch!: (response: Response) => void;
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
    () =>
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      }),
  );

  const { container, unmount } = renderMd(
    '![shot](https://raw.githubusercontent.com/org/repo/main/shot.png)',
    'interactive',
    { baseUrl: window.location.origin, token: 'secret-token' },
  );

  // While the authenticated fetch is in flight, no unauthenticated <img> is
  // emitted and no error chip flashes.
  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelector('[class*="imageFallback"]')).toBeNull();
  expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  const [url, init] = fetchSpy.mock.calls[0]!;
  expect(url).toBe(
    `/image-proxy?url=${encodeURIComponent('https://raw.githubusercontent.com/org/repo/main/shot.png')}`,
  );
  expect(new Headers(init?.headers).get('Authorization')).toBe(
    'Bearer secret-token',
  );
  expect(init?.credentials).toBe('same-origin');

  await act(async () => {
    resolveFetch(
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    );
  });

  const img = container.querySelector('img');
  expect(img).not.toBeNull();
  expect(img?.getAttribute('src')).toBe('blob:test-image-1');
  expect(img?.getAttribute('data-markdown-image-src')).toBe(
    'https://raw.githubusercontent.com/org/repo/main/shot.png',
  );
  expect(createObjectURL).toHaveBeenCalledTimes(1);

  unmount();
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:test-image-1');
});

it('fetches from a cross-origin focused daemon baseUrl as a blob URL', async () => {
  const { revokeObjectURL } = stubObjectUrls();
  const customFetch = vi.fn(
    async () =>
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
  );

  const { container, unmount } = renderMd(
    '![remote](https://example.com/pic.png)',
    'interactive',
    {
      baseUrl: 'https://daemon-b.example:4170/',
      token: 'remote-token',
      fetch: customFetch,
    },
  );

  await act(async () => {
    await Promise.resolve();
  });

  expect(customFetch).toHaveBeenCalledTimes(1);
  const [url, init] = customFetch.mock.calls[0]! as unknown as [
    string,
    RequestInit,
  ];
  expect(url).toBe(
    `https://daemon-b.example:4170/image-proxy?url=${encodeURIComponent('https://example.com/pic.png')}`,
  );
  expect(new Headers(init?.headers).get('Authorization')).toBe(
    'Bearer remote-token',
  );
  expect(container.querySelector('img')?.getAttribute('src')).toBe(
    'blob:test-image-1',
  );

  unmount();
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:test-image-1');
});

it('falls back to the image chip on non-OK status or non-image content type', async () => {
  stubObjectUrls();
  const fetchSpy = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(
      new Response('{"error":"image fetch failed"}', {
        status: 502,
        headers: { 'content-type': 'application/json' },
      }),
    )
    .mockResolvedValueOnce(
      new Response('<html>not an image</html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
    );

  const { container, rerender, unmount } = renderMd(
    '![broken](https://example.com/502.png)',
    'interactive',
    { baseUrl: window.location.origin, token: 'secret-token' },
  );

  await act(async () => {
    await Promise.resolve();
  });

  expect(container.querySelector('img')).toBeNull();
  const chip = container.querySelector('[class*="imageFallback"]');
  expect(chip?.textContent).toBe('broken');
  expect(chip?.getAttribute('data-markdown-image-src')).toBe(
    'https://example.com/502.png',
  );

  rerender('![html](https://example.com/spa.png)', {
    baseUrl: window.location.origin,
    token: 'secret-token',
  });
  await act(async () => {
    await Promise.resolve();
  });

  expect(fetchSpy).toHaveBeenCalledTimes(2);
  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelector('[class*="imageFallback"]')?.textContent).toBe(
    'html',
  );

  unmount();
});

it('retries and revokes the prior blob URL when token or src changes', async () => {
  const { revokeObjectURL } = stubObjectUrls();
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    )
    .mockResolvedValueOnce(
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    );

  const { container, rerender, unmount } = renderMd(
    '![shot](https://example.com/a.png)',
    'interactive',
    { baseUrl: window.location.origin, token: 'stale-token' },
  );

  await act(async () => {
    await Promise.resolve();
  });
  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelector('[class*="imageFallback"]')).not.toBeNull();

  // Updating the token retries the same image src.
  rerender('![shot](https://example.com/a.png)', {
    baseUrl: window.location.origin,
    token: 'fresh-token',
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(container.querySelector('img')?.getAttribute('src')).toBe(
    'blob:test-image-1',
  );

  // Switching to a new src revokes the old object URL and renders the new one.
  rerender('![shot](https://example.com/b.png)', {
    baseUrl: window.location.origin,
    token: 'fresh-token',
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:test-image-1');
  expect(container.querySelector('img')?.getAttribute('src')).toBe(
    'blob:test-image-2',
  );

  unmount();
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:test-image-2');
});

it('falls back to page-origin /image-proxy on cross-site native browser connections without leaking the remote token', async () => {
  const { revokeObjectURL } = stubObjectUrls();
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    }),
  );

  // Page origin is http://localhost:3000 in jsdom; 127.0.0.1 is cross-site.
  // Case 1: page origin has no Bearer token -> direct same-origin <img>, zero
  // fetch calls, remote token is never sent to the page origin.
  const openPage = renderMd(
    '![cross](https://example.com/cross.png)',
    'interactive',
    {
      baseUrl: 'http://127.0.0.1:4171',
      token: 'remote-daemon-secret',
    },
  );
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(openPage.container.querySelector('img')?.getAttribute('src')).toBe(
    `/image-proxy?url=${encodeURIComponent('https://example.com/cross.png')}`,
  );
  openPage.unmount();

  // Case 2: page origin has its own Bearer token -> fetch page-origin
  // /image-proxy with pageOriginToken only, never remote-daemon-secret.
  const authedPage = renderMd(
    '![cross](https://example.com/cross.png)',
    'interactive',
    {
      baseUrl: 'http://127.0.0.1:4171',
      token: 'remote-daemon-secret',
      pageOriginToken: 'page-origin-secret',
    },
  );
  await act(async () => {
    await Promise.resolve();
  });

  expect(fetchSpy).toHaveBeenCalledTimes(1);
  const [url, init] = fetchSpy.mock.calls[0]!;
  expect(url).toBe(
    `/image-proxy?url=${encodeURIComponent('https://example.com/cross.png')}`,
  );
  expect(new Headers(init?.headers).get('Authorization')).toBe(
    'Bearer page-origin-secret',
  );
  expect(authedPage.container.querySelector('img')?.getAttribute('src')).toBe(
    'blob:test-image-1',
  );
  authedPage.unmount();
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:test-image-1');
});

it('keeps target daemon /image-proxy for same-site cross-port native browser connections', async () => {
  const { revokeObjectURL } = stubObjectUrls();
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    }),
  );

  const pageUrl = new URL(window.location.href);
  const sameSiteOtherPort = `${pageUrl.protocol}//${pageUrl.hostname}:4179`;
  const { container, unmount } = renderMd(
    '![same-site](https://example.com/samesite.png)',
    'interactive',
    {
      baseUrl: sameSiteOtherPort,
      token: 'other-port-token',
      pageOriginToken: 'page-origin-secret',
    },
  );
  await act(async () => {
    await Promise.resolve();
  });

  expect(fetchSpy).toHaveBeenCalledTimes(1);
  const [url, init] = fetchSpy.mock.calls[0]!;
  expect(url).toBe(
    `${sameSiteOtherPort}/image-proxy?url=${encodeURIComponent('https://example.com/samesite.png')}`,
  );
  expect(new Headers(init?.headers).get('Authorization')).toBe(
    'Bearer other-port-token',
  );
  expect(container.querySelector('img')?.getAttribute('src')).toBe(
    'blob:test-image-1',
  );
  unmount();
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:test-image-1');
});

it('classifies registrable-domain same-site vs public-suffix, IP, and localhost cross-site pairs', () => {
  // Same-site sibling subdomains (ICANN, multi-label public suffix, private PSL, non-ICANN TLD)
  expect(
    isSameSiteOrigin(
      'https://shell.example.test/session/1',
      'https://daemon.example.test',
    ),
  ).toBe(true);
  expect(
    isSameSiteOrigin(
      'https://a.sub.example.co.uk/',
      'https://b.example.co.uk:8443',
    ),
  ).toBe(true);
  expect(
    isSameSiteOrigin('https://x.team.github.io/', 'https://y.team.github.io'),
  ).toBe(true);
  expect(
    isSameSiteOrigin('http://127.0.0.1:4170/', 'http://127.0.0.1:4171'),
  ).toBe(true);
  expect(isSameSiteOrigin('http://[::1]:4170/', 'http://[::1]:4171')).toBe(
    true,
  );
  expect(
    isSameSiteOrigin('http://localhost:4170/', 'http://localhost:4171'),
  ).toBe(true);

  // Cross-site: public suffix boundaries, private PSL boundaries, IP/localhost, scheme & trailing-dot mismatch
  expect(isSameSiteOrigin('https://a.co.uk/', 'https://b.co.uk')).toBe(false);
  expect(isSameSiteOrigin('https://a.github.io/', 'https://b.github.io')).toBe(
    false,
  );
  expect(
    isSameSiteOrigin('http://localhost:4170/', 'http://127.0.0.1:4171'),
  ).toBe(false);
  expect(
    isSameSiteOrigin('http://127.0.0.1:4170/', 'http://127.0.0.2:4170'),
  ).toBe(false);
  expect(
    isSameSiteOrigin('http://a.localhost:4170/', 'http://b.localhost:4170'),
  ).toBe(false);
  expect(
    isSameSiteOrigin('http://a.localhost:4170/', 'http://localhost:4170'),
  ).toBe(false);
  expect(
    isSameSiteOrigin(
      'https://shell.example.test/',
      'http://daemon.example.test',
    ),
  ).toBe(false);
  expect(
    isSameSiteOrigin(
      'https://shell.example.test./',
      'https://daemon.example.test',
    ),
  ).toBe(false);
});

it('uses the sibling-subdomain daemon /image-proxy even when the page origin has no /image-proxy route', async () => {
  const { revokeObjectURL } = stubObjectUrls();
  const originalLocation = window.location;
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: new URL('https://shell.example.test/session/s1'),
  });
  try {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url.startsWith('https://daemon.example.test/image-proxy?url=')) {
          return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
            status: 200,
            headers: { 'content-type': 'image/png' },
          });
        }
        return new Response('Not Found', { status: 404 });
      });

    const { container, unmount } = renderMd(
      '![sibling](https://example.com/sibling.png)',
      'interactive',
      {
        baseUrl: 'https://daemon.example.test',
        token: 'daemon-subdomain-token',
      },
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe(
      `https://daemon.example.test/image-proxy?url=${encodeURIComponent('https://example.com/sibling.png')}`,
    );
    expect(new Headers(init?.headers).get('Authorization')).toBe(
      'Bearer daemon-subdomain-token',
    );
    expect(container.querySelector('img')?.getAttribute('src')).toBe(
      'blob:test-image-1',
    );

    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test-image-1');
  } finally {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: originalLocation,
    });
  }
});

it.each([
  '![shot](https://example.com/decode.png)',
  '|A|\n|-|\n|![shot](https://example.com/decode.png)|\n' +
    '|other|\n'.repeat(500),
])(
  'recovers from an image decode onError when host replaces fetch for the same URL and token (#%#)',
  async (content) => {
    const { revokeObjectURL } = stubObjectUrls();
    const badFetch = vi.fn(
      async () =>
        new Response(new Uint8Array([0x00, 0x01, 0x02]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
    );
    const goodFetch = vi.fn(
      async () =>
        new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
    );

    const { container, rerender, unmount } = renderMd(
      content,
      'interactive',
      {
        baseUrl: window.location.origin,
        token: 'same-token',
        fetch: badFetch,
      },
      true,
    );
    if (content.startsWith('|'))
      expect(container.querySelector('[data-table-page]')).not.toBeNull();
    await act(async () => {
      await Promise.resolve();
    });

    const firstImg = container.querySelector('img');
    expect(firstImg?.getAttribute('src')).toBe('blob:test-image-1');

    // Simulate browser decode failure on the first blob URL.
    act(() => {
      firstImg?.dispatchEvent(new Event('error'));
    });
    expect(container.querySelector('img')).toBeNull();
    expect(
      container.querySelector('[class*="imageFallback"]')?.textContent,
    ).toBe('shot');

    // Swap only the host-provided fetch (same URL, same baseUrl, same token).
    rerender(content, {
      baseUrl: window.location.origin,
      token: 'same-token',
      fetch: goodFetch,
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test-image-1');
    expect(goodFetch).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[class*="imageFallback"]')).toBeNull();
    expect(container.querySelector('img')?.getAttribute('src')).toBe(
      'blob:test-image-2',
    );

    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test-image-2');
  },
);

it('retries a failed paged blob through the direct proxy after a host change', async () => {
  stubObjectUrls();
  const content =
    '|A|\n|-|\n|![shot](https://example.com/decode.png)|\n' +
    '|other|\n'.repeat(500);
  const { container, rerender, unmount } = renderMd(
    content,
    'interactive',
    {
      baseUrl: window.location.origin,
      fetch: async () => new Response(null, { status: 404 }),
    },
    true,
  );
  try {
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-markdown-image-alt]')?.textContent,
    ).toBe('shot');
    rerender(content, { baseUrl: window.location.origin });
    expect(container.querySelector('img')?.getAttribute('src')).toContain(
      '/image-proxy',
    );
  } finally {
    unmount();
  }
});

it('leaves remote image URLs untouched in readonly transcript mode', () => {
  const { container, unmount } = renderMd(
    '![shot](https://cdn.example.com/a.png)',
    'readonly',
    { baseUrl: window.location.origin, token: 'secret-token' },
  );
  const img = container.querySelector('img');
  expect(img).not.toBeNull();
  expect(img?.getAttribute('src')).toBe('https://cdn.example.com/a.png');
  unmount();
});

it('does not proxy scheme-only http(s) refs without authority slashes', () => {
  const { container, unmount } = renderMd('![bad](https:foo)');
  const img = container.querySelector('img');
  expect(img?.getAttribute('src') ?? '').not.toContain('/image-proxy');
  unmount();
});

// This suite keeps only what is unique to the proxy rewrite. Document-mode
// chip behavior is pinned more strongly by Markdown.test.ts ('does not put
// remote Markdown image URLs into the DOM'); same-origin rendering by 'still
// renders same-origin asset paths as images'. data: URIs never reach
// MarkdownImage in live mode (react-markdown's urlTransform strips them), so
// the rewrite regex's data: boundary is covered at the isSafeImageSrc unit
// level, not here.
