// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (c) 2026 ZCQ_12088016606

/*
 * FocusRig - 净室实现：ffmpeg 出片执行、进度/卡死/磁盘守护
 * 依据：docs/净室重写/01-功能规格-冻结.md §7.3（冻结 v1.0）
 * 仅依据冻结规格与通用编程知识独立实现，未阅读任何旧实现。
 * 许可：GPL-3.0-or-later（与项目整体协议一致）
 *
 * 实现说明：
 * - 滤镜经 `-filter_complex_script <临时脚本>` 传递（规避 Windows 命令行长度上限），
 *   无论成败都删除临时脚本。
 * - stdout（`-progress pipe:1`）与 stderr 都重定向到文件：stdout 落临时文件后增量读取，
 *   解析 key=value 进度；stderr 追加到 userData 下的独立 ffmpeg 日志文件。这样能拿到完整
 *   stderr、无管道缓冲区死锁风险，也便于守护计时。
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const { RENDER } = require('../config');

const BYTES_PER_GB = 1024 * 1024 * 1024;
const FFMPEG_LOG_FILE = 'focus-rig-ffmpeg.log';

/* 以下为实现机制常量（非业务可调参数，业务参数全部来自 config.js）。 */
const PROGRESS_POLL_MS = 250;
const PROGRESS_READ_CHUNK = 64 * 1024;
const STDERR_TAIL_CHARS = 4000;
const ABORT_KILL_GRACE_MS = 5000;
const AUDIO_MODES = new Set(['copy', 'transcode', 'none']);

let tempSeq = 0;

function nextScriptPath() {
  tempSeq += 1;
  const name =
    'focus-rig-filter-' + process.pid + '-' + Date.now().toString(36) + '-' + tempSeq + '.txt';
  return path.join(os.tmpdir(), name);
}

function nextProgressPath() {
  tempSeq += 1;
  const name =
    'focus-rig-progress-' + process.pid + '-' + Date.now().toString(36) + '-' + tempSeq + '.log';
  return path.join(os.tmpdir(), name);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/* 构造 -filter_complex_script 内容（规格 §7.3）。 */
function buildFilterScript(filter, audioMode) {
  const parts = ['[0:v]' + filter + '[vout]'];
  if (audioMode === 'transcode') {
    parts.push(
      '[0:a]atrim=start_sample=' + RENDER.audio.primingSamples +
      ',asetpts=PTS-STARTPTS[aout]'
    );
  }
  return parts.join(';') + '\n';
}

/* 构造 ffmpeg 参数（规格 §7.3）。 */
function buildArguments(options, scriptPath) {
  const args = [
    '-hide_banner',
    '-y',
    '-i',
    options.inputPath,
    '-filter_complex_script',
    scriptPath,
    '-map',
    '[vout]',
  ];
  if (options.audioMode === 'copy') {
    args.push('-map', '0:a?', '-c:a', 'copy');
  } else if (options.audioMode === 'transcode') {
    args.push('-map', '[aout]', '-c:a', 'aac', '-b:a', RENDER.audio.transcodeBitrate);
  } else {
    args.push('-an');
  }
  args.push(
    '-c:v',
    RENDER.encoder.codec,
    '-preset',
    RENDER.encoder.preset,
    '-crf',
    String(RENDER.encoder.crf),
    '-pix_fmt',
    RENDER.encoder.pixFmt,
    '-movflags',
    RENDER.containerFlags,
    '-progress',
    'pipe:1',
    options.stagingPath
  );
  return args;
}

function parseProgressLines(lines, fields) {
  for (const line of lines) {
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (key === '') continue;
    fields[key] = line.slice(eq + 1).trim();
  }
}

function formatProgressLog(fields, totalMs) {
  const outTimeUs = Number(fields.out_time_us !== undefined ? fields.out_time_us : fields.out_time_ms);
  const frame = fields.frame === undefined ? '?' : fields.frame;
  const fps = fields.fps === undefined ? '?' : fields.fps;
  let percent = '?';
  if (isFiniteNumber(outTimeUs) && totalMs > 0) {
    const outMs = outTimeUs / 1000;
    const value = Math.max(0, Math.min(100, Math.round((outMs / totalMs) * 1000) / 10));
    percent = String(value);
  }
  const outMsText = isFiniteNumber(outTimeUs) ? String(Math.round(outTimeUs / 1000)) : '?';
  return (
    'RENDER_PROGRESS frame=' + frame +
    ' fps=' + fps +
    ' out_time_ms=' + outMsText +
    ' percent=' + percent
  );
}

/* 读取日志文件 [from, EOF) 片段；失败返回空串。 */
function readLogSegment(logPath, from) {
  let fd = null;
  try {
    fd = fs.openSync(logPath, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.min(Math.max(0, from), size);
    const length = size - start;
    if (length <= 0) return '';
    const buffer = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buffer, 0, length, start);
    return buffer.toString('utf8', 0, bytesRead);
  } catch (err) {
    return '';
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (err) {
        /* 已关闭 */
      }
    }
  }
}

