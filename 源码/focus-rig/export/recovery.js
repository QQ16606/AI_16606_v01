// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (c) 2026 ZCQ_12088016606

/*
 * FocusRig - 净室实现
 * 仅依据 docs/净室重写/01-功能规格-冻结.md 实现（§3.5 状态文件、§8.6 恢复流程）。
 *
 * 本文件承担两件事：
 *   1. userData 下三类状态文件（pending / staging / swap）的集中读写，事务编排复用；
 *   2. `recoverOnLaunch(ctx)`：换名日志回放 → staging 登记清理 → 续跑队列 → 残留发现。
 *
 * 恢复流程必须幂等；任何异常只记录日志，不得让应用启动失败（§8.6 末段）。
 *
 * 许可：GPL-3.0-or-later（与项目整体协议一致）
 */

'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const { TRACE, EXPORT } = require('../config');
const paths = require('../paths');
const tx = require('./transaction');

/* §8.6 第 4 步要求「>1MB 的源视频」；冻结参数未单列，按 1MiB 实现（已在交付说明中记录）。 */
const MIN_DISCOVERY_SOURCE_BYTES = 1024 * 1024;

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

function logOf(env) {
  return (level, message) => tx.callLog(env, level, message);
}

function resolveAbs(filePath) {
  return typeof filePath === 'string' && filePath ? path.resolve(filePath) : null;
}

function plainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/* ==========================================================================
 * 状态文件集中读写（§3.5）
 * ========================================================================== */

async function readPendingState(userDataDir, log) {
  if (!userDataDir) return {};
  const file = paths.pendingStatePath(userDataDir);
  const read = await tx.readJsonObject(file);
  if (read.corrupt && typeof log === 'function') log('warn', 'RIG_STATE_CORRUPT ' + file);
  return plainObject(read.value) ? read.value : {};
}

