// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (c) 2026 ZCQ_12088016606

/*
 * FocusRig - 净室实现：媒体探测 / 帧数测量 / MP4 结构走查 / 头部解码
 * 依据：docs/净室重写/01-功能规格-冻结.md §7.1 / §7.2 / §7.4（冻结 v1.0）
 * 仅依据冻结规格与通用编程知识独立实现，未阅读任何旧实现。
 * 许可：GPL-3.0-or-later（与项目整体协议一致）
 *
 * 实现说明：所有 ffmpeg 子进程把 stdout/stderr 重定向到系统临时文件再读取，
 * 不使用管道。这样没有管道缓冲区死锁风险，能拿到完整 stderr，也不受 Windows
 * 控制台编码影响；探测/测量/解码辅助都不得向调用方抛异常（规格 §7.1/§7.2/§7.4）。
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const { RENDER } = require('../config');

const EMPTY_MEDIA = Object.freeze({
  durationMs: 0,
  width: 0,
  height: 0,
  headerFps: 0,
  audioCodec: '',
});

const BYTES_PER_GB = 1024 * 1024 * 1024;
const MAX_BOXES = 200000;
const READ_CHUNK_BYTES = 256 * 1024;

let tempSeq = 0;

function nextTempPath(suffix) {
  tempSeq += 1;
  const name =
    'focus-rig-' + process.pid + '-' + Date.now().toString(36) + '-' + tempSeq + suffix;
  return path.join(os.tmpdir(), name);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/* ---------- 临时捕获文件 ---------- */

function createCapture() {
  try {
    const outPath = nextTempPath('.out');
    const errPath = nextTempPath('.err');
    const outFd = fs.openSync(outPath, 'w');
    const errFd = fs.openSync(errPath, 'w');
    return { outPath, errPath, outFd, errFd };
  } catch (err) {
    return null;
  }
}

function closeCaptureFds(capture) {
  for (const fd of [capture.outFd, capture.errFd]) {
    try {
      fs.closeSync(fd);
    } catch (err) {
      /* 已关闭或未打开 */
    }
  }
}

function discardCapture(capture) {
  for (const filePath of [capture.outPath, capture.errPath]) {
    try {
      fs.unlinkSync(filePath);
    } catch (err) {
      /* 清理失败不影响结果 */
    }
  }
}

function readFileText(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    return '';
  }
}

/* ---------- 同步执行（probeMedia 使用，规格 §7.1） ---------- */

function runSyncCaptured(ffmpegPath, args, timeoutMs) {
  const capture = createCapture();
  if (capture === null) return { failed: true, stdout: '', stderr: '' };
  let failed = false;
  try {
    const result = spawnSync(ffmpegPath, args, {
      stdio: ['ignore', capture.outFd, capture.errFd],
      windowsHide: true,
      timeout: timeoutMs,
    });
    failed = Boolean(result.error) || typeof result.status !== 'number';
  } catch (err) {
    failed = true;
  } finally {
    closeCaptureFds(capture);
  }
  const stdout = readFileText(capture.outPath);
  const stderr = readFileText(capture.errPath);
  discardCapture(capture);
  return { failed, stdout, stderr };
}

/* ---------- 异步执行 ---------- */

/*
 * 异步运行 ffmpeg，stdout/stderr 落到临时文件。
 * 返回 {status, timedOut, spawnError, stdoutPath, stderrPath, cleanup}；
 * 调用方负责在读完文件后调用 cleanup() 清理临时文件。
 */
