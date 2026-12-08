// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (c) 2026 ZCQ_12088016606

/*
 * FocusRig - 净室采集/运镜/出片引擎（对外门面与编排）
 * 仅依据 docs/净室重写/01-功能规格-冻结.md 实现（§3.4、§8.6、§9.1）。
 *
 * 本文件不包含任何运镜算法：采集、分析、相机、渲染、导出事务各自独立模块，
 * 这里只负责会话状态、任务去重、IPC 注册、关闭/退出结算与恢复调度。
 *
 * 许可：GPL-3.0-or-later（与项目整体协议一致）
 */

'use strict';

const fs = require('fs');
const path = require('path');

const { TRACE } = require('./config');
const { createCaptureController } = require('./capture');
const { readTrace, readTraceHeader } = require('./capture/trace-reader');
const { analyze } = require('./analysis');
const { compileCamera } = require('./camera');
const { runRender } = require('./render');
const {
  probeMedia,
  countVideoFrames,
  walkMp4Structure,
  decodeHead,
} = require('./render/probe');
const { runExport } = require('./export');
const { recoverOnLaunch, upsertPendingState } = require('./export/recovery');
const paths = require('./paths');

const PENDING_STATE = 'focus-rig-pending.json';
const STAGING_STATE = 'focus-rig-staging.json';

function keyOf(p) {
  try { return path.resolve(String(p)).toLowerCase(); } catch (e) { return String(p || '').toLowerCase(); }
}

// 无轨迹/无任务时的快速失败结果（导出层也会做同样判断，这里只是少走一轮 I/O）
function failEarly(code, error) {
  return { ok: false, code, error };
}

function safeJsonCount(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? Object.keys(data).length : 0;
  } catch (e) {
    return 0;
  }
}

/**
 * 创建 FocusRig 门面。
 * @param {object} deps
 * @param {string} deps.userDataDir    Electron userData 目录
 * @param {string} deps.ffmpegPath     ffmpeg 可执行文件路径
 * @param {function} deps.log          日志函数 (msg)=>void
 * @param {function} [deps.notify]     状态栏提示函数 (text)=>void
 * @param {function|string[]} [deps.searchDirs] 残留发现扫描目录（桌面/视频/下载）
 * @param {function} [deps.isRecordingBusy] 录制/封装是否正忙（续跑让路用）
 * @param {function} [deps.now]        时间源（测试注入）
 */