async function writePendingState(userDataDir, value) {
  if (!userDataDir) return { ok: false, reason: 'no-user-data-dir' };
  try {
    await tx.atomicWriteJson(paths.pendingStatePath(userDataDir), plainObject(value) ? value : {});
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

/** 写入/更新一条 pending（key = 成品目标路径）；保留原有 createdAt。 */
async function upsertPendingState(userDataDir, key, entry, log) {
  if (!userDataDir || !key) return { ok: false, reason: 'invalid-argument' };
  const current = await readPendingState(userDataDir, log);
  const previous = plainObject(current[key]) ? current[key] : null;
  const merged = Object.assign({}, previous || {}, plainObject(entry) ? entry : {});
  if (previous && previous.createdAt && !merged.createdAt) merged.createdAt = previous.createdAt;
  current[key] = merged;
  return writePendingState(userDataDir, current);
}

/** 删除一条 pending；不存在时也视为成功（幂等）。 */
async function removePendingState(userDataDir, key, log) {
  if (!userDataDir || !key) return { ok: true, missing: true };
  const current = await readPendingState(userDataDir, log);
  if (!Object.prototype.hasOwnProperty.call(current, key)) return { ok: true, missing: true };
  delete current[key];
  return writePendingState(userDataDir, current);
}

async function readStagingState(userDataDir, log) {
  if (!userDataDir) return {};
  const file = paths.stagingStatePath(userDataDir);
  const read = await tx.readJsonObject(file);
  if (read.corrupt && typeof log === 'function') log('warn', 'RIG_STATE_CORRUPT ' + file);
  return plainObject(read.value) ? read.value : {};
}

async function writeStagingState(userDataDir, value) {
  if (!userDataDir) return { ok: false, reason: 'no-user-data-dir' };
  try {
    await tx.atomicWriteJson(paths.stagingStatePath(userDataDir), plainObject(value) ? value : {});
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

/** 登记一个临时产物（key = 临时文件路径）。 */
async function registerStagingState(userDataDir, stagingPath, entry, log) {
  if (!userDataDir || !stagingPath) return { ok: false, reason: 'invalid-argument' };
  const current = await readStagingState(userDataDir, log);
  current[stagingPath] = plainObject(entry) ? entry : {};
  return writeStagingState(userDataDir, current);
}

/** 移除临时产物登记；不存在时也视为成功（幂等）。 */
async function unregisterStagingState(userDataDir, stagingPath, log) {
  if (!userDataDir || !stagingPath) return { ok: true, missing: true };
  const current = await readStagingState(userDataDir, log);
  if (!Object.prototype.hasOwnProperty.call(current, stagingPath)) return { ok: true, missing: true };
  delete current[stagingPath];
  return writeStagingState(userDataDir, current);
}

/** 读换名日志（单条，§3.5.3）；缺失/损坏返回 null。 */
async function readSwapState(userDataDir, log) {
  if (!userDataDir) return null;
  const file = paths.swapStatePath(userDataDir);
  const read = await tx.readJsonObject(file);
  if (read.corrupt && typeof log === 'function') log('warn', 'RIG_STATE_CORRUPT ' + file);
  if (read.missing || !plainObject(read.value)) return null;
  return Object.keys(read.value).length > 0 ? read.value : null;
}

async function writeSwapState(userDataDir, journal) {
  if (!userDataDir) return { ok: false, reason: 'no-user-data-dir' };
  try {
    await tx.atomicWriteJson(paths.swapStatePath(userDataDir), plainObject(journal) ? journal : {});
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

/** 清除换名日志（文件删除；不存在视为成功）。 */
async function clearSwapState(userDataDir) {
  if (!userDataDir) return { ok: true, missing: true };
  const result = await tx.deleteFileSafe(paths.swapStatePath(userDataDir));
  return result;
}

/* ==========================================================================
 * 恢复流程（§8.6）
 * ========================================================================== */

function isBusy(ctx) {
  try {
    return Boolean(ctx && typeof ctx.isRecordingBusy === 'function' && ctx.isRecordingBusy());
  } catch (error) {
    return false;
  }
}

function scheduleRetry(ctx, fn, env) {
  const retry = ctx && ctx.scheduleRetry;
  if (typeof retry !== 'function') {
    tx.callLog(env, 'warn', 'RIG_RECOVERY_NO_RETRY_SCHEDULER');
    return false;
  }
  try {
    retry(fn, EXPORT.busyRetryMs);
    return true;
  } catch (error) {
    tx.callLog(env, 'warn', 'RIG_RECOVERY_RETRY_SCHEDULE_FAILED ' + (error && error.message ? error.message : error));
    return false;
  }
}

/** 采集/渲染进行中：60s 后重试整轮恢复（§8.6 第 3 步）。 */
function scheduleBusyRetry(ctx, env) {
  tx.callLog(env, 'info', 'RIG_RECOVERY_BUSY_RETRY ' + EXPORT.busyRetryMs + 'ms');
  return scheduleRetry(
    ctx,
    () => {
      Promise.resolve()
        .then(() => recoverOnLaunch(ctx))
        .catch((error) => tx.callLog(env, 'warn', 'RIG_RECOVERY_RETRY_FAILED ' + (error && error.message ? error.message : error)));
    },
    env
  );
}

/** 为已存在的备份让位：`_原始_<unixms><ext>`，并避免再次覆盖。 */
async function pickAlternateBackup(videoPath, env) {
  const baseMs = nowOf(env);
  return tx.uniquePath((index) => paths.backupAltPath(videoPath, baseMs + index), 500);
}

/**
 * 第 1 步：换名日志回放（§8.6 第 1 步）。
 * 返回 true 表示完成了一次归位。
 */
async function replaySwapJournal(ctx, env) {
  const userDataDir = env.userDataDir;
  if (!userDataDir) return false;

  const journal = await readSwapState(userDataDir, logOf(env));
  if (!journal) return false;

  const videoPath = resolveAbs(journal.videoPath);
  const backupPath = resolveAbs(journal.backupPath);
  const zoomedPath = resolveAbs(journal.zoomedPath);

  if (!videoPath || !backupPath || !zoomedPath) {
    tx.callLog(env, 'warn', 'RIG_SWAPLOG_INVALID');
    await clearSwapState(userDataDir);
    return false;
  }

  const sourceStat = await tx.statSafe(videoPath);
  const backupStat = await tx.statSafe(backupPath);
  const productStat = await tx.statSafe(zoomedPath);

  tx.callLog(
    env,
    'info',
    'RIG_SWAP_REPLAY ' +
      JSON.stringify({
        source: sourceStat ? sourceStat.size : -1,
        backup: backupStat ? backupStat.size : -1,
        product: productStat ? productStat.size : -1,
      })
  );

  /* 源在 + 成品在：按原计划完成两步换名（备份被占则另起名） */
  if (sourceStat && productStat) {
    let targetBackup = backupPath;
    if (await tx.exists(targetBackup)) {
      targetBackup = await pickAlternateBackup(videoPath, env);
    }
    const backupStep = await tx.moveFile(videoPath, targetBackup);
    if (!backupStep.ok) {
      tx.callLog(env, 'warn', 'RIG_SWAP_REPLAY_BACKUP_FAILED');
      return false;
    }
    const productStep = await tx.moveFile(zoomedPath, videoPath);
    if (productStep.ok) {
      await clearSwapState(userDataDir);
      tx.callLog(env, 'info', 'RIG_SWAP_REPLAY_DONE rename-both');
      return true;
    }
    /* 第二步失败：回滚，保留日志供下次启动继续 */
    const rollback = await tx.moveFile(targetBackup, videoPath);
    tx.callLog(env, 'warn', 'RIG_SWAP_REPLAY_SWAP_FAILED rollback=' + String(rollback.ok));
    if (!rollback.ok) return false;
    await clearSwapState(userDataDir);
    return false;
  }

  /* 源不在 + 备份在 + 成品在：把成品 rename 到源名 */
  if (!sourceStat && backupStat && productStat) {
    const moved = await tx.moveFile(zoomedPath, videoPath);
    if (!moved.ok) {
      tx.callLog(env, 'warn', 'RIG_SWAP_REPLAY_RESTORE_PRODUCT_FAILED');
      return false;
    }
    await clearSwapState(userDataDir);
    tx.callLog(env, 'info', 'RIG_SWAP_REPLAY_DONE product-to-source');
    return true;
  }

  /* 源不在 + 备份在 + 成品不在：备份 rename 回源名 */
  if (!sourceStat && backupStat && !productStat) {
    const moved = await tx.moveFile(backupPath, videoPath);
    if (!moved.ok) {
      tx.callLog(env, 'warn', 'RIG_SWAP_REPLAY_RESTORE_BACKUP_FAILED');
      return false;
    }
    await clearSwapState(userDataDir);
    tx.callLog(env, 'info', 'RIG_SWAP_REPLAY_DONE backup-to-source');
    return true;
  }

  /* 其他组合：仅清日志并记录现场字节数 */
  tx.callLog(env, 'warn', 'RIG_SWAP_REPLAY_UNRESOLVED');
  await clearSwapState(userDataDir);
  return false;
}

/**
 * 第 2 步：staging 登记表清理（§8.6 第 2 步）。
 * 被 pending 引用 / 正在录制出片 → 跳过；文件不存在 → 移除登记；
 * 文件存在：可抢救（≥1MB 且时长 ≥1000ms）改名 `_中断可播_<秒>s.mp4`，否则删除。
 */
async function cleanStagingRegistry(ctx, env, probeMedia) {
  const userDataDir = env.userDataDir;
  if (!userDataDir) return { salvaged: 0, removed: 0, skipped: 0 };

  const staging = await readStagingState(userDataDir, logOf(env));
  const stagingPaths = Object.keys(staging);
  if (stagingPaths.length === 0) return { salvaged: 0, removed: 0, skipped: 0 };

  if (isBusy(ctx)) {
    tx.callLog(env, 'info', 'RIG_STAGING_SKIP_BUSY');
    return { salvaged: 0, removed: 0, skipped: stagingPaths.length };
  }

  const pending = await readPendingState(userDataDir, logOf(env));
  const referenced = new Set();
  for (const [key, entry] of Object.entries(pending)) {
    const outputPath = resolveAbs(entry && entry.outputPath);
    if (outputPath) referenced.add(outputPath);
    const keyPath = resolveAbs(key);
    if (keyPath) referenced.add(keyPath);
  }

  let salvaged = 0;
  let removed = 0;
  let skipped = 0;
  const next = Object.assign({}, staging);

  for (const stagingPath of stagingPaths) {
    const entry = plainObject(staging[stagingPath]) ? staging[stagingPath] : {};
    const outputPath = resolveAbs(entry.outputPath);
    const stagedPath = resolveAbs(stagingPath);
    if ((outputPath && referenced.has(outputPath)) || (stagedPath && referenced.has(stagedPath))) {
      skipped += 1;
      continue;
    }

    const stat = await tx.statSafe(stagingPath);
    if (!stat) {
      delete next[stagingPath];
      removed += 1;
      continue;
    }

    const finalFilePath = outputPath || String(stagingPath).replace(/\.building\.mp4$/iu, '.mp4');
    const result = await tx.salvageStaging({
      stagingPath,
      finalFilePath,
      ffmpegPath: env.ffmpegPath,
      probeMedia,
      log: (level, message) => tx.callLog(env, level, message),
    });

    if (result.salvaged) {
      salvaged += 1;
      tx.callLog(env, 'info', 'RIG_STAGING_SALVAGED ' + result.path + ' (' + result.seconds + 's)');
    } else {
      removed += 1;
      tx.callLog(env, 'info', 'RIG_STAGING_REMOVED ' + stagingPath + ' (' + (result.reason || 'unknown') + ')');
    }
    delete next[stagingPath];
  }

  await writeStagingState(userDataDir, next);
  return { salvaged, removed, skipped };
}

/**
 * 第 3 步：续跑队列（§8.6 第 3 步）。
 * 返回本轮尝试续跑的任务数。
 */
async function resumePendingIntents(ctx, env) {
  const userDataDir = env.userDataDir;
  if (!userDataDir) return 0;
  if (typeof ctx.runExport !== 'function') {
    tx.callLog(env, 'warn', 'RIG_RECOVERY_NO_RUN_EXPORT');
    return 0;
  }

  if (isBusy(ctx)) {
    scheduleBusyRetry(ctx, env);
    return 0;
  }

  const pending = await readPendingState(userDataDir, logOf(env));
  const keys = Object.keys(pending).sort();
  let attempted = 0;

  for (const key of keys) {
    const entry = pending[key];
    if (!plainObject(entry)) {
      await removePendingState(userDataDir, key, logOf(env));
      continue;
    }

    const videoPath = resolveAbs(entry.videoPath);
    if (!videoPath || !(await tx.exists(videoPath))) {
      await removePendingState(userDataDir, key, logOf(env));
      tx.callNotify(env, '光标追踪续跑任务缺少源视频，已移除记录');
      tx.callLog(env, 'warn', 'RIG_RESUME_SOURCE_MISSING ' + key);
      continue;
    }

    const attempt = Number(entry.attempt) || 0;
    if (attempt >= EXPORT.maxAttempts) {
      await removePendingState(userDataDir, key, logOf(env));
      tx.callNotify(env, '光标追踪自动续跑已达 ' + EXPORT.maxAttempts + ' 次，请手动导出');
      tx.callLog(env, 'warn', 'RIG_RESUME_ATTEMPT_LIMIT ' + key);
      continue;
    }

    const nextAttempt = attempt + 1;
    const nextEntry = Object.assign({}, entry, { attempt: nextAttempt, updatedAt: isoOf(nowOf(env)) });
    await upsertPendingState(userDataDir, key, nextEntry, logOf(env));
    if (isBusy(ctx)) {
      scheduleBusyRetry(ctx, env);
      return attempted;
    }

    attempted += 1;
    tx.callNotify(
      env,
      '正在自动继续上次未完成的封装(第 ' + nextAttempt + ' 次尝试),请勿关闭程序…'
    );
    let result = null;
    try {
      result = await ctx.runExport(Object.assign({}, nextEntry));
    } catch (error) {
      tx.callLog(env, 'warn', 'RIG_RESUME_THROW ' + key + ' ' + (error && error.message ? error.message : error));
      continue;
    }

    if (result && result.ok === true) {
      tx.callLog(env, 'info', 'RIG_RESUME_OK ' + key);
    } else {
      tx.callLog(env, 'warn', 'RIG_RESUME_FAILED ' + key + ' code=' + (result && result.code ? result.code : 'unknown'));
    }
  }

  return attempted;
}

/** 读取轨迹文件首行并判断是合法的 camtrace v2 头（§3.1）。 */
async function hasUsableTraceHeader(tracePath) {
  let handle = null;
  try {
    handle = await fsp.open(tracePath, 'r');
    const buffer = Buffer.alloc(4096);
    const read = await handle.read(buffer, 0, buffer.length, 0);
    if (!read || read.bytesRead <= 0) return false;
    const text = buffer.slice(0, read.bytesRead).toString('utf8');
    const line = text.split('\n')[0];
    if (!line) return false;
    const head = JSON.parse(line);
    if (!plainObject(head)) return false;
    if (head.format !== TRACE.format) return false;
    if (head.revision !== TRACE.revision) return false;
    if (!(Number(head.originUnixMs) > 0)) return false;
    const viewport = head.viewport;
    if (!plainObject(viewport)) return false;
    if (!(Number(viewport.width) > 0) || !(Number(viewport.height) > 0)) return false;
    return true;
  } catch (error) {
    return false;
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch (error) {
        /* 忽略关闭失败 */
      }
    }
  }
}

/** 在同目录按同名主名找 >1MB 的源视频（.mp4/.webm）。 */
async function findSourceVideo(dir, siblingNames, videoMainName) {
  const wanted = String(videoMainName).toLowerCase();
  for (const name of siblingNames) {
    const ext = path.extname(name).toLowerCase();
    if (ext !== '.mp4' && ext !== '.webm') continue;
    const main = path.basename(name, path.extname(name));
    if (main.toLowerCase() !== wanted) continue;
    const candidate = path.join(dir, name);
    const stat = await tx.statSafe(candidate);
    if (stat && stat.isFile() && stat.size > MIN_DISCOVERY_SOURCE_BYTES) return candidate;
  }
  return null;
}

/**
 * 第 4 步：残留发现（§8.6 第 4 步）。
 * 在桌面/视频/下载等搜索目录中按残留成品名反推源任务并生成 pending（attempt 0）。
 */
async function discoverResidualProducts(ctx, env) {
  const userDataDir = env.userDataDir;
  const searchDirs = Array.isArray(env.searchDirs) ? env.searchDirs.filter((dir) => typeof dir === 'string' && dir) : [];
  if (!searchDirs.length) return 0;

  const pending = userDataDir ? await readPendingState(userDataDir, logOf(env)) : {};
  const staging = userDataDir ? await readStagingState(userDataDir, logOf(env)) : {};

  const known = new Set();
  for (const [key, entry] of Object.entries(pending)) {
    const keyPath = resolveAbs(key);
    if (keyPath) known.add(keyPath);
    const outputPath = resolveAbs(entry && entry.outputPath);
    if (outputPath) known.add(outputPath);
  }
  for (const entry of Object.values(staging)) {
    const outputPath = resolveAbs(entry && entry.outputPath);
    if (outputPath) known.add(outputPath);
  }

  let discovered = 0;
  const seenDirs = new Set();

  for (const rawDir of searchDirs) {
    const dir = path.resolve(rawDir);
    if (seenDirs.has(dir)) continue;
    seenDirs.add(dir);

    let siblingNames = null;
    try {
      siblingNames = await fsp.readdir(dir);
    } catch (error) {
      continue;
    }
    const lowerNames = siblingNames.map((name) => name.toLowerCase());

    const residual = [];
    for (const name of siblingNames) {
      const info = paths.matchResidualProduct(name);
      if (!info) continue;
      if (paths.isBackupMainName(info.videoMainName)) continue;
      residual.push({ name, info });
    }

    for (const item of residual) {
      const videoMain = item.info.videoMainName;
      const finalTarget = paths.finalPath(path.join(dir, videoMain));
      if (known.has(path.resolve(finalTarget))) continue;
      if (paths.isBackupMainName(videoMain)) continue;

      /* 同目录已有 `<主名>_原始*` → 认为已处理过，跳过 */
      const backupPrefix = (videoMain + paths.BACKUP_MARK).toLowerCase();
      if (lowerNames.some((name) => name.startsWith(backupPrefix))) continue;

      const sourceVideo = await findSourceVideo(dir, siblingNames, videoMain);
      if (!sourceVideo) continue;

      const traceCandidate = path.join(dir, videoMain + paths.TRACE_EXT);
      if (!(await hasUsableTraceHeader(traceCandidate))) continue;

      const stamp = nowOf(env);
      const entry = {
        videoPath: sourceVideo,
        tracePath: traceCandidate,
        outputPath: finalTarget,
        encoderFps: null,
        allowZoomMarks: false,
        timelineShiftMs: null,
        attempt: 0,
        createdAt: isoOf(stamp),
        updatedAt: isoOf(stamp),
      };
      known.add(path.resolve(finalTarget));
      if (userDataDir) {
        await upsertPendingState(userDataDir, finalTarget, entry, logOf(env));
        discovered += 1;
        tx.callLog(env, 'info', 'RIG_DISCOVERED ' + finalTarget);
      }
    }
  }

  return discovered;
}

/** 解析探测服务：优先 ctx.services.probeMedia，否则懒加载 render/probe（并行实现期可能缺失）。 */
function resolveProbeMedia(ctx) {
  const provided = ctx && ctx.services && ctx.services.probeMedia;
  if (typeof provided === 'function') return provided;
  try {
    // 懒加载：避免顶层 require 在并行实现期间造成依赖缺失。
    // eslint-disable-next-line global-require
    const probe = require('../render/probe');
    return typeof probe.probeMedia === 'function' ? probe.probeMedia : null;
  } catch (error) {
    return null;
  }
}

/**
 * 启动恢复入口（§8.6）。
 * ctx = {env:{userDataDir,ffmpegPath,log,notify,now,searchDirs}, isRecordingBusy, runExport,
 *        scheduleRetry, services?}
 * 返回 {recovered:number, details:{...}}，永不抛异常。
 */
async function recoverOnLaunch(ctx) {
  const env = (ctx && ctx.env) || {};
  const details = {
    swapReplayed: false,
    stagingSalvaged: 0,
    stagingRemoved: 0,
    stagingSkipped: 0,
    intents: 0,
    discovered: 0,
  };

  try {
    details.swapReplayed = await replaySwapJournal(ctx || {}, env);
  } catch (error) {
    tx.callLog(env, 'warn', 'RIG_RECOVERY_STEP_FAILED swap ' + (error && error.message ? error.message : error));
  }

  try {
    const stagingResult = await cleanStagingRegistry(ctx || {}, env, resolveProbeMedia(ctx));
    details.stagingSalvaged = stagingResult.salvaged;
    details.stagingRemoved = stagingResult.removed;
    details.stagingSkipped = stagingResult.skipped;
  } catch (error) {
    tx.callLog(env, 'warn', 'RIG_RECOVERY_STEP_FAILED staging ' + (error && error.message ? error.message : error));
  }

  try {
    details.intents = await resumePendingIntents(ctx || {}, env);
  } catch (error) {
    tx.callLog(env, 'warn', 'RIG_RECOVERY_STEP_FAILED pending ' + (error && error.message ? error.message : error));
  }

  try {
    details.discovered = await discoverResidualProducts(ctx || {}, env);
  } catch (error) {
    tx.callLog(env, 'warn', 'RIG_RECOVERY_STEP_FAILED discover ' + (error && error.message ? error.message : error));
  }

  tx.callLog(env, 'info', 'RIG_RECOVERY_DONE ' + JSON.stringify(details));
  return { recovered: details.intents, details };
}

module.exports = {
  recoverOnLaunch,
  recover: recoverOnLaunch,
  /* 状态文件集中读写（transaction / index 复用） */
  readPendingState,
  writePendingState,
  upsertPendingState,
  removePendingState,
  readStagingState,
  writeStagingState,
  registerStagingState,
  unregisterStagingState,
  readSwapState,
  writeSwapState,
  clearSwapState,
  /* 便于单测的内部步骤（未列入外部契约） */
  replaySwapJournal,
  cleanStagingRegistry,
  resumePendingIntents,
  discoverResidualProducts,
};
