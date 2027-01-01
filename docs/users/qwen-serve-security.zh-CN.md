# 访问与安全

[English](./qwen-serve-security.md) | [简体中文](./qwen-serve-security.zh-CN.md)

[守护进程模式](./qwen-serve.zh-CN.md)默认监听 `127.0.0.1:4170`，不做身份验证。本页介绍所有会改变谁能访问守护进程的内容：从 Web Shell 共享访问、绑定网络接口、bearer 令牌、HTTPS、OAuth 登录，以及守护进程在每种模式下执行的规则。

## 从 Web Shell 允许远程连接

要从另一台机器连接正在运行的本地守护进程，请打开它的 Web Shell，进入 **Settings → Connections → Allow remote connections**。远程访问默认关闭。打开它，按提示选择网络接口，然后把显示的地址和 bearer 令牌复制到另一个 Web Shell 的连接表单中。不需要额外运行终端命令，也不需要重启守护进程。

远程监听器提供与本地监听器相同的工作区和会话。它会先在所选接口上使用相同的端口号。如果该地址已被占用，请在高级设置中选择其他端口；Qwen 不会悄悄更换端口，也不会停止其他服务。任意端口上 `localhost` 和 `127.0.0.1` 的 HTTP 页面都被允许。高级设置还可以添加其他精确的浏览器源，包括 HTTPS 页面。

关闭访问或重置令牌会撤销现有的远程连接；本地客户端和守护进程负责的运行中任务会继续。重新开启会生成新令牌。该设置在守护进程重启后不会保留。只有获得授权的本地操作者才能获取令牌。已通过显式启动/代理配置暴露的主监听器会单独标注，不会被这个开关关闭。

该地址必须能穿过网络和防火墙访问到。HTTP 不会加密令牌；请使用可信网络或配置 HTTPS。HTTPS 页面无法连接远程 HTTP 端点。界面会区分身份验证错误、策略错误和混合内容错误；浏览器的通用网络错误无法可靠地区分 CORS、证书和连通性故障。

## 绑定网络接口

```bash
qwen serve --hostname 0.0.0.0
```

当 `--token` 和 `QWEN_SERVER_TOKEN` 都未提供时，非回环监听器会生成一个 128 位的临时 bearer 令牌（22 个 URL 安全字符），并在启动时打印一次。显式的参数值优先于环境变量；在非回环绑定上，显式提供的空值仍会失败关闭（fail closed），拒绝启动；而在回环绑定上，空值会覆盖 `QWEN_SERVER_TOKEN`，让绑定保持在 `--require-auth` 一节所述的可信无令牌模式。默认的回环行为不变。

