# Use Qwen Code on a phone or tablet

[English](./qwen-serve-mobile.md) | [简体中文](./qwen-serve-mobile.zh-CN.md)

Your computer runs the tools and keeps the project files. Use the Web Shell on your phone to send a task, check progress, or approve a change. You only need a browser on the phone.

- **Try it on a private Wi-Fi network:** scan the terminal QR code below.
- **Use it regularly:** [set up HTTPS](#set-up-https), then [add Qwen Code to your home screen](#add-qwen-code-to-your-home-screen). If the phone already opens the HTTPS address without a warning, skip certificate setup.

## Connect over Wi-Fi

First, [set up Qwen Code](./quickstart.md) on the computer. Run `qwen` in your project and check that a model replies. Exit the interactive session. A pairing code connects your browser to the daemon. It does not configure a model.

> The quick test uses unencrypted HTTP. Only use it on a private network you trust. Anyone with the pairing link or QR code can act on your computer, including running commands. Keep both out of shared logs and screenshots. Do not forward the port to the internet.

1. Connect both devices to the same Wi-Fi network. In the project directory on the computer, run:

   ```sh
   qwen serve --local-control
   ```

2. Leave the terminal open. Scan the **Local Control** QR code with the phone camera. Open the link in Safari or Chrome. Use the address and port shown, not `localhost` (the phone itself).
3. Check the project name below the input. Send **Reply with OK. Do not use tools.** When you see the reply, the connection and model both work.

![Web Shell in a simulated phone viewport, with the test message ready to send and demo selected as the project](../assets/qwen-serve-mobile/phone.png)

If Qwen asks you to choose a network, use the computer's Wi-Fi IPv4 address. For example, run `qwen serve --local-control --local-control-address 192.168.1.42`. Replace the example IP throughout this guide. Do not add `--hostname 0.0.0.0`. Local Control opens its own listener.

## Set up HTTPS

The Web Shell includes a progressive web app (PWA). You do not need a separate server. Plain HTTP on a LAN address prevents the service worker from running and can block microphone access.

### Create a certificate on the computer

Find the computer's IPv4 address in the connected network's details on macOS, with `ipconfig` on Windows, or with `ip -4 addr` on Linux. Use the Wi-Fi address, not a VPN address. If possible, reserve that address in your router.

Install [mkcert](https://github.com/FiloSottile/mkcert#installation) for your OS. On macOS with Homebrew, run `brew install mkcert`. In a new terminal, run these commands in Bash, Zsh, or PowerShell. Replace `192.168.1.42` first. Keep the keys outside your project.

```sh
mkdir "$HOME/qwen-mobile"
mkcert -install
mkcert -cert-file "$HOME/qwen-mobile/serve.pem" -key-file "$HOME/qwen-mobile/serve-key.pem" localhost 127.0.0.1 192.168.1.42
mkcert -CAROOT
```

`mkcert -install` adds a local certificate authority (CA) to your computer. It may ask for administrator approval. The last command prints the CA directory.

### Trust the certificate on the phone

Trusting the CA on the computer does not make the phone trust it. A trusted CA can issue certificates for other sites too. Only install a CA you control. Transfer **only `rootCA.pem`** from the CA directory over a trusted channel such as a USB cable or AirDrop. Never share `rootCA-key.pem` or `serve-key.pem`.

- **iPhone or iPad:** Open the certificate and allow the profile download. In **Settings → General → VPN & Device Management**, select the downloaded profile and install it. Then go to **Settings → General → About → Certificate Trust Settings**. Enable full trust for that root certificate.
- **Android:** In Settings, search for **Install a certificate**. Choose **CA certificate**, confirm your identity, and select the file. If the file picker hides `.pem` files, rename a copy to `rootCA.crt`. Menu names vary by device.

If your organization blocks CA installation, ask your administrator for a trusted HTTPS endpoint. Do not bypass certificate warnings.

### Restart and verify

Wait for active tasks to finish. Press `Ctrl+C` in the quick-test terminal to stop that daemon. In the project directory, run:

```sh
qwen serve --local-control --local-control-address 192.168.1.42 --tls-cert "$HOME/qwen-mobile/serve.pem" --tls-key "$HOME/qwen-mobile/serve-key.pem"
```

Scan the **new** QR code. Confirm that the address starts with `https://` and opens without a certificate warning. Send the test message again before installing the app.

## Add Qwen Code to your home screen

- **iPhone or iPad:** Open the HTTPS page in Safari. Tap **Share → Add to Home Screen**. If shown, turn on **Open as Web App**. Tap **Add**.
- **Android:** Open the HTTPS page in Chrome. Tap **⋮ → Add to Home screen → Install** or **Install app**, depending on the version.

Open **Qwen Code** from the home screen. The app starts at the server root (`/`), not at the session or pairing link. If it asks for a token, enter the Local Control token from the current terminal pairing link (the value after `#token=`). Do not use your model API key. Select your session from the sidebar.

The app caches static assets, not conversations for offline use. The computer must stay awake and reachable. Installing the app does not make a Wi-Fi address reachable over cellular data.

## Continue work and disconnect

- Open the menu and select a session, or choose **New session** and check the workspace before sending a task. Expand a tool entry to inspect its output or diff. Review the command and target files before approving. Another connected client can answer the same request first.
- Closing the phone page does not stop the daemon. Reopen the session to check progress or pending approvals. To run after a reboot, see [local launch templates](./qwen-serve-deploy-local.md). They do not enable phone access by default. Protect service logs because the pairing link contains a token.
- To revoke this pairing without stopping the daemon, open the computer's local Web Shell and choose **Settings → Local Control → Disconnect phone access**. This disconnects all clients using that listener. Removing the home screen icon does not revoke access. If you retire the CA, remove its profile or certificate from the phone too.

## Troubleshooting

- **The QR link times out:** Check the current port, computer sleep state, firewall, and whether guest Wi-Fi isolates devices. Do not disable the firewall.
- **The certificate warning returns:** Check full trust on the phone. If the computer's IP changed, issue a new server certificate for that IP, restart, scan again, and replace the old home screen icon.
- **No install action:** Open the trusted HTTPS page in the full browser, not a scanner preview. The browser decides whether to offer installation. A shortcut alone does not prove the service worker is active.
- **The app asks for a token after restart:** Use the latest pairing link. If the address changed, reinstall from the new address.
- **Chat works but voice does not:** Check HTTPS and microphone permission. For a different listener or a proxy, check the [browser origin requirements](./qwen-serve.md#remote-web-shell-and-phone-access).
