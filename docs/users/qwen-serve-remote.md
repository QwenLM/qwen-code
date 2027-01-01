# Use Qwen Code from your phone away from home

[English](./qwen-serve-remote.md) | [简体中文](./qwen-serve-remote.zh-CN.md)

Your [Wi-Fi pairing link](./qwen-serve-mobile.md) does not give your phone a route home over cellular data. Connect both devices to a **private VPN** that lets them reach each other. Use HTTPS inside the VPN. For one phone, connect directly. If you already run a private reverse proxy, use a domain name and sign in with OAuth instead.

> An authorized browser can run commands on your computer. Do not forward router ports, enable a public tunnel, or bind to `0.0.0.0`. A domain name and HTTPS alone do not restrict access.

## Connect directly over the VPN

1. Find the computer's VPN address in its VPN client. Replace `10.8.0.12` below. Restrict TCP port `4170` to your phone in the VPN policy and host firewall. Keep the computer awake.
2. Get a certificate for **that VPN address** that the phone trusts. You can follow [Set up HTTPS](./qwen-serve-mobile.md#set-up-https) with the VPN IP instead of the Wi-Fi IP. Keep the private key on the computer. Stop before the Local Control restart step.
3. After any active tasks finish, stop the old foreground daemon with `Ctrl+C`. In the project directory, run:

   ```sh
   qwen serve --hostname 10.8.0.12 --port 4170 --tls-cert "$HOME/qwen-mobile/serve.pem" --tls-key "$HOME/qwen-mobile/serve-key.pem" --allow-origin https://10.8.0.12:4170
   ```

4. Open `https://10.8.0.12:4170/` on the phone. Check the address and certificate before entering the daemon token. Without `--token` or `QWEN_SERVER_TOKEN`, this listener prints a new token at startup. Keep it and the QR code private. Do not use a model API key or an old Local Control token.

Turn off Wi-Fi on the phone, keep the VPN connected, and send **Reply with OK. Do not use tools.** Check the reply. You can now [add this address to your home screen](./qwen-serve-mobile.md#add-qwen-code-to-your-home-screen).

## Alternative: a private domain, reverse proxy and OAuth

Use a dedicated name such as `qwen.example.com`. Replace it throughout. Point private DNS to the computer's VPN address. On that computer, configure the proxy to accept HTTPS only on the VPN interface, with a trusted certificate for the name. Restrict port `443` to your phone. Keep the daemon on loopback.

- Proxy `/` and all paths to `http://127.0.0.1:4170`. Set the upstream `Host` to `127.0.0.1:4170`. Preserve the browser's `Origin`, cookies and query strings. Do not log cookies or OAuth callback parameters.
- Forward WebSocket upgrades and disable response buffering for Server-Sent Events (SSE). Do not cache responses. Use the exact browser origin for `--allow-origin`, without a path or trailing slash.

Register a GitHub OAuth app with callback `https://qwen.example.com/auth/oauth/callback/github`. Save the following as `$HOME/qwen-oauth.json` outside the project. Replace the client ID and **your numeric GitHub user ID**. For OIDC, DingTalk, or WeChat, see [built-in OAuth](./qwen-serve-security.md#built-in-third-party-oauth-login-github--oidc--dingtalk--wechat).

```json
{
  "enabled": true,
  "publicOrigin": "https://qwen.example.com",
  "allowBearer": false,
  "persistSessions": false,
  "providers": [
    {
      "id": "github",
      "type": "github",
      "clientId": "YOUR_CLIENT_ID",
      "clientSecretEnv": "QWEN_GITHUB_CLIENT_SECRET",
      "allowedSubjects": ["YOUR_NUMERIC_USER_ID"]
    }
  ]
}
```

Supply `QWEN_GITHUB_CLIENT_SECRET` through a secret manager. A `QWEN_SERVER_TOKEN` is only required when bearer login stays enabled (`allowBearer: true`); with `allowBearer: false` the browser signs in exclusively through OAuth. Even when `--allow-origin` does not repeat it, the daemon trusts `publicOrigin` as its browser origin for OAuth HTTP requests and WebSocket upgrades; listing the exact browser origin in `--allow-origin` keeps the configured browser surface explicit. If the host reaches GitHub or your OIDC provider through an HTTP proxy, set `HTTPS_PROXY` or `HTTP_PROXY` (and `NO_PROXY` for exclusions) in the daemon's environment; OAuth discovery, token, JWKS, and userinfo requests honor them. Stop the direct daemon before starting this one:

```sh
qwen serve --hostname 127.0.0.1 --port 4170 --require-auth --allow-origin https://qwen.example.com --oauth-config "$HOME/qwen-oauth.json"
```

Enable the proxy route only after startup reports `allowBearer=false`. Disable the route before stopping the daemon. Otherwise, the proxy could expose a later unauthenticated service on the same port.

Open `https://qwen.example.com/` on the phone and sign in with GitHub, not a pairing QR code. Repeat the cellular test above.

## Revoke access

If you lose your phone, revoke the device in the VPN and stop the daemon. Restarting rotates a generated token. Replace a configured token yourself. With `persistSessions: false` above, restarting ends all OAuth sessions issued by this daemon run. Secure the identity provider account before allowing access again. Removing a home screen icon or disconnecting Local Control does not close these primary listeners.

## Troubleshooting

- **Timeout:** Check both VPN connections, the computer's current address, private DNS and the firewall rule for the selected port.
- **Certificate warning:** Stop. Check phone trust and whether the certificate covers the exact IP or name you opened.
- **403 or failed login:** For `Invalid Host header`, check the upstream `Host` and port. For an origin error, compare the browser origin with `--allow-origin` and `publicOrigin`. Check the callback and account ID if GitHub redirects back but access fails.
- **Chat updates arrive together or voice fails:** Check SSE buffering, WebSocket upgrades, the allowed origin and microphone permission.