function createFocusRig(deps) {
  const env = deps || {};
  if (!env.userDataDir) throw new Error('focus-rig: userDataDir is required');
  if (!env.ffmpegPath) throw new Error('focus-rig: ffmpegPath is required');

  const log = typeof env.log === 'function' ? env.log : () => {};
  const notify = typeof env.notify === 'function' ? env.notify : () => {};
  const now = typeof env.now === 'function' ? env.now : () => Date.now();
  const userDataDir = env.userDataDir;
  const ffmpegPath = env.ffmpegPath;
  const searchDirs = () => {
    try {
      const dirs = typeof env.searchDirs === 'function' ? env.searchDirs() : env.searchDirs;
      return Array.isArray(dirs) ? dirs.filter(Boolean) : [];
    } catch (e) {
      return [];
    }
  };
  const isRecordingBusy = () => {
    try { return !!(typeof env.isRecordingBusy === 'function' && env.isRecordingBusy()); } catch (e) { return false; }
  };

  const capture = createCaptureController({ userDataDir, log });

  // 当前采集会话（同一时刻最多一个）
  let session = null;
  // 时钟锚点表：outputKey -> { tracePath, anchorUnixMs, allowZoomMarks }
  // 用于「录制结束先停采集、新录制又立刻开始」时，旧任务的导出仍能拿到自己的起点。
  const anchorPad = new Map();
  // 出片任务去重：videoPath(小写) -> Promise<result>
  const jobs = new Map();
  // 本次运行已成功出片的路径（关闭时不再重复导出）
  const exported = new Set();
  // 续跑重试定时器（只保留一个）
  let recoveryTimer = null;
  let recoveryRunning = false;

  function rememberAnchor(pos) {
    const key = keyOf(pos.outputPath);
    anchorPad.delete(key);
    anchorPad.set(key, pos);
    while (anchorPad.size > 8) anchorPad.delete(anchorPad.keys().next().value);
  }

  function readAnchor(outputPath) {
    return anchorPad.get(keyOf(outputPath)) || null;
  }

  function rememberExported(p) {
    exported.add(keyOf(p));
    while (exported.size > 16) exported.delete(exported.values().next().value);
  }

  function buildServices() {
    return {
      probeMedia,
      countVideoFrames,
      readTrace,
      analyzeTrace: analyze,
      compileCamera,
      runRender,
      walkMp4Structure,
      decodeHead,
    };
  }

  function buildEnv() {
    return {
      userDataDir,
      ffmpegPath,
      log,
      notify,
      now,
      searchDirs,
    };
  }

  // 统一出片入口：request 字段见规格 §8.1
  function executeExport(request) {
    const videoKey = keyOf(request.videoPath);
    const existing = jobs.get(videoKey);
    if (existing) {
      log(`RIG_JOB_JOIN video=${path.basename(String(request.videoPath || '-'))}`);
      return existing;
    }
    const ctx = {
      request,
      services: buildServices(),
      env: buildEnv(),
    };
    const job = Promise.resolve()
      .then(() => runExport(ctx))
      .then((result) => {
        if (result && result.ok) {
          rememberExported(request.videoPath);
          log(`RIG_JOB_OK video=${path.basename(String(request.videoPath || '-'))} out=${result.output || '-'} shots=${result.stats && result.stats.shots != null ? result.stats.shots : '-'}`);
        } else {
          log(`RIG_JOB_FAIL video=${path.basename(String(request.videoPath || '-'))} code=${(result && result.code) || '?'} err=${(result && result.error) || '-'}`);
        }
        return result;
      })
      .catch((e) => {
        log(`RIG_JOB_CRASH video=${path.basename(String(request.videoPath || '-'))} err=${e && e.message ? e.message : e}`);
        return failEarly('E_INTERNAL', `出片任务内部错误: ${e && e.message ? e.message : e}`);
      })
      .finally(() => {
        jobs.delete(videoKey);
      });
    jobs.set(videoKey, job);
    return job;
  }

  // ---------- IPC 对应方法 ----------

  async function beginCapture(payload) {
    const p = payload || {};
    const tracePath = p.tracePath ? path.resolve(String(p.tracePath)) : '';
    const outputPath = p.outputPath ? path.resolve(String(p.outputPath)) : '';
    if (!tracePath || !outputPath) {
      return { ok: false, code: 'E_BAD_REQUEST', error: '缺少轨迹路径或录制输出路径' };
    }
    try {
      await capture.stop();
      session = {
        captureId: null,
        tracePath,
        outputPath,
        outputKey: keyOf(outputPath),
        allowZoomMarks: p.allowZoomMarks !== false,
        anchorUnixMs: null,
        timelineShiftMs: null,
        intentCreatedAt: null,
      };
      const r = await capture.begin({ tracePath });
      if (!r || !r.ok) {
        session = null;
        const err = r && r.error;
        const code = (r && r.code) || (err && err.code) || 'E_CAPTURE_BEGIN';
        const message = typeof err === 'string'
          ? err
          : (err && err.message) ? err.message : '采集器启动失败';
        return { ok: false, code, error: message };
      }
      session.captureId = r.captureId;
      log(`RIG_SESSION_BEGIN trace=${path.basename(tracePath)} output=${path.basename(outputPath)} zoomMarks=${session.allowZoomMarks ? 1 : 0}`);
      return { ok: true, captureId: r.captureId };
    } catch (e) {
      session = null;
      log('RIG_SESSION_BEGIN_FAIL ' + (e && e.message ? e.message : e));
      return { ok: false, code: 'E_CAPTURE_BEGIN', error: '采集器启动失败: ' + (e && e.message ? e.message : e) };
    }
  }

  async function awaitCaptureReady() {
    if (!session) return { ready: false, waitedMs: 0, skipped: true };
    try {
      const r = await capture.awaitReady({ timeoutMs: TRACE.readyTimeoutMs });
      log(`RIG_SESSION_READY ready=${r.ready ? 1 : 0} waited=${r.waitedMs}ms`);
      return { ready: !!r.ready, waitedMs: r.waitedMs || 0 };
    } catch (e) {
      log('RIG_SESSION_READY_ERR ' + (e && e.message ? e.message : e));
      return { ready: false, waitedMs: 0 };
    }
  }

  // 录制一开始就把「光标出片任务」登记进既有续跑队列（守卫 6）：
  // 进程在任何时刻整体被杀，下次启动都能凭这条 pending 记录自动补出完整光标版。
  // 注意：这里只复用既有 upsertPendingState，不修改恢复/校验/抢救等任何防护实现。
  async function registerCaptureIntent() {
    if (!session) return;
    const finalTarget = paths.finalPath(session.outputPath);
    const stamp = new Date(now()).toISOString();
    const entry = {
      videoPath: session.outputPath,
      tracePath: session.tracePath,
      outputPath: finalTarget,
      encoderFps: null,
      allowZoomMarks: session.allowZoomMarks,
      timelineShiftMs: Number.isFinite(session.timelineShiftMs) ? session.timelineShiftMs : null,
      attempt: 0,
      updatedAt: stamp,
    };
    if (!session.intentCreatedAt) {
      session.intentCreatedAt = stamp;
      entry.createdAt = stamp;
    }
    try {
      await upsertPendingState(userDataDir, finalTarget, entry, log);
      log(`RIG_INTENT_CAPTURE ${path.basename(finalTarget)} shift=${entry.timelineShiftMs == null ? '-' : entry.timelineShiftMs}`);
    } catch (e) {
      log('RIG_INTENT_CAPTURE_FAILED ' + (e && e.message ? e.message : e));
    }
  }

  function computeAnchorShift(anchorUnixMs, tracePath) {
    try {
      const meta = readTraceHeader(tracePath);
      const origin = Number(meta && meta.originUnixMs);
      if (Number.isFinite(origin) && origin > 0) {
        const shift = Math.round(anchorUnixMs - origin);
        if (shift >= -2000 && shift <= 120000) return shift;
      }
    } catch (e) {
      log('RIG_ANCHOR_HEADER_ERR ' + (e && e.message ? e.message : e));
    }
    return null;
  }

  async function anchorClock(payload) {
    const p = payload || {};
    const outputPath = p.outputPath ? path.resolve(String(p.outputPath)) : '';
    const at = Number(p.anchorUnixMs);
    if (!outputPath) return { ok: false };
    const matchesSession = !!(session && keyOf(outputPath) === session.outputKey);
    if (!matchesSession) {
      log(`RIG_ANCHOR_IGNORED output=${path.basename(outputPath || '-')} hasSession=${session ? 1 : 0}`);
      return { ok: false };
    }
    if (Number.isFinite(at) && at > 0) {
      session.anchorUnixMs = Math.round(at);
      session.timelineShiftMs = computeAnchorShift(session.anchorUnixMs, session.tracePath);
      rememberAnchor({
        outputPath: session.outputPath,
        tracePath: session.tracePath,
        anchorUnixMs: session.anchorUnixMs,
        allowZoomMarks: session.allowZoomMarks,
      });
      log(`RIG_ANCHOR ${session.anchorUnixMs} shift=${session.timelineShiftMs == null ? '-' : session.timelineShiftMs}`);
      await registerCaptureIntent();
    }
    return { ok: true };
  }

  async function stopCapture() {
    try {
      const r = await capture.stop();
      return { ok: !!(r && r.ok) };
    } catch (e) {
      log('RIG_SESSION_STOP_ERR ' + (e && e.message ? e.message : e));
      return { ok: false };
    }
  }

  function resolveRenderRequest(payload) {
    const p = payload || {};
    const outputPath = p.outputPath ? path.resolve(String(p.outputPath)) : '';
    const usingSession = !!(session && outputPath && session.outputKey === keyOf(outputPath));
    const anchor = readAnchor(outputPath);
    const tracePath = p.tracePath
      ? path.resolve(String(p.tracePath))
      : (usingSession ? session.tracePath : (anchor ? anchor.tracePath : ''));
    const encoderFps = Number.isFinite(Number(p.encoderFps)) && Number(p.encoderFps) > 0
      ? Number(p.encoderFps)
      : null;
    return {
      outputPath,
      tracePath,
      encoderFps,
      allowZoomMarks: p.allowZoomMarks != null
        ? p.allowZoomMarks !== false
        : (usingSession ? session.allowZoomMarks : (anchor ? anchor.allowZoomMarks : true)),
      anchorUnixMs: usingSession ? session.anchorUnixMs : (anchor ? anchor.anchorUnixMs : null),
      timelineShiftMs: Number.isFinite(Number(p.timelineShiftMs)) ? Number(p.timelineShiftMs) : null,
      attempt: Number.isFinite(Number(p.attempt)) ? Number(p.attempt) : 0,
    };
  }

  function render(payload) {
    const r = resolveRenderRequest(payload);
    if (!r.outputPath) return Promise.resolve(failEarly('E_BAD_REQUEST', '缺少录制输出路径'));
    if (!r.tracePath) return Promise.resolve(failEarly('E_TRACE_MISSING', '未找到鼠标轨迹文件，无法生成光标追踪版'));
    if (!fs.existsSync(r.tracePath)) return Promise.resolve(failEarly('E_TRACE_MISSING', '未找到鼠标轨迹文件，无法生成光标追踪版'));
    return executeExport({
      videoPath: r.outputPath,
      tracePath: r.tracePath,
      encoderFps: r.encoderFps,
      allowZoomMarks: r.allowZoomMarks,
      attempt: r.attempt,
      anchorUnixMs: r.anchorUnixMs,
      timelineShiftMs: r.timelineShiftMs,
    });
  }

  // 关闭窗口：停采集 → 本次会话若还没出片则补一次导出 → 等所有任务结束
  async function finalizeOnClose() {
    try {
      await capture.stop();
    } catch (e) {
      log('RIG_CLOSE_STOP_ERR ' + (e && e.message ? e.message : e));
    }
    try {
      if (session && !exported.has(session.outputKey) && session.tracePath && fs.existsSync(session.tracePath)) {
        log(`RIG_CLOSE_EXPORT video=${path.basename(session.outputPath)}`);
        try { notify('正在生成光标追踪版，请稍候（完成前请不要再次关闭）…'); } catch (e) {}
        const closeResult = await executeExport({
          videoPath: session.outputPath,
          tracePath: session.tracePath,
          encoderFps: null,
          allowZoomMarks: session.allowZoomMarks,
          attempt: 0,
          anchorUnixMs: session.anchorUnixMs,
          timelineShiftMs: null,
        });
        if (!closeResult || !closeResult.ok) {
          try { notify('光标追踪版生成失败，已保留原始录像'); } catch (e) {}
        }
      }
    } catch (e) {
      log('RIG_CLOSE_EXPORT_ERR ' + (e && e.message ? e.message : e));
      try { notify('光标追踪版生成失败，已保留原始录像'); } catch (e2) {}
    }
    await settleAll();
  }

  function settleAll() {
    if (jobs.size === 0) return Promise.resolve();
    return Promise.allSettled([...jobs.values()]).then(() => undefined);
  }

  function scheduleRecoveryRetry(fn, delayMs) {
    if (recoveryTimer) return;
    const timer = setTimeout(() => {
      recoveryTimer = null;
      try { fn(); } catch (e) { log('RIG_RECOVERY_RETRY_ERR ' + (e && e.message ? e.message : e)); }
    }, Math.max(1000, Number(delayMs) || 60000));
    if (timer && typeof timer.unref === 'function') timer.unref();
    recoveryTimer = timer;
  }

  async function recover() {
    if (recoveryRunning) return { recovered: 0, intents: 0 };
    recoveryRunning = true;
    try {
      // 续跑开始前的 UI 提示由恢复例程按“第 N 次尝试”给出（见 resumePendingIntents），
      // 与旧版提示文案保持一致。
      const r = await recoverOnLaunch({
        env: buildEnv(),
        isRecordingBusy,
        scheduleRetry: scheduleRecoveryRetry,
        runExport: (intent) => {
          const req = {
            videoPath: path.resolve(String(intent.videoPath)),
            tracePath: path.resolve(String(intent.tracePath)),
            encoderFps: Number.isFinite(Number(intent.encoderFps)) ? Number(intent.encoderFps) : null,
            allowZoomMarks: intent.allowZoomMarks !== false,
            attempt: Number.isFinite(Number(intent.attempt)) ? Number(intent.attempt) : 0,
            anchorUnixMs: null,
            timelineShiftMs: Number.isFinite(Number(intent.timelineShiftMs)) ? Number(intent.timelineShiftMs) : null,
          };
          return executeExport(req);
        },
      });
      return r || { recovered: 0, intents: 0 };
    } catch (e) {
      log('RIG_RECOVERY_ERR ' + (e && e.message ? e.message : e));
      return { recovered: 0, intents: 0 };
    } finally {
      recoveryRunning = false;
    }
  }

  function hasActiveWork() {
    return jobs.size > 0;
  }

  function isCapturing() {
    try { return !!capture.isRunning(); } catch (e) { return false; }
  }

  function killCapture() {
    try { capture.kill(); } catch (e) {
      log('RIG_KILL_ERR ' + (e && e.message ? e.message : e));
    }
  }

  function pendingSummary() {
    return {
      intents: safeJsonCount(path.join(userDataDir, PENDING_STATE)),
      staging: safeJsonCount(path.join(userDataDir, STAGING_STATE)),
    };
  }

  function registerIpc(ipcMain) {
    if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('focus-rig: ipcMain.handle is required');
    ipcMain.handle('focus-rig:capture-begin', async (_event, payload) => beginCapture(payload));
    ipcMain.handle('focus-rig:capture-ready', async () => awaitCaptureReady());
    ipcMain.handle('focus-rig:clock-anchor', async (_event, payload) => anchorClock(payload));
    ipcMain.handle('focus-rig:capture-stop', async () => stopCapture());
    ipcMain.handle('focus-rig:render', async (_event, payload) => render(payload));
    log('RIG_IPC_READY');
  }

  return {
    registerIpc,
    beginCapture,
    awaitCaptureReady,
    anchorClock,
    stopCapture,
    render,
    finalizeOnClose,
    recoverOnLaunch: recover,
    hasActiveWork,
    isCapturing,
    settleAll,
    killCapture,
    pendingSummary,
  };
}

module.exports = { createFocusRig };
