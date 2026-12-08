// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (c) 2026 ZCQ_12088016606

/*
 * FocusRig - 净室实现
 * 仅依据 docs/净室重写/01-功能规格-冻结.md 实现（§3.6 命名/报告、§8 导出事务、
 * §11 错误码、§13.1 验收）。
 *
 * 编排顺序严格对应 §8.2：
 *   规范化路径 → 提前登记续跑 → 读轨迹 → 探测源 → 时间位移 → 分析 → 预检 →
 *   旧成品退让 → 时间基准与滤镜 → 登记并出片 → 失败抢救 / 校验 / 提交 / 换名 →
 *   追溯报告与指纹。
 *
 * 本入口永不抛异常：所有异常都收敛为 `{ok:false, code, error}`（§8.1）。
 *
 * 许可：GPL-3.0-or-later（与项目整体协议一致）
 */

'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const { RENDER, EXPORT, CAMERA } = require('../config');
const paths = require('../paths');
const transaction = require('./transaction');
const recovery = require('./recovery');

const ENGINE_ID = 'focus-rig/1';

const ERROR_TEXT = Object.freeze({
  E_VIDEO_MISSING: '源视频不存在，无法出片',
  E_TRACE_MISSING: '未找到光标轨迹文件，已跳过本次出片',
  E_TRACE_HEADER: '光标轨迹头格式非法，已跳过本次出片',
  E_TRACE_LEGACY: '检测到旧格式轨迹，已明确忽略',
  E_TRACE_UNUSABLE: '光标轨迹格式不可用（可能来自旧版本或已损坏），已跳过本次出片',
  E_TRACE_EMPTY: '光标轨迹中没有有效指针事件，已跳过本次出片',
  E_VIDEO_UNREADABLE: '源视频无法解析，无法确定出片时长',
  E_NO_SHOTS: '轨迹中没有可运镜的点击或停顿，无需出片',
  E_FFMPEG_MISSING: '未找到 ffmpeg，请补齐后重试（任务已保留，可自动续跑）',
  E_SOURCE_EMPTY: '源视频文件为 0 字节，已跳过出片',
  E_LOW_DISK: '磁盘剩余空间不足，出片已取消（任务已保留，可自动续跑）',
  E_RENDER_ABORTED: '出片被主动终止（磁盘空间不足或长时间无进度），已尽量抢救',
  E_RENDER_FAILED: 'ffmpeg 出片失败，原片已保留',
  E_RENDER_SPAWN_FAILED: '无法启动 ffmpeg 进程，原片已保留',
  E_VERIFY_FAILED: '成品校验未通过，已隔离取证，下次启动会自动重试',
  E_COMMIT_FAILED: '成品提交换名失败，原片已保留',
  E_PLAN_INVALID: '运镜计划未通过自检（内部错误）',
  E_INTERNAL: '出片内部错误，原片已保留',
});

/* §11：内容类错误删除 pending，用户可修复类保留。 */
const DELETE_PENDING_CODES = Object.freeze([
  'E_VIDEO_MISSING',
  'E_TRACE_MISSING',
  'E_TRACE_HEADER',
  'E_TRACE_LEGACY',
  'E_TRACE_UNUSABLE',
  'E_TRACE_EMPTY',
  'E_VIDEO_UNREADABLE',
  'E_NO_SHOTS',
  'E_SOURCE_EMPTY',
]);

const PROBE_MODULE = '../render/probe';
let probeModuleCache = null;
let probeModuleAttempted = false;

/** 懒加载 render/probe：并行实现期间该文件可能尚不存在，不在顶层 require。 */
function lazyProbeFunction(name) {
  if (!probeModuleAttempted) {
    probeModuleAttempted = true;
    try {
      // eslint-disable-next-line global-require
      probeModuleCache = require(PROBE_MODULE);
    } catch (error) {
      probeModuleCache = null;
    }
  }
  if (!probeModuleCache) return null;
  return typeof probeModuleCache[name] === 'function' ? probeModuleCache[name] : null;
}

/**
 * 解析 ctx.services：必需服务缺失返回 null 由调用方收敛为 E_INTERNAL；
 * `walkMp4Structure`/`decodeHead`（以及同模块的 probeMedia/countVideoFrames）允许懒加载。
 */
