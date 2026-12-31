# systemd unit

[English](README.md) | [简体中文](README.zh-CN.md)

面向已接受的单机拓扑：同一台可信 Linux 主机上运行一个 Hosted Harness、一个 Java 控制面与 MySQL。这两个 unit 只管理 Harness 与控制面，MySQL 不在其范围内。启用前请逐项核对路径与服务账号。

## 可选：从 Managed Web Shell 升级整机

仅在管理员站点为 `ManagedAgentWebShell` 或 `WebShell` 传入 `enableDeploymentUpgrade={true}`。独立部署可由可信网关在同源 `/managed/boot` 响应中添加 `"enableDeploymentUpgrade": true`。省略或设为 `false` 时不显示入口，也不请求升级接口。只要未开启 `hostSessionOnly`，任何视图（含非交互视图）都会挂载入口，面板切换不会丢失进行中升级的完成报告；非交互视图禁用检查与升级按钮，但轮询与报告继续。该开关不替代代理鉴权。

钩子以前台方式运行。每个钩子和 CLI 命令分别限时 30 分钟。超时终止对应进程组，不会终止已脱离的服务；恢复前应检查 systemd 作业。日志记录命令标识和退出信息，不输出原始内容。遇到 `harness-env` 警告时，预检必须确认 `harness` 钩子可在备份后迁移相关配置；`start` 会拒绝未迁移的配置。unit 模板变化仍须人工处理。

仅用于可信的单机管理站点。升级会影响所有租户。以下配置让反向代理有权触发 root 操作；不能把权限授予普通会话、工作区进程或客户端传入的身份头。必须隔离不可信的同源内容。默认不启用。

1. 锁定 `/opt/qwen-managed-agent` 为实际安装路径。由 root 离线校验新版及配套 Harness，在 `/opt/qwen-managed-agent-candidates/<version>/` 原子发布解压后的发行目录，根部含 `manifest.json`。发布即授权执行；禁止就地修改、非 root 写入或指向非可信文件。使用不带构建元数据的语义版本，如 `0.1.0-alpha.1` 或 `x.y.z`。
2. 在 `/etc/qwen-managed-agent/upgrade-hooks/` 安装五个 root 专有可执行文件，唯一参数为目标版本号，非零退出即停止。`preflight` 检查配置、unit、V1 schema 兼容性、备份空间、配套 Harness 和既有凭据；需要人工迁移时拒绝。`drain` 禁止新任务并等待已有工作结束；`harness` 切换预置的匹配版本和 `harness.env`；`verify` 检查实际安装版本、历史会话并通过受信入口完成真实回合；`resume` 才恢复流量。为站点操作设置超时，保留管理路径可用，不记录密钥。
3. 将 `bin/qwen-managed-agent-upgrade.mjs`、`bin/managed-web-upgrade.mjs` 和 `bin/managed-upgrade-runner.mjs` 复制到独立的 `/usr/local/lib/qwen-managed-upgrade/`，两个 `qwen-managed-upgrade.*` unit 复制到 `/etc/systemd/system/`。确认 `/usr/bin/node` 为 Node 22+。在 `/etc/qwen-managed-agent/upgrade.env` 设置 `MANAGED_UPGRADE_ORIGIN=https://admin.example.org`（改为实际页面源，不含路径或尾斜线）。上述文件和上级目录均由 root 控制。
4. 将 socket 的 `SocketGroup` 改为代理专用组。代理对 `GET /managed-upgrade/v1/status` 和 `POST /managed-upgrade/v1/apply` 强制校验部署管理员身份，覆盖 `X-Managed-Admin: 1`，保留原始路径、Origin 和 `X-Managed-Upgrade`，禁用缓存、CORS 和 POST 重试，转发到 `/run/qwen-managed-upgrade.sock`。拒绝其他访问。运行 `systemctl daemon-reload` 和 `systemctl enable --now qwen-managed-upgrade.socket`。
5. 在 Managed 页面检查并确认。服务执行预检、排空、停服、备份、安装、切换 Harness、启动、验证、恢复流量。失败或中断后不自动回滚或重试。查 `journalctl -u qwen-managed-upgrade.service`；失败时页面版本为升级前快照。按部署指南人工核实数据库、状态和两个服务，完成恢复并确认无在途任务后，停掉 socket 和服务，移走 `/var/lib/qwen-managed-upgrade/state.json`，再启动 socket。独立升级服务本身由运维在空闲时更新。