在通配地址绑定上，启动时会根据实际网络接口列出不含令牌的本地/网络 URL，并且（对于生成的令牌，或在交互式终端中使用你自己的令牌时）为一个带标签的私有局域网地址打印**含密钥的二维码**。通配枚举只列出本地控制会自动通告的同一批私有/链路本地局域网地址（RFC 1918 / RFC 3927 IPv4，以及双栈绑定上的 fc00::/7 ULA IPv6）；`--local-control-address` 可以让本地控制使用该范围之外的地址，但这种枚举从不打印它；用来排除 VPN 适配器和容器网桥的软件接口过滤器是一种**基于名称的启发式规则**（[#9158](https://github.com/QwenLM/qwen-code/issues/9158)），并不是保证，因此 k8s overlay 网络的接口名（`cbr0`、`cali*`、`vxlan.*`）可能漏网。显式的非回环绑定则会准确打印你选择的地址并为其生成二维码，即使它是可路由的地址。在容器内，枚举出的地址是容器自己的接口，因此要访问已发布的端口，需要换成宿主机地址；分配了 pty 的容器算作交互式终端，所以它的日志仍会包含密钥。扫描二维码即可打开内置 Web Shell，bearer 令牌位于 URL 片段中。浏览器会从 URL 中移除该凭据，并保存在每个标签页独立的 `sessionStorage` 中。也可以打开打印出的 URL 后输入令牌；缺少凭据或凭据过期时会显示重试表单。生成的令牌在重启时轮换。`--no-web` 不打印二维码；stdout 被管道或重定向时，绝不会在二维码中重新发布稳定的操作者令牌，而是改为打印一条提到 `--token-qr` 的抑制提示，外加一个只含地址的二维码（Web Shell 会在打开时要求输入令牌）；如果仍要打印包含完整令牌的二维码，请传入 `--token-qr`，或在用户、系统或系统默认设置中设置 `serve.tokenQr`；`--no-token-qr` 会在本次运行的所有快速入门路径上抑制启动时的快速入门令牌二维码，包括交互式终端和生成的令牌（令牌本身仍会单独打印为一行纯文本）；它不控制本地控制的配对二维码，`--local-control` 按设计会打印该二维码。在无法打印二维码的情况下（`--no-web`、无法解析 Web Shell 资源，或回环绑定）请求二维码，会在 stderr 上说明原因，而不是静默忽略。有地址并不意味着能穿过防火墙或 NAT 访问；不会自动发现公网 IP。

内置 Web Shell 的同源 **HTTP** 请求无需 `--allow-origin` 即可工作；其他浏览器源仍需加入该允许列表，`Origin: null` 仍会被拒绝。基于 WebSocket 的功能（终端、语音），以及通过终止 TLS 的反向代理访问守护进程的浏览器，仍需要显式的 `--allow-origin <origin>` 条目：转发的请求头永远不会被信任为同源依据。任何会改写 `Host` 请求头的纯 HTTP 中间层也是如此：nginx 默认的 `proxy_set_header Host $proxy_host` 和 k8s Ingress 都会让守护进程看到与浏览器 `Origin` 不再匹配的 `Host`。请为浏览器实际看到的源传入 `--allow-origin <origin>`，或配置代理原样转发 `Host`。在**非回环**绑定上，仅做端口转换（`docker -p 8080:4170`）不需要任何配置：同源检查只把 `Origin` 与转发过来的 `Host` 比较，从不参考监听端口。默认的**回环**绑定则不然：防 DNS 重绑定的 Host 允许列表只接受守护进程自己的端口，因此做端口转换的隧道（`ssh -L 8080:localhost:4170`）会让所有请求（包括 Shell 文档本身）都被 `403 Invalid Host header` 拒绝，`--allow-origin` 也无法覆盖；请转发相同的端口（`ssh -L 4170:localhost:4170`），或改用非回环绑定。**Mobile access** 配对二维码根据请求它的那个请求的协议和 `Host` 构建，从不使用转发的请求头，因此在终止 TLS 的代理之后，它会保留守护进程自身的 `http` 协议，而手机的 `https` 页面在兑换时会被拒绝，因为邀请绑定在签发它的源上。请在浏览守护进程的直连地址时配对，或者改为在手机上输入令牌。启用 OAuth 且设置 `allowBearer: false` 时，Mobile access 配对二维码有意不可用；请在手机浏览器中打开守护进程的 `publicOrigin`，改用 OAuth 登录。bearer 令牌授予完整的守护进程 API 权限，包括执行代码。请把终端中的令牌和二维码截图当作机密。HTTP 不加密；现有的 `--tls-cert` 和 `--tls-key` 选项可以用你自己的证书提供 HTTPS。

## 从你的 Web Shell 连接远程守护进程

要在自己机器的 Web Shell 中使用远程守护进程，请在连接界面或 **Daemon Status** 中输入远程守护进程的源（例如 `https://dev-box.example:4170`）及其 bearer 令牌。远程守护进程必须允许你本地页面的源。固定端口上的浏览器标签页可以列出该源，例如 `qwen serve --hostname 0.0.0.0 --allow-origin http://localhost:4170`；终端的 WebSocket 也需要这个条目。**桌面客户端**则不同：它从 `http://127.0.0.1:<OS-assigned port>` 加载自己的 Shell，所以每次启动时页面源都会变化，任何固定条目都无法匹配。请用 `--allow-origin http://127.0.0.1:*` 显式放行这类源，它在 REST API 和终端/语音 WebSocket 上都接受该回环主机的任意端口。优先使用它而不是 `*`：`*` 会放行所有浏览器源，而且只覆盖 REST，不覆盖 WebSocket 检查。令牌按标签页和守护进程源分别保存，绝不会复用到其他守护进程。侧栏一次只列出一个选定守护进程的工作区；切换守护进程会重新加载页面，不会合并本地和远程的项目列表。使用现有的 **Add workspace** 表单在选定的守护进程上注册绝对路径。如果链接中的 `?daemon=` 指向此浏览器从未连接过的源，在你于连接界面确认之前不会访问它。跨源连接不提供浏览器本地文件桥，独立和嵌入式 Web Shell 都是如此。HTTPS 页面无法连接 HTTP 守护进程，因此在可信网络之外，请两端都使用 HTTPS。

桌面端在本机应用配置中保存部分**此浏览器**设置。端口变更后，字号、聊天宽度、主题、侧栏分组和面板布局会自动恢复。面板布局包含工作区路径和可恢复标签页的引用。实时预览网址、远程连接信息和守护进程凭据均排除在偏好存储之外。普通浏览器标签页仍按源保存设置。

## 身份验证

在回环之外的任何场景，每个 API 请求都需要 bearer 令牌。可以为可复用的客户端提供稳定的令牌，也可以启动时不提供令牌，使用守护进程生成并打印的临时令牌：

```bash
export QWEN_SERVER_TOKEN="$(openssl rand -hex 32)"
qwen serve --hostname 0.0.0.0 --port 4170
# → uses QWEN_SERVER_TOKEN; generates an ephemeral token if neither token source is supplied
```

随后，客户端在普通 API 请求中发送 `Authorization: Bearer <token>`：如果你导出了令牌，就用 `$QWEN_SERVER_TOKEN`；如果令牌由守护进程生成，就用启动时打印的 bearer 令牌（这种方式不会设置该环境变量，所以要从启动输出中复制）。`/health` **仅在普通回环绑定上**免于验证，这样 pod 内的 k8s/Compose 存活探针不需要凭据。在非回环绑定上（`--hostname 0.0.0.0` 等），`/health` 和其他普通 API 路由一样需要令牌，否则攻击者可以探测任意地址，确认守护进程是否存在。渠道 webhook 入口在所有模式下都是独立的，使用其配置的 `x-qwen-webhook-secret`，而不是守护进程的 bearer 令牌。用 `/capabilities` 端到端验证配置的令牌是否正确：

> **加固的回环模式（`--require-auth`）。** 默认的回环无令牌行为适合单用户笔记本，但在共享开发主机、CI 运行器或多租户工作站上并不安全，因为任何本地用户都能 `curl 127.0.0.1:4170`。传入 `--require-auth` 后，即使绑定在 `127.0.0.1`，每个普通 API 路由（包括 `/health` 和 `/capabilities`）也都必须提供 bearer 令牌。渠道 webhook 入口仍通过 `x-qwen-webhook-secret` 独立验证。Web Shell 文档和资源路由仍在身份验证之前；使用 `--no-web` 可以移除它们。解析不到任何令牌来源时启动会失败；在回环上，令牌来源指 `--token`、`QWEN_SERVER_TOKEN` 或 `--open-with-auth`，最后一个会在启动前装入自己生成的令牌，所以 `--require-auth --open-with-auth` 可以启动。是否生成令牌取决于 `--hostname` 的写法：回环写法（`127.0.0.0/8`、`localhost`、`::1`、`[::1]`）从不生成，而其他任何写法（包括恰好解析到回环地址的 DNS 名称）都会生成一个满足 `--require-auth` 的临时 bearer 令牌，并在启动时打印（如果套接字绑定在回环上，则只打印令牌），每次重启都会轮换，因此可复用的客户端请固定使用 `--token` 或 `QWEN_SERVER_TOKEN`。开启该参数后，**未经身份验证**的客户端无法通过读取 `/capabilities` 发现需要身份验证；发现途径就是 401 响应体本身。通过身份验证后，`caps.features.require_auth` 标签可以在验证后确认部署已经加固（适用于审计/合规界面）：
>
> ```bash
> qwen serve --require-auth --token "$(openssl rand -hex 32)"
> # → /health, /capabilities, /session, … all require Authorization: Bearer …
> curl http://127.0.0.1:4170/health
> # → 401
> curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4170/capabilities | jq '.features | index("require_auth")'
> # → 13   (or whatever index — non-null after authenticating means the tag is present)
> ```

```bash
# Paste the bearer the daemon printed at startup, or your own QWEN_SERVER_TOKEN.
TOKEN='<printed bearer>'
curl -H "Authorization: Bearer $TOKEN" http://your-host:4170/capabilities
# → {"v":1,"mode":"http-bridge","features":[...],"modelServices":[],"workspaceCwd":"/path/to/your-project"}
# Wrong token → 401
```

令牌比较采用常数时间算法（SHA-256 + `crypto.timingSafeEqual`）；对于「缺少请求头」「认证方案错误」和「令牌错误」，401 响应完全相同，因此无法通过旁路信道区分。

### 带身份验证的 Web Shell 启动

如果想以单用户方式带身份验证启动，又不想手动创建令牌，请显式开启：

```bash
qwen serve --open-with-auth
```

这种仅限回环的模式会在 `--token` 和 `QWEN_SERVER_TOKEN` 都未提供令牌时生成一个 256 位的 bearer 令牌，然后以 `#token=` URL 片段的形式交给打开的 Web Shell。Shell 会移除该片段，把凭据保存在该标签页的 `sessionStorage` 中；刷新页面不受影响，但关闭标签页或重启守护进程会丢失凭据。在 CI、SSH 或其他无法自动打开浏览器的环境中，守护进程会正常启动，并打印带片段的 URL，供你手动打开。打印出的 URL 包含密钥。

该参数默认关闭，包含打开浏览器的行为，并要求启用 Web Shell、已构建的 Web Shell 资源以及回环绑定。单独的 `qwen serve --open` 在回环上仍然不使用令牌。在带身份验证的打开模式下，普通 API 路由会拒绝不带 bearer 令牌的其他本地客户端；静态 Web Shell 资源和回环 `/health` 保持现有的验证前行为，除非同时设置了 `--require-auth`。如果需要多个客户端或可重新打开的 Web Shell，请改用稳定的共享令牌：

```bash
export QWEN_SERVER_TOKEN="$(openssl rand -hex 32)"
qwen serve --open
```

`--open-with-auth` 是 CLI 提供的便捷功能，不是另一种守护进程令牌来源：如果定义了 `--token` 选项（即使为空），就选用它，否则选用 `QWEN_SERVER_TOKEN`，然后去掉所选值的首尾空白，仅在结果为空时才生成令牌。守护进程不会持久保存生成的值，也不会把它导出为 `QWEN_SERVER_TOKEN`；现有的内部带身份验证子进程交接机制保持不变。Web Shell 只把它在浏览器中的副本保存在接收它的标签页的 `sessionStorage` 中；该模式不新增任何跨标签页或外部客户端的凭据发现机制。该令牌无法单独撤销，也不绑定客户端身份。持有它即拥有与任何其他 bearer 令牌相同的守护进程权限。参见[带身份验证的 Web Shell 启动设计](../design/2026-08-22-serve-open-with-auth.md)以及 [#4514](https://github.com/QwenLM/qwen-code/issues/4514) 中的相关后续工作。

## HTTPS / TLS

守护进程默认提供纯 HTTP 服务。这在 `localhost` 上没有问题，但手机或平板通过 `http://` 访问局域网 IP（`https://192.168.x.x:4170`）时**不是**[安全上下文](https://developer.mozilla.org/en-US/docs/Web/Security/Secure_Contexts)，因此浏览器会阻止 `getUserMedia`（语音输入）、WebRTC 以及其他仅限安全上下文的 API。传入 `--tls-cert` + `--tls-key`，通过 HTTPS 提供 Web Shell，即可解锁这些功能：

```bash
# 1. Install a local CA and trust it (one-time). The mobile device must
#    also trust this CA — mkcert prints where the root cert lives.
mkcert -install

# 2. Generate a cert for your machine's LAN IP. Add localhost / 127.0.0.1 to
#    the SANs too: with `--open`, the daemon rewrites the browser URL to
#    127.0.0.1, so a cert scoped to only the LAN IP would be rejected with
#    ERR_CERT_COMMON_NAME_INVALID. (mkcert names the output after all hosts.)
mkcert 192.168.1.100 localhost 127.0.0.1

# 3. Start the daemon over HTTPS. Non-loopback binds still require a token,
#    and the browser Origin must be allowed through CORS.
qwen serve \
  --hostname 0.0.0.0 \
  --token "$(openssl rand -hex 32)" \
  --tls-cert "./192.168.1.100+2.pem" \
  --tls-key "./192.168.1.100+2-key.pem" \
  --allow-origin "https://192.168.1.100:4170"
# → qwen serve listening on https://0.0.0.0:4170
```

说明：

- **两个参数要么都提供，要么都不提供**：只提供其中一个时启动会失败（只有证书没有私钥，无法启动 HTTPS 监听器）。
- **TLS 与身份验证相互独立**：HTTPS 负责加密传输；配置了 bearer 令牌时，令牌保护除普通回环绑定上的 `/health` 之外的所有普通 API 路由。传入 `--require-auth` 可以把回环 `/health` 也纳入保护。渠道 webhook 入口始终使用自己的共享密钥。非回环绑定无论是否启用 TLS 都始终带有令牌：要么是你传入的令牌，要么是守护进程在启动时生成并打印的临时令牌。
- **范围仅限 TLS 终止**：不自动生成证书，不支持 ACME / Let's Encrypt。这是为局域网/开发场景提供的便利；面向互联网的部署请在反向代理上终止 TLS（参见下文的[威胁模型](#默认部署威胁模型)）。
- **渠道 worker 通过 `https://` 回连守护进程**：因此它们也需要信任服务证书。自签名证书（或自带根证书的完整证书链）无需任何配置：守护进程会把它注入每个 worker 的 `NODE_EXTRA_CA_CERTS`。上面的 mkcert 流程使用的是**由 CA 签发**的证书，仅凭叶证书无法锚定证书链；在使用 `--channel` 启动之前，请在守护进程的启动环境中导出 `NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem"`。操作者设置的值会与守护进程证书*合并*，而不是被替换。不设置的话，守护进程会正常启动，但每个渠道 worker 都会因 `UNABLE_TO_VERIFY_LEAF_SIGNATURE` 循环重启；守护进程日志会在启动时指出这一缺失。
- **IPv6 通配绑定会通过本机实际分配的回环地址回连**：`--hostname ::`（或 `[::]`）会绑定一个 IPv6 套接字。（空的 `--hostname` 永远不会到达监听器：启动时会在绑定前将其视为操作者错误并拒绝，因此未设置 `HOSTNAME` 的 compose 文件会明确报错，而不是悄悄绑定到通配地址。）该套接字是双栈的（Node 会在其上固定 `IPV6_V6ONLY=0`，所以 `net.ipv6.bindv6only` sysctl 不会改变这一点），两个回环地址通常都能访问它；但完全没有 IPv4 的主机只有 `::1`，而绑定了 `::` 但回环接口上没有 `::1` 的主机（例如 `net.ipv6.conf.lo.disable_ipv6=1`）只有 `127.0.0.1`。如果本机分配了该地址，worker 会连接 `[::1]`，否则连接 `127.0.0.1`。用于 IPv6 通配绑定的服务证书应在 SAN 中同时包含两个回环地址（`mkcert localhost 127.0.0.1 ::1` 即可覆盖）；启动时的信任诊断会检查 worker 实际要连接的 URL，并指出缺失项。`--hostname 0.0.0.0` 不受影响，仍需要 `127.0.0.1`。
- **原地轮换 `--tls-cert` 需要重启守护进程**：守护进程提供的是启动时读取的证书内容，因此在重启之前，重新拉起的 worker 可能加载到比守护进程所提供的更新的内容，导致握手失败。

## 内置第三方 OAuth 登录（GitHub / OIDC / 钉钉 / 微信）

要在远程浏览器中用短期、可撤销的 `HttpOnly` 会话 Cookie（HTTPS 下为 `__Host-qwen_session`）取代长期有效的静态 bearer 令牌，请为 **GitHub**、任何支持授权码 + PKCE 以及非对称 JWKS ID 令牌的标准 **OpenID Connect (OIDC)** 身份提供商、**钉钉** 开放平台 OAuth 2.0，和/或 **微信** 开放平台网站应用扫码登录配置内置 OAuth。

可以在操作者自有的设置中配置（`~/.qwen/settings.json` 的 `serve.oauth` 下；出于安全考虑，工作区设置会被忽略），也可以通过传给 `--oauth-config <path>`（或 `QWEN_SERVE_OAUTH_CONFIG`）的独立 JSON 文件配置：

```json
{
  "enabled": true,
  "publicOrigin": "https://daemon.example.com",
  "allowBearer": true,
  "sessionTtlSeconds": 86400,
  "sessionIdleTtlSeconds": 28800,
  "providers": [
    {
      "id": "github",
      "type": "github",
      "label": "GitHub",
      "clientId": "Ov23li...",
      "clientSecretEnv": "QWEN_SERVE_GITHUB_CLIENT_SECRET",
      "allowedSubjects": ["123456"]
    },
    {
      "id": "corp",
      "type": "oidc",
      "label": "Company SSO",
      "issuer": "https://idp.example.com",
      "clientId": "qwen-daemon",
      "clientSecretEnv": "QWEN_SERVE_OIDC_CLIENT_SECRET",
      "allowedSubjects": ["user-sub-1"],
      "allowedEmails": ["alice@example.com"]
    },
    {
      "id": "dingtalk",
      "type": "dingtalk",
      "label": "DingTalk",
      "clientId": "dingxxxxxxxx",
      "clientSecretEnv": "QWEN_SERVE_DINGTALK_CLIENT_SECRET",
      "allowedSubjects": ["unionId_xxxxxxxx"],
      "allowedCorpIds": ["ding9f50xxxx"],
      "corpId": "ding9f50xxxx"
    },
    {
      "id": "wechat",
      "type": "wechat",
      "label": "WeChat",
      "clientId": "wx1234567890abcdef",
      "clientSecretEnv": "QWEN_SERVE_WECHAT_CLIENT_SECRET",
      "allowedSubjects": ["o6_bmasdasdsad6_2sgVt7hMZOPfL"]
    }
  ]
}
```

将提供商回调 URL 注册为 `<publicOrigin>/auth/oauth/callback/<provider-id>`（例如 `https://daemon.example.com/auth/oauth/callback/github`、`https://daemon.example.com/auth/oauth/callback/dingtalk` 或 `https://daemon.example.com/auth/oauth/callback/wechat`），导出所启用提供商引用的密钥环境变量，然后启动：

```bash
export QWEN_SERVE_GITHUB_CLIENT_SECRET="..."
export QWEN_SERVE_OIDC_CLIENT_SECRET="..."
export QWEN_SERVE_DINGTALK_CLIENT_SECRET="..."
export QWEN_SERVE_WECHAT_CLIENT_SECRET="..."
qwen serve --hostname 0.0.0.0 --oauth-config /etc/qwen/oauth.json
```

安全特性与选项：

- **失败即关闭的授权允许列表**：OAuth 身份验证只证明身份，不代表拥有主机权限。每个提供商都必须在 `allowedSubjects`（推荐使用不可变的 GitHub 数字用户 ID、OIDC `sub`、钉钉 `unionId` 或微信 `unionid`）、`allowedLogins`（GitHub）或 `allowedEmails`（OIDC，严格要求 `email_verified: true`）中至少列出一项。对于钉钉，`allowedSubjects`（`unionId`）为必填项（因钉钉不声明 `email_verified`，配置 `allowedEmails` 或 `allowedLogins` 会在启动期报错拒绝），访客账号（`visitor: true`）一律拒绝；可选的 `allowedCorpIds` 作为严格的 **AND** 组织约束（会自动附带 `corpid` 授权范围）。对于微信，`allowedSubjects`（`unionid`）为必填项（因微信不提供已验证邮箱，配置 `allowedEmails` 或 `allowedLogins` 会在启动期报错拒绝），快照账号（`is_snapshotuser`）一律拒绝，且缺少 `unionid` 的响应会失败关闭。首次使用钉钉或微信扫码被拒时，守护进程仅在服务端日志打印该用户的 `unionId` / `unionid`，便于运维者直接复制到 `allowedSubjects` 中而不向浏览器泄露任何信息。
- **远程源必须使用 HTTPS**：非回环的 `publicOrigin`、OIDC `issuer` 以及可选的自定义基础地址（`webBaseUrl`、`authBaseUrl`、`apiBaseUrl`）都必须使用 `https://`。重定向 URI 始终根据 `publicOrigin` 构建，从不使用转发的请求头。
- **钉钉前置条件**：需在钉钉开发者后台为应用开通个人通讯录读权限（`Contact.User.Read`）以通过 `GET /v1.0/contact/users/me` 获取 `unionId`，并登记 `<publicOrigin>/auth/oauth/callback/<provider-id>` 作为回调 URL。可选的 `corpId` 仅用于在钉钉登录页预选组织（不替代 `allowedCorpIds` 服务端校验）；可选的 `authBaseUrl` / `apiBaseUrl` 可覆盖默认的 `https://login.dingtalk.com` 与 `https://api.dingtalk.com`，以支持专属钉钉或私有化部署。
- **微信开放平台前置条件**：需在已认证的微信开放平台账号下创建**网站应用**（通过 `snsapi_login` 返回 `unionid`），将授权回调域配置为 `publicOrigin` 对应的域名，并把 `AppID` / `AppSecret` 填入 `clientId` / `clientSecretEnv`。可选的 `authBaseUrl` / `apiBaseUrl` 可覆盖默认的 `https://open.weixin.qq.com` 与 `https://api.weixin.qq.com`，以支持内网反向代理或私密中继网关。
- **同源 `HttpOnly` 会话 + CSRF/CSWSH 防护**：浏览器会话使用 `HttpOnly; SameSite=Lax` Cookie（HTTPS 下加上 `Secure`）。使用 Cookie 验证的修改请求要求 `Origin` / `Sec-Fetch-Site: same-origin` 严格同源，使用 Cookie 验证的 WebSocket 升级要求经过验证的同源 `Origin`。只有会话的 SHA-256 哈希会持久保存（`0600`）在 `$RUNTIME_DIR/daemon/oauth-sessions.json` 中；`publicOrigin` 或提供商的允许列表/客户端配置发生变化时，已持久保存的会话会被忽略。
- **与 bearer 令牌共存**：`allowBearer` 默认为 `true`，因此 CLI、SDK 和渠道 worker 可以继续使用 `QWEN_SERVER_TOKEN`，而浏览器通过 OAuth 登录（登录界面上有一个可折叠的 bearer 令牌备用入口）。设置 `allowBearer: false` 可在主监听器上禁用 bearer 身份验证；该模式下 Web Shell 的配对二维码/邀请和兑换端点有意不可用，因此 **Mobile access** 配对无法签发设备令牌，请改为在手机上通过 OAuth 登录。
- **会话管理**：在 Web Shell 中打开 **Daemon Status**，可以查看活跃的浏览器会话、撤销丢失的设备或退出登录。

## 默认部署威胁模型

- **仅回环**：`127.0.0.0/8`、`localhost` 或 `::1`；无需身份验证。
- **`localhost` 只解析一次并固定，开始监听后再做校验**：如果它的实际监听地址不在 `127.0.0.0/8` 或 `::1` 内，无令牌启动会关闭监听器并失败。
- **`--hostname 0.0.0.0` 需要令牌**：两种令牌来源都未提供时会自动生成一个；显式设为空的来源仍会失败关闭。
- **`LOOPBACK_BINDS` 包含 IPv6**：在无令牌规则中，`::1` 和 `[::1]` 也算作回环。
- **Host 请求头允许列表**：在**回环**绑定上，守护进程会检查 `Host:` 是否匹配 `localhost:port` / `127.0.0.1:port` / `[::1]:port` / `host.docker.internal:port`，或确切的已绑定回环地址和端口（按 RFC 7230 §5.4 不区分大小写），以防御 DNS 重绑定。监听端口 80 或 443 时，也接受对应的不带端口的形式，因为浏览器会省略协议默认端口。这样既支持完整的 IPv4 回环范围（`127.0.0.0/8`），又不会放行无关的 Host。**非回环绑定（`--hostname 0.0.0.0`）有意绕过 Host 允许列表**：暴露面由操作者自行选定，因此 bearer 令牌检查是普通 API 路由唯一的身份验证层；反向代理 / SNI / 客户端证书固定由操作者负责，而不是守护进程。如果需要在非回环绑定上做基于 Host 的隔离，请在前置代理上终止 TLS 并检查 Host。
- **CORS 默认拒绝所有浏览器 Origin**：返回 `403` JSON。传入 **`--allow-origin <pattern>`**（可重复）可以放行特定的浏览器源。每个值要么是字面量 `*`（任意源；在**回环**绑定上，如果未配置 bearer 令牌，启动会被拒绝，而非回环绑定可以启动，因为令牌生成机制会提供令牌；由于回环上的 `/health` 默认仍在验证之前，建议在回环上使用 `--require-auth` 实现完整加固；注意，Web Shell 静态资源（`/`、`/assets/*`、`/manifest.webmanifest`、`/sw.js`、`/session/:id`、`/plugins`、`/channels`、`/channel-events`、`/live`、`/scheduled-tasks`、`/pr-watches`、`/goals`、`/artifacts` 和 `/settings` 的文档导航）在所有模式下都挂载在 bearer 检查之前，即使使用 `--require-auth` 也不需要验证，因此当剩余的浏览器暴露面需要考虑时，请使用 `--no-web`），要么是规范的 URL 源（`<scheme>://<host>[:<port>]`，不带末尾斜杠 / 路径 / userinfo）。回环主机也可以改用端口通配符（`<scheme>://<loopback-host>:*`）；它要求已配置 bearer 令牌（没有令牌时拒绝启动），严格匹配协议和主机（`127.0.0.1`、`localhost` 和 `[::1]` 是不同的条目），并且是除仅适用于 REST 的 `*` 之外唯一的通配形式。在没有令牌的**回环**绑定上，HTTP(S) 条目必须使用回环主机，除非配置了远程 OAuth（此时非回环的精确源依赖 OAuth 浏览器会话，而不是 bearer 令牌）；非回环绑定始终带有令牌（提供的或生成的），正是因为远程托管的浏览器源可以通过操作者 API 以守护进程用户的身份执行代码。显式的浏览器扩展源保留其无令牌的本地自动化路径。匹配的源会收到正确的 CORS 响应头（`Access-Control-Allow-Origin: <echoed>`、`Vary: Origin`，以及标准的 methods / headers / max-age 和暴露的 `Retry-After`）；不匹配的源仍会收到 403，响应结构与默认拦截相同。`caps.features.allow_origin` 按条件通告，以便 SDK / webui 客户端在发出跨源请求之前预先确认守护进程是否接受。示例：`qwen serve --allow-origin http://localhost:3000 --allow-origin http://localhost:5173`。回环自身源的请求（例如 Web Shell 界面）不受影响：无论是否设置 `--allow-origin`，都有一个单独的 Origin 剥离垫片处理它们。内置远程 Web Shell 的同源 **HTTP** 请求同样无需 `--allow-origin` 即可工作：在非回环主监听器上，如果 `Origin` 等于直连套接字的协议加上规范化后的 `Host` authority，该请求会先通过 bearer 验证，再在 CORS 检查之前剥离 Origin，而其现有的公开静态路由保持免验证。仍有两种例外需要 `--allow-origin`：转发的请求头永远不会建立同源信任，因此终止 TLS 的反向代理的 `https` 浏览器源不算同源（改写 `Host` 请求头的纯 HTTP 中间层同样不算，例如 nginx 默认的 `proxy_set_header Host $proxy_host` 或 k8s Ingress；解决办法是为浏览器看到的源设置 `--allow-origin <origin>`，或让代理原样转发 `Host`；仅做端口转换不需要任何配置，因为只比较转发过来的 `Host`，并且只去掉协议默认的 `:80`/`:443`）；另外，WebSocket 升级路由（终端、语音）保留单独的 CSWSH 检查，只接受同端口的回环源、显式加入允许列表的源（包括回环端口通配符）以及本地控制监听器自身的源；字面量 `*` 在那里不适用。
- **Chrome 扩展的浏览器自动化与框架嵌入是两回事。** `qwen serve --allow-origin chrome-extension://<id>` 允许扩展在框架中嵌入 Web Shell 并连接守护进程。控制台/网络/截图/点击工具需要外部的 CDP MCP 适配器命令：`QWEN_CDP_MCP_COMMAND=/path/to/cdp-mcp-adapter qwen serve --allow-origin chrome-extension://<id>`。CLI 主包不内置浏览器自动化适配器；客户端可以先检查 `caps.features.includes('browser_automation_mcp')`，再把这些工具显示为可用。
- **派生的 `qwen --acp` 子进程会收到其所属运行时的有效环境变量。** 守护进程会冻结一份进程环境基线，把该工作区的设置/env 文件覆盖层应用到运行时本地的快照上，并且绝不会把覆盖层写回 `process.env`；另一个运行时中的同名键不会串过去。`QWEN_SERVER_TOKEN` 会在派生前被清除，因为智能体不需要守护进程的 bearer 令牌。影响加载器的变量（`NODE_OPTIONS`、`npm_config_node_options` 以及 npm 的配置文件重定向、`NODE_PATH`、`OPENSSL_CONF`、`NODE_REPL_EXTERNAL_MODULE`、`npm_config_node_gyp`、`npm_config_init_module`、`LD_PRELOAD`、`LD_AUDIT`、`DYLD_INSERT_LIBRARIES`、`BASH_ENV`、`ZDOTDIR`、导出的 bash 函数定义 `BASH_FUNC_*`）同样永远不会传给会话子进程：守护进程会从自己的 `process.env` 中，以及托管会话的子进程派生时使用的冻结基线环境中清除它们（基线环境只在 `DEV=true` 开发运行环境下保留它们，因为其 `.ts` 入口仍需要 tsx 加载器），`.env` / `settings.json` 的 `env` 来源也会拒绝它们（参见[设置](./configuration/settings.md)）；这适用于守护进程托管的每个会话。除此之外，`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`QWEN_*` 和 `DASHSCOPE_API_KEY` 等基础凭据会原样传递，除非运行时覆盖层修改了它们。**这是有意为之，不是沙箱。** 智能体以同一个 UID 运行并可以使用 shell 工具，因此无论如何，提示注入都能访问 `~/.bashrc`、`~/.aws/credentials` 或 `~/.npmrc` 中的任何内容。运行时之间的环境隔离不是操作系统层面的安全边界；如果某个身份持有你不愿交给智能体的凭据，就不要用它运行 `qwen serve`。
- **智能体的文本读取在子进程本地进行，遵循常规的 CLI 权限规则，而不是工作区文件系统边界。** 直接调用 `read_file` 可以访问所有已注册工作区之外的主机文本路径：外部路径默认需要确认，允许规则或审批模式可能会自动批准。获批的读取使用可配置的 CLI 输出限制，而不是工作区文件系统的返回输出上限、完整快照上限和大文本扫描上限。这适用于所有共用文本读取的调用方，因此 write、edit、notebook、sed 和 artifact 操作执行的预读取会一并失去这些上限，以及工作区文件系统的读取审计、符号链接拒绝和读取侧 TOCTOU 防护；确切列表参见[读取设计](../design/daemon-local-text-reads.md)。由于确认请求的载荷是通过读取文件构建的，工作区外的 diff 会在任何人批准之前就分发给**每个**已连接的 SSE 订阅者，而在交互式 CLI 中，这些内容只有终端前的人能看到。请把通过身份验证的守护进程客户端视为同一个安全主体。HTTP 文件系统路由仍限定在工作区范围内，智能体发现类工具的行为不变。
- **内置文本工具获批的最终写入有一条狭窄的同主机路径。** `write_file`、`edit`、`notebook_edit` 以及 shell 工具的模拟 sed 编辑器，只有在现有权限策略允许执行后才会附加内部来源标记。因此，它们最终的 ACP 文本写入可以指向所属工作区之外的绝对路径，而无需二次确认；允许规则、AUTO/AUTO_EDIT 和 YOLO 的行为与 CLI 相同，而拒绝、Plan、Hook/Guard 拒绝以及执行前取消都不会发送最终写入。如果工具已经进入不可取消的文件系统操作后才取消，该工具保持现有行为。工作区内的目标仍使用 WFS。外部目标使用守护进程的主机写入器，具备相同的信任快照、5 MiB 编码大小上限、叶节点符号链接拒绝、规范路径锁、原子重命名、权限模式保留、默认 `0600` 的新文件模式（可配置，参见[智能体文本写入的新文件模式](./qwen-serve-config.zh-CN.md#代理文本写入的新文件权限模式)）、代次保护和文件系统审计。HTTP 写入、通用或未标记的 ACP 写入、注入的 bridge/workspace-registry/factory 集成以及任意 shell 重定向都不享有这一例外。参见[外部写入设计](../design/daemon-external-tool-text-writes.md)。
- **每个订阅者的 SSE 队列有界**：慢速客户端的队列溢出时，会收到一个 `client_evicted` 终止帧并被关闭；单个卡住的消费者无法拖住守护进程。
- **每个会话的 prompt 准入上限**：默认每个会话最多有 5 个已接受但尚未结束的 prompt。有缺陷的客户端无法为单个会话排入无限多的 prompt promise 或临时 SSE 等待。
- **优雅关闭**：收到 SIGINT/SIGTERM 时，先排空智能体子进程，再关闭监听器（每个子进程 10 秒期限）。

> ⚠️ **权限投票限定在会话范围内，另外还有一条始终适用的共享 bearer 令牌注意事项。** 优先使用 `POST /session/:id/permission/:requestId`：它会路由到拥有该活动会话的运行时，从不回退到主 bridge；新的多工作区集成应始终使用此路由（先预检 `caps.features.session_permission_vote`）。旧的进程全局路由 `POST /permission/:requestId` 仍保留给较早的单工作区客户端：它绑定到主运行时，对于由另一个已注册运行时拥有的会话会返回 `404`，响应体与默认 `first-responder` 策略下投票落空时相同，因此该路由返回 `404` 本身并不意味着请求已被回答。路由表：[守护进程 REST API 参考](../developers/daemon-rest-api-reference.md#permissions)。始终适用的注意事项：每个持有 bearer 令牌的客户端都是同一个安全主体，不要让 `qwen serve` 使用与不可信方共享的 bearer 令牌。
>
> ⚠️ **已知限制：`POST /session/:id/prompt` 请求体上限为 10 MB。** 包含图片 / PDF / 音频且超过 10 MB 的多模态 prompt 会在路由逻辑运行之前、解析请求体时失败（不支持流式传输，也不会在上传中途中止）。解决办法：在客户端缩小内容，或传入路径引用，让智能体通过 `readTextFile` 读取文件。
>
> **NAT 之后的幽灵 SSE 连接：默认有上限。** 如果客户端消失时没有发送 TCP RST（例如 NAT 设备静默丢弃空闲流），或只是不再读取数据，它的套接字在内核层面仍保持「存活」。三层默认开启的机制会限制其影响：
>
> 1. **写入停滞回收器**：在 REST 会话事件流（`GET /session/:id/events`）上，15 秒心跳会持续尝试写入；一旦内核发送缓冲区填满，写入就会停滞在 `drain` 上，停滞时间超过预算（默认 60 秒，可用 [`--writer-idle-timeout-ms <n>`](./qwen-serve-config.zh-CN.md#截止时间和写入端空闲超时) 覆盖）的流会收到带 `reason: 'writer_idle_timeout'` 的 `client_evicted` 终止帧并被强制关闭（发送 RST，因此即使对端窗口为零，也能释放监听器槽位）。心跳能持续刷出的健康空闲流在任何预算下都不会被驱逐。
> 2. **TCP keepalive**：主监听器、本地控制监听器和远程访问监听器上每个已接受的套接字都启用 keepalive，空闲延迟为 30 秒，让内核在套接字空闲时回收对端已消失的半开连接。
> 3. **SSE 准入上限**：`--max-sse-connections`（默认为监听器上限的 80%）会在溢出的流占满所有 `server.maxConnections` 槽位之前，以 `503` + `Retry-After` 拒绝它们，因此即使在饱和状态下，`/health` 和 Web Shell 仍可访问。该上限覆盖所有长连接流：REST 会话事件流、智能体 session-events、会话/工作区生成、artifact 库和旁支问题流、托管 harness 事件处理器，以及 ACP SSE/WebSocket 传输。每个配对监听器（本地控制 / 远程访问）还会额外限制在其自身 64 个套接字预算的 80%（51 个流），因此局域网中的大量设备也无法拖垮配对入口。
>
> 范围：写入停滞回收器（第 1 层）只覆盖 REST 会话事件流；其他流随各自的生命周期结束（生成器完成、ACP 空闲 TTL 回收、心跳持续刷出），在此期间受共享上限约束。对端停止读取时，这些流上的写入会停滞，却没有回收器收回槽位：该流会一直占用其在上限中的份额，直到生命周期结束或关闭时被强制关闭，因此停滞的非 REST 流可能消耗本可在 REST 上由回收器收回的余量；共享上限限制了同时存在的此类槽位数量。占用情况会分两处报告：`restSseActive` 仍只统计 REST 事件流，而 `runtime.transport.streamOccupancy`（总数、按流类型、按监听器）和深度健康检查的 `connectedClients` 覆盖所有流，并对照同一上限（`limits.maxSseConnections`、`limits.maxSseConnectionsPerListener`、`connectedClientsMax`）。每个会话的 EventBus 订阅者上限（64）和每个挂载点的 ACP 连接上限仍作为额外的协议层限制。
>
> 在会吞掉 RST 的网络上，操作者可以收紧回收器预算（例如 `30000`）；显式设置该参数值时，会通告能力标签 `writer_idle_timeout`。