function resolveServices(services) {
  const provided = services && typeof services === 'object' ? services : {};
  const resolved = Object.assign({}, provided);
  const fallbacks = ['probeMedia', 'countVideoFrames', 'walkMp4Structure', 'decodeHead'];
  for (const name of fallbacks) {
    if (typeof resolved[name] !== 'function') {
      const lazy = lazyProbeFunction(name);
      if (lazy) resolved[name] = lazy;
    }
  }
  if (typeof resolved.sleep !== 'function') resolved.sleep = transaction.delay;
  return resolved;
}

const REQUIRED_SERVICES = ['walkMp4Structure', 'decodeHead', 'readTrace', 'analyzeTrace', 'compileCamera', 'runRender'];

function missingServices(services) {
  const missing = [];
  if (typeof services.probeMedia !== 'function') missing.push('probeMedia');
  if (typeof services.countVideoFrames !== 'function') missing.push('countVideoFrames');
  for (const name of REQUIRED_SERVICES) {
    if (typeof services[name] !== 'function') missing.push(name);
  }
  return missing;
}

function nowOf(env) {
  const source = env && env.now;
  try {
    const value = typeof source === 'function' ? source() : Date.now();
    return Number.isFinite(value) ? value : Date.now();
  } catch (error) {
    return Date.now();
  }
}

