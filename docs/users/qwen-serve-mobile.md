# Use Qwen Code on a phone or tablet

[English](./qwen-serve-mobile.md) | [简体中文](./qwen-serve-mobile.zh-CN.md)

Start Qwen Code on your computer and continue on your phone. Send tasks, check progress and approve changes in the browser. Your computer runs the tools and keeps the project files.

## Before you start

1. Connect both devices to the same trusted private Wi-Fi network.
2. [Set up Qwen Code](./quickstart.md) on the computer. Run `qwen` in your project, check that a model replies, then exit the interactive session. Pairing does not configure a model.
3. Choose **one** option below. If your phone already opens the Web Shell over HTTPS without a warning, [add it to your home screen](#add-qwen-code-to-your-home-screen).

| On Wi-Fi       | [Try HTTP](#try-http) | [Set up HTTPS](#set-up-https) |
| -------------- | --------------------- | ----------------------------- |
| QR pairing     | Yes                   | Yes                           |
| Encryption     | No                    | Yes                           |
| Microphone     | Blocked               | With permission               |
| Service worker | Blocked               | Supported                     |
| Certificate    | None                  | Trusted by phone              |

> Keep the QR code and pairing link private. Anyone who has them can run commands on your computer. Do not share screenshots or logs containing them. Do not forward the port to the internet.

## Try HTTP

HTTP sends the token and your data without encryption. For a brief test on a trusted network, run this in the project directory:

```sh
qwen serve --local-control
```

If asked to choose a network, run `qwen serve --local-control --local-control-address 192.168.1.42` with your computer's Wi-Fi IPv4 address. Do not add `--hostname 0.0.0.0`. Local Control opens its own listener.

[Scan and check the connection](#scan-and-check-the-connection). For regular use, switch to HTTPS.

## Set up HTTPS

You can start here without running HTTP first. The Web Shell includes a progressive web app (PWA). You do not need a separate server.

### Create a certificate on the computer

Find your Wi-Fi IPv4 address in network details on macOS, with `ipconfig` on Windows or with `ip -4 addr` on Linux. Avoid VPN addresses. If possible, reserve the address in your router.

[Install mkcert](https://github.com/FiloSottile/mkcert#installation). On macOS with Homebrew, run `brew install mkcert`. Open a terminal in your project. Set `LAN_IP` to your address using **one** of these commands:

- Bash or Zsh: `LAN_IP=192.168.1.42`
- PowerShell: `$LAN_IP = '192.168.1.42'`

Use the same terminal for the rest of setup. Keep the keys outside your project.

```sh
mkdir "$HOME/qwen-mobile"
mkcert -install
mkcert -cert-file "$HOME/qwen-mobile/serve.pem" -key-file "$HOME/qwen-mobile/serve-key.pem" localhost 127.0.0.1 "$LAN_IP"
mkcert -CAROOT
```

`mkcert -install` requests trust for a local certificate authority (CA) on the computer. It may require administrator approval. The last command prints the CA directory.

### Trust the certificate on the phone

The phone needs its own trust setting. A trusted CA can issue certificates for other sites too. Only install a CA you control. Transfer **only `rootCA.pem`** from the CA directory over a trusted channel such as a USB cable or AirDrop. Never share `rootCA-key.pem` or `serve-key.pem`.

- **iPhone or iPad:** Open the certificate and allow the profile download. In **Settings → General → VPN & Device Management**, select the downloaded profile and install it. Then go to **Settings → General → About → Certificate Trust Settings**. Enable full trust for that root certificate.
- **Android:** In Settings, search for **Install a certificate**. Choose **CA certificate**, confirm your identity, and select the file. If the file picker hides `.pem` files, rename a copy to `rootCA.crt`. Menu names vary by device.

If your organization blocks CA installation, ask your administrator for a trusted HTTPS endpoint. Do not bypass certificate warnings.

### Start HTTPS

If you ran the HTTP test, wait for tasks to finish and press `Ctrl+C` in that test terminal. In the terminal where you set `LAN_IP`, run:

```sh
qwen serve --local-control --local-control-address "$LAN_IP" --tls-cert "$HOME/qwen-mobile/serve.pem" --tls-key "$HOME/qwen-mobile/serve-key.pem"
```

## Scan and check the connection

1. Keep the terminal open. Scan its current **Local Control** QR code with the phone camera. Open the link in Safari or Chrome. Use the displayed address and port, not `localhost` (the phone itself).
2. **For HTTPS**, check that the address starts with `https://` and the browser shows no certificate warning.
3. **Check the connection:** Verify the selected project in the message box.
4. **Check the model:** Send **Reply with OK. Do not use tools.** Look for the reply below your message.

![Test model replying OK in a simulated phone viewport](../assets/qwen-serve-mobile/phone.png)

## Add Qwen Code to your home screen

Use the trusted HTTPS page. If you tried HTTP, [set up HTTPS](#set-up-https) first.

- **iPhone or iPad:** In Safari, tap **Share → Add to Home Screen**. If shown, turn on **Open as Web App**. Tap **Add**.
- **Android:** In Chrome, tap **⋮ → Add to Home screen → Install** or **Install app**, depending on the version.

Open **Qwen Code** from the home screen. The app starts at `/`, not at the pairing link. If prompted for a Local Control token, enter the value after `#token=` in the current terminal link. Do not enter your model API key.

**Check the app:** Open a session from the sidebar. If you sent the test message, look for the reply. Otherwise, send a message now and check that you get a reply.

## Continue work and disconnect

To open a folder on the connected computer, choose **Add workspace** in the sidebar. Tap a folder to enter it, or type its absolute path. Use the fullscreen button for more room. Check the path before tapping **Add this folder**. If the computer rejects it, the error appears above the buttons so you can correct the path and try again.

Select a session or choose **New session** and check the workspace. Expand the tool summary to see what ran. If asked for approval, check the command and target files first. Another connected client can answer first.

![Expanded WriteFile entry in a simulated phone viewport with a local test model](../assets/qwen-serve-mobile/task.png)

To revoke access without stopping the daemon, open the computer's local Web Shell. Go to **Settings → Daemon → Local Control → Disconnect phone access**. Check that the card shows **Off**.

![Local Control card in the desktop Web Shell with access off](../assets/qwen-serve-mobile/control.png)

This disconnects all clients using that listener. Deleting the icon does not revoke access. If you retire the CA, remove its profile or certificate from the phone too.

## About the installed app

Any supported browser can install the Web Shell, including on a desktop: use the browser's **Install app** or **Add to Home screen** action. The installed app opens the same server in a standalone window with the Qwen Code name and icon. Availability depends on the browser and device.

Use a trusted HTTPS connection for a phone or other remote device; HTTP on `localhost` or a loopback address is supported for local development. Plain HTTP on a LAN IP does not enable the service worker, and installation does not bypass certificate or authentication checks.

Installation always launches the server root. A token, session link or workspace in the current address is never included in the app's launch URL. You may need to enter the token again in the installed app: it uses the existing Web Shell authentication flow and does not add persistent credential storage.

The server must remain running and reachable. The service worker caches only content-hashed build assets; API requests, event streams and authenticated requests always go to the network. No conversations, files, API responses or credentials are saved in its cache. Once the worker controls a page, opening the root or a session link while the connection fails shows a retry page. The app does not provide offline work, Web Push or notifications while it is closed. A new worker replaces the old one for open tabs without forcing a page reload.

The installation metadata uses the built-in Qwen Code identity; runtime custom branding still applies inside the Web Shell. Embedded library consumers do not register the worker. To remove the installation, use your browser or operating system's app management; to remove its service worker and stored site data, use the browser's site settings.

## Troubleshooting

- **What if I lock my phone?** Locking the phone or closing the page does not stop the daemon. Tasks can continue while the computer stays awake. Reopen the session to check for pending approvals.
- **Can I turn off the computer?** No. The app caches static assets but cannot run tasks offline. For startup after reboot, see [local launch templates](./qwen-serve-deploy-local.md). They do not enable phone access by default. Protect logs that contain pairing links.
- **Can I switch to cellular data?** Not with this setup alone. Your phone needs a network route to the computer.
- **The QR link times out:** Check the current port, computer sleep state, firewall rules and guest Wi-Fi isolation. Do not disable the firewall.
- **The certificate warning returns:** Check phone trust. If the IP changed, set `LAN_IP` again, repeat the `mkcert -cert-file` command, restart HTTPS, scan again and replace the old icon.
- **No install action:** Open the trusted HTTPS page in the full browser, not a scanner preview. The browser decides whether to offer installation. A shortcut alone does not prove the service worker is active.
- **The app asks for a token after restart:** Use the latest pairing link. If the address changed, reinstall from the new address.
- **Chat works but voice does not:** Check HTTPS and microphone permission. For another listener or proxy, check the [browser origin requirements](./qwen-serve-security.md#bind-to-a-network-interface).
