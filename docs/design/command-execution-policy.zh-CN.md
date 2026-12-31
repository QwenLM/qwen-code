# 只读命令执行策略

[English](command-execution-policy.md) | [简体中文](command-execution-policy.zh-CN.md)

## 目的与范围

宿主可能需要允许命令生成报表，同时保持托管输入、指令和扩展只读。文件工具的编辑规则无法约束子进程直接发起的文件系统调用。该策略默认关闭，保留原有执行路径。启用后使用 Linux Bubblewrap（`bwrap`）启动本地命令，保留运行时的 UID、GID 和主目录。

现有 `packages/core/src/sandbox/` 实现负责范围更广的工具沙箱，包括文件操作和独立启动器。只能选择一种启动器。工具沙箱会拒绝同时启用命令策略。以可写方式挂载工作区的容器执行 Worker 也会拒绝该组合。文件工具、宿主接口、插件、远程执行和数据库访问仍需独立授权。

## 绑定与启动

可信宿主传入已启用的 `ShellExecutionConfig.executionPolicy`，或在启动 Worker 之前设置运维环境变量。项目环境文件不能设置这些变量。显式关闭的策略无法关闭运维侧已启用的策略。子进程环境不作为策略来源。

策略内显式指定的根优先于顶层 `sessionRoot`。缺省时 Config 绑定初始目标目录。显式更新顶层根只会重新绑定派生根。调整终端尺寸或普通切目录不会改变授权范围。ACP 直接 Shell 使用创建、加载或恢复时子进程确认的初始目录，缺少确认时回退到工作区。附着保留已有会话的根。托管 Worker 使用分配给它的目录。工作区终端仍按工作区授权。

**只提供共享工作区无法实现会话间的目录隔离。** 宿主应为每个会话提供独立的可信初始根，冷恢复时也要提供。后续 `/cd` 不能分配写权限。本次变更没有为 Serve 普通 HTTP 加载和恢复接口增加传入新根的能力。调用方无法确定不同根时，应使用独立工作区。进程级固定根或静态可写路径会在会话间共享。

以下进程环境适用于单个会话独占的 Worker，产物和临时数据分别存入同级目录。共享 Worker 为各会话单独提供根时应省略固定根。

```sh
export QWEN_CODE_EXECUTION_POLICY_ENABLED=1
export QWEN_CODE_EXECUTION_POLICY_SESSION_ROOT=/srv/sessions/a
export QWEN_CODE_EXECUTION_POLICY_WRITABLE_ROOTS=/srv/sessions
export QWEN_CODE_EXECUTION_POLICY_WRITABLE_CWD_SUBDIRS=artifacts
export QWEN_CODE_EXECUTION_POLICY_TEMP_CWD_SUBDIR=scratch
```

- 所有配置使用 `QWEN_CODE_EXECUTION_POLICY_` 前缀。`FILESYSTEM` 默认值为 `read-only`，`BWRAP_PATH` 默认值为 `/usr/bin/bwrap`。
- `MASKED_PATHS` 接收 JSON 数组，填写已有的规范绝对路径，例如 `["/srv/app/private.txt","/srv/app/internal"]`。显式启用的策略使用 `maskedPaths`。Linux 命令看到空的只读目录，文件由 `/dev/null` 覆盖，读取为空或被拒绝。路径缺失、软链接、多硬链接文件或挂载重叠时拒绝启动。宿主应保持源路径及其父目录稳定。指定屏蔽路径后即使允许回退也需要 Linux。
  此选项只影响受控命令中的指定路径。模型上下文、内置文件工具、继承的文件描述符、其他挂载和进程访问须单独控制。敏感材料应留在命令环境之外。
- `WRITABLE_PATHS` 授权已存在的绝对文件或目录。`TEMP_DIR` 指定绝对临时目录，相对临时目录配置优先。列表使用平台分隔符或逗号。
- 启动器先检查前缀、拒绝授权路径中的软链接和重叠挂载、校验静态输入，再创建相对产物目录和临时目录。配置临时挂载时，`TMPDIR`、`TEMP` 和 `TMP` 均指向 `/tmp`。若工作区或产物挂载位于 `/tmp` 下，启动器会拒绝执行，避免原目录被遮挡。
- 本地 Shell、PTY、Monitor、Hook 和托管命令在创建进程前包装可执行程序。启用策略时，Shell 跳过进程内编辑和宿主 Git 归因，关闭命令型状态栏与相关 PR 探测。部分命令可能需要确认。直接父进程退出时，已包装的命令也会结束。分离运行的 Hook 监督进程可以在 CLI 退出后继续运行。

## 运行条件与验收

使用可信可执行程序、授权范围互不重叠的会话目录，并保证挂载父目录稳定，位于所有不可信写入范围之外。启动期间宿主进程不能替换挂载源。容器需要限制设备访问并允许创建用户命名空间。通过环境启用策略时，系统不支持或缺少辅助程序都会拒绝启动。内核拒绝授权时命令无法执行。上线前应以部署时的实际身份验证命令能启动。

根挂载只读，例外包括显式可写挂载和 PTY 所需的设备挂载。该策略不提供保密性、PID、网络或凭据隔离。同 UID 的进程仍可能通过宿主进程命名空间交互。剔除子进程环境中的控制变量只提供纵深防护，凭据需要独立保护。

验证两个会话的创建、恢复和切目录行为，检查各支持平台的关闭路径及无效授权的启动前拒绝。在支持的非 root Linux 环境构建后运行 `node --test scripts/tests/shell-execution-policy-bwrap-linux.test.mjs`。Python 应能读取样例、写入产物和临时数据，修改输入时应得到 `EROFS`。回退时移除运维配置并重启受影响的 Worker。重新分配目录前先停止已有任务。
