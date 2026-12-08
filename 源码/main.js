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
const { app, BrowserWindow, session, desktopCapturer, dialog, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

// ============================================================
// v4.0 铁律(踩过的坑,别再改回去)
//   1) 采集侧参数是画质命根子: -f h264 -r <fps> -use_wallclock_as_timestamps 1
//      -fps_mode passthrough。任何"让它变成恒帧率"的念头都会毁掉素材,禁止。
//   2) 光标追踪出片不等于改帧率。zoompan 会按「输出帧号 ÷ fps」重排时间轴,
//      对 VFR 源(录屏普遍如此)会整体拉伸/压缩 -> 音画不同步。解法见净室引擎
//      focus-rig（fps 归一 + 帧号时间基准，规格 docs/净室重写/01-功能规格-冻结.md §7）;
//      源本身是整数恒帧率时同样不改采集链路。
//   3) 音轨一律 -c:a copy:不重编码、不裁剪、不补静音,与 *_原始.mp4 逐样本一致。
//   4) 备份 *_原始.mp4 永不覆盖;新版本另起带时间戳的名字。
// ============================================================

// v3.6: 两条录制链路并存,由 UI 的容器选项决定:
//   · MP4  -> 渲染端 WebCodecs 编 H.264,主进程 ffmpeg 双管道封装(-c:v copy -c:a aac)
//   · WebM -> 渲染端 MediaRecorder 出 vp9/opus 切片,主进程 fs 句柄逐块落盘
// 两者都不把整段数据交给浏览器原生文件 API,所以没有 4GiB 上限、内存恒定。
// 硬件加速必须保持开启(H.264 硬件编码依赖 GPU)。

const fsp = fs.promises;
const { createFocusRig } = require('./focus-rig');

let mainWindow = null;
let pickerWindow = null;
let closingForFinalize = false;
let pendingSourceCallback = null;
let currentSources = [];

// 诊断日志
// v2.6:改成「按日期分文件 + 追加」。
//   旧实现每次启动 writeFileSync 截断 prostream-debug.log,出问题回头查时上一次
//   会话已经没了 —— 恰恰是续跑/强杀这类问题最需要看历史的那几行。
//   同时维护一个 prostream-debug.log 硬链接指向当天文件(同一 inode,不占双份空间),
//   外部监控脚本 _watch_log.js 仍然读原路径即可,不用改。
function todayStamp() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
let logFileCache = { day: '', file: '' };
function logFile() {
  const day = todayStamp();
  if (logFileCache.day !== day) {
    logFileCache = { day, file: path.join(app.getPath('userData'), `prostream-debug-${day}.log`) };
  }
  return logFileCache.file;
}
const LOG_FILE = path.join(app.getPath('userData'), 'prostream-debug.log');
function log(msg) {
  try { fs.appendFileSync(logFile(), `[${new Date().toISOString()}] ${msg}\n`); } catch (e) {}
}
function startSessionLog() {
  const file = logFile();
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch (e) {}
  log(`=== ProStream v5.0.0 focus-rig debug === pid=${process.pid} app=${(() => { try { return app.getVersion(); } catch (e) { return '-'; } })()} packaged=${app.isPackaged ? 1 : 0} electron=${process.versions.electron || '-'} win=${(() => { try { return process.getSystemVersion(); } catch (e) { return '-'; } })()} log=${path.basename(file)}`);
  try {
    try { fs.unlinkSync(LOG_FILE); } catch (e) {}
    fs.linkSync(file, LOG_FILE);
  } catch (e) {
    log('LOG_LINK_ERR ' + e.message);
  }
}

// v4.0 监控辅助(只读,不参与任何编码决策):
//   · 长录制 / 长耗时导出出问题时,光看"开始/结束"两行没法判断卡在哪,
//     所以分三个层次记录:心跳(录制)、进度(导出)、完整 stderr(ffmpeg)。
function freeGB(dir) {
  try {
    const s = fs.statfsSync(dir);
    return ((s.bavail * s.bsize) / 1073741824).toFixed(1);
  } catch (e) { return '-'; }
}
function mbText(bytes) {
  const n = Number(bytes) || 0;
  return (n / 1048576).toFixed(0);
}

// v2.1 修复:FileHandle 被 GC 时去关一个已经失效的 fd,Node 会抛
//   EBADF: Closing file descriptor N on garbage collection failed
// 这个异常发生在 GC 的 finalizer 里，业务代码根本 catch 不到，
// Electron 默认会弹 "A JavaScript error occurred in the main process"，
// 把正在收尾的录制/封装直接打断(用户看到的就是停止或关窗口时弹框)。
// 这里统一兜住:目标错误只记日志吞掉，其它异常仍按原样弹框暴露。
process.on('uncaughtException', (err) => {
  const msg = String((err && err.message) || err);
  if (/EBADF/i.test(msg) && /garbage collection/i.test(msg)) {
    log('IGNORED_GC_EBADF ' + msg);
    return;
  }
  log('UNCAUGHT_EXCEPTION ' + ((err && err.stack) || msg));
  try { dialog.showErrorBox('Error', msg); } catch (e) {}
});

// v2.6:Promise 里漏 catch 的异常以前只在调试器里看得见,正式版表现为
//   "封装没反应也没日志"。这里统一落一条日志,不弹框(主进程还能继续工作)。
process.on('unhandledRejection', (reason) => {
  const msg = reason && reason.stack ? reason.stack : String(reason);
  log('UNHANDLED_REJECTION ' + msg);
});

// ============================================================
// 单实例锁(v2.6 新增)
//   续跑是"启动即自动跑"的行为,如果用户双击两次 (或者旧进程还在后台收尾),
//   两个实例会同时往同一个 .partial / 同一个成品名上写,moov 直接写坏。
//   第二个实例不再启动,只把已有窗口叫到前台;如果那边空闲,
//   就顺手触发一次续跑 —— 也就是"双击 exe 继续跑"这个动作本身。
// ============================================================
let gotSingleLock = false;
try {
  gotSingleLock = app.requestSingleInstanceLock();
} catch (e) {
  gotSingleLock = true;   // 拿不到锁的实现异常时不要因此打不开程序
  log('SINGLE_LOCK_ERR ' + e.message);
}
if (!gotSingleLock) {
  log('SINGLE_INSTANCE_SECOND');
  app.quit();
} else {
  app.on('second-instance', () => {
    log('SECOND_INSTANCE_ACTIVATE');
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
      // 已有实例空闲 → 立刻把没做完的光标出片捡起来跑
      if (!isEngineBusy()) {
        focusRig.recoverOnLaunch().catch((e) => log('RIG_SECOND_INSTANCE_RECOVER_ERR ' + (e && e.message ? e.message : e)));
      }
    } catch (e) { log('SECOND_INSTANCE_ERR ' + e.message); }
  });
}

