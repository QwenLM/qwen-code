# 手机访问帮助

[English](mobile-guide-link.md) | [简体中文](mobile-guide-link.zh-CN.md)

## 问题与范围

手机访问弹层说明如何配对，但没有说明如何配置 HTTPS 或安装 Web Shell。帮助入口仅放在弹层内。不改变触发按钮、Daemon 或配对生命周期。

## 方案

在 `LocalControlQrButton.tsx` 和五个语言包中增加一个本地化文字链接。配对失败时也能使用。链接指向 GitHub 上的完整指南，配对前后都能查阅。中文界面打开简体中文版，其他语言打开英文版。在新标签页打开，不传递来源或保留对原窗口的引用。地址不得从邀请链接生成。矮屏允许滚动。

## 验收

在手机、平板和桌面宽度下检查关闭时的顶栏和打开的弹层。用 `LocalControlQrButton.test.tsx` 覆盖两种目标地址和链接隔离。链接不应要求另发配对请求。访问 GitHub 需要网络。无待决问题。
