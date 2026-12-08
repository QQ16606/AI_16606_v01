// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (c) 2026 ZCQ_12088016606

/*
 * ProStream Recorder - 工业级实时录制系统
 * Copyright (c) 2026 ZCQ_12088016606
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */
const { contextBridge, ipcRenderer } = require('electron');

// v3.6: 只暴露录制所需的白名单 API。
//   MP4 链路:视频块/音频块以 ArrayBuffer 直传(结构化克隆),写入 ffmpeg 双管道;
//   WebM 链路:切片同样走 ArrayBuffer,由主进程 fs 句柄逐块落盘。
contextBridge.exposeInMainWorld('electronAPI', {
  // 输出路径:返回 { final };ext 决定保存对话框的筛选与后缀
  pickOutput: (suggestedName, ext) => ipcRenderer.invoke('pick-output', suggestedName, ext),

  // MP4 链路:ffmpeg 同进程吃视频 + 音频
  startVideo: (sessionId, outPath, fps, hasAudio) => ipcRenderer.invoke('start-video', sessionId, outPath, fps, hasAudio),
  writeVideoChunk: (sessionId, payload) => ipcRenderer.invoke('write-video-chunk', sessionId, payload),
  writeAudioChunk: (sessionId, payload) => ipcRenderer.invoke('write-audio-chunk', sessionId, payload),
  finishVideo: (sessionId) => ipcRenderer.invoke('finish-video', sessionId),

  // WebM 链路:主进程逐块落盘
  openWriter: (filePath) => ipcRenderer.invoke('open-writer', filePath),
  writeFileChunk: (id, payload) => ipcRenderer.invoke('write-file-chunk', id, payload),
  closeWriter: (id) => ipcRenderer.invoke('close-writer', id),
  remuxWebM: (filePath) => ipcRenderer.invoke('remux-webm', filePath),

  // 光标运镜引擎(净室实现):录制时旁路记录鼠标,录制结束后由主进程出片。
  //   不影响原录制链路;通道契约见 docs/净室重写/01-功能规格-冻结.md §3.4。
  beginFocusCapture: (payload) => ipcRenderer.invoke('focus-rig:capture-begin', payload),
  awaitFocusCaptureReady: () => ipcRenderer.invoke('focus-rig:capture-ready'),
  anchorFocusClock: (payload) => ipcRenderer.invoke('focus-rig:clock-anchor', payload),
  stopFocusCapture: () => ipcRenderer.invoke('focus-rig:capture-stop'),
  renderFocusFilm: (payload) => ipcRenderer.invoke('focus-rig:render', payload),

  // 诊断与采集源
  diag: (msg) => ipcRenderer.send('diag-log', msg),
  getSources: () => ipcRenderer.invoke('get-sources'),
  selectSource: (sourceId) => ipcRenderer.send('source-selected', sourceId)
});
