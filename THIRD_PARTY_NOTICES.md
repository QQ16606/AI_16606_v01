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

- 该构建启用了 `--enable-gpl` 与 `--enable-version3`，并静态链接了 libx264、libx265、librubberband 等 **GPL 组件**，因此整体按 **GPL-3.0-or-later** 约束分发，**不是 LGPL**。
- 本项目自身同样以 GPL-3.0-or-later 发布，两者许可证方向一致，不存在冲突。
- 便携版 `AI_16606.exe` 通过该构建提供，其完整对应源码即本仓库源码（ Electron / FFmpeg 的上游源码按其各自许可证获取）。
- FFmpeg 本体源码获取方式：<https://ffmpeg.org/download.html>；gyan.dev 构建源码与补丁：<https://www.gyan.dev/ffmpeg/builds/>。

## 说明

- 本仓库的 `focus-rig` 光标运镜引擎为独立实现，不包含 OpenScreen / Recordly 或其它项目的源码。
- 图标 `build_icon.ico`、`thispc.ico` 为本项目资源。
- 本源码仓库**不包含** `ffmpeg.exe`（体积过大，且为独立第三方组件）；从源码构建前请自行下载上述构建的 `ffmpeg.exe` 放到 `源码/ffmpeg.exe`。重新分发内置 FFmpeg 的构建产物时，请遵守 GPL-3.0-or-later 并提供对应源码获取方式（即本仓库地址）。