## 安装

1. 把分发产物解压到 `/opt/qwen-managed-agent`。
2. 创建服务账号与目录：

```bash
useradd --system --home /var/lib/qwen-managed-agent \
  --shell /usr/sbin/nologin qwen-managed-agent
install -d -o qwen-managed-agent -g qwen-managed-agent /srv/qwen-workspace
install -d -m 0750 -o root -g qwen-managed-agent /etc/qwen-managed-agent
```

3. 安装环境文件与密钥环，并编辑这三个文件。以下命令在本 `systemd/` 目录中执行：

```bash
install -m 0600 -o qwen-managed-agent -g qwen-managed-agent \
  harness.env.example /etc/qwen-managed-agent/harness.env
install -m 0640 -o root -g qwen-managed-agent \
  server.env.example /etc/qwen-managed-agent/server.env
install -m 0600 -o qwen-managed-agent -g qwen-managed-agent \
  ../config/application.example.yml /etc/qwen-managed-agent/application.yml
```

控制面以 `qwen-managed-agent` 身份读取 `application.yml` 和 `harness.env`，因此这两个文件由服务账号拥有、权限 `0600`。含 secret 的文件对 group 或 others 可读时，预检会在 `config` 和 `credentials` 行给出警告；WARN 不会让 `--check` 失败，请执行它给出的 `chmod 600`。`root` 拥有的 `0600` `harness.env` 服务读不到，`credentials` 行会将其报告为 FAIL。`server.env` 设置了 `QWEN_MANAGED_AGENT_SERVICE_USER=qwen-managed-agent`，因此即使以 root 身份运行 `--check`，这两行也按该账号检查访问权限，包括文件路径上以及任何符号链接目标路径上的每一级目录；`service-user` 行会显示该账号及其所属组。`systemd` 以 root 读取环境文件，因此 `server.env` 保持 `0640 root:qwen-managed-agent` 即可。

Harness token 与 capability digest（以及纯 Pull 调度所需的 `QWEN_HOSTED_HARNESS_INSTANCE_ID` 与 `QWEN_MANAGED_HARNESS_WORK_URL`）保存在 `harness.env` 中：`server.env` 通过 `QWEN_MANAGED_AGENT_HARNESS_CREDENTIALS_FILE` 指向它，并配置 `QWEN_MANAGED_AGENT_SESSION_STORE_BINDING_KEY` 用于签发 placement writer 凭据；若该文件与 `QWEN_MANAGED_AGENT_HARNESS_TOKEN` 或 `QWEN_MANAGED_AGENT_CAPABILITY_DIGEST` 同时设置，或其中的 Broker token 与 `QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN` 同时设置，控制面会拒绝启动。`harness.env` 中的每项凭据、work URL 和 Broker URL 都应在一行内写成 `KEY=value`，使用 LF 换行，`=` 两侧不留空白，值只用字母、数字和 `._:/+=-`（work URL 和 Broker URL 还可以用 `[` 和 `]` 括起 IPv6 字面量，例如 `http://[::1]:8080`），注释以 `#` 开头。其余写法（例如续行、`;` 注释或闭引号之后的文字）都会被控制面拒绝，因为 systemd 或 shell 会以不同方式读取它们。开启工具路径时，取消 `harness.env` 中 `QWEN_MANAGED_RUNTIME_BROKER_URL` 和 `QWEN_MANAGED_RUNTIME_BROKER_TOKEN` 的注释。控制面从同一文件读取该 token，因此 `server.env` 不含 Broker token。升级的主机请把 `QWEN_HOSTED_HARNESS_BROKER_ARGS` 行换成这两行：已经没有组件读取它。Harness 通过 `QWEN_MANAGED_HARNESS_WORK_URL` 主动轮询控制面并在启动时协商能力契约；`journalctl -u qwen-hosted-harness` 中可以看到启动与轮询日志。Session Store 与启用后的 Runtime Broker 共用控制面的 Spring 监听器。bootstrap 生成的 Broker URL 为 `http://127.0.0.1:8080`，与 Session Store 从该监听器推导出的 origin 相同；不再有独立的 Broker 端口。Store 的 workspace ID 从 `QWEN_MANAGED_AGENT_WORKSPACE_CWD`（即上文创建的目录）推导。独立部署的主监听器绑定非回环地址时，启用 Broker 必须配置独立的 Managed Agent 内部连接器；远端 Harness 通过部署提供的 TLS 内部入口访问。