// 收尾阶段给界面一句人话提示(只改状态文字,不动 UI 结构)
function hintStatus(text) {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents
      .executeJavaScript(
        `(() => { const el = document.getElementById('sysStatus'); if (el) el.innerText = ${JSON.stringify(text)}; })()`,
        true,
      )
      .catch(() => {});
  } catch (e) {}
}

// ffmpeg 路径:打包后在 resources/ffmpeg.exe,开发时在项目根目录
const FFMPEG = app.isPackaged
  ? path.join(process.resourcesPath, 'ffmpeg.exe')
  : path.join(__dirname, 'ffmpeg.exe');

// 视频会话:sessionId -> { proc, videoPath, bytes, stderr, done, exitCode }
const videoSessions = new Map();
// 光标运镜引擎（净室实现）：入口在 focus-rig/，规格见 docs/净室重写/01-功能规格-冻结.md
const focusRig = createFocusRig({
  userDataDir: app.getPath('userData'),
  ffmpegPath: FFMPEG,
  log,
  notify: hintStatus,
  searchDirs: () => [app.getPath('desktop'), app.getPath('videos'), app.getPath('downloads')],
  isRecordingBusy: () => isRecordingBusy(),
});
focusRig.registerIpc(ipcMain);

// 录制/封装是否正忙（不含光标引擎自身的后台出片）
function isRecordingBusy() {
  return videoSessions.size > 0 || writers.size > 0 || pendingRemux.size > 0;
}
// 采集、封装、光标出片任一在跑：续跑/退出都要让路
function isEngineBusy() {
  try { return isRecordingBusy() || focusRig.hasActiveWork(); } catch (e) { return true; }
}
// 音频文件:id -> { fd, path, bytes }


