# R8：Worker Runner 命令行

[English](worker-runner-cli.md) | [简体中文](worker-runner-cli.zh-CN.md)

## 问题与范围

[Runner 资源池](runner-fleet.zh-CN.md) 需要独立部署脚本。将同一运行时随 Node CLI 分发，不改变 Gateway 策略、个人 Worker 服务、Native Job 或 CI 路由。仅支持 Linux 用户级 systemd；不安装系统级服务，不新增凭证存储。

## 设计

- `qwen worker runner start --manager-config PATH [--config PATH]` 前台运行。要求操作员显式配置固定镜像、池、隔离目录、标签和资源上限。启动或启用时可用 `--repo`、`--slots`、`--labels` 覆盖。通过 `worker connect --no-shell` 配对。使用服务账户已登录的 `gh` CLI，凭证不得进入单元文件。
- `enable` 校验相同配置，安装独立的 `qwen-worker-runner.service`，执行 `worker runner start`。`status` 展示本地服务状态，不代表远端作业就绪。`drain` 停止并关闭自启，`resume` 启动并恢复自启，`disable` 排空并删除受管单元。以上操作均不授予或撤销远端权限。每机只安装一个用户级服务，不并行运行独立管理器。
- 命令路由与服务生命周期位于 `packages/cli/src`。CLI 构建、CI 缓存和发布打包共用 `scripts/runner-assets.mjs` 中的 fleet 和 manager 模块清单。修改任一模块都会使 CLI 和依赖它的工作区缓存失效。从可信安装位置加载，不依赖当前目录。终止时通知 Fleet 并等待清理后退出。`enable` 安装过程中收到 SIGINT 或 SIGTERM 时会请求回滚。请等待清理完成，若回滚失败请使用 `status` 检查服务状态。

## 操作顺序

从[管理器模板](../../scripts/ci/ephemeral-runner/config.example.json)开始，替换示例仓库、`runnerGroupId`、池、标签、镜像摘要、状态和日志路径。使用专用主机及受限 GitHub Runner 组，标签本身不能限制谁可提交作业。两份 JSON 和管理器目录都放在所有工作区之外。为服务账户配置 `gh` 认证。先停止已有的独立管理器。主机重启后如需无人值守启动，请确认服务账户的 systemd 用户管理器可在没有交互式登录时运行，例如启用 lingering。

```sh
qwen worker runner enable --manager-config /etc/qwen-ephemeral-runner/config.json --slots 2 --labels self-hosted,Linux,qwen-managed
qwen worker runner status
qwen worker runner drain
qwen worker runner resume
qwen worker runner disable
```

本机启用后，在本地服务状态中批准上报的配置。已有 Gateway 授权可能立即恢复执行。下线设备时先在 Web Shell 排空并确认清理，再卸载本地服务，最后断开配对。断开配对或启用 Shell 权限前，请先停止前台管理器。使用 `journalctl --user -u qwen-worker-runner.service` 排查问题。

同一系统账户下的所有 Worker 配置都必须让工作区根目录避开已安装 Runner 的配对、配置、运行模块、可执行文件搜索路径、systemd 服务单元和覆盖目录、状态、日志和 Docker 套接字。在 Linux 上，即使尚未安装 Runner，工作区根目录也必须避开 systemd 服务单元目录、其子目录和用户管理器的配置目录（`environment.d`、`systemd/user.conf`、`systemd/user.conf.d` 和 `systemd/user-environment-generators`）。其他配对可以单独断开。CLI 在配对前、保存配对前、添加工作区根目录及每次执行 `worker start` 时，都会检查已安装 Runner 的私有路径。执行服务命令时请保持 `HOME` 和 `XDG_CONFIG_HOME` 一致。若 systemd 加载了其他服务文件，CLI 会提示其位置。启动或恢复服务后，CLI 会向 systemd 确认服务正在运行且已启用自启动。排空期间仍可查询状态。