也可以以 root 身份一次生成这三个文件，并直接设好上述属主与权限：

```bash
../bin/qwen-managed-agent-bootstrap --directory /etc/qwen-managed-agent \
  --service-user qwen-managed-agent
mysql -u root < /etc/qwen-managed-agent/mysql-setup.sql
rm /etc/qwen-managed-agent/mysql-setup.sql
```

bootstrap 还会生成数据库密码并写入 `server.env`，同时写出只有 root 可读的 `mysql-setup.sql`，用于创建数据库及其账号。

4. 安装并启动：

```bash
install -m 0644 qwen-hosted-harness.service \
  qwen-managed-agent-server.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now qwen-hosted-harness qwen-managed-agent-server
```

`qwen` 未安装在 `/usr/local/bin` 时，请调整 Harness unit 的 `ExecStart`。两个 unit 都设置了 `ProtectHome=true`，因此 `qwen` 解析到的可执行文件必须位于 `/home`、`/root`、`/run/user` 之外；若 `/usr/local/bin/qwen` 是指向 home 目录的软链接，unit 会以 `203/EXEC` 失败。可用 `readlink -f "$(command -v qwen)"` 检查。

## 验证

在服务停止时，按 unit 运行服务端的方式运行预检：使用它的账号、它的环境文件、它的工作目录，并处于它的沙箱中：

```bash
sudo systemd-run --wait --pipe --collect \
  --property=User=qwen-managed-agent \
  --property=Group=qwen-managed-agent \
  --property=EnvironmentFile=/etc/qwen-managed-agent/server.env \
  --working-directory=/opt/qwen-managed-agent \
  --property=StateDirectory=qwen-managed-agent \
  --property=StateDirectoryMode=0750 \
  --property="ReadWritePaths=/var/lib/qwen-managed-agent /srv/qwen-workspace" \
  --property=NoNewPrivileges=true \
  --property=PrivateTmp=true \
  --property=ProtectSystem=strict \
  --property=ProtectHome=true \
  /opt/qwen-managed-agent/bin/qwen-managed-agent-server --check
curl --fail http://127.0.0.1:8080/actuator/health
```

预检按服务端的方式读取配置。除了 `SPRING_CONFIG_ADDITIONAL_LOCATION` 指定的文件，服务端还会读取其工作目录下的 `application.yml` 和 `config/application.yml`，因此 `--working-directory` 必须与 unit 的 `WorkingDirectory` 一致。沙箱相关的属性与 unit 的一致，使预检看到的文件与服务端相同：unit 会隐藏 `/home`、`/root`、`/run/user`，以及主机的 `/tmp` 和 `/var/tmp`，并且只能写入它的 `ReadWritePaths`。修改 unit 时请同步修改这些属性。预检为读到的每个文件打印一行 `config`；在服务端会拒绝启动，或本次运行无法检查服务端所读内容的地方，该行失败：

- 指定的文件不存在；
- 服务账号读不了的文件；
- 只有运行 `--check` 的账号读不了的文件，或被其路径上某个目录挡住、它够不着的文件，修复方法是改用服务账号运行；
- YAML 错误：给出行号；除非它位于由另一个文件内部 import 的文件中，否则也给出文件。

含 secret 的文件对 group 或 others 可读时，该行为 `WARN` 并给出 `chmod 600`；`WARN` 不使检查失败。

`--check` 会实际绑定服务端配置的 Spring 端口；Broker 不再有独立端口。其 `workers` 行还会对上次启动遗留、仍在运行的 Runtime worker 给出警告，因此请在服务停止时运行。服务运行期间请加上 `--online`：`server-port` 行改为检查该监听器，`broker-url` 行则把 Harness origin 与共享监听器比对；`workers` 行只报告已停止的服务端遗留的 worker，对持久模式的 Broker 则跳过，因为它会接管这些 worker。