function spawnCaptured(ffmpegPath, args, timeoutMs) {
  return new Promise((resolve) => {
    const capture = createCapture();
    if (capture === null) {
      resolve({
        status: null,
        timedOut: false,
        spawnError: true,
        stdoutPath: null,
        stderrPath: null,
        cleanup: () => {},
      });
      return;
    }
    let settled = false;
    let timedOut = false;
    let spawnError = false;
    let exitCode = null;
    let timer = null;
    let forceTimer = null;

    const cleanup = () => {
      discardCapture(capture);
    };

    const finalize = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (forceTimer !== null) clearTimeout(forceTimer);
      closeCaptureFds(capture);
      resolve({
        status: exitCode,
        timedOut,
        spawnError,
        stdoutPath: capture.outPath,
        stderrPath: capture.errPath,
        cleanup,
      });
    };

    let child;
    try {
      child = spawn(ffmpegPath, args, {
        stdio: ['ignore', capture.outFd, capture.errFd],
        windowsHide: true,
      });
    } catch (err) {
      spawnError = true;
      closeCaptureFds(capture);
      settled = true;
      resolve({
        status: null,
        timedOut: false,
        spawnError,
        stdoutPath: capture.outPath,
        stderrPath: capture.errPath,
        cleanup,
      });
      return;
    }

    child.once('error', () => {
      spawnError = true;
      finalize();
    });
    child.once('close', (code) => {
      exitCode = typeof code === 'number' ? code : null;
      finalize();
    });

    if (isFiniteNumber(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGKILL');
        } catch (err) {
          /* 进程可能已退出 */
        }
        forceTimer = setTimeout(finalize, 5000);
        if (typeof forceTimer.unref === 'function') forceTimer.unref();
      }, timeoutMs);
    }
  });
}

/* ---------- 媒体信息解析（规格 §7.1） ---------- */

function parseMediaText(text) {
  const media = {
    durationMs: 0,
    width: 0,
    height: 0,
    headerFps: 0,
    audioCodec: '',
  };
  if (typeof text !== 'string' || text.length === 0) return media;

  const durationMatch = text.match(/Duration:\s*(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)/);
  if (durationMatch) {
    const hours = Number(durationMatch[1]);
    const minutes = Number(durationMatch[2]);
    const seconds = Number(durationMatch[3]);
    if (isFiniteNumber(hours) && isFiniteNumber(minutes) && isFiniteNumber(seconds)) {
      media.durationMs = Math.round((hours * 3600 + minutes * 60 + seconds) * 1000);
    }
  }

  const lines = text.split(/\r?\n/);
  let videoLine = '';
  let audioLine = '';
  for (const line of lines) {
    if (videoLine === '' && line.indexOf('Video:') !== -1) videoLine = line;
    if (audioLine === '' && line.indexOf('Audio:') !== -1) audioLine = line;
    if (videoLine !== '' && audioLine !== '') break;
  }

  if (videoLine !== '') {
    const sizeMatch = videoLine.match(/(\d{2,5})x(\d{2,5})/);
    if (sizeMatch) {
      const width = Number(sizeMatch[1]);
      const height = Number(sizeMatch[2]);
      if (isFiniteNumber(width) && isFiniteNumber(height)) {
        media.width = width;
        media.height = height;
      }
    }
    const fpsMatch = videoLine.match(/([0-9]+(?:\.[0-9]+)?)\s*(k?)\s*fps/);
    if (fpsMatch) {
      const value = Number(fpsMatch[1]);
      if (isFiniteNumber(value)) media.headerFps = fpsMatch[2] === 'k' ? value * 1000 : value;
    }
  }

  if (audioLine !== '') {
    const codecMatch = audioLine.match(/Audio:\s*([A-Za-z0-9_]+)/);
    if (codecMatch) media.audioCodec = codecMatch[1];
  }

  return media;
}

/*
 * 探测媒体信息（规格 §7.1）：`ffmpeg -hide_banner -i <file>` 解析 stderr。
 * 失败/超时返回全 0 结构，不抛异常。
 */