function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 980,
    height: 700,
    minWidth: 760,
    minHeight: 560,
    resizable: true,
    autoHideMenuBar: true,
    title: 'Flawless Screen Capture-AI _16606',
    icon: path.join(__dirname, 'build_icon.ico'),
    backgroundColor: '#0a0b10',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  // v3.8:直接点窗口 X 也要把正在写的录像收尾好,否则文件停在 Duration: N/A
  mainWindow.on('close', (e) => {
    // 收尾/出片期间用户再点 X，必须继续拦住窗口，否则 ffmpeg 会被提前杀掉。
    if (closingForFinalize) { e.preventDefault(); return; }
    if (writers.size === 0 && pendingRemux.size === 0 && videoSessions.size === 0
        && !focusRig.isCapturing() && !focusRig.hasActiveWork()) return;
    e.preventDefault();
    closingForFinalize = true;
    log(`WINDOW_CLOSE_WITH_PENDING writers=${writers.size} pending=${pendingRemux.size} video=${videoSessions.size} rigCapture=${focusRig.isCapturing() ? 1 : 0} rigWork=${focusRig.hasActiveWork() ? 1 : 0}`);
    // 窗口先藏起来，收尾与光标出片在后台跑，跑完 app.quit() 自己退出。
    try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide(); } catch (e2) {}
    syncCloseAllWriters();
    finalizeAllPending('window-close')
      .catch((err) => log('WINDOW_CLOSE_FINALIZE_ERR ' + err.message))
      .then(() => focusRig.finalizeOnClose())
      .catch((err) => log('WINDOW_CLOSE_ENGINE_ERR ' + err.message))
      .finally(() => {
        closingForFinalize = false;
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
        app.quit();
      });
  });
  mainWindow.on('closed', () => { mainWindow = null; });

  mainWindow.webContents.on('render-process-gone', (event, details) => {
    log(`RENDER_PROCESS_GONE reason=${details.reason} exitCode=${details.exitCode}`);
    // v3.8:渲染进程没了,已写的数据仍要封口+补索引,否则文件停在 Duration: N/A
    syncCloseAllWriters();
    finalizeAllPending('render-gone').catch((e) => log('RENDER_GONE_FINALIZE_ERR ' + e.message));
  });
  mainWindow.on('unresponsive', () => log('WINDOW_UNRESPONSIVE'));
  mainWindow.on('responsive', () => log('WINDOW_RESPONSIVE_AGAIN'));
}

function setupDisplayMedia() {
  const ses = session.defaultSession;

  ses.setPermissionRequestHandler((wc, permission, callback) => {
    callback(permission === 'media' || permission === 'display-capture');
  });

  ses.setDisplayMediaRequestHandler(async (request, callback) => {
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      pendingSourceCallback = null;
      callback(result);
    };

    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 320, height: 180 },
        fetchWindowIcons: false
      });
      currentSources = sources;
      const list = sources.map(s => ({
        id: s.id,
        name: s.name,
        thumb: s.thumbnail.toDataURL ? s.thumbnail.toDataURL() : ''
      }));
      openPicker(list, (sourceId) => {
        const chosen = sources.find(s => s.id === sourceId);
        const video = chosen || sources.find(s => s.id.startsWith('screen')) || sources[0];
        if (video) finish({ video, audio: 'loopback' });
        else finish({});
      });
    } catch (e) {
      try {
        const sources = await desktopCapturer.getSources({ types: ['screen'] });
        currentSources = sources;
        if (sources[0]) finish({ video: sources[0], audio: 'loopback' });
        else finish({});
      } catch (e2) {
        finish({});
      }
    }
  });
}

