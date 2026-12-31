# 离开家后用手机访问 Qwen Code

[English](./qwen-serve-remote.md) | [简体中文](./qwen-serve-remote.zh-CN.md)

手机切换到蜂窝网络后，单靠 [Wi-Fi 配对链接](./qwen-serve-mobile.zh-CN.md)无法连回家里的电脑。把两台设备接入允许设备间互访的**私有 VPN**，并在 VPN 内使用 HTTPS。只有一部手机时，建议直连。如果已有私有反向代理，也可以通过域名访问，用 OAuth 登录。

> 获得授权的浏览器可以在电脑上执行命令。不要在路由器上做端口转发，不要开启公网隧道，也不要绑定 `0.0.0.0`。域名和 HTTPS 本身不能限制谁可以访问。

## 通过 VPN 直连

1. 在电脑的 VPN 客户端中查找电脑的 VPN 地址，替换下文的 `10.8.0.12`。在 VPN 访问策略和电脑防火墙中，仅允许你的手机访问 TCP 端口 `4170`。保持电脑唤醒。
2. 为**这个 VPN 地址**准备手机信任的证书。可以按[配置 HTTPS](./qwen-serve-mobile.zh-CN.md#配置-https) 的步骤操作，把 Wi-Fi IP 换成 VPN IP。私钥留在电脑上。跳过重启 Local Control 的步骤。
3. 等正在执行的任务完成后，按 `Ctrl+C` 停止原来的前台服务。在项目目录运行：

   ```sh
   qwen serve --hostname 10.8.0.12 --port 4170 --tls-cert "$HOME/qwen-mobile/serve.pem" --tls-key "$HOME/qwen-mobile/serve-key.pem" --allow-origin https://10.8.0.12:4170
   ```

4. 在手机上打开 `https://10.8.0.12:4170/`。先核对地址和证书，再输入服务令牌。如果没有指定 `--token` 或 `QWEN_SERVER_TOKEN`，服务会在启动时打印新令牌。不要泄露令牌或二维码。不要使用模型 API 密钥或旧的 Local Control 令牌。

关闭手机 Wi-Fi，保持 VPN 连接，发送「只回复 OK，不要使用工具。」并检查回复。现在可以[把这个地址添加到主屏幕](./qwen-serve-mobile.zh-CN.md#将-qwen-code-添加到主屏幕)。

## 另一种方式：私有域名、反向代理和 OAuth

使用专用域名，例如 `qwen.example.com`。请替换下文所有示例域名。通过私有 DNS 将域名解析到电脑的 VPN 地址。在同一台电脑上配置反向代理，让它只在 VPN 接口上接收 HTTPS 请求，并使用手机信任的域名证书。只允许你的手机访问端口 `443`。让守护进程仅监听回环地址。

- 将 `/` 和所有路径代理到 `http://127.0.0.1:4170`。将上游 `Host` 设为 `127.0.0.1:4170`。保留浏览器的 `Origin`、Cookie 和查询参数。不要在日志中记录 Cookie 或 OAuth 回调参数。
- 转发 WebSocket 升级请求，关闭服务器发送事件（SSE）的响应缓冲。不要缓存响应。将 `--allow-origin` 设为浏览器实际访问的源，不含路径和末尾的斜杠。

注册 GitHub OAuth 应用，回调地址填 `https://qwen.example.com/auth/oauth/callback/github`。将以下内容保存到项目外的 `$HOME/qwen-oauth.json`。替换客户端 ID 和**你的 GitHub 数字用户 ID**。如需使用 OIDC、钉钉或微信，请参阅[内置 OAuth](./qwen-serve-security.zh-CN.md#内置第三方-oauth-登录github--oidc--钉钉--微信)。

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

通过密钥管理器提供 `QWEN_GITHUB_CLIENT_SECRET`。只有保留 bearer 登录（`allowBearer: true`）时才需要 `QWEN_SERVER_TOKEN`；设置 `allowBearer: false` 后，浏览器只通过 OAuth 登录。即使 `--allow-origin` 中没有重复写 `publicOrigin`，守护进程仍会把它作为受信任的浏览器源，放行来自该源的 OAuth HTTP 请求和 WebSocket 升级；在 `--allow-origin` 中列出浏览器实际访问的源，可以让配置的浏览器访问面保持显式。如果主机需要通过 HTTP 代理访问 GitHub 或 OIDC 提供商，请为守护进程设置 `HTTPS_PROXY` 或 `HTTP_PROXY`（以及排除项 `NO_PROXY`）；OAuth discovery、token、JWKS 和 userinfo 请求都会遵循这些代理设置。先停止直连服务，再运行：

```sh
qwen serve --hostname 127.0.0.1 --port 4170 --require-auth --allow-origin https://qwen.example.com --oauth-config "$HOME/qwen-oauth.json"
```

确认启动信息中有 `allowBearer=false` 后再启用代理路由。停止守护进程前先禁用该路由。否则，代理可能把以后在同一端口启动的免认证服务暴露给其他设备。

用手机打开 `https://qwen.example.com/`，通过 GitHub 登录，不要扫描配对二维码。重复上面的蜂窝网络测试。

## 撤销访问

如果手机丢失，先在 VPN 中撤销该设备的访问权限，并停止守护进程。重启会更换自动生成的令牌。自行配置的令牌需要手动更换。上例设置了 `persistSessions: false`，重启会结束本次运行期间签发的所有 OAuth 登录会话。重新允许访问前，先确保身份提供商的账号安全。删除主屏幕图标或断开 Local Control 都不会关闭这里的主监听端口。

## 排查问题

- **连接超时：** 检查两台设备的 VPN 连接、电脑当前地址、私有 DNS 和所选端口的防火墙规则。
- **证书警告：** 不要继续。检查手机是否信任证书，以及证书是否包含实际访问的 IP 或域名。
- **403 或登录失败：** 遇到 `Invalid Host header` 时，核对上游 `Host` 和端口。如果是来源错误，核对浏览器的源、`--allow-origin` 和 `publicOrigin`。如果 GitHub 跳转回来后仍无法访问，核对回调地址和账号 ID。
- **聊天内容一次性全部出现，或语音不可用：** 检查 SSE 缓冲、WebSocket 升级、允许的源和麦克风权限。