/*
 * 出片执行（规格 §7.3）。
 * options: {ffmpegPath, inputPath, stagingPath, filter, audioMode, totalMs, userDataDir,
 *           log, progressEveryMs?}
 * 返回 Promise，永不抛异常：
 *   成功 {ok:true}
 *   主动终止 {ok:false, code:'RENDER_ABORTED', reason:'disk'|'stall'}
 *   ffmpeg 非 0 {ok:false, code:'RENDER_FAILED', exitCode, stderrTail}
 *   进程起不来/准备失败 {ok:false, code:'RENDER_SPAWN_FAILED'}
 */
function runRender(options) {
  return new Promise((resolve) => {
    const opts = options !== null && typeof options === 'object' ? options : {};
    const userLog = typeof opts.log === 'function' ? opts.log : null;
    /*
     * 日志适配（与导出层约定一致）：log 可能是 `(message)` 或 `(level, message)`
     * 形式；日志内容全部以 RENDER_ 前缀开头，任何日志失败都不得影响出片。
     */
    const safeLog = (level, message) => {
      if (userLog === null) return;
      try {
        if (userLog.length >= 2) userLog(level, message);
        else userLog(message);
      } catch (err) {
        /* 日志失败不得影响出片 */
      }
    };

    const audioMode = AUDIO_MODES.has(opts.audioMode) ? opts.audioMode : 'none';
    const progressEveryMs = isFiniteNumber(opts.progressEveryMs) && opts.progressEveryMs > 0
      ? opts.progressEveryMs
      : RENDER.progressEveryMs;
    const totalMs = isFiniteNumber(opts.totalMs) && opts.totalMs > 0 ? opts.totalMs : 0;

    const resources = {
      scriptPath: null,
      progressPath: null,
      logPath: null,
      child: null,
      progressFd: null,
      progressTimer: null,
      diskTimer: null,
      killTimer: null,
    };
    const progressFields = Object.create(null);

    let settled = false;
    let abortedReason = null;
    let lastActivityAt = Date.now();
    let stallWarned = false;
    let lastProgressLogAt = 0;
    let progressReadOffset = 0;
    let pendingProgressText = '';
    let stderrFrom = 0;
    let exitCode = null;
    let spawnFailed = false;

    const clearTimers = () => {
      if (resources.progressTimer !== null) clearInterval(resources.progressTimer);
      if (resources.diskTimer !== null) clearInterval(resources.diskTimer);
      if (resources.killTimer !== null) clearTimeout(resources.killTimer);
      resources.progressTimer = null;
      resources.diskTimer = null;
      resources.killTimer = null;
    };

    const closeFd = (fdName) => {
      if (resources[fdName] === null) return;
      try {
        fs.closeSync(resources[fdName]);
      } catch (err) {
        /* 已关闭 */
      }
      resources[fdName] = null;
    };

    const removeFiles = () => {
      for (const filePath of [resources.scriptPath, resources.progressPath]) {
        if (filePath === null) continue;
        try {
          fs.unlinkSync(filePath);
        } catch (err) {
          /* 清理失败不改变结果 */
        }
      }
      resources.scriptPath = null;
      resources.progressPath = null;
    };

    const cleanup = () => {
      clearTimers();
      closeFd('progressFd');
      removeFiles();
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const stderrTailOfRun = () => {
      if (resources.logPath === null) return '';
      const segment = readLogSegment(resources.logPath, stderrFrom);
      const text = segment.length > STDERR_TAIL_CHARS ? segment.slice(-STDERR_TAIL_CHARS) : segment;
      return text.trim();
    };

    /* 读取新增的 stdout 进度；drain=true 时用于收尾（不看卡死阈值）。 */
    const pollProgress = (drain) => {
      if (resources.progressFd === null) return;
      const now = Date.now();
      let received = false;
      try {
        const buffer = Buffer.allocUnsafe(PROGRESS_READ_CHUNK);
        for (;;) {
          let bytesRead = 0;
          try {
            bytesRead = fs.readSync(resources.progressFd, buffer, 0, buffer.length, progressReadOffset);
          } catch (err) {
            break;
          }
          if (bytesRead <= 0) break;
          progressReadOffset += bytesRead;
          received = true;
          pendingProgressText += buffer.toString('utf8', 0, bytesRead);
          const lines = pendingProgressText.split('\n');
          pendingProgressText = lines.pop();
          parseProgressLines(lines, progressFields);
        }
      } catch (err) {
        /* 进度读取失败不致命 */
      }

      if (received) {
        lastActivityAt = now;
        stallWarned = false;
      }
      const elapsedSinceLog = now - lastProgressLogAt;
      if (received && (drain === true || elapsedSinceLog >= progressEveryMs)) {
        lastProgressLogAt = now;
        safeLog('info', formatProgressLog(progressFields, totalMs));
      }

      if (drain === true) return;
      const idleMs = Date.now() - lastActivityAt;
      if (idleMs > RENDER.stallKillMs) {
        requestAbort('stall');
      } else if (idleMs > RENDER.stallWarnMs && !stallWarned) {
        stallWarned = true;
        safeLog('warn', 'RENDER_STALL_WARN idleMs=' + idleMs);
      }
    };

    /* 输出目录剩余空间守护（每 diskPollMs 检查一次）。 */
    const checkDisk = () => {
      if (typeof opts.stagingPath !== 'string' || opts.stagingPath === '') return;
      try {
        if (typeof fs.statfsSync !== 'function') return;
        const stats = fs.statfsSync(path.dirname(opts.stagingPath));
        const freeBytes = Number(stats.bavail) * Number(stats.bsize);
        if (!Number.isFinite(freeBytes)) return;
        const freeGB = freeBytes / BYTES_PER_GB;
        if (freeGB < RENDER.minFreeGB) {
          safeLog('warn', 'RENDER_LOW_DISK freeGB=' + freeGB.toFixed(2));
          requestAbort('disk');
        }
      } catch (err) {
        /* 无法测量剩余空间时跳过本轮守护 */
      }
    };

    const requestAbort = (reason) => {
      if (abortedReason !== null || settled) return;
      abortedReason = reason;
      safeLog('warn', 'RENDER_ABORT reason=' + reason);
      try {
        if (resources.child !== null) resources.child.kill('SIGKILL');
      } catch (err) {
        /* 进程可能已退出 */
      }
      // close 事件通常随后到达；极端情况下兜底返回，避免调用方悬挂。
      resources.killTimer = setTimeout(() => {
        finish({ ok: false, code: 'RENDER_ABORTED', reason: abortedReason });
      }, ABORT_KILL_GRACE_MS);
    };

    const handleClose = () => {
      if (settled) return;
      clearTimers();
      pollProgress(true);
      closeFd('progressFd');
      if (abortedReason !== null) {
        finish({ ok: false, code: 'RENDER_ABORTED', reason: abortedReason });
        return;
      }
      if (spawnFailed) {
        finish({ ok: false, code: 'RENDER_SPAWN_FAILED' });
        return;
      }
      if (exitCode === 0) {
        finish({ ok: true });
        return;
      }
      finish({
        ok: false,
        code: 'RENDER_FAILED',
        exitCode: exitCode,
        stderrTail: stderrTailOfRun(),
      });
    };

    /* ---- 准备临时脚本、进度文件、stderr 日志 ---- */
    let scriptText;
    try {
      if (typeof opts.ffmpegPath !== 'string' || opts.ffmpegPath === '') throw new Error('ffmpegPath');
      if (typeof opts.inputPath !== 'string' || opts.inputPath === '') throw new Error('inputPath');
      if (typeof opts.stagingPath !== 'string' || opts.stagingPath === '') throw new Error('stagingPath');
      scriptText = buildFilterScript(typeof opts.filter === 'string' ? opts.filter : '', audioMode);
    } catch (err) {
      finish({ ok: false, code: 'RENDER_SPAWN_FAILED' });
      return;
    }

    let progressFd = null;
    let logFd = null;
    try {
      resources.scriptPath = nextScriptPath();
      fs.writeFileSync(resources.scriptPath, scriptText, 'utf8');

      resources.progressPath = nextProgressPath();
      progressFd = fs.openSync(resources.progressPath, 'w');

      const userDataDir = typeof opts.userDataDir === 'string' && opts.userDataDir !== ''
        ? opts.userDataDir
        : os.tmpdir();
      try {
        fs.mkdirSync(userDataDir, { recursive: true });
      } catch (err) {
        /* 目录已存在或无权限：后续打开日志会失败并走失败路径 */
      }
      resources.logPath = path.join(userDataDir, FFMPEG_LOG_FILE);
      logFd = fs.openSync(resources.logPath, 'a');
      stderrFrom = fs.fstatSync(logFd).size;
    } catch (err) {
      if (progressFd !== null) {
        try {
          fs.closeSync(progressFd);
        } catch (closeErr) {
          /* 已关闭 */
        }
      }
      if (logFd !== null) {
        try {
          fs.closeSync(logFd);
        } catch (closeErr) {
          /* 已关闭 */
        }
      }
      finish({ ok: false, code: 'RENDER_SPAWN_FAILED' });
      return;
    }

    /* ---- 启动 ffmpeg ---- */
    let child;
    try {
      child = spawn(opts.ffmpegPath, buildArguments({ ...opts, audioMode }, resources.scriptPath), {
        stdio: ['ignore', progressFd, logFd],
        windowsHide: true,
      });
    } catch (err) {
      try {
        fs.closeSync(progressFd);
      } catch (closeErr) {
        /* 已关闭 */
      }
      try {
        fs.closeSync(logFd);
      } catch (closeErr) {
        /* 已关闭 */
      }
      finish({ ok: false, code: 'RENDER_SPAWN_FAILED' });
      return;
    }

    resources.child = child;

    // 子进程已继承句柄，父进程关闭写端，改用独立的只读句柄增量读取进度。
    try {
      fs.closeSync(progressFd);
    } catch (err) {
      /* 已关闭 */
    }
    try {
      fs.closeSync(logFd);
    } catch (err) {
      /* 已关闭 */
    }
    try {
      resources.progressFd = fs.openSync(resources.progressPath, 'r');
    } catch (err) {
      resources.progressFd = null;
    }

    lastActivityAt = Date.now();
    lastProgressLogAt = 0;

    child.once('error', () => {
      spawnFailed = true;
      finish({ ok: false, code: 'RENDER_SPAWN_FAILED' });
    });
    child.once('close', (code) => {
      exitCode = typeof code === 'number' ? code : null;
      handleClose();
    });

    resources.progressTimer = setInterval(() => pollProgress(false), PROGRESS_POLL_MS);
    resources.diskTimer = setInterval(checkDisk, RENDER.diskPollMs);
    safeLog(
      'info',
      'RENDER_BEGIN input=' + opts.inputPath +
      ' staging=' + opts.stagingPath +
      ' audioMode=' + audioMode +
      ' totalMs=' + totalMs
    );
  });
}

module.exports = { runRender };
