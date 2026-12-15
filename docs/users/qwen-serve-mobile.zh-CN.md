# 在手机或平板上使用 Qwen Code

[English](./qwen-serve-mobile.md) | [简体中文](./qwen-serve-mobile.zh-CN.md)

电脑执行工具，项目文件也留在电脑上。你可以在手机上通过 Web Shell 发送任务、查看进度或审批修改。手机只需要浏览器。

- **在私人 Wi-Fi 下试用**：按下文步骤扫描终端里的二维码。
- **日常使用**：先[配置 HTTPS](#配置-https)，再[将 Qwen Code 添加到主屏幕](#将-qwen-code-添加到主屏幕)。如果手机打开 HTTPS 地址时已经没有证书警告，可以跳过证书配置。

## 通过 Wi-Fi 连接

先在电脑上[配置 Qwen Code](./quickstart.md)。进入项目目录，运行 `qwen`，确认模型能回复，然后退出交互会话。扫码只让浏览器连接到电脑上的服务（Daemon），不会配置模型。

> 快速试用使用未加密的 HTTP。只在可信的私人网络上试用。拿到配对链接或二维码的人可以操作你的电脑，包括执行命令。不要在共享日志或截图中暴露它们。不要将端口转发到公网。

1. 让两台设备连接同一个 Wi-Fi。在电脑的项目目录中运行：

   ```sh
   qwen serve --local-control
   ```

2. 保持终端打开。用手机相机扫描 **Local Control** 二维码，在 Safari 或 Chrome 中打开链接。使用终端显示的地址和端口。手机上的 `localhost` 指向手机自己。
3. 核对输入框下方的项目名。发送「只回复 OK，不要使用工具」。收到回复就说明连接和模型都可用。

![模拟手机视口下的 Web Shell：输入框里是待发送的测试消息，下方选中了 demo 项目](../assets/qwen-serve-mobile/phone.png)

如果 Qwen 提示选择网络，请指定电脑的 Wi-Fi IPv4 地址。例如，运行 `qwen serve --local-control --local-control-address 192.168.1.42`。请把本文所有示例 IP 换成实际地址。不要加 `--hostname 0.0.0.0`，本地控制会单独监听所选地址。

## 配置 HTTPS

Web Shell 已内置渐进式 Web 应用（PWA），不需要另装服务器。通过局域网 IP 使用普通 HTTP 时，浏览器无法启用 Service Worker，也可能阻止麦克风访问。

### 在电脑上创建证书

在 macOS 上查看当前网络的详细信息，在 Windows 上运行 `ipconfig`，在 Linux 上运行 `ip -4 addr`。找到电脑的 Wi-Fi IPv4 地址，不要选 VPN 地址。如果可以，在路由器上为电脑保留这个地址。

按操作系统[安装 mkcert](https://github.com/FiloSottile/mkcert#installation)。在装有 Homebrew 的 macOS 上，运行 `brew install mkcert`。另开一个终端，先替换 `192.168.1.42`，再用 Bash、Zsh 或 PowerShell 执行以下命令。把私钥保存在项目目录之外。

```sh
mkdir "$HOME/qwen-mobile"
mkcert -install
mkcert -cert-file "$HOME/qwen-mobile/serve.pem" -key-file "$HOME/qwen-mobile/serve-key.pem" localhost 127.0.0.1 192.168.1.42
mkcert -CAROOT
```

`mkcert -install` 会让电脑信任一个本地证书颁发机构（CA），可能需要管理员授权。最后一条命令会显示 CA 目录。

### 让手机信任证书

电脑信任这个 CA，不代表手机也信任它。受信任的 CA 也能为其他网站签发证书。只安装自己掌控的 CA。通过 USB 数据线或隔空投送等可信渠道，从 CA 目录中**只传输 `rootCA.pem`**。绝不要分享 `rootCA-key.pem` 或 `serve-key.pem`。

- **iPhone 或 iPad**：打开证书，允许下载描述文件。进入「设置 → 通用 → VPN 与设备管理」，选择并安装刚下载的描述文件。再进入「设置 → 通用 → 关于本机 → 证书信任设置」，为该根证书开启完全信任。
- **Android**：在设置中搜索「安装证书」。选择「CA 证书」，验证身份后选择文件。如果文件选择器不显示 `.pem` 文件，可以将副本改名为 `rootCA.crt`。不同设备的菜单名称可能不同。

如果组织策略禁止安装 CA，请联系管理员获取受信任的 HTTPS 地址。不要跳过证书警告。

### 重启并验证

等待正在执行的任务结束。在快速试用的终端按 `Ctrl+C` 停止该 Daemon。在项目目录中运行：

```sh
qwen serve --local-control --local-control-address 192.168.1.42 --tls-cert "$HOME/qwen-mobile/serve.pem" --tls-key "$HOME/qwen-mobile/serve-key.pem"
```

扫描**新二维码**。确认地址以 `https://` 开头，浏览器没有显示证书警告。再发送一次测试消息，收到回复后再安装应用。

## 将 Qwen Code 添加到主屏幕

- **iPhone 或 iPad**：在 Safari 中打开 HTTPS 页面。轻点「分享 → 添加到主屏幕」。如果看到「作为网页 App 打开」，请开启它。轻点「添加」。
- **Android**：在 Chrome 中打开 HTTPS 页面。轻点「⋮ → 添加到主屏幕 → 安装」。部分版本显示「安装应用」。

从主屏幕打开 **Qwen Code**。应用从服务器根路径 `/` 启动，不会保留当前会话链接或配对链接。如果提示输入令牌，请使用当前终端配对链接中 `#token=` 后面的本地控制令牌。不要输入模型 API 密钥。打开侧栏，选择之前的会话。

应用会缓存静态资源，但不能离线使用会话。电脑必须保持唤醒，手机也必须能连接到电脑。安装应用并不会让手机在切换到蜂窝网络后仍能访问局域网地址。

## 继续工作和断开连接

- 打开菜单，选择已有会话，或选择「新建会话」，核对工作区后再发送任务。展开工具记录可以查看输出或代码差异。审批前先核对命令和目标文件。其他已连接的客户端也可能先回答同一个审批请求。
- 关闭手机页面不会停止 Daemon。重新打开会话即可查看进度或待审批操作。如需开机启动，请参考[本地常驻部署模板](./qwen-serve-deploy-local.md)。模板默认不启用手机访问。配对链接含有令牌，请保护好服务日志。
- 要撤销此次配对并保持 Daemon 运行，请在电脑本机的 Web Shell 中选择「设置 → 本地控制 → 断开手机访问」。这会断开通过该入口连接的所有客户端。删除主屏幕图标不会撤销访问权限。如果不再使用这个 CA，也请从手机移除对应的描述文件或证书。

## 常见问题

- **扫码后连接超时**：检查当前端口、电脑是否休眠、防火墙规则，以及访客 Wi-Fi 是否隔离设备。不要关闭防火墙。
- **证书警告再次出现**：检查手机是否完全信任根证书。如果电脑 IP 变了，请为新 IP 重新签发服务器证书，重启服务，重新扫码并替换旧的主屏幕图标。
- **找不到安装入口**：用完整浏览器打开受信任的 HTTPS 页面，不要停留在扫码预览页。是否提供安装入口由浏览器决定。能创建快捷方式不代表 Service Worker 已启用。
- **重启后应用要求输入令牌**：使用最新的配对链接。如果地址变了，请从新地址重新安装。
- **能聊天但不能使用语音**：检查 HTTPS 和麦克风权限。如果使用其他监听方式或代理，请核对[浏览器来源要求](./qwen-serve.md#remote-web-shell-and-phone-access)。
