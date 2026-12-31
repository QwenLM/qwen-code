import { normalizeProxyUrl } from '@qwen-code/qwen-code-core/utils/proxyUtils.js';
import { loadUndici } from '../../utils/load-undici.js';

/**
 * Resolve and apply proxy settings for channel service processes.
 *
 * The normal CLI path applies proxy via loadCliConfig -> Config constructor ->
 * setGlobalDispatcher, but channel runtimes do not call loadCliConfig. This
 * mirrors that resolution logic and also returns the resolved URL so channel
 * adapters can configure non-fetch HTTP clients.
 *
 * Async because undici loads behind a dynamic import to keep it out of the
 * eager startup closure (issue #7264).
 */
export async function resolveProxy(
  cliProxy?: string,
  settingsProxy?: string,
): Promise<string | undefined> {
  const proxyUrl = resolveProxyUrl(cliProxy, settingsProxy);
  if (proxyUrl) {
    const { EnvHttpProxyAgent, setGlobalDispatcher } = await loadUndici();
    setGlobalDispatcher(
      new EnvHttpProxyAgent({ httpProxy: proxyUrl, httpsProxy: proxyUrl }),
    );
  }
  return proxyUrl;
}

export function resolveProxyUrl(
  cliProxy?: string,
  settingsProxy?: string,
): string | undefined {
  return normalizeProxyUrl(
    cliProxy ||
      settingsProxy ||
      process.env['HTTPS_PROXY'] ||
      process.env['https_proxy'] ||
      process.env['HTTP_PROXY'] ||
      process.env['http_proxy'],
  );
}

/**
 * Build a per-request proxied `fetch` backed by `undici.EnvHttpProxyAgent`
 * without altering the process-wide global dispatcher (so local control-plane
 * traffic stays direct) and without requiring zero-dependency channel packages
 * like `@qwen-code/channel-weixin` to add an `undici` dependency.
 */
export function createScopedProxyFetch(proxyUrl: string): typeof fetch {
  return async (input, init) => {
    const { EnvHttpProxyAgent } = await loadUndici();
    const dispatcher = new EnvHttpProxyAgent({
      httpProxy: proxyUrl,
      httpsProxy: proxyUrl,
    });
    try {
      const requestInit: RequestInit & { dispatcher?: unknown } = {
        ...init,
        redirect: 'error',
        dispatcher,
      };
      const resp = await fetch(input, requestInit);
      const body =
        resp.status === 204 || resp.status === 205 || resp.status === 304
          ? null
          : await resp.arrayBuffer();
      const headers = new Headers(resp.headers);
      headers.delete('content-encoding');
      headers.delete('content-length');
      return new Response(body, {
        status: resp.status,
        statusText: resp.statusText,
        headers,
      });
    } finally {
      await dispatcher.destroy().catch(() => undefined);
    }
  };
}
