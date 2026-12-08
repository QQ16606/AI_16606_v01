# ProStream Recorder（AI_16606）

基于 Electron 的 Windows 桌面录屏工具：渲染进程用 WebCodecs / MediaRecorder 采集编码，主进程用 ffmpeg 单文件边收边封装，内存占用恒定，不受浏览器原生文件 API 的 4GiB 上限影响。

另含一套光标运镜引擎 `focus-rig`：录制时旁路采集鼠标轨迹，录制结束后自动生成鼠标放大/取景版本，原始录像保留不覆盖。

- 许可证：**GPL-3.0-or-later**，见 [LICENSE](LICENSE)、[NOTICE](NOTICE)、[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
- 版本：5.0.0
- 平台：Windows 10/11 x64

## 功能

- 视频编码：AV1 / VP9 / H.264 / VP8
- 分辨率：4K / 2K / 1080p / 720p
- 帧率：240 / 120 / 60 / 30 FPS
- 容器：WebM（推荐）、MP4（实验性）
- 音频：系统声音环回采集，增益调节 + BBEE 增强，48kHz
- 光标运镜：W 键或点击位置触发放大，录完自动出片，原片保留
- 录制源选择、顶部字幕、按日期分文件的诊断日志

## 下载二进制

本源码仓库不提交二进制。Windows x64 便携版单文件 `AI_16606.exe`（已内置 ffmpeg）统一在 **Releases** 页面发布：

1. 打开本仓库的 Releases 页面，下载最新版本的 `AI_16606.exe`；
2. 双击运行，无需安装。若 SmartScreen 提示未知发布者，选择「更多信息 → 仍要运行」；
3. Releases 附件同时提供 `AI_16606.exe.sha256`，可用 PowerShell 核对：

```powershell
Get-FileHash .\AI_16606.exe -Algorithm SHA256
```

## 从源码构建

### 环境

- Windows 10/11 x64
- Node.js 20 及以上
- 能访问 npm registry

### 准备 ffmpeg

本仓库**不包含** `ffmpeg.exe`（体积过大，且涉及独立的 FFmpeg 许可证）。构建前把 Windows 静态版 `ffmpeg.exe` 放到 `源码/ffmpeg.exe`：

- <https://www.gyan.dev/ffmpeg/builds/>（下载 essentials build，取 `bin/ffmpeg.exe`）
- 或 <https://ffmpeg.org/download.html>

### 构建

```powershell
cd 源码
npm install
npm start       # 本地开发运行
npm run build   # 打包 Windows x64 便携版，产物在 源码/dist/AI_16606.exe
```

打包使用 `build_icon.ico` 作为应用图标。若 Windows 上 electron-builder 解包 winCodeSign 报符号链接错误，可开启 Windows 开发者模式或以管理员终端重试；仅本地取景/录制调试可直接 `npm start`。

## 目录结构

```
.
├── LICENSE                      # GPL-3.0 全文
├── NOTICE                       # 版权声明与闭源分发声明
├── README.md
├── THIRD_PARTY_NOTICES.md       # 第三方组件与许可证说明（含 FFmpeg GPL 判定）
└── 源码/                        # 二进制 AI_16606.exe 不入库，见 Releases
    ├── main.js                  # 主进程：窗口、IPC、ffmpeg 会话、收尾与封装
    ├── preload.js               # 渲染进程白名单 API
    ├── index.html               # 界面 + 录制引擎（采集、编码、音频处理）
    ├── picker.html              # 录制源选择窗口
    ├── thispc.ico               # 窗口/选择器图标
    ├── build_icon.ico           # 应用/进程图标
    ├── package.json             # 运行与打包配置
    ├── package-lock.json
    ├── package.build.json
    └── focus-rig/               # 光标运镜引擎
        ├── index.js             #   门面：采集会话、任务去重、关闭/退出、恢复
        ├── config.js            #   冻结参数
        ├── paths.js             #   产物/状态文件命名
        ├── capture/             #   旁路采集器与轨迹读取（camtrace v2）
        ├── analysis/            #   运动场 / 动作证据 / 镜头调度
        ├── camera/              #   相机模型与 ffmpeg 表达式编译
        ├── render/              #   媒体探测与出片执行
        └── export/              #   出片事务、校验、恢复
```

## 已知限制

- 仅支持 Windows（打包目标为 Windows x64 便携版）。
- MP4 容器标注为实验性，日常建议 WebM。
- 120/240 FPS 与 4K 依赖显卡硬件编码能力。
- 光标运镜为后期重编码（libx264），长素材出片需要相应时间；磁盘不足或长时间无进度会主动终止并保留可播放片段。

## 开源协议

本项目严格遵循 **GPL-3.0-or-later** 协议开源。

你可以自由下载、修改和分发本项目的代码，但**任何基于本项目的衍生作品（包括修改后的版本）在分发时，必须同样以 GPL-3.0-or-later 开源并保留原作者版权声明**。严禁将本项目代码用于闭源商业倒卖。

- 任何复制、修改、分发本项目代码或衍生作品的行为，必须按 GPL-3.0-or-later 提供完整对应源码，并保留原作者版权与许可证声明；
- 以闭源方式分发本项目代码或衍生作品，属于违反本许可证的侵权行为；
- 需要闭源商业使用，必须另行取得版权持有人的书面授权。

本项目每个源码文件头部均带 `SPDX-License-Identifier: GPL-3.0-or-later` 与版权行；版权归属见 [NOTICE](NOTICE)。完整协议文本见 [LICENSE](LICENSE)。第三方组件（Electron、electron-builder、FFmpeg 等）的许可证与分发注意事项见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
