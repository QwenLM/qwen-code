/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StandaloneAuth } from './StandaloneAuth';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('StandaloneAuth OAuth login integration', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState(null, '', '/');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('loads /auth/oauth/config after 401, renders provider buttons, collapses bearer form when allowBearer=true, and starts login navigation', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/capabilities')) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }
      if (url.endsWith('/auth/oauth/config')) {
        return jsonResponse({
          enabled: true,
          allowBearer: true,
          providers: [
            { id: 'github', type: 'github', label: 'GitHub' },
            { id: 'corp', type: 'oidc', label: 'Corp SSO' },
          ],
        });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    const onStartOAuth = vi.fn();

    await act(async () => {
      root.render(
        <StandaloneAuth
          baseUrl={window.location.origin}
          onStartOAuth={onStartOAuth}
        >
          {() => <div>connected</div>}
        </StandaloneAuth>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    const ghButton = buttons.find((b) =>
      b.textContent?.includes('Sign in with GitHub'),
    );
    const oidcButton = buttons.find((b) =>
      b.textContent?.includes('Sign in with Corp SSO'),
    );
    expect(ghButton).toBeTruthy();
    expect(oidcButton).toBeTruthy();

    // Bearer form is collapsed by default while OAuth is primary.
    expect(container.querySelector('#daemon-bearer-token')).toBeNull();

    // Clicking GitHub triggers top-level login navigation with returnTo.
    await act(async () => {
      ghButton!.click();
    });
    expect(onStartOAuth).toHaveBeenCalledWith(
      `${window.location.origin}/auth/oauth/login/github?returnTo=%2F`,
    );

    // Expanding bearer fallback reveals the token input.
    const toggle = buttons.find((b) =>
      b.textContent?.includes('Use bearer token instead'),
    );
    expect(toggle).toBeTruthy();
    await act(async () => {
      toggle!.click();
    });
    expect(container.querySelector('#daemon-bearer-token')).not.toBeNull();
  });

  it('hides the bearer toggle and form when allowBearer=false', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/capabilities')) {
          return jsonResponse({ error: 'Unauthorized' }, 401);
        }
        if (url.endsWith('/auth/oauth/config')) {
          return jsonResponse({
            enabled: true,
            allowBearer: false,
            providers: [{ id: 'github', type: 'github', label: 'GitHub' }],
          });
        }
        return jsonResponse({}, 404);
      }),
    );

    await act(async () => {
      root.render(
        <StandaloneAuth baseUrl={window.location.origin}>
          {() => <div>connected</div>}
        </StandaloneAuth>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(container.textContent).toContain('Sign in with GitHub');
    expect(container.textContent).not.toContain('Use bearer token instead');
    expect(container.querySelector('#daemon-bearer-token')).toBeNull();
  });

  it('clears a rejected stored bearer token so an OAuth callback reload uses the session cookie', async () => {
    window.sessionStorage.setItem('qwen-daemon-token', 'stale-bearer');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/capabilities')) {
          return jsonResponse({ error: 'Unauthorized' }, 401);
        }
        if (url.endsWith('/auth/oauth/config')) {
          return jsonResponse({
            enabled: true,
            allowBearer: false,
            providers: [{ id: 'github', type: 'github', label: 'GitHub' }],
          });
        }
        return jsonResponse({}, 404);
      }),
    );

    await act(async () => {
      root.render(
        <StandaloneAuth
          baseUrl={window.location.origin}
          initialToken="stale-bearer"
        >
          {() => <div>connected</div>}
        </StandaloneAuth>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(window.sessionStorage.getItem('qwen-daemon-token')).toBeNull();
    expect(container.textContent).toContain('Sign in with GitHub');
    expect(container.querySelector('#daemon-bearer-token')).toBeNull();
  });

  it.each([429, 503])(
    'retries /auth/oauth/config after a transient %i on the next gate probe',
    async (transientStatus) => {
      let configCalls = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.endsWith('/capabilities')) {
            return jsonResponse({ error: 'Unauthorized' }, 401);
          }
          if (url.endsWith('/auth/oauth/config')) {
            configCalls += 1;
            if (configCalls === 1) {
              return jsonResponse({ error: 'starting' }, transientStatus);
            }
            return jsonResponse({
              enabled: true,
              allowBearer: false,
              providers: [{ id: 'github', type: 'github', label: 'GitHub' }],
            });
          }
          return jsonResponse({}, 404);
        }),
      );

      await act(async () => {
        root.render(
          <StandaloneAuth baseUrl={window.location.origin}>
            {() => <div>connected</div>}
          </StandaloneAuth>,
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(configCalls).toBe(1);
      expect(container.textContent).not.toContain('Sign in with GitHub');

      const form = container.querySelector('form');
      expect(form).toBeTruthy();
      await act(async () => {
        form!.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(configCalls).toBe(2);
      expect(container.textContent).toContain('Sign in with GitHub');
    },
  );

  it('keeps the config request latched after a deterministic 404', async () => {
    let configCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/capabilities')) {
          return jsonResponse({ error: 'Unauthorized' }, 401);
        }
        if (url.endsWith('/auth/oauth/config')) {
          configCalls += 1;
          return jsonResponse({}, 404);
        }
        return jsonResponse({}, 404);
      }),
    );

    await act(async () => {
      root.render(
        <StandaloneAuth baseUrl={window.location.origin}>
          {() => <div>connected</div>}
        </StandaloneAuth>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(configCalls).toBe(1);
    expect(container.textContent).not.toContain('Sign in with GitHub');

    const form = container.querySelector('form');
    expect(form).toBeTruthy();
    await act(async () => {
      form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(configCalls).toBe(1);
    expect(container.textContent).not.toContain('Sign in with GitHub');
  });

  it('scrubs ?oauth_error= from URL and shows localized Chinese error copy and provider button', async () => {
    window.history.replaceState(null, '', '/?oauth_error=not_authorized');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/auth/oauth/config')) {
          return jsonResponse({
            enabled: true,
            allowBearer: true,
            providers: [{ id: 'github', type: 'github', label: 'GitHub' }],
          });
        }
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }),
    );

    await act(async () => {
      root.render(
        <StandaloneAuth baseUrl={window.location.origin} language="zh-CN">
          {() => <div>connected</div>}
        </StandaloneAuth>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(window.location.search).toBe('');
    expect(container.textContent).toContain(
      '你的账号不在当前守护进程的 OAuth 白名单中。',
    );
    expect(container.textContent).toContain('使用 GitHub 登录');
    expect(container.textContent).toContain('改用 Bearer token 连接');
    expect(container.querySelector('select')).toBeNull();

    await act(async () => {
      root.render(
        <StandaloneAuth baseUrl={window.location.origin} language="en">
          {() => <div>connected</div>}
        </StandaloneAuth>,
      );
    });
    expect(container.textContent).toContain(
      'Your account is not in this daemon’s OAuth allowlist.',
    );
    expect(container.textContent).toContain('Sign in with GitHub');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('renders DingTalk and future slug OAuth providers from /auth/oauth/config and starts DingTalk navigation on click', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/auth/oauth/config')) {
          return jsonResponse({
            enabled: true,
            allowBearer: false,
            providers: [
              { id: 'dingtalk', type: 'dingtalk', label: 'DingTalk' },
              { id: 'wecom', type: 'wecom', label: 'WeCom' },
            ],
          });
        }
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }),
    );
    const onStartOAuth = vi.fn();

    await act(async () => {
      root.render(
        <StandaloneAuth
          baseUrl={window.location.origin}
          language="zh-CN"
          onStartOAuth={onStartOAuth}
        >
          {() => <div>connected</div>}
        </StandaloneAuth>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(container.textContent).toContain('使用 DingTalk 登录');
    expect(container.textContent).toContain('使用 WeCom 登录');

    const dingtalkBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('使用 DingTalk 登录'),
    );
    expect(dingtalkBtn).toBeTruthy();
    await act(async () => {
      dingtalkBtn!.click();
    });
    expect(onStartOAuth).toHaveBeenCalledWith(
      `${window.location.origin}/auth/oauth/login/dingtalk?returnTo=%2F`,
    );
  });
});