前台管理器运行期间，CLI 会在登录账户的 ~/.qwen/worker-runners 目录（0700）下记录配对文件路径和受保护的路径。每条记录仅当前用户可读写（0600），不含凭证。其他 CLI 进程仍可添加无关目录。管理器退出时会清理记录。若进程被强制终止，下次检查配对时会先确认进程已不存在，再删除记录。

CLI 需要显式指定配对文件的绝对路径。动态参数、隐式配对、无法解析的包装命令或 systemd 覆盖配置可能导致 `worker connect`、`worker disconnect`、`worker roots add` 和 `worker start` 也被禁止操作其他配对。添加或加载根目录时，CLI 会检查已安装服务单元 `[Service]` 段中的环境变量，包括手工修改的配置和冒号分隔路径列表中的每一项。已存在的单个文件名可以包含冒号，例如 issuer:root.pem。搜索路径列表的每一项仍须使用绝对路径。HOME、XDG 目录、TLS 信任文件、Git 和 Docker 配置路径都应使用 Worker 根目录之外的绝对路径。若设置了 `NODE_OPTIONS`、`OPENSSL_CONF` 等加载器变量，CLI 将无法验证服务单元。请使用启动器的绝对路径，只设置一次 PATH，并明确写出各项绝对路径。若 systemd 提示服务定义已变更，请先检查变更，再运行 `systemctl --user daemon-reload`。外部环境文件、动态占位符或搜索路径覆盖设置可能导致检查无法完成。检查 Worker 根目录时，CLI 会拒绝 `RootDirectory`、`BindPaths` 等改变服务内部路径含义的文件系统覆盖配置。断开配对或启用 Shell 权限前，CLI 还会根据 `RootDirectory`、`BindPaths` 和 `BindReadOnlyPaths` 的静态映射检查对应的主机路径。动态映射可能阻止配对变更。请先停止 Runner，移除覆盖文件或手工修改的服务单元后重试。即使用户总线离线，CLI 也会检查登录用户和当前 shell 的主目录、共享用户服务、按短横线前缀匹配的覆盖目录和 `service.d`。改为启用 Shell 或远程明文 HTTP 的配对前，先卸载 Runner 服务。启用 Runner 前请先停止同一账户的其他 Worker 并检查其根目录。安装时只能检查当前配对。每次 `worker start` 都会按实际生效的 Shell 权限检查配对，并比对已保存或临时指定的根目录和已安装的 Runner 路径。

请使用可信的服务账户，并检查继承的环境设置（包括 environment.d 和 DefaultEnvironment）是否指向 Worker 根目录内。CLI 会检查服务单元本身并保护用户服务管理器的配置路径，无法确认从管理器继承的所有环境变量值。

请使用已安装的 `qwen` 启动器，或用 Node.js 运行 `cli.js` 或 `index.js`。`start` 和 `enable` 都会检查当前 PATH，包括相对工作目录的路径。管理服务时只在 `/usr/bin` 和 `/bin` 中查找 `systemctl` 和 `journalctl`。CLI 会检查 Node.js 解释器和 `env` 包装命令中明确写出的 PATH。显式指定 `--config` 时可以保留 `QWEN_PERSONAL_WORKER_CONFIG`，其他包装命令中的变量赋值可能阻止配对变更。

修改管理器配置前先执行 `qwen worker runner disable`，改完后重新执行 `enable`，让 systemd 根据新的排空和关停时长生成停止超时设置。单独重启会沿用原有的超时时间。排空和关停时长之和不能超过 2,147,153 秒。CLI 会额外为 systemd 清理预留 300 秒，为停止命令返回预留 30 秒。

## 验收与限制

验证前台上报、无效输入、终止清理、安装及回滚、重启后的排空与恢复、卸载和打包。确认个人服务未变，参数和单元中无凭证。无待定 API 决策；不涉及 macOS、Windows、独立编译二进制或原地编辑管理器配置。