function probeMedia(options) {
  const opts = options !== null && typeof options === 'object' ? options : {};
  try {
    if (typeof opts.ffmpegPath !== 'string' || opts.ffmpegPath === '') return { ...EMPTY_MEDIA };
    if (typeof opts.filePath !== 'string' || opts.filePath === '') return { ...EMPTY_MEDIA };
    const timeoutMs = isFiniteNumber(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : RENDER.probeTimeoutMs;
    const run = runSyncCaptured(
      opts.ffmpegPath,
      ['-hide_banner', '-i', opts.filePath],
      timeoutMs
    );
    if (run.failed) return { ...EMPTY_MEDIA };
    return parseMediaText(run.stderr);
  } catch (err) {
    return { ...EMPTY_MEDIA };
  }
}

/* ---------- 帧数测量（规格 §7.2） ---------- */

/* 流式统计 framecrc 输出中的非 '#' 行数；只占用固定大小缓冲区。 */
function countNonCommentLines(filePath) {
  return new Promise((resolve) => {
    let handle = null;
    try {
      handle = fs.openSync(filePath, 'r');
      const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
      let count = 0;
      let inLine = false;
      let lineStartsWithHash = false;
      for (;;) {
        const bytesRead = fs.readSync(handle, buffer, 0, buffer.length, null);
        if (bytesRead <= 0) break;
        for (let i = 0; i < bytesRead; i += 1) {
          const byte = buffer[i];
          if (!inLine) {
            if (byte === 0x0a) continue;
            inLine = true;
            lineStartsWithHash = byte === 0x23; // '#'
          } else if (byte === 0x0a) {
            if (!lineStartsWithHash) count += 1;
            inLine = false;
            lineStartsWithHash = false;
          }
        }
      }
      if (inLine && !lineStartsWithHash) count += 1;
      resolve(count);
    } catch (err) {
      resolve(0);
    } finally {
      if (handle !== null) {
        try {
          fs.closeSync(handle);
        } catch (err) {
          /* 已关闭 */
        }
      }
    }
  });
}

/*
 * 帧数测量（规格 §7.2）：`-f framecrc -` 的输出写到临时文件后流式按行计数，
 * 超时预算 max(60000, 30000 + sizeGB*30000) 毫秒；超时或错误返回 0。
 */
function countVideoFrames(options) {
  const opts = options !== null && typeof options === 'object' ? options : {};
  try {
    if (typeof opts.ffmpegPath !== 'string' || opts.ffmpegPath === '') return Promise.resolve(0);
    if (typeof opts.filePath !== 'string' || opts.filePath === '') return Promise.resolve(0);
  } catch (err) {
    return Promise.resolve(0);
  }
  const sizeBytes = isFiniteNumber(opts.sizeBytes) && opts.sizeBytes > 0 ? opts.sizeBytes : 0;
  const sizeGB = sizeBytes / BYTES_PER_GB;
  const timeoutMs = Math.max(60000, Math.round(30000 + sizeGB * 30000));
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    opts.filePath,
    '-map',
    '0:v:0',
    '-c',
    'copy',
    '-f',
    'framecrc',
    '-',
  ];
  return spawnCaptured(opts.ffmpegPath, args, timeoutMs).then(async (run) => {
    try {
      if (run.spawnError || run.timedOut) return 0;
      if (typeof run.status !== 'number' || run.status !== 0) return 0;
      if (run.stdoutPath === null) return 0;
      return await countNonCommentLines(run.stdoutPath);
    } catch (err) {
      return 0;
    } finally {
      run.cleanup();
    }
  });
}

/* ---------- MP4 结构走查（规格 §7.4） ---------- */

/*
 * 顺序读取顶层 box 头，要求恰好走到 EOF 且 box 数 ≥ 3；
 * 分片 MP4 中途被杀会留下不完整尾 box，此时判定失败。
 */