function isoOf(ms) {
  return new Date(ms).toISOString();
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function round2(value) {
  return Number(Number(value).toFixed(2));
}

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/** 剩余空间：优先 env.getFreeBytes（注入/测试用），否则 statfs。 */
async function readFreeBytes(env, dir) {
  try {
    if (typeof env.getFreeBytes === 'function') {
      const injected = Number(env.getFreeBytes(dir));
      if (Number.isFinite(injected) && injected >= 0) return injected;
    }
    if (typeof fsp.statfs === 'function') {
      const stats = await fsp.statfs(dir);
      const bytes = Number(stats.bavail) * Number(stats.bsize);
      return Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
    }
  } catch (error) {
    return null;
  }
  return null;
}

/** 清掉同主名历史 `_校验失败_` 隔离文件（保留 `_中断可播`，§8.2 第 13 步）。 */
async function cleanupVerifyFailFiles(dir, finalFilePath) {
  const productMain = paths.productMainName(finalFilePath);
  let names = null;
  try {
    names = await fsp.readdir(dir);
  } catch (error) {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    const info = paths.matchResidualProduct(name);
    if (!info || info.category !== 'verifyFail') continue;
    if (info.productMainName !== productMain) continue;
    // eslint-disable-next-line no-await-in-loop
    const result = await transaction.deleteFileSafe(path.join(dir, name));
    if (result.ok) removed += 1;
  }
  return removed;
}

/** 组装 `_中断可播` 抢救路径所需的成品最终路径。 */
function planSummaryOf(plan, shots) {
  const basis = plan && typeof plan.basis === 'string' ? plan.basis : 'none';
  return {
    basis,
    shots: shots.map((shot) => ({
      class: shot.class,
      anchorMs: shot.anchorMs,
      startMs: shot.startMs,
      endMs: shot.endMs,
    })),
  };
}

function buildReport(deps) {
  const {
    generatedAtMs,
    sourceProbe,
    videoPath,
    outputPath,
    totalMs,
    verify,
    shiftMs,
    cfrFps,
    measuredFps,
    headerFps,
    plan,
    shots,
    audioCodec,
    audioMode,
    guards,
  } = deps;

  return {
    engine: ENGINE_ID,
    generatedAt: isoOf(generatedAtMs),
    source: {
      path: videoPath,
      durationMs: Number(sourceProbe && sourceProbe.durationMs) || 0,
      width: Number(sourceProbe && sourceProbe.width) || 0,
      height: Number(sourceProbe && sourceProbe.height) || 0,
    },
    product: {
      path: outputPath,
      durationMs: Number(verify.productDurationMs) || totalMs,
    },
    timeline: {
      shiftMs,
      cfrFps,
      measuredFps: measuredFps > 0 ? round2(measuredFps) : 0,
      headerFps: Number(headerFps) || 0,
    },
    plan: {
      basis: plan && typeof plan.basis === 'string' ? plan.basis : 'none',
      shots: shots.map((shot) => ({
        class: shot.class,
        anchorMs: shot.anchorMs,
        startMs: shot.startMs,
        endMs: shot.endMs,
        aim: {
          x: Number(shot.aim && shot.aim.x),
          y: Number(shot.aim && shot.aim.y),
        },
        score: Number(shot.score),
      })),
    },
    audio: { codec: audioCodec, mode: audioMode },
    verify: {
      ok: Boolean(verify.ok),
      degraded: Boolean(verify.degraded),
      problems: Array.isArray(verify.problems) ? verify.problems : [],
      structure: verify.structure,
      headFrames: Number(verify.headFrames) || 0,
      bytes: Number(verify.bytes) || 0,
    },
    guards: {
      freeGB: Number(guards.freeGB) || 0,
      needGB: Number(guards.needGB) || 0,
      driftAllowMs: Number(guards.driftAllowMs) || 0,
      attempt: Number(guards.attempt) || 0,
    },
  };
}

/** 出片失败文案按 reason 细化（§8.4）。 */
function renderFailureText(code, renderResult) {
  const reason = renderResult && renderResult.reason;
  if (code === 'E_RENDER_ABORTED') {
    if (reason === 'disk') return '磁盘空间不足，出片已终止，已尽量抢救可播放片段';
    if (reason === 'stall') return '出片长时间无进度，已终止，已尽量抢救可播放片段';
  }
  return ERROR_TEXT[code] || ERROR_TEXT.E_INTERNAL;
}

async function runExportInner(ctx) {
  const env = (ctx && ctx.env) || {};
  const pathApi = (ctx && ctx.paths) || paths;
  const services = resolveServices(ctx && ctx.services);
  const userDataDir = typeof env.userDataDir === 'string' && env.userDataDir ? env.userDataDir : null;
  const request = (ctx && ctx.request) || {};
  const log = (level, message) => transaction.callLog(env, level, message);

  let pendingKey = null;

  const removePendingQuiet = async () => {
    if (!pendingKey || !userDataDir) return;
    try {
      await recovery.removePendingState(userDataDir, pendingKey, log);
    } catch (error) {
      log('warn', 'RIG_PENDING_REMOVE_FAILED ' + (error && error.message ? error.message : error));
    }
  };

  const failure = async (code, detail, errorText) => {
    if (DELETE_PENDING_CODES.indexOf(code) >= 0) await removePendingQuiet();
    const message = errorText || ERROR_TEXT[code] || ERROR_TEXT.E_INTERNAL;
    log('warn', 'RIG_EXPORT_FAIL ' + code + (detail ? ' ' + JSON.stringify(detail) : ''));
    transaction.callNotify(env, message);
    const result = { ok: false, code, error: message };
    if (detail !== undefined && detail !== null) result.detail = detail;
    return result;
  };

  const internalFailure = async (message) => failure('E_INTERNAL', message ? { message } : undefined);

  /* ---------------- 1) 规范化路径 ---------------- */
  const rawVideo = typeof request.videoPath === 'string' ? request.videoPath : '';
  if (!rawVideo) return failure('E_VIDEO_MISSING');

  const videoPath = path.resolve(rawVideo);
  const finalTarget = pathApi.finalPath(videoPath);
  pendingKey = finalTarget;

  const rawTrace = typeof request.tracePath === 'string' && request.tracePath ? request.tracePath : '';
  const traceCandidate = rawTrace ? path.resolve(rawTrace) : pathApi.tracePath(videoPath);

  const missing = missingServices(services);
  if (missing.length > 0) {
    return internalFailure('导出服务缺失：' + missing.join(','));
  }

  const videoStat = await transaction.statSafe(videoPath);
  if (!videoStat || !videoStat.isFile()) return failure('E_VIDEO_MISSING');

  const attempt = isFiniteNumber(request.attempt) && request.attempt > 0 ? Math.floor(request.attempt) : 0;
  const allowZoomMarks = request.allowZoomMarks === true;
  const requestedEncoderFps = isFiniteNumber(request.encoderFps) ? Number(request.encoderFps) : null;
  const requestedShift = isFiniteNumber(request.timelineShiftMs) ? Number(request.timelineShiftMs) : null;

  /* ---------------- 2) 提前登记续跑（任意时刻被强杀都能重建任务） ---------------- */
  const stampEarly = nowOf(env);
  const earlyEntry = {
    videoPath,
    tracePath: traceCandidate,
    outputPath: finalTarget,
    encoderFps: requestedEncoderFps,
    allowZoomMarks,
    attempt,
    createdAt: isoOf(stampEarly),
    updatedAt: isoOf(stampEarly),
  };
  // 录制开始时就登记过时间位移（守卫 6）时保留原值；这里不能用 null 覆盖，
  // 否则进程被杀后由续跑重建的任务会丢失时间对齐信息。
  if (requestedShift !== null) earlyEntry.timelineShiftMs = requestedShift;
  try {
    await recovery.upsertPendingState(userDataDir, finalTarget, earlyEntry, log);
    log('info', 'RIG_INTENT_EARLY ' + finalTarget);
  } catch (error) {
    log('warn', 'RIG_INTENT_EARLY_FAILED ' + (error && error.message ? error.message : error));
  }

  /* ---------------- 3) 读取轨迹 ---------------- */
  const traceStat = await transaction.statSafe(traceCandidate);
  if (!traceStat || !traceStat.isFile()) return failure('E_TRACE_MISSING');

  let trace = null;
  try {
    trace = await services.readTrace(traceCandidate);
  } catch (error) {
    const code = error && error.code;
    if (code === 'E_TRACE_LEGACY') {
      log('warn', 'RIG_TRACE_LEGACY_IGNORED 旧格式轨迹已忽略（不迁移、不解析）');
      return failure('E_TRACE_UNUSABLE');
    }
    if (code === 'E_TRACE_HEADER' || code === 'E_TRACE_UNUSABLE') {
      log('warn', 'RIG_TRACE_HEADER_INVALID');
      return failure('E_TRACE_UNUSABLE');
    }
    if (code === 'E_TRACE_MISSING' || code === 'ENOENT') return failure('E_TRACE_MISSING');
    return internalFailure('读取轨迹失败：' + (error && error.message ? error.message : String(error)));
  }

  const meta = (trace && trace.meta) || {};
  const events = trace && Array.isArray(trace.events) ? trace.events : [];
  const traceStats = (trace && trace.stats) || {};
  let pointerCount = isFiniteNumber(traceStats.pointer) ? traceStats.pointer : null;
  if (pointerCount === null) {
    pointerCount = events.filter((event) => event && event.kind === 'pointer').length;
  }
  if (!(pointerCount > 0)) return failure('E_TRACE_EMPTY');

  /* ---------------- 4) 探测源视频 ---------------- */
  let sourceProbe = null;
  try {
    sourceProbe = await services.probeMedia({
      ffmpegPath: env.ffmpegPath,
      filePath: videoPath,
      timeoutMs: RENDER.probeTimeoutMs,
    });
  } catch (error) {
    sourceProbe = null;
  }
  const probeDuration = Number(sourceProbe && sourceProbe.durationMs) || 0;
  const lastEventT = events.reduce((max, event) => {
    const value = Number(event && event.t);
    return Number.isFinite(value) && value > max ? value : max;
  }, 0);
  const totalMs = probeDuration > 0 ? probeDuration : lastEventT + 2000;
  if (!(totalMs > 0)) return failure('E_VIDEO_UNREADABLE');

  /* ---------------- 5) 时间位移 ---------------- */
  let shiftMs = 0;
  const originUnixMs = Number(meta.originUnixMs);
  if (requestedShift !== null) {
    shiftMs = Math.round(requestedShift);
  } else if (isFiniteNumber(request.anchorUnixMs) && Number.isFinite(originUnixMs) && originUnixMs > 0) {
    shiftMs = Math.round(Number(request.anchorUnixMs) - originUnixMs);
  }
  if (!(shiftMs >= -2000 && shiftMs <= 120000)) {
    log('warn', 'RIG_SHIFT_SUSPECT ' + shiftMs + ' -> 0');
    shiftMs = 0;
  }

  /* ---------------- 6) 分析 ---------------- */
  let plan = null;
  try {
    plan = await services.analyzeTrace({
      events,
      meta,
      durationMs: totalMs,
      timelineShiftMs: shiftMs,
      allowZoomMarks,
    });
  } catch (error) {
    if (error && error.code === 'E_PLAN_INVALID') return internalFailure('运镜计划未通过自检');
    return internalFailure('轨迹分析失败：' + (error && error.message ? error.message : String(error)));
  }
  const shots = plan && Array.isArray(plan.shots) ? plan.shots : [];
  if (shots.length === 0) return failure('E_NO_SHOTS');

  /* ---------------- 7) 预检（不满足则源片与旧成品一个字节都不动） ---------------- */
  const ffmpegPath = typeof env.ffmpegPath === 'string' ? env.ffmpegPath : '';
  if (!ffmpegPath || !(await transaction.exists(ffmpegPath))) return failure('E_FFMPEG_MISSING');

  const sourceStat = await transaction.statSafe(videoPath);
  if (!sourceStat) return failure('E_VIDEO_MISSING');
  if (!(sourceStat.size > 0)) return failure('E_SOURCE_EMPTY');
  const sourceSize = sourceStat.size;

  const neededBytes = Math.max(paths.GIB, sourceSize * EXPORT.estimateSpaceRatio) + RENDER.minFreeGB * paths.GIB;
  const freeBytes = await readFreeBytes(env, path.dirname(videoPath));
  const guards = {
    freeGB: freeBytes === null ? 0 : round2(freeBytes / paths.GIB),
    needGB: round2(neededBytes / paths.GIB),
    driftAllowMs: 0,
    attempt,
  };
  if (freeBytes !== null && freeBytes < neededBytes) {
    log('warn', 'RIG_LOW_DISK free=' + guards.freeGB + 'GB need=' + guards.needGB + 'GB');
    return failure('E_LOW_DISK');
  }

  /* ---------------- 8) 命名与旧成品退让 ---------------- */
  const stagingVideo = pathApi.stagingVideoPath(videoPath);

  const staleStaging = await transaction.statSafe(stagingVideo);
  if (staleStaging) {
    await transaction.deleteFileSafe(stagingVideo);
    log('info', 'RIG_STAGING_CLEAN ' + stagingVideo);
  }
  try {
    await recovery.unregisterStagingState(userDataDir, stagingVideo, log);
  } catch (error) {
    log('warn', 'RIG_STAGING_UNREGISTER_FAILED ' + (error && error.message ? error.message : error));
  }

  const existingFinal = await transaction.statSafe(finalTarget);
  if (existingFinal) {
    let oldDurationMs = 0;
    try {
      const oldProbe = await services.probeMedia({
        ffmpegPath,
        filePath: finalTarget,
        timeoutMs: RENDER.probeTimeoutMs,
      });
      oldDurationMs = Number(oldProbe && oldProbe.durationMs) || 0;
    } catch (error) {
      oldDurationMs = 0;
    }
    const retreatBase = nowOf(env);
    let retreatTarget = null;
    try {
      retreatTarget =
        oldDurationMs > 1000
          ? await transaction.uniquePath((index) => pathApi.oldProductPath(finalTarget, retreatBase + index), 500)
          : await transaction.uniquePath((index) => pathApi.badFileProductPath(finalTarget, retreatBase + index), 500);
    } catch (error) {
      return failure('E_COMMIT_FAILED', { stage: 'retreat', message: '旧成品改名失败' });
    }
    const retreated = await transaction.moveFile(finalTarget, retreatTarget);
    if (!retreated.ok) return failure('E_COMMIT_FAILED', { stage: 'retreat', message: '旧成品改名失败' });
    log('info', 'RIG_OLD_PRODUCT_RETREAT ' + retreatTarget + ' durationMs=' + oldDurationMs);
  }

  /* ---------------- 9) 时间基准与滤镜 ---------------- */
  let frameCount = 0;
  try {
    frameCount = Number(
      await services.countVideoFrames({ ffmpegPath, filePath: videoPath, sizeBytes: sourceSize })
    );
    if (!Number.isFinite(frameCount)) frameCount = 0;
  } catch (error) {
    frameCount = 0;
  }
  const measuredFps = frameCount > 0 && probeDuration > 0 ? frameCount / (probeDuration / 1000) : 0;
  const headerFps = Number(sourceProbe && sourceProbe.headerFps) || 0;
  const realFps = measuredFps > 0 ? measuredFps : headerFps > 0 ? headerFps : requestedEncoderFps > 0 ? requestedEncoderFps : 60;
  const cfrFps = clamp(Math.ceil(realFps - CAMERA.cfrSlack), CAMERA.minFps, CAMERA.maxFps);
  const driftAllowMs =
    EXPORT.driftBaseMs +
    Math.min(
      Math.round(totalMs * EXPORT.driftCapRatio),
      Math.round(totalMs * Math.max(0, 1 - measuredFps / cfrFps))
    );
  guards.driftAllowMs = driftAllowMs;

  const audioCodec = String((sourceProbe && sourceProbe.audioCodec) || '').toLowerCase();
  let audioMode = 'none';
  if (audioCodec) {
    audioMode = RENDER.audio.copyCodecs.indexOf(audioCodec) >= 0 ? 'copy' : 'transcode';
  }

  const sourceWidth = Number(sourceProbe && sourceProbe.width) || 0;
  const sourceHeight = Number(sourceProbe && sourceProbe.height) || 0;

  let compiled = null;
  try {
    compiled = await services.compileCamera({ plan, fps: cfrFps, width: sourceWidth, height: sourceHeight });
  } catch (error) {
    return internalFailure('相机滤镜编译失败：' + (error && error.message ? error.message : String(error)));
  }
  const filter = compiled && typeof compiled.filter === 'string' ? compiled.filter : '';
  if (!filter) return internalFailure('相机滤镜为空');

  /* ---------------- 10) 登记并出片 ---------------- */
  const stampRender = nowOf(env);
  const fullEntry = {
    videoPath,
    tracePath: traceCandidate,
    outputPath: finalTarget,
    encoderFps: requestedEncoderFps !== null ? requestedEncoderFps : cfrFps,
    allowZoomMarks,
    timelineShiftMs: shiftMs,
    attempt,
    totalMs,
    createdAt: earlyEntry.createdAt,
    updatedAt: isoOf(stampRender),
  };
  try {
    await recovery.upsertPendingState(userDataDir, finalTarget, fullEntry, log);
    await recovery.registerStagingState(
      userDataDir,
      stagingVideo,
      { outputPath: finalTarget, videoPath, createdAt: isoOf(stampRender) },
      log
    );
  } catch (error) {
    log('warn', 'RIG_STATE_REGISTER_FAILED ' + (error && error.message ? error.message : error));
  }

  log(
    'info',
    'RIG_RENDER_BEGIN ' +
      JSON.stringify({ shots: shots.length, totalMs, cfrFps, audioMode, filterLength: filter.length })
  );

  const renderStartMs = nowOf(env);
  let renderResult = null;
  try {
    renderResult = await services.runRender({
      ffmpegPath,
      inputPath: videoPath,
      stagingPath: stagingVideo,
      filter,
      audioMode,
      totalMs,
      userDataDir,
      log: (level, message) => log(level, message),
      progressEveryMs: RENDER.progressEveryMs,
    });
  } catch (error) {
    renderResult = {
      ok: false,
      code: 'RENDER_FAILED',
      error,
      stderrTail: error && error.message ? String(error.message).slice(-400) : '',
    };
  }

  /* ---------------- 11) 出片失败：抢救并保留 pending ---------------- */
  if (!renderResult || renderResult.ok !== true) {
    const rawCode = renderResult && renderResult.code;
    const codeMap = {
      RENDER_ABORTED: 'E_RENDER_ABORTED',
      RENDER_FAILED: 'E_RENDER_FAILED',
      RENDER_SPAWN_FAILED: 'E_RENDER_SPAWN_FAILED',
    };
    const code = codeMap[rawCode] || 'E_RENDER_FAILED';
    log(
      'warn',
      'RIG_RENDER_FAILED ' +
        code +
        ' reason=' +
        String((renderResult && renderResult.reason) || '') +
        ' exit=' +
        String((renderResult && renderResult.exitCode) || '')
    );

    let salvage = { salvaged: false, reason: 'probe' };
    try {
      salvage = await transaction.salvageStaging({
        stagingPath: stagingVideo,
        finalFilePath: finalTarget,
        ffmpegPath,
        probeMedia: services.probeMedia,
        log: (level, message) => log(level, message),
      });
    } catch (error) {
      log('warn', 'RIG_SALVAGE_FAILED ' + (error && error.message ? error.message : error));
    }
    try {
      await recovery.unregisterStagingState(userDataDir, stagingVideo, log);
    } catch (error) {
      /* 登记清理失败不影响结果 */
    }

    const detail = {
      salvaged: Boolean(salvage.salvaged),
      salvagePath: salvage.path || null,
      reason: (renderResult && renderResult.reason) || null,
    };
    return failure(code, detail, renderFailureText(code, renderResult));
  }

  /* ---------------- 12) 校验 staging ---------------- */
  let verify = null;
  try {
    verify = await transaction.verifyStaging({
      stagingPath: stagingVideo,
      source: {
        durationMs: probeDuration,
        width: sourceWidth,
        height: sourceHeight,
        audioCodec,
      },
      driftAllowMs,
      ffmpegPath,
      probeMedia: services.probeMedia,
      walkMp4Structure: services.walkMp4Structure,
      decodeHead: services.decodeHead,
      log: (level, message) => log(level, message),
      sleep: services.sleep,
    });
  } catch (error) {
    return internalFailure('校验 staging 失败：' + (error && error.message ? error.message : String(error)));
  }

  if (!verify.ok) {
    let isolated = { ok: false, path: null };
    try {
      isolated = await transaction.isolateStaging({
        stagingPath: stagingVideo,
        finalFilePath: finalTarget,
        nowMs: nowOf(env),
      });
    } catch (error) {
      log('warn', 'RIG_VERIFY_ISOLATE_FAILED ' + (error && error.message ? error.message : error));
    }
    try {
      await recovery.unregisterStagingState(userDataDir, stagingVideo, log);
    } catch (error) {
      /* 忽略 */
    }
    log('warn', 'RIG_VERIFY_FAILED ' + JSON.stringify(verify.problems));
    transaction.callNotify(env, ERROR_TEXT.E_VERIFY_FAILED);
    return {
      ok: false,
      code: 'E_VERIFY_FAILED',
      error: ERROR_TEXT.E_VERIFY_FAILED,
      detail: { problems: verify.problems, isolated: isolated.path || null },
    };
  }

  /* ---------------- 13) 提交 ---------------- */
  const committed = await transaction.commitStaging({ stagingPath: stagingVideo, finalFilePath: finalTarget });
  if (!committed.ok) {
    log('warn', 'RIG_COMMIT_FAILED stage=commit');
    transaction.callNotify(env, ERROR_TEXT.E_COMMIT_FAILED);
    return {
      ok: false,
      code: 'E_COMMIT_FAILED',
      error: ERROR_TEXT.E_COMMIT_FAILED,
      detail: { stage: 'commit', method: committed.method || 'none' },
    };
  }

  try {
    await recovery.unregisterStagingState(userDataDir, stagingVideo, log);
    await recovery.removePendingState(userDataDir, finalTarget, log);
  } catch (error) {
    log('warn', 'RIG_COMMIT_STATE_CLEAN_FAILED ' + (error && error.message ? error.message : error));
  }
  await cleanupVerifyFailFiles(path.dirname(videoPath), finalTarget);
  log('info', 'RIG_COMMIT_OK ' + finalTarget);

  /* ---------------- 14) 原片换名（仅非 WebM 源） ---------------- */
  let outputPath = finalTarget;
  let originalPath = videoPath;
  const isWebm = pathApi.normalizedSourceExt(videoPath) === '.webm';
  if (!isWebm) {
    const backupBase = nowOf(env);
    let backupTarget = null;
    try {
      backupTarget = await transaction.uniquePath(
        (index) => (index === 0 ? pathApi.backupPath(videoPath) : pathApi.backupAltPath(videoPath, backupBase + index - 1)),
        500
      );
    } catch (error) {
      return failure('E_COMMIT_FAILED', { stage: 'backup-name', message: '备份文件名不可用' });
    }

    try {
      await recovery.writeSwapState(
        userDataDir,
        {
          videoPath,
          backupPath: backupTarget,
          zoomedPath: finalTarget,
          startedAt: isoOf(nowOf(env)),
        }
      );
    } catch (error) {
      log('warn', 'RIG_SWAPLOG_WRITE_FAILED ' + (error && error.message ? error.message : error));
    }

    const swapped = await transaction.swapSource({
      videoPath,
      backupPath: backupTarget,
      finalFilePath: finalTarget,
    });
    if (!swapped.ok) {
      try {
        await recovery.clearSwapState(userDataDir);
      } catch (error) {
        /* 忽略 */
      }
      /* §11 要求 E_COMMIT_FAILED 保留 pending：提交阶段已清，这里恢复登记供下次续跑 */
      try {
        await recovery.upsertPendingState(
          userDataDir,
          finalTarget,
          Object.assign({}, fullEntry, { updatedAt: isoOf(nowOf(env)) }),
          log
        );
      } catch (error) {
        /* 忽略 */
      }
      log('warn', 'RIG_SWAP_FAILED stage=' + swapped.stage + ' rollback=' + String(swapped.rollback));
      transaction.callNotify(env, ERROR_TEXT.E_COMMIT_FAILED);
      return {
        ok: false,
        code: 'E_COMMIT_FAILED',
        error: ERROR_TEXT.E_COMMIT_FAILED,
        detail: { stage: swapped.stage, rollback: Boolean(swapped.rollback) },
      };
    }

    outputPath = videoPath;
    originalPath = backupTarget;
    try {
      await recovery.clearSwapState(userDataDir);
    } catch (error) {
      /* 忽略 */
    }
    log('info', 'RIG_SWAP_OK video=' + videoPath + ' backup=' + backupTarget);
  } else {
    log('info', 'RIG_SWAP_SKIPPED webm-source output=' + finalTarget);
  }

  /* ---------------- 15) 追溯报告与指纹（均以最终对外输出文件为基准） ---------------- */
  const reportTarget = pathApi.reportPath(outputPath);
  const report = buildReport({
    generatedAtMs: nowOf(env),
    sourceProbe,
    videoPath,
    outputPath,
    totalMs,
    verify,
    shiftMs,
    cfrFps,
    measuredFps,
    headerFps,
    plan,
    shots,
    audioCodec,
    audioMode,
    guards,
  });
  try {
    await transaction.writeReport(reportTarget, report);
    log('info', 'RIG_REPORT_OK ' + reportTarget);
  } catch (error) {
    log('warn', 'RIG_REPORT_FAILED ' + (error && error.message ? error.message : error));
  }

  /* 指纹异步写，不阻塞返回（§8.2 第 15 步） */
  Promise.resolve()
    .then(() => transaction.writeSha256(outputPath))
    .then((sha) => {
      if (sha && sha.ok) log('info', 'RIG_SHA256_OK ' + sha.path);
      else log('warn', 'RIG_SHA256_FAILED ' + (sha && sha.error && sha.error.message ? sha.error.message : ''));
      return sha;
    })
    .catch((error) => {
      log('warn', 'RIG_SHA256_FAILED ' + (error && error.message ? error.message : error));
      return null;
    });

  /* ---------------- 16) 成功结果 ---------------- */
  const renderMs = Math.max(0, nowOf(env) - renderStartMs);
  const result = {
    ok: true,
    output: outputPath,
    original: originalPath,
    planSummary: planSummaryOf(plan, shots),
    stats: {
      shots: shots.length,
      renderMs,
      measuredFps,
      cfrFps,
      shiftMs,
    },
  };
  log(
    'info',
    'RIG_EXPORT_OK ' +
      JSON.stringify({ output: outputPath, original: originalPath, shots: shots.length, renderMs })
  );
  transaction.callNotify(env, '光标追踪版已生成');
  return result;
}

/**
 * 出片入口（§8.1/§8.2）。永不抛异常。
 * ctx = {
 *   request:{videoPath,tracePath,encoderFps,allowZoomMarks,attempt,anchorUnixMs,timelineShiftMs},
 *   services:{probeMedia,countVideoFrames,readTrace,analyzeTrace,compileCamera,runRender,
 *             walkMp4Structure?,decodeHead?,sleep?,getFreeBytes?},
 *   env:{ffmpegPath,userDataDir,log,notify,now,searchDirs,getFreeBytes?},
 *   paths?  // 可注入，缺省用本模块的 ../paths
 * }
 */
async function runExport(ctx) {
  try {
    return await runExportInner(ctx || {});
  } catch (error) {
    const env = (ctx && ctx.env) || {};
    transaction.callLog(env, 'error', 'RIG_EXPORT_THROW ' + (error && error.stack ? error.stack : String(error)));
    transaction.callNotify(env, ERROR_TEXT.E_INTERNAL);
    return {
      ok: false,
      code: 'E_INTERNAL',
      error: ERROR_TEXT.E_INTERNAL,
      detail: { message: error && error.message ? error.message : String(error) },
    };
  }
}

module.exports = {
  runExport,
  ENGINE_ID,
  ERROR_TEXT,
};