## 两处 kill mode 的差异

控制面使用 `KillMode=process`，使 Broker 重启时 Runtime worker 继续存活；默认的 `control-group` 会把它们随服务一起终止。Harness 使用 `KillMode=mixed`，其工具进程随它终止。除非改用等价监管方式，否则保留这两项设置。

同一项 `KillMode=process` 也意味着 `systemctl stop qwen-managed-agent-server` 只向主进程发送信号：unit 报告 inactive 时 Runtime worker 仍在运行并持有状态目录与 Workspace，随后启动会与它们竞争。重启前先回收：`systemctl kill --kill-whom=all -s TERM qwen-managed-agent-server`。

JVM 收到 `SIGTERM` 并正常关闭后以状态码 143 退出，因此 unit 设置了 `SuccessExitStatus=143`；否则每次停止都会让 unit 处于 failed 状态。

## 升级

使用新分发产物中的 `bin/qwen-managed-agent-upgrade` 升级，步骤见部署指南的“升级”一节。它会停止这两个 unit、回收 Runtime worker、备份数据库、Runtime 状态与配置，并在新版本的预检通过后启动它。第一次 `install` 会把 `/opt/qwen-managed-agent` 移到 `/opt/qwen-managed-agent-releases/<version>`，并在原位置放一个链接，因此 unit 中的路径不变。它从不修改这两个 unit：`check` 提示模板有变化时，请在 `start` 之前把变化同步过来并执行 `systemctl daemon-reload`。

从使用独立 Broker 监听器的版本升级时，把旧的 `QWEN_MANAGED_RUNTIME_BROKER_URL`（默认 `http://127.0.0.1:4182`）替换为共享的 Managed Agent origin（独立部署默认为 `http://127.0.0.1:8080`），并删除 `QWEN_MANAGED_AGENT_RUNTIME_BROKER_HOST`、`QWEN_MANAGED_AGENT_RUNTIME_BROKER_PORT`、`QWEN_MANAGED_AGENT_RUNTIME_BROKER_ALLOW_NON_LOOPBACK` 以及对应的 YAML 键。Broker token 保持不变。回滚到该旧版本时，必须从配置备份中成对恢复旧 URL 与旧监听器设置；部署指南列出了对应的配置组合。

## 路径

- `/opt/qwen-managed-agent` — 解压后的分发产物（只读）；第一次升级之后，是指向已安装版本的链接。
- `/opt/qwen-managed-agent-releases` — 升级安装的各个版本，包括上一个版本。
- `/etc/qwen-managed-agent` — 凭据与 `application.yml`。
- `/var/lib/qwen-managed-agent` — Runtime 状态。
- `/srv/qwen-workspace` — Workspace；迁移位置时同步调整 `ReadWritePaths`。

## Extension 执行

执行默认关闭。先单独启用包发布，再配置
`QWEN_MANAGED_AGENT_EXTENSION_EXECUTION_ENABLED=true`、
`QWEN_MANAGED_AGENT_EXTENSION_EXECUTION_MODE=linux-cgroup`、位于 Workspace 存储之外的绝对私有
`QWEN_MANAGED_AGENT_EXTENSION_CACHE_DIRECTORY`，并将
`QWEN_MANAGED_AGENT_EXTENSION_CGROUP_ROOT` 指向每台 LOCAL 或 SSH Runtime 主机上可写、已委派的
cgroup-v2 子树。管理员必须为服务委派 cgroup；普通可写目录不足以提供此能力。
缺少 cgroup 支持时激活失败，不回退到进程组。

macOS 原生 LOCAL 必须显式选择 `developer-process-group` 且清空 cgroup root。
该模式的回执仅证明已登记进程组，不证明已脱离进程组的后代被回收，不属于生产进程树监管配置。
持久 owner journal 或停止证明缺失、不确定时，恢复继续保留 hold。

外部 Workspace 启用托管扩展执行时，预检要求使用 `developer-process-group`，其他取值
（包括 `content-only`，见 #17424）均无法通过预检。对于仅提供文件能力的外部 Workspace，
设置 `QWEN_MANAGED_AGENT_EXTENSION_PACKAGES_ENABLED=true` 并保持扩展执行关闭即可管理扩展包。
仅执行扩展时需要缓存目录。