async function walkMp4Structure(filePath) {
  const boxes = [];
  let handle = null;
  try {
    if (typeof filePath !== 'string' || filePath === '') {
      return { ok: false, reason: 'missing-path', boxes };
    }
    const stat = await fs.promises.stat(filePath);
    const fileSize = stat.size;
    if (!(fileSize > 0)) return { ok: false, reason: 'empty', boxes };

    handle = await fs.promises.open(filePath, 'r');
    const header = Buffer.allocUnsafe(16);
    let offset = 0;
    while (offset < fileSize) {
      const remaining = fileSize - offset;
      if (remaining < 8) return { ok: false, reason: 'truncated-tail', boxes };
      const readBytes = Math.min(16, remaining);
      const result = await handle.read(header, 0, readBytes, offset);
      if (result.bytesRead < 8) return { ok: false, reason: 'truncated-tail', boxes };
      const sizeField = header.readUInt32BE(0);
      const type = header.toString('latin1', 4, 8);
      let boxSize = sizeField;
      let headerLength = 8;
      if (sizeField === 1) {
        if (remaining < 16) return { ok: false, reason: 'truncated-tail', boxes };
        const large = header.readBigUInt64BE(8);
        if (large > BigInt(Number.MAX_SAFE_INTEGER)) {
          return { ok: false, reason: 'oversized-box', boxes };
        }
        boxSize = Number(large);
        headerLength = 16;
      } else if (sizeField === 0) {
        // size 0 表示 box 一直延伸到文件末尾（常见于最后一个 mdat）。
        boxSize = remaining;
      }
      if (!(boxSize >= headerLength)) return { ok: false, reason: 'bad-box-size', boxes };
      if (boxSize > remaining) return { ok: false, reason: 'truncated-box', boxes };
      boxes.push({ type, offset, size: boxSize });
      if (boxes.length > MAX_BOXES) return { ok: false, reason: 'too-many-boxes', boxes };
      offset += boxSize;
    }
    if (offset !== fileSize) return { ok: false, reason: 'trailing-bytes', boxes };
    if (boxes.length < 3) return { ok: false, reason: 'too-few-boxes', boxes };
    return { ok: true, reason: '', boxes };
  } catch (err) {
    return { ok: false, reason: 'io-error', boxes };
  } finally {
    if (handle !== null) {
      try {
        await handle.close();
      } catch (err) {
        /* 已关闭 */
      }
    }
  }
}

/* ---------- 头部解码（规格 §7.4） ---------- */

function lastFrameCount(text) {
  if (typeof text !== 'string') return 0;
  let frames = 0;
  let index = 0;
  for (;;) {
    const at = text.indexOf('frame=', index);
    if (at === -1) break;
    index = at + 6;
    let cursor = index;
    while (cursor < text.length && text.charCodeAt(cursor) === 32) cursor += 1;
    let digits = '';
    while (cursor < text.length) {
      const code = text.charCodeAt(cursor);
      if (code < 48 || code > 57) break;
      digits += text[cursor];
      cursor += 1;
    }
    if (digits !== '') frames = Number(digits);
  }
  return frames;
}

/*
 * 头部解码：`-t <seconds> -i file -map 0:v:0 -f null -`；
 * 要求退出码 0 且 stderr 出现 frame= N 且 N>0。不抛异常。
 */
async function decodeHead(options) {
  const opts = options !== null && typeof options === 'object' ? options : {};
  try {
    if (typeof opts.ffmpegPath !== 'string' || opts.ffmpegPath === '') {
      return { ok: false, frames: 0 };
    }
    if (typeof opts.filePath !== 'string' || opts.filePath === '') {
      return { ok: false, frames: 0 };
    }
    let seconds = RENDER.headDecodeSeconds;
    if (isFiniteNumber(opts.seconds) && opts.seconds > 0) seconds = opts.seconds;
    const args = [
      '-hide_banner',
      '-t',
      String(seconds),
      '-i',
      opts.filePath,
      '-map',
      '0:v:0',
      '-f',
      'null',
      '-',
    ];
    const timeoutMs = Math.max(RENDER.probeTimeoutMs, Math.round(seconds * 1000) + 15000);
    const run = await spawnCaptured(opts.ffmpegPath, args, timeoutMs);
    try {
      if (run.spawnError || run.timedOut) return { ok: false, frames: 0 };
      if (typeof run.status !== 'number' || run.status !== 0) return { ok: false, frames: 0 };
      const frames = lastFrameCount(readFileText(run.stderrPath));
      return { ok: frames > 0, frames };
    } finally {
      run.cleanup();
    }
  } catch (err) {
    return { ok: false, frames: 0 };
  }
}

module.exports = {
  probeMedia,
  countVideoFrames,
  walkMp4Structure,
  decodeHead,
};
