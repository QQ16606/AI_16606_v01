# 第三方组件与许可证说明

本项目整体以 **GPL-3.0-or-later** 发布，完整文本见 [LICENSE](LICENSE)。

## 第三方组件

| 组件 | 用途 | 许可证 | 说明 |
| --- | --- | --- | --- |
| [Electron](https://www.electronjs.org/) | 桌面运行时 | MIT | 通过 npm 依赖引入，不修改其源码 |
| [electron-builder](https://www.electron.build/) | Windows 打包 | MIT | 构建期工具 |
| [FFmpeg](https://ffmpeg.org/) | 录制封装与运镜后期重编码 | **GPL-3.0-or-later**（本项目采用的具体构建） | 详见下方「FFmpeg 构建与许可证」 |

## FFmpeg 构建与许可证

本项目的便携版内置的 FFmpeg 为 **gyan.dev 的 6.1.1 essentials build**，其编译配置经 `ffmpeg -version` 实测确认包含：

```
ffmpeg version 6.1.1-essentials_build-www.gyan.dev
configuration: --enable-gpl --enable-version3 --enable-static \
  --enable-libx264 --enable-libx265 --enable-libxvid --enable-libaom \
  --enable-libvpx --enable-libopus --enable-libmp3lame --enable-libvorbis \
  --enable-libfreetype --enable-libass --enable-libvidstab --enable-libvmaf \
  --enable-librubberband ...
```

- 该构建启用了 `--enable-gpl` 与 `--enable-version3`，并静态链接了下表所列的 **GPL / version3 组件**，因此整体按 **GPL-3.0-or-later** 约束分发，**不是 LGPL**。
- 本项目自身同样以 GPL-3.0-or-later 发布，两者许可证方向一致，不存在冲突。

### FFmpeg 对应源码的提供方式

便携版 `AI_16606.exe` 内置的 FFmpeg 二进制，其**完整对应源码**（含 FFmpeg 6.1.1 官方源码、该 essentials 构建的配置参数、可复现构建脚本、以及下表 GPL 库的版本与源码地址）已作为附件随本 Release 一同提供：

- **本 Release 附件 `ffmpeg-6.1.1-source.tar.xz`** —— FFmpeg 6.1.1 完整源码 + `GYAN_BUILD_INFO/`（构建配置、构建脚本、静态链接 GPL 库清单）。
- 该源码包中的 FFmpeg 6.1.1 官方源码哈希：SHA-256 `8684f4b00f94b85461884c3719382f1261f0d9eb3d59640a1f4ac0873616f968`。
- 上游来源：<https://ffmpeg.org/releases/ffmpeg-6.1.1.tar.xz>；gyan.dev 构建说明与配置：<https://www.gyan.dev/ffmpeg/builds/>（其 release build 源码对应 FFmpeg 官方 `n6.1.1`，见 <https://github.com/FFmpeg/FFmpeg/tree/n6.1.1>）。

> 说明：本仓库（Electron / JS 源码）**不是** FFmpeg 二进制的对应源码；FFmpeg 的对应源码以上述 Release 附件为准。

### 静态链接的 GPL / version3 库清单

以下外部库被静态编译进内置的 ffmpeg 二进制（不以独立 DLL 形式分发）。因该构建启用了 `--enable-gpl` 与 `--enable-version3`，这些库与 FFmpeg 合并后的整体按 GPL-3.0-or-later 约束分发。按 GPL-3.0 第 6 条，各库源码可按下列地址获取：

| 组件 | 用途 | 许可证 | 源码地址 |
| --- | --- | --- | --- |
| libx264 | H.264 / AVC 编码 | GPL-2.0-or-later | <https://code.videolan.org/videolan/x264> |
| libx265 | H.265 / HEVC 编码 | GPL-2.0-or-later | <https://bitbucket.org/multicoreware/x265_git> |
| libxvid | MPEG-4 ASP 编码 | GPL-2.0-or-later | <https://labs.xvid.com/> |
| libvidstab | 视频稳定 | GPL-2.0-or-later | <https://github.com/georgmartius/vid.stab> |
| librubberband | 音频变速 / 变调 | GPL-2.0-or-later | <https://github.com/hybridmusic/rubberband> |
| libaom | AV1 编解码 | BSD-2-Clause | <https://aomedia.googlesource.com/aom> |
| libvmaf | 视频质量评估 | BSD-3-Clause | <https://github.com/Netflix/vmaf> |

各库的确切版本、配置参数与源码地址同时收录在 Release 源码包的 `GYAN_BUILD_INFO/GPL-LIBRARIES.txt` 中。

## 说明

- 本仓库的 `focus-rig` 光标运镜引擎为独立实现，不包含 OpenScreen / Recordly 或其它项目的源码。
- 图标 `build_icon.ico`、`thispc.ico` 为本项目资源。
- 本源码仓库**不包含** `ffmpeg.exe`（体积过大，且为独立第三方组件）；从源码构建前请自行下载上述构建的 `ffmpeg.exe` 放到 `源码/ffmpeg.exe`。重新分发内置 FFmpeg 的构建产物时，请遵守 GPL-3.0-or-later，并随Release 提供上述对应源码包 `ffmpeg-6.1.1-source.tar.xz`。
