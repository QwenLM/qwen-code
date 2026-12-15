# 在手机或平板上使用 Qwen Code

[English](./qwen-serve-mobile.md) | [简体中文](./qwen-serve-mobile.zh-CN.md)

在电脑上启动 Qwen Code，在手机上继续工作。你可以用浏览器发送任务、查看进度和审批修改。电脑负责执行工具，项目文件也留在电脑上。

## 开始之前

1. 让两台设备连接同一个可信的私人 Wi-Fi。
2. 在电脑上[配置 Qwen Code](./quickstart.md)。进入项目目录，运行 `qwen`，确认模型能回复，然后退出交互会话。扫码配对不会配置模型。
3. 从下表中**任选一种**连接方式。如果手机打开 Web Shell 的 HTTPS 地址时已经没有证书警告，可以直接[添加到主屏幕](#将-qwen-code-添加到主屏幕)。

| 局域网连接     | [试用 HTTP](#试用-http) | [配置 HTTPS](#配置-https) |
| -------------- | ----------------------- | ------------------------- |
| 扫码配对       | 支持                    | 支持                      |
| 加密传输       | 否                      | 是                        |
| 麦克风         | 不可用                  | 授权后可用                |
| Service Worker | 不可用                  | 支持                      |
| 证书           | 无需                    | 手机需信任                |

> 请妥善保管二维码和配对链接。拿到它们的人可以在你的电脑上执行命令。不要分享含有这些信息的截图或日志。不要将端口转发到公网。

## 试用 HTTP

HTTP 会以明文传输令牌和数据。如果只想在可信网络上短暂试用，请在项目目录中运行：

```sh
qwen serve --local-control
```

如果提示选择网络，请将 `qwen serve --local-control --local-control-address 192.168.1.42` 中的 IP 换成电脑的 Wi-Fi IPv4 地址再运行。不要加 `--hostname 0.0.0.0`，本地控制会单独监听所选地址。

接下来[扫码并验证连接](#扫码并验证连接)。日常使用建议改用 HTTPS。

## 配置 HTTPS

可以直接从这里开始，无需先试用 HTTP。Web Shell 已内置渐进式 Web 应用（PWA），不需要另装服务器。

### 在电脑上创建证书

在 macOS 上查看当前网络的详细信息，在 Windows 上运行 `ipconfig`，在 Linux 上运行 `ip -4 addr`。找到电脑的 Wi-Fi IPv4 地址，不要选 VPN 地址。如果可以，在路由器上为电脑保留这个地址。

[安装 mkcert](https://github.com/FiloSottile/mkcert#installation)。在装有 Homebrew 的 macOS 上，运行 `brew install mkcert`。在项目目录中打开终端。将示例 IP 换成电脑的实际地址，**任选一条**命令设置 `LAN_IP`：

- Bash 或 Zsh：`LAN_IP=192.168.1.42`
- PowerShell：`$LAN_IP = '192.168.1.42'`

接下来的配置都在这个终端中执行。把私钥保存在项目目录之外。

```sh
mkdir "$HOME/qwen-mobile"
mkcert -install
mkcert -cert-file "$HOME/qwen-mobile/serve.pem" -key-file "$HOME/qwen-mobile/serve-key.pem" localhost 127.0.0.1 "$LAN_IP"
mkcert -CAROOT
```

`mkcert -install` 会请求电脑信任一个本地证书颁发机构（CA），可能需要管理员授权。最后一条命令会显示 CA 目录。

### 让手机信任证书

手机需要单独设置信任。受信任的 CA 也能为其他网站签发证书。只安装自己掌控的 CA。通过 USB 数据线或隔空投送等可信渠道，从 CA 目录中**只传输 `rootCA.pem`**。绝不要分享 `rootCA-key.pem` 或 `serve-key.pem`。

- **iPhone 或 iPad**：打开证书，允许下载描述文件。进入「设置 → 通用 → VPN 与设备管理」，选择并安装刚下载的描述文件。再进入「设置 → 通用 → 关于本机 → 证书信任设置」，为该根证书开启完全信任。
- **Android**：在设置中搜索「安装证书」。选择「CA 证书」，验证身份后选择文件。如果文件选择器不显示 `.pem` 文件，可以将副本改名为 `rootCA.crt`。不同设备的菜单名称可能不同。

如果组织策略禁止安装 CA，请联系管理员获取受信任的 HTTPS 地址。不要跳过证书警告。

### 启动 HTTPS

如果之前试用了 HTTP，请等待任务结束，在试用终端按 `Ctrl+C` 停止服务。在设置了 `LAN_IP` 的终端中运行：

```sh
qwen serve --local-control --local-control-address "$LAN_IP" --tls-cert "$HOME/qwen-mobile/serve.pem" --tls-key "$HOME/qwen-mobile/serve-key.pem"
```

## 扫码并验证连接

1. 保持终端打开。用手机相机扫描当前终端的 **Local Control** 二维码，在 Safari 或 Chrome 中打开链接。使用终端显示的地址和端口。手机上的 `localhost` 指向手机自己。
2. **如果使用 HTTPS**，确认地址以 `https://` 开头，浏览器没有显示证书警告。
3. **验证连接**：核对消息输入区选中的项目。
4. **验证模型**：发送「只回复 OK，不要使用工具」。确认消息下方出现了回复。

![模拟手机视口中的测试模型回复 OK](../assets/qwen-serve-mobile/phone.png)

## 将 Qwen Code 添加到主屏幕

使用手机信任的 HTTPS 页面。如果之前试用了 HTTP，请先[配置 HTTPS](#配置-https)。

- **iPhone 或 iPad**：在 Safari 中轻点「分享 → 添加到主屏幕」。如果看到「作为网页 App 打开」，请开启它。轻点「添加」。
- **Android**：在 Chrome 中轻点「⋮ → 添加到主屏幕 → 安装」。部分版本显示「安装应用」。

从主屏幕打开 **Qwen Code**。应用从根路径 `/` 启动，不会保留配对链接。如果提示输入本地控制令牌，请使用当前终端配对链接中 `#token=` 后面的值。不要输入模型 API 密钥。

**验证应用**：从侧栏打开会话。如果之前发过测试消息，确认能看到回复。否则，现在发送一条消息，确认能收到回复。

## 继续工作和断开连接

选择已有会话或「新建会话」，核对工作区。展开工具调用摘要，查看执行记录。如果需要审批，请先核对命令和目标文件。其他已连接的客户端也可能先回答同一个审批请求。

![模拟手机视口中展开的工具调用记录，显示本地测试模型调用了 WriteFile](../assets/qwen-serve-mobile/task.png)

要撤销访问并保持服务（Daemon）运行，请打开电脑本机的 Web Shell。选择「设置 → 守护进程 → 本地控制 → 断开手机访问」。确认卡片显示已关闭。

![电脑端 Web Shell 的本地控制卡片，访问已关闭](../assets/qwen-serve-mobile/control.png)

这会断开通过该入口连接的所有客户端。删除主屏幕图标不会撤销访问权限。如果不再使用这个 CA，也请从手机移除对应的描述文件或证书。

## 常见问题

- **手机锁屏后，任务还会继续吗？** 锁屏或关闭页面不会停止 Daemon。电脑保持唤醒时，任务可以继续。重新打开会话，检查是否有待审批的操作。
- **可以关闭电脑吗？** 不可以。应用会缓存静态资源，但不能离线执行任务。如需开机启动，请参考[本地常驻部署模板](./qwen-serve-deploy-local.md)。模板默认不启用手机访问。请保护好含有配对链接的日志。
- **可以切换到蜂窝网络吗？** 仅靠上述配置不行。手机需要能通过网络访问电脑。
- **扫码后连接超时**：检查当前端口、电脑是否休眠、防火墙规则，以及访客 Wi-Fi 是否隔离设备。不要关闭防火墙。
- **证书警告再次出现**：检查手机是否信任证书。如果 IP 变了，重新设置 `LAN_IP`，再次运行 `mkcert -cert-file` 命令，重启 HTTPS 服务，重新扫码并替换旧图标。
- **找不到安装入口**：用完整浏览器打开受信任的 HTTPS 页面，不要停留在扫码预览页。是否提供安装入口由浏览器决定。能创建快捷方式不代表 Service Worker 已启用。
- **重启后应用要求输入令牌**：使用最新的配对链接。如果地址变了，请从新地址重新安装。
- **能聊天但不能使用语音**：检查 HTTPS 和麦克风权限。如果使用其他监听方式或代理，请核对[浏览器来源要求](./qwen-serve.md#remote-web-shell-and-phone-access)。