function openPicker(list, cb) {
  pendingSourceCallback = cb;
  if (pickerWindow) { try { pickerWindow.close(); } catch (e) {} }

  pickerWindow = new BrowserWindow({
    width: 780,
    height: 540,
    resizable: false,
    autoHideMenuBar: true,
    title: '选择要录制的内容',
    icon: path.join(__dirname, 'build_icon.ico'),
    parent: mainWindow || undefined,
    modal: !!mainWindow,
    backgroundColor: '#0a0b10',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  pickerWindow.loadFile(path.join(__dirname, 'picker.html'));
  pickerWindow.on('closed', () => {
    pickerWindow = null;
    if (pendingSourceCallback) {
      const c = pendingSourceCallback;
      pendingSourceCallback = null;
      c(null);
    }
  });
}

ipcMain.on('diag-log', (event, msg) => log(msg));

ipcMain.handle('get-sources', () => currentSources.map(s => ({
  id: s.id,
  name: s.name,
  thumb: s.thumbnail && s.thumbnail.toDataURL ? s.thumbnail.toDataURL() : ''
})));

ipcMain.on('source-selected', (event, sourceId) => {
  if (pendingSourceCallback) {
    const c = pendingSourceCallback;
    pendingSourceCallback = null;
    c(sourceId);
  }
  if (pickerWindow) { try { pickerWindow.close(); } catch (e) {} }
});

// ---------- 输出路径 ----------
// v3.6: 扩展名跟随 UI 选定的容器(webm / mp4),避免"WebM 内容存成 .mp4"这类错配
ipcMain.handle('pick-output', async (event, suggestedName, ext) => {
  try {
    const e0 = String(ext || (suggestedName.split('.').pop() || 'mp4')).toLowerCase();
    const suffix = e0 === 'webm' ? 'webm' : 'mp4';
    const filters = suffix === 'webm'
      ? [{ name: 'WebM Video', extensions: ['webm'] }]
      : [{ name: 'MP4 Video', extensions: ['mp4'] }];

    const r = await dialog.showSaveDialog(mainWindow, {
      title: '保存录制文件',
      defaultPath: path.join(app.getPath('videos'), suggestedName),
      filters
    });
    if (r.canceled || !r.filePath) return null;

    const finalPath = r.filePath.replace(/\.(mp4|webm)$/i, '') + '.' + suffix;
    log(`PICK_OUTPUT final=${finalPath}`);
    return { final: finalPath };
  } catch (e) {
    log('PICK_OUTPUT_ERROR ' + e.message);
    return null;
  }
});

// ---------- 录制会话:ffmpeg 同进程吃「视频 pipe:0 + 音频 pipe:3」 ----------
// v3.4 关键:音频不再单独录成 .audio.webm 再合并,而是和视频一起实时灌进同一个
// ffmpeg,-c:v copy / -c:a aac 边收边封装成一个 MP4 —— 与原脚本「一份文件、音画同轨」
// 的形态一致,且不需要结束后再整份复写(几百 GB 也不会翻倍占盘)。
ipcMain.handle('start-video', async (event, sessionId, outPath, fps, hasAudio) => {
  if (!fs.existsSync(FFMPEG)) {
    log('FFMPEG_MISSING ' + FFMPEG);
    return { ok: false, error: 'ffmpeg 不存在: ' + FFMPEG };
  }
  try {
    const withAudio = !!hasAudio;
    const args = [
      '-hide_banner', '-loglevel', 'error',
      '-thread_queue_size', '512',
      '-f', 'h264',
      '-r', String(fps || 60),
      // v3.5 关键:用「数据实际到达时间」当时间戳,而不是假定恒定 fps。
      //   屏幕采集实测常只有 45~52fps(还会掉帧),若按 -r 60 记账,
      //   帧数会被当成每秒 60 帧 -> 62 秒的录制只存成 54 秒(时长缩水)。
      //   wallclock 时间戳 + passthrough(VFR)= 时长严格等于真实录制时间。
      '-use_wallclock_as_timestamps', '1',
      '-i', 'pipe:0'
    ];
    if (withAudio) {
      args.push('-thread_queue_size', '512', '-f', 'webm', '-i', 'pipe:3');
    }
    args.push('-map', '0:v:0');
    if (withAudio) args.push('-map', '1:a:0');
    args.push('-c:v', 'copy');
    if (withAudio) args.push('-c:a', 'aac', '-b:a', '192k');
    else args.push('-an');
    // 不做帧复制/丢帧补齐,保留真实时间轴
    args.push('-fps_mode', 'passthrough');
    // fMP4:moov 前置 + 每个关键帧分片 -> 录制中/意外中断都可播、可拖动
    args.push('-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-y', outPath);

    log('FFMPEG_SPAWN audio=' + withAudio + ' ' + args.join(' '));
    const proc = spawn(FFMPEG, args, {
      stdio: withAudio ? ['pipe', 'ignore', 'pipe', 'pipe'] : ['pipe', 'ignore', 'pipe'],
      windowsHide: true
    });

    const sess = {
      proc,
      outPath,
      hasAudio: withAudio,
      videoStdin: proc.stdio[0],
      audioStdin: withAudio ? proc.stdio[3] : null,
      bytes: 0,
      audioBytes: 0,
      stderr: '',
      exitCode: null,
      done: false,
      startedAt: Date.now()
    };

    proc.stderr.on('data', (d) => { sess.stderr += d.toString(); });
    proc.on('error', (e) => { log('FFMPEG_ERROR ' + e.message); sess.stderr += e.message; });
    proc.on('close', (code) => {
      sess.exitCode = code;
      sess.done = true;
      if (sess.heartbeat) { clearInterval(sess.heartbeat); sess.heartbeat = null; }
      const elapsed = ((Date.now() - sess.startedAt) / 1000).toFixed(0);
      log(`FFMPEG_CLOSE code=${code} elapsed=${elapsed}s bytes=${sess.bytes} audio=${sess.audioBytes} freeGB=${freeGB(path.dirname(outPath))}${sess.stderr ? ' stderr=' + sess.stderr.slice(0, 500) : ''}`);
      if (code !== 0) log('FFMPEG_NONZERO_EXIT ' + code);
    });

    // 长录制心跳:每 20 秒一行。出问题时能直接看出是
    //   "视频流停了(采集端掉线)" / "写入跟不上(磁盘或管道堵)" / "磁盘快满"。
    sess.heartbeat = setInterval(() => {
      if (sess.done) return;
      const t = ((Date.now() - sess.startedAt) / 1000).toFixed(0);
      let fileMB = 0;
      try { fileMB = fs.statSync(outPath).size / 1048576; } catch (e) {}
      log(`REC_HEARTBEAT t=${t}s video=${mbText(sess.bytes)}MB audio=${mbText(sess.audioBytes)}MB file=${fileMB.toFixed(0)}MB freeGB=${freeGB(path.dirname(outPath))} rssMB=${mbText(process.memoryUsage().rss)}`);
    }, 20000);

    videoSessions.set(sessionId, sess);
    return { ok: true };
  } catch (e) {
    log('START_VIDEO_ERROR ' + e.message);
    return { ok: false, error: e.message };
  }
});

// 通用:写入某个管道,消费不过来时等 drain(背压),避免内存堆积
async function writeToPipe(sess, stdin, buf, kind) {
  if (!stdin || !stdin.writable) return { ok: false, error: kind + '_STDIN_CLOSED' };
  const ok = stdin.write(buf);
  if (!ok) {
    await new Promise((resolve) => {
      const onDrain = () => { cleanup(); resolve(); };
      const onErr = () => { cleanup(); resolve(); };
      const onClose = () => { cleanup(); resolve(); };
      const cleanup = () => {
        try { stdin.off('drain', onDrain); } catch (e) {}
        try { stdin.off('error', onErr); } catch (e) {}
        try { sess.proc.off('close', onClose); } catch (e) {}
      };
      stdin.once('drain', onDrain);
      stdin.once('error', onErr);
      sess.proc.once('close', onClose);
      setTimeout(() => { cleanup(); resolve(); }, 15000);
    });
  }
  return { ok: true };
}

ipcMain.handle('write-video-chunk', async (event, sessionId, payload) => {
  const sess = videoSessions.get(sessionId);
  if (!sess) return { ok: false, error: 'SESSION_NOT_FOUND' };
  if (sess.done) return { ok: false, error: 'FFMPEG_EXITED code=' + sess.exitCode };

  try {
    const buf = Buffer.from(payload);
    if (buf.length === 0) return { ok: true, bytes: sess.bytes };

    await writeToPipe(sess, sess.videoStdin, buf, 'VIDEO');

    sess.bytes += buf.length;
    if (!sess.lastLogAt || sess.bytes - sess.lastLogAt >= 256 * 1024 * 1024) {
      sess.lastLogAt = sess.bytes;
      log(`FFMPEG_WRITE path=${sess.outPath} total=${sess.bytes}`);
    }
    return { ok: true, bytes: sess.bytes };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// v3.4: 音频实时写入同一个 ffmpeg(pipe:3),不再落临时 webm
ipcMain.handle('write-audio-chunk', async (event, sessionId, payload) => {
  const sess = videoSessions.get(sessionId);
  if (!sess) return { ok: false, error: 'SESSION_NOT_FOUND' };
  if (sess.done) return { ok: false, error: 'FFMPEG_EXITED code=' + sess.exitCode };
  if (!sess.audioStdin) return { ok: false, error: 'NO_AUDIO_PIPE' };

  try {
    const buf = Buffer.from(payload);
    if (buf.length === 0) return { ok: true, bytes: sess.audioBytes };

    await writeToPipe(sess, sess.audioStdin, buf, 'AUDIO');

    sess.audioBytes += buf.length;
    return { ok: true, bytes: sess.audioBytes };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('finish-video', async (event, sessionId) => {
  const sess = videoSessions.get(sessionId);
  if (!sess) return { ok: false, error: 'SESSION_NOT_FOUND' };

  // 先关音频管道(webm 尾巴),再关视频管道,让 ffmpeg 按顺序收尾
  try {
    if (sess.audioStdin && !sess.audioStdin.writableEnded && !sess.audioStdin.destroyed) {
      sess.audioStdin.end();
    }
  } catch (e) {}
  try {
    if (sess.videoStdin && !sess.videoStdin.writableEnded && !sess.videoStdin.destroyed) {
      sess.videoStdin.end();
    }
  } catch (e) {}

  // 等 ffmpeg 写完并退出
  if (!sess.done) {
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 120000);
      sess.proc.once('close', () => { clearTimeout(t); resolve(); });
    });
  }

  videoSessions.delete(sessionId);
  const stat = (() => { try { return fs.statSync(sess.outPath).size; } catch (e) { return 0; } })();
  return {
    ok: sess.exitCode === 0 && stat > 0,
    path: sess.outPath,
    bytes: sess.bytes,
    audioBytes: sess.audioBytes,
    fileSize: stat,
    exitCode: sess.exitCode,
    stderr: sess.stderr.slice(0, 800)
  };
});


// ---------- WebM 链路:主进程逐块落盘 ----------
// 为什么不走 MediaRecorder 的原生文件流(showSaveFilePicker/createWritable):
//   Electron 的 file:// 属非安全源,Chromium 会把数据先缓存在浏览器进程内存里,
//   close() 才提交 -> 录到 4GiB 必然崩,且崩溃时目标文件是 0 字节(已实测)。
// 这里改成主进程持有 fs 句柄,来一块写一块,内存恒定、崩溃也不丢已写部分。
const writers = new Map();
let writerSeq = 0;

// v3.8:收尾(封口 + 补索引)从渲染进程搬到主进程。
//   MediaRecorder 产出的 WebM 头部没有 Duration/Cues,必须 remux 一次播放器才认时长。
//   之前这一步写在渲染端 stop() 里,只要 stop() 没跑完(直接关窗口 / 渲染进程异常 /
//   写链挂住),文件就永远停在 Duration: N/A,播放器只认开头几秒
//   -> 表现为"录了 1 分钟只有 5 秒"。
//   现在:开文件即登记 -> 关文件必收尾 -> 关窗口/退出兜底 -> 下次启动自愈。
const PENDING_FILE = path.join(app.getPath('userData'), 'pending-webm.json');

function loadPending() {
  try {
    const arr = JSON.parse(fs.readFileSync(PENDING_FILE, 'utf8'));
    return new Set(Array.isArray(arr) ? arr : []);
  } catch (e) { return new Set(); }
}
const pendingRemux = loadPending();
function savePending() {
  try { fs.writeFileSync(PENDING_FILE, JSON.stringify([...pendingRemux])); } catch (e) {}
}
const finalizedCache = new Map();   // path -> 收尾结果(本次运行内幂等)

const REMUX_MAX = 500 * 1024 * 1024 * 1024;   // 500 GiB 以上才跳过

// 统一收尾:ffmpeg -c copy 重封 WebM,补 Duration/Cues(不重编码,不损画质)
async function finalizeWebM(filePath, reason) {
  if (!filePath) return { ok: false, error: 'NO_PATH' };
  if (finalizedCache.has(filePath)) return finalizedCache.get(filePath);
  const done = (r) => { finalizedCache.set(filePath, r); return r; };

  try {
    if (!fs.existsSync(filePath)) return done({ ok: false, error: 'FILE_MISSING' });
    const st = fs.statSync(filePath);
    if (!st.size) return done({ ok: false, error: 'EMPTY_FILE' });
    if (st.size > REMUX_MAX) {
      log('REMUX_SKIP too_large=' + st.size);
      return done({ ok: false, skipped: true, error: 'TOO_LARGE' });
    }
    if (!fs.existsSync(FFMPEG)) return done({ ok: false, error: 'FFMPEG_MISSING' });

    // 重封需要额外一份磁盘空间
    try {
      const sf = await fsp.statfs(path.dirname(filePath));
      const free = Number(sf.bavail) * Number(sf.bsize);
      if (free < st.size * 1.15 + 512 * 1024 * 1024) {
        log(`REMUX_SKIP low_disk free=${free} need=${st.size}`);
        return done({ ok: false, skipped: true, error: 'LOW_DISK' });
      }
    } catch (e) {}

    const tmp = filePath.replace(/\.webm$/i, '') + '.remux.webm';
    const args = ['-hide_banner', '-loglevel', 'error', '-i', filePath,
      '-map', '0', '-c', 'copy', '-f', 'webm', '-y', tmp];
    log(`REMUX_SPAWN reason=${reason || '-'} inBytes=${st.size}`);

    // 超时:容器复写实测约 700MB/s,给 4 倍余量,最低 30 秒
    const timeoutMs = Math.max(30000, (st.size / (700 * 1024 * 1024)) * 1000 * 4);
    const code = await new Promise((resolve) => {
      let settled = false;
      const p = spawn(FFMPEG, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
      let err = '';
      const finish = (c) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(c);
      };
      const timer = setTimeout(() => {
        try { p.kill('SIGKILL'); } catch (e) {}
        log('REMUX_TIMEOUT ms=' + Math.round(timeoutMs));
        finish(-2);
      }, timeoutMs);
      p.stderr.on('data', (d) => { err += d.toString(); });
      p.on('error', (e) => { log('REMUX_ERROR ' + e.message); finish(-1); });
      p.on('close', (c) => {
        if (c !== 0) log('REMUX_FAIL code=' + c + ' ' + err.slice(0, 400));
        finish(c);
      });
    });

    if (code !== 0) {
      try { fs.unlinkSync(tmp); } catch (e) {}
      return done({ ok: false, error: 'FFMPEG_EXIT_' + code });
    }
    const tst = fs.statSync(tmp);
    if (!tst.size) {
      try { fs.unlinkSync(tmp); } catch (e) {}
      return done({ ok: false, error: 'EMPTY_OUTPUT' });
    }
    // 用重封结果替换原文件(先删后改名;改名失败则保留 .remux.webm 让用户仍能拿到)
    try { fs.unlinkSync(filePath); } catch (e) {}
    try {
      fs.renameSync(tmp, filePath);
    } catch (e) {
      log('REMUX_RENAME_FAIL ' + e.message + ' keep=' + tmp);
      return done({ ok: false, error: e.message, path: tmp });
    }
    log('REMUX_OK path=' + filePath + ' size=' + tst.size + ' reason=' + (reason || '-'));
    return done({ ok: true, path: filePath, fileSize: tst.size });
  } catch (e) {
    log('REMUX_ERROR ' + e.message);
    return done({ ok: false, error: e.message });
  }
}

ipcMain.handle('open-writer', async (event, filePath) => {
  try {
    const fh = await fsp.open(filePath, 'w');
    const id = 'w' + (++writerSeq);
    closedWriterIds.delete(id);
    writers.set(id, { fh, path: filePath, bytes: 0, lastSync: 0 });
    pendingRemux.add(filePath);
    finalizedCache.delete(filePath);
    savePending();
    log(`WRITER_OPEN id=${id} path=${filePath}`);
    return id;
  } catch (e) {
    log('WRITER_OPEN_FAIL ' + e.message);
    return null;
  }
});

ipcMain.handle('write-file-chunk', async (event, id, payload) => {
  const w = writers.get(id);
  if (!w) {
    // v2.1:关窗口时 syncCloseAllWriters 已经把 writers 清空了,
    // 但渲染端的 MediaRecorder 还会再吐几片尾部数据。这些数据注定没人收,
    // 属于"已经收尾了"的正常现象 —— 返回 ok 让它安静结束,
    // 否则界面会一直刷"落盘失败: WRITER_NOT_FOUND"还会多触发一次 stop。
    if (closedWriterIds.has(id)) return { ok: true, ignored: true, bytes: 0 };
    return { ok: false, error: 'WRITER_NOT_FOUND' };
  }
  try {
    if (!payload) return { ok: false, error: 'EMPTY_PAYLOAD' };
    const buf = Buffer.from(payload);
    if (buf.length === 0) return { ok: true, bytes: w.bytes };

    // await 串行写入:渲染端按切片顺序 invoke,这里保证顺序落盘
    await w.fh.write(buf);
    w.bytes += buf.length;

    // 每 256 MiB 落一次盘(fsync),避免系统缓存里压太多、断电丢一大段
    if (w.bytes - w.lastSync >= 256 * 1024 * 1024) {
      w.lastSync = w.bytes;
      try { await w.fh.sync(); } catch (e) {}
      log(`WRITER_FLUSH path=${w.path} total=${w.bytes}`);
    }
    return { ok: true, bytes: w.bytes };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// 关文件 = 收尾。渲染端只要调过 closeWriter,文件就一定被正确封口+补索引。
ipcMain.handle('close-writer', async (event, id) => {
  const w = writers.get(id);
  if (!w) return { ok: false, error: 'WRITER_NOT_FOUND' };
  try { await w.fh.sync(); } catch (e) {}
  try { await w.fh.close(); } catch (e) {}
  writers.delete(id);
  closedWriterIds.add(id);
  const size = (() => { try { return fs.statSync(w.path).size; } catch (e) { return 0; } })();
  log(`WRITER_CLOSE path=${w.path} bytes=${w.bytes} size=${size}`);

  let fin = null;
  if (size > 0 && /\.webm$/i.test(w.path)) {
    fin = await finalizeWebM(w.path, 'close-writer');
    if (fin && (fin.ok || fin.skipped)) {
      if (fin.ok) { pendingRemux.delete(w.path); savePending(); }
    }
  }
  return { ok: size > 0, path: w.path, bytes: w.bytes, fileSize: size, remux: fin };
});

// 渲染端也可以显式请求收尾(幂等:已处理过直接返回缓存结果)
ipcMain.handle('remux-webm', async (event, filePath) => finalizeWebM(filePath, 'ipc'));

// ---------- 生命周期 ----------
// 正在关闭的 FileHandle:remux 之前要等它们真正释放,
// Windows 上句柄没放干净会让 ffmpeg 读源文件失败。
const pendingWriterCloses = new Set();
// 已经关掉的 writer id。关窗口后渲染端还有尾部切片在飞,
// 那些写入不该再报 WRITER_NOT_FOUND 污染界面。
const closedWriterIds = new Set();

// 同步关闭所有打开中的文件句柄(退出/关窗口时用,保证已写数据落盘)
function syncCloseAllWriters() {
  const closed = [];
  for (const [id, w] of writers) {
    // v2.1 修复:绝对不能 fs.closeSync(w.fh.fd)。
    // 那只是关掉了底层 fd,FileHandle 自己的 closed 标记仍是 false;
    // 等这个对象被 GC 时 Node 的 finalizer 会再关一次同一个 fd,于是
    //   EBADF: Closing file descriptor N on garbage collection failed
    // 而且 fd 号可能早已被系统复用给别的文件,等于关错人。
    // 正确做法:fsync 落盘(不改 FileHandle 状态) + FileHandle.close()。
    let fd = -1;
    try { fd = w.fh.fd; } catch (e) { fd = -1; }
    if (fd >= 0) { try { fs.fsyncSync(fd); } catch (e) {} }
    try {
      const p = w.fh.close().catch(() => {});
      pendingWriterCloses.add(p);
      p.then(() => pendingWriterCloses.delete(p));
    } catch (e) {}
    writers.delete(id);
    closedWriterIds.add(id);
    closed.push(w.path);
    log(`WRITER_FORCE_CLOSE path=${w.path} bytes=${w.bytes}`);
  }
  return closed;
}

function killAllChildren() {
  for (const [id, s] of videoSessions) {
    try { if (s.audioStdin) s.audioStdin.end(); } catch (e) {}
    try { if (s.videoStdin) s.videoStdin.end(); } catch (e) {}
    try { s.proc.kill('SIGKILL'); } catch (e) {}
    videoSessions.delete(id);
  }
  try { focusRig.killCapture(); } catch (e) {}
}

// 把登记过但还没收尾的文件全部 remux 好
async function finalizeAllPending(reason) {
  // 关窗口那条路是同步关句柄的,这里先等 FileHandle 真正释放再读源文件,
  // 否则 Windows 上句柄没放手,ffmpeg 读同一份文件可能直接失败。
  if (pendingWriterCloses.size) {
    try { await Promise.allSettled([...pendingWriterCloses]); } catch (e) {}
  }
  const list = [...pendingRemux];
  if (!list.length) return;
  log(`FINALIZE_ALL start reason=${reason || '-'} count=${list.length}`);
  for (const p of list) {
    const r = await finalizeWebM(p, reason);
    log(`FINALIZE ${p} -> ` + JSON.stringify(r || {}));
    if (r && (r.ok || r.skipped)) {
      pendingRemux.delete(p);
      savePending();
    }
  }
}

app.whenReady().then(() => {
  // 第二实例已 app.quit()，不要再初始化窗口/队列，别碰任何文件
  if (!gotSingleLock) { log('SECOND_INSTANCE_SKIP_INIT'); return; }
  startSessionLog();
  log('FFMPEG_PATH ' + FFMPEG + ' exists=' + fs.existsSync(FFMPEG));
  log('PENDING_REMUX_COUNT ' + pendingRemux.size);
  try {
    const s = focusRig.pendingSummary();
    log(`RIG_STATE_PENDING intents=${s.intents} staging=${s.staging}`);
  } catch (e) {}
  setupDisplayMedia();
  createMainWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });

  // 上次没来得及收尾的文件（崩溃 / 强关 / 直接断电），启动后自动补好
  if (pendingRemux.size > 0) {
    setTimeout(() => {
      finalizeAllPending('startup').catch((e) => log('FINALIZE_ALL_ERR ' + e.message));
    }, 2500);
  }

  // 光标运镜引擎：启动后自动恢复（换名回放 / 临时产物抢救 / 续跑 / 残留发现）。
  // 延迟到窗口渲染完成之后，进度提示才有地方显示。
  setTimeout(() => {
    log('RIG_RECOVERY_START');
    focusRig.recoverOnLaunch()
      .then((r) => log(`RIG_RECOVERY ${JSON.stringify(r || {})}`))
      .catch((e) => log('RIG_RECOVERY_ERR ' + (e && e.message ? e.message : e)));
  }, 4000);
});

app.on('before-quit', (e) => {
  // 光标出片还在跑：拦下退出，等文件写完再真退；否则 Electron 退出会连带杀掉 ffmpeg。
  if (focusRig.hasActiveWork()) {
    e.preventDefault();
    log('QUIT_DEFERRED rig_jobs=1');
    focusRig.settleAll().then(() => {
      log('QUIT_AFTER_RIG_JOBS');
      app.exit(0);
    });
    return;
  }
  // 退出前只做同步落盘（remux 留给下次启动自愈，避免退出被长时间阻塞）
  const closed = syncCloseAllWriters();
  if (closed.length) log('QUIT_WITH_OPEN_WRITERS ' + closed.length);
  killAllChildren();
});

app.on('window-all-closed', () => {
  // 关闭收尾/光标出片还没完成时，不要在这里把 ffmpeg 杀掉。
  if (closingForFinalize || focusRig.hasActiveWork()) return;
  syncCloseAllWriters();
  killAllChildren();
  if (process.platform !== 'darwin') app.quit();
});
