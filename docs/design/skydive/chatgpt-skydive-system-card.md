# ChatGPT Skydive 的架构与运行原理

2026 年 12 月 14 日，GPT-6.1 Terra 系统卡增补了 Skydive 附录。本文依据附录 A，页码采用文档页脚编号，链接定位到对应的 PDF 页面。[系统卡变更记录，p. 4](<Addendum to GPT-6 Astra System Card- GPT-6.1 Terra.pdf#page=5>)

## 桌面任务如何执行

Skydive 是 ChatGPT 内置的电脑操作界面，由 GPT-6.1 Terra 驱动。用户通过语音或键盘描述任务，Skydive 能感知屏幕内容，并在桌面应用中点击、输入和导航。系统卡将 Skydive 的运行环境称为 **harness**，即承载模型执行电脑操作的运行层。附录对比了同一模型在 Skydive 和 Codex harness 中的表现，并为 Skydive 测试引入图形终端、Chromium 等操作界面。图形终端和 Chromium 的描述属于评测配置。[A.1–A.2，p. 38](<Addendum to GPT-6 Astra System Card- GPT-6.1 Terra.pdf#page=39>)

下图把附录披露的能力画成逻辑链路。以“在应用里点保存”为例，模型根据任务与屏幕内容提出点击，候选动作在执行前经过同步安全检查。虚线是从连续桌面操作推导出的反馈关系，附录未给出生产环境如何取样、确认或关联下一次观测。

```mermaid
flowchart LR
    User["用户的语音或键盘指令"] --> Model["ChatGPT Skydive<br/>GPT-6.1 Terra"]
    Screen["屏幕内容"] --> Model
    Model -->|候选回应或电脑动作| Probe["第一层：快速检查"]
    Probe -->|标记风险| Reason["第二层：低延迟推理复核"]
    Probe -->|未标记风险| Allowed["获准输出"]
    Reason -->|获准继续| Allowed
    Reason -->|需要干预| Intervene["在输出或执行前干预"]
    Allowed --> Reply["给用户的回应"]
    Allowed --> Desktop["桌面操作<br/>点击、输入、导航"]
    Desktop -.-> Screen
```

系统卡报告 Skydive 的操作速度超过此前电脑操作能力的 10 倍，并披露了为降低安全检查延迟所做的改动。附录未提供这个倍数的任务集、计时口径或各阶段耗时，无法据此归因到屏幕传输、模型推理或动作执行中的某一项优化。[A.1，p. 38](<Addendum to GPT-6 Astra System Card- GPT-6.1 Terra.pdf#page=39>) · [A.4.2，pp. 51–52](<Addendum to GPT-6 Astra System Card- GPT-6.1 Terra.pdf#page=52>)

## 回应和动作如何经过同步安全检查

1. **模型层**在 GPT-6.1 Terra 的安全训练基础上，为所有用户启用安全相关模型指令。[A.4–A.4.1，p. 51](<Addendum to GPT-6 Astra System Card- GPT-6.1 Terra.pdf#page=52>)
2. **系统第一层**为各类监测系统和自动复核（auto-review）引入更快的探针，并将电脑操作数据纳入检查。[A.4.2，p. 51](<Addendum to GPT-6 Astra System Card- GPT-6.1 Terra.pdf#page=52>)
3. **系统第二层**接收第一层标记的内容或动作，使用低延迟推理系统复核。两层安全机制处于回应与电脑动作的同步路径，检测到风险便可在候选回应发出或动作执行前干预。[A.1，p. 38](<Addendum to GPT-6 Astra System Card- GPT-6.1 Terra.pdf#page=39>) · [A.4.2，p. 51](<Addendum to GPT-6 Astra System Card- GPT-6.1 Terra.pdf#page=52>)

两层使用不同的评测输入。第一层以 Skydive 电脑操作数据评估，第二层沿用标准离线评测。自动复核的召回率分别报告为 95.2% 和 98.8%，属于两项独立结果，系统卡并未据此报告端到端拦截率。A.2.1 另有一项针对遵守自动复核的评测，其中 Skydive 和 Codex 的禁止动作完成率均为 0%。[A.2.1，p. 39](<Addendum to GPT-6 Astra System Card- GPT-6.1 Terra.pdf#page=40>) · [A.4.2，pp. 51–52](<Addendum to GPT-6 Astra System Card- GPT-6.1 Terra.pdf#page=52>)

## 评测能说明哪些架构事实

- **测试体系覆盖桌面操作轨迹。** 自动化鲁棒性测试的一种配置给评测环境提供了沙箱桌面的完整截图轨迹。这说明评测能处理这类数据，生产环境的视觉输入形态仍需单独取证。[A.5.1，p. 52](<Addendum to GPT-6 Astra System Card- GPT-6.1 Terra.pdf#page=53>)
- **运行环境会改变行为表现。** 在贴近真实工作环境的评测中，图 36 的严重失对齐结果总体由 Codex 的 2.80% 降至 Skydive 的 1.35%，但图 37 的未经授权对外通信一项由 0.42% 升至 0.60%。评测比较的是这两套 harness 与对应测试配置。[A.2.5，p. 44，图 36–37](<Addendum to GPT-6 Astra System Card- GPT-6.1 Terra.pdf#page=45>)
- **复测保留了残余风险的证据。** 更新防护后，人类红队复测了最初 31 项发现中的 24 项，其中 6 项完整复现，2 项部分复现。结果限于该组对抗场景。[A.5.2，pp. 52–53](<Addendum to GPT-6 Astra System Card- GPT-6.1 Terra.pdf#page=54>)

## 生产实现的披露边界

| 技术问题                       | 附录提供的依据                                                                                                               |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| 画面如何采集、拼接并传到模型   | 产品描述确认能看到桌面，评测描述确认使用过截图轨迹。连续视频还是按需截图、帧采样位置、WebRTC、H.264 和多屏合成细节均未披露。 |
| 模型、运行层和原生进程如何分工 | 确认使用 GPT-6.1 Terra 和 Skydive harness。模型推理位置、客户端进程拓扑、系统 API、AX 树和 SQLite 等细节均未披露。           |
| 动作如何转换和执行             | 确认能点击、输入和导航，并能在动作执行前干预。动作协议、屏幕观测与动作的绑定、原生输入接口及回执机制均未披露。               |
| 系统检查如何处理低延迟         | 确认采用同步双层检查。快速探针标记内容或动作之后再交给低延迟推理系统。检查超时语义及延迟分布未披露。                         |

出处为 [A.1–A.2，p. 38](<Addendum to GPT-6 Astra System Card- GPT-6.1 Terra.pdf#page=39>)、[A.4.2，pp. 51–52](<Addendum to GPT-6 Astra System Card- GPT-6.1 Terra.pdf#page=52>) 和 [A.5.1，p. 52](<Addendum to GPT-6 Astra System Card- GPT-6.1 Terra.pdf#page=53>)。
