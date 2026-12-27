# Qoder 插件兼容性

[English](qoder-plugin-compatibility.md) | [简体中文](qoder-plugin-compatibility.zh-CN.md)

## 背景

Qwen Code 支持从目录、压缩包、Git 仓库、压缩包 URL 和带作用域的 npm 包安装扩展。加载清单前，安装程序会将这些来源统一处理为本地目录。[Qoder 插件](https://docs.qoder.com/en/cli/sdk/plugins)使用 `.qoder-plugin/plugin.json` 清单，包含标准的命令、智能体和技能目录，以及根目录下的 `.mcp.json` 文件。

## 设计

现有扩展转换流程可以识别 Qoder 清单，以及原生 Qwen、Gemini 和 Claude 清单。转换时会将插件复制到临时扩展目录，生成 `qwen-extension.json`，并将安装来源记录为 `Qoder`。从 Git 安装时，安装元数据会记录检出的提交，以便在移除 Git 元数据后继续检查更新。

生成的清单保留 `name`、`version`、`displayName` 和 `description`，缺少版本时默认为 `1.0.0`。标准资源目录保持原位。显式声明的资源路径沿用其他兼容格式的目录边界检查和收集逻辑。如果清单未定义 MCP 服务器，则将根目录 `.mcp.json` 中的服务器转换为 Qwen 的传输配置。

通过安全检查的根目录 `system-prompt.md` 会加入扩展上下文列表。已有的 `QWEN.md` 和显式配置的上下文文件也会保留，重复项只加载一次。

### 命令 Hooks

[Qoder Hooks](https://docs.qoder.com/cli/hooks) 使用 `QODER_PLUGIN_ROOT` 定位插件自带的脚本。安装完毕后，压缩包的解压目录会被清理。因此，转换时会保留内联 Hooks 和清单指定文件里的占位符。加载时优先使用这些定义，其次才读取默认的 `hooks/hooks.json`。

加载 Qoder 扩展时，将扩展的实际目录绑定到每个命令 Hook 的子进程环境。宿主进程传入的同名变量不能改变命令指向。Bash 自行展开双引号内的变量，避免将目录中的特殊字符解释为命令。在直接执行模式下，分别替换可执行文件和各参数中的 `${QODER_PLUGIN_ROOT}`，不经过 Shell 解析。

## 安全性

清单的实际路径必须位于插件目录内，内容必须是包含有效名称的 JSON 对象。引用的资源和上下文文件也必须位于插件目录内。批量复制会跳过指向源目录外的符号链接，并排除 Git 元数据。压缩包校验允许 Qoder 清单位于包根目录，或位于支持的单层外包装目录下。

## 兼容性

共享的扩展来源联合类型增加 `Qoder` 后，CLI、daemon、SDK、ACP 和 Web Shell 均能识别转换后的插件，安装命令和路由格式保持不变。

根目录绑定只适用于 Qoder 扩展的命令 Hooks。沿用现有审批、启停和去重规则。直接安装时，根目录中受支持的 Agent Plugins v1 清单仍然优先，该格式不会启用 Hooks。Hosted 受管包使用独立加载器。

## 验证

分别从本地目录和 ZIP 安装插件，删除源文件后重新加载。检查安装路径带空格且宿主存在同名变量时，Shell 和直接执行两种模式都能运行安装目录中的脚本。确认禁用扩展后 Hooks 不再执行，原生 Qwen 和 Claude 扩展保持原有行为。
