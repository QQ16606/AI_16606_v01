// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (c) 2026 ZCQ_12088016606

/*
 * FocusRig - 净室实现
 * 仅依据 docs/净室重写/01-功能规格-冻结.md 实现（§8.3 校验、§8.4 抢救、§8.5 换名、
 * §3.6 报告与指纹）。
 *
 * 本文件只负责「文件层面」的事务动作：原子写、移动/换名、staging 校验与隔离、
 * 失败抢救、原片换名、报告与指纹。编排（pending/staging 状态、错误码、通知）在
 * export/index.js；状态文件读写集中在 export/recovery.js。
 *
 * 许可：GPL-3.0-or-later（与项目整体协议一致）
 */

'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const { RENDER, EXPORT } = require('../config');
const paths = require('../paths');

let tempSeq = 0;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 日志适配：env.log 可能是 `(message)` / `(level, message)` 形式的函数，
 * 也可能是带 info/warn/error 方法的日志对象。全部日志消息带 `RIG_` 前缀
 * （由调用方提供），任何日志失败都不得影响主流程。
 */
function callLog(env, level, message) {
  const sink = env && env.log;
  if (!sink) return;
  try {
    if (typeof sink === 'function') {
      if (sink.length >= 2) sink(level, message);
      else sink(message);
      return;
    }
    if (typeof sink[level] === 'function') {
      sink[level](message);
      return;
    }
    if (typeof sink.info === 'function') sink.info(message);
  } catch (error) {
    /* 日志失败忽略 */
  }
}

/** 通知适配：env.notify(message)，失败忽略。 */
function callNotify(env, message) {
  const sink = env && env.notify;
  if (typeof sink !== 'function') return;
  try {
    sink(message);
  } catch (error) {
    /* 通知失败忽略 */
  }
}

/** 安全 stat：不存在/出错返回 null。 */
async function statSafe(filePath) {
  try {
    return await fsp.stat(filePath);
  } catch (error) {
    return null;
  }
}

/** 文件是否存在。 */
async function exists(filePath) {
  return (await statSafe(filePath)) !== null;
}

/** 删除文件，容忍不存在与瞬时占用。 */
async function deleteFileSafe(filePath) {
  try {
    await fsp.unlink(filePath);
    return { ok: true };
  } catch (error) {
    if (error.code === 'ENOENT') return { ok: true, missing: true };
    return { ok: false, error };
  }
}

/** rename，遇到 Windows 安全软件短暂占用时重试。 */
async function renameWithRetry(source, destination) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await fsp.rename(source, destination);
      return { ok: true };
    } catch (error) {
      lastError = error;
      const retryable = error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'EBUSY';
      if (!retryable || attempt === 2) break;
      await delay(25);
    }
  }
  return { ok: false, error: lastError };
}

/**
 * 移动文件：优先 rename；跨设备/失败时退化为 copy + unlink（§8.2 第 13 步）。
 * 返回 {ok, method, error?}，不抛异常。
 */
async function moveFile(source, destination) {
  try {
    await fsp.mkdir(path.dirname(destination), { recursive: true });
  } catch (error) {
    return { ok: false, method: 'none', error };
  }

  const renamed = await renameWithRetry(source, destination);
  if (renamed.ok) return { ok: true, method: 'rename' };

  try {
    await fsp.copyFile(source, destination);
    await fsp.unlink(source);
    return { ok: true, method: 'copy', renameError: renamed.error };
  } catch (error) {
    return { ok: false, method: 'none', error, renameError: renamed.error };
  }
}

/** 原子写文本：同目录临时文件 + rename（§3.5 要求）。 */
async function atomicWriteText(filePath, text) {
  const target = path.resolve(String(filePath));
  const dir = path.dirname(target);
  await fsp.mkdir(dir, { recursive: true });

  tempSeq += 1;
  const tempPath = path.join(dir, '.' + path.basename(target) + '.' + process.pid + '.' + tempSeq + '.tmp');
  await fsp.writeFile(tempPath, String(text), 'utf8');
  const renamed = await renameWithRetry(tempPath, target);
  if (!renamed.ok) {
    await deleteFileSafe(tempPath);
    throw renamed.error;
  }
}

/** 原子写 JSON 对象（顶层对象契约见 §3.5）。 */
async function atomicWriteJson(filePath, value) {
  await atomicWriteText(filePath, JSON.stringify(value, null, 2) + '\n');
}

/**
 * 读 JSON 对象。损坏或非对象一律当作空对象并报告状态（§12.3：不得崩溃），
 * 由调用方决定是否记录日志。
 * 返回 {value, missing, corrupt}。
 */
async function readJsonObject(filePath) {
  let raw = null;
  try {
    raw = await fsp.readFile(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { value: {}, missing: true, corrupt: false };
    return { value: {}, missing: false, corrupt: false, error };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { value: {}, missing: false, corrupt: true };
    }
    return { value: parsed, missing: false, corrupt: false };
  } catch (error) {
    return { value: {}, missing: false, corrupt: true, error };
  }
}

/** 计算文件 SHA-256（流式，不整段驻留内存）。 */
function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * 异步写指纹旁车文件 `<最终文件>.sha256`，内容 `<sha256>  <文件名>\n`（§3.6）。
 * 内部吞掉异常，返回结果对象。
 */
async function writeSha256(finalFile) {
  const sidecar = paths.shaSidecarPath(finalFile);
  try {
    const hash = await sha256File(finalFile);
    await atomicWriteText(sidecar, hash + '  ' + path.basename(path.resolve(String(finalFile))) + '\n');
    return { ok: true, hash, path: sidecar };
  } catch (error) {
    return { ok: false, hash: null, path: sidecar, error };
  }
}

/** 写追溯报告 `<成品主名>.rig-report.json`。 */
async function writeReport(reportFilePath, report) {
  await atomicWriteJson(reportFilePath, report);
}

/**
 * 取第一个不存在的候选路径（用于所有带时间戳/秒数、永不覆盖的命名）。
 * factory(index) 返回候选路径；用尽仍冲突则抛错（由上层捕获为 E_COMMIT_FAILED/E_INTERNAL）。
 */
async function uniquePath(factory, limit) {
  const max = limit || 1000;
  for (let index = 0; index < max; index += 1) {
    const candidate = factory(index);
    // eslint-disable-next-line no-await-in-loop
    if (!(await exists(candidate))) return candidate;
  }
  const error = new Error('无法找到不冲突的产物文件名');
  error.code = 'E_NO_UNIQUE_PATH';
  throw error;
}

/**
 * 失败抢救（§8.4）：staging 字节 ≥ minSalvageBytes 且可探测时长 ≥ minSalvageDurationMs
 * 时改名为 `_中断可播_<秒>s.mp4`，否则删除。
 * 返回 {salvaged, path?, reason?, seconds?, durationMs?}；不抛异常。
 */
async function salvageStaging(options) {
  const {
    stagingPath,
    finalFilePath,
    ffmpegPath,
    probeMedia,
    log,
    minSalvageBytes,
    minSalvageDurationMs,
  } = options || {};

  const minBytes = Number.isFinite(minSalvageBytes) ? minSalvageBytes : EXPORT.minSalvageBytes;
  const minDuration = Number.isFinite(minSalvageDurationMs) ? minSalvageDurationMs : EXPORT.minSalvageDurationMs;

  const stat = await statSafe(stagingPath);
  if (!stat) return { salvaged: false, reason: 'missing' };

  if (stat.size < minBytes) {
    await deleteFileSafe(stagingPath);
    return { salvaged: false, reason: 'too-small', bytes: stat.size };
  }

  let durationMs = 0;
  if (typeof probeMedia === 'function') {
    try {
      const probe = await probeMedia({ ffmpegPath, filePath: stagingPath, timeoutMs: RENDER.probeTimeoutMs });
      durationMs = Number(probe && probe.durationMs) || 0;
    } catch (error) {
      if (typeof log === 'function') log('warn', 'RIG_SALVAGE_PROBE_FAILED ' + (error && error.message ? error.message : error));
    }
  }

  if (durationMs >= minDuration) {
    const seconds = paths.salvageSeconds(durationMs);
    try {
      const target = await uniquePath((index) => paths.salvageVideoPath(finalFilePath, seconds + index), 500);
      const moved = await moveFile(stagingPath, target);
      if (moved.ok) return { salvaged: true, path: target, seconds, durationMs };
      return { salvaged: false, reason: 'move-failed', durationMs, error: moved.error };
    } catch (error) {
      return { salvaged: false, reason: 'move-failed', durationMs, error };
    }
  }

  await deleteFileSafe(stagingPath);
  return { salvaged: false, reason: 'too-short', durationMs };
}

/**
 * 校验失败隔离（§8.3）：staging 改名 `_校验失败_<ts>.mp4` 保留取证。
 * 返回 {ok, path?, error?}，不抛异常。
 */
async function isolateStaging(options) {
  const { stagingPath, finalFilePath, nowMs } = options || {};
  const baseMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  try {
    const target = await uniquePath((index) => paths.verifyFailPath(finalFilePath, baseMs + index), 500);
    const moved = await moveFile(stagingPath, target);
    if (moved.ok) return { ok: true, path: target };
    return { ok: false, path: target, error: moved.error };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * 提交（§8.2 第 13 步）：staging 同盘 rename → final；跨设备 copy + unlink。
 * final 已存在时拒绝（旧成品退让由编排层先完成）。
 * 返回 {ok, method?, error?}，不抛异常。
 */
async function commitStaging(options) {
  const { stagingPath, finalFilePath } = options || {};
  if (await exists(finalFilePath)) {
    return { ok: false, method: 'none', error: Object.assign(new Error('目标成品已存在'), { code: 'E_FINAL_EXISTS' }) };
  }
  return moveFile(stagingPath, finalFilePath);
}

/**
 * 原片换名（§8.5，仅 MP4 类源）：
 *   rename(源, 备份)（严格 rename，不复制）→ rename(成品, 源)；
 *   第二步失败时 copy+unlink 兜底；仍失败则尽力回滚 rename(备份, 源) 并保留成品。
 * 返回 {ok, stage?, error?, rollback?}；不抛异常。
 */
async function swapSource(options) {
  const { videoPath, backupPath, finalFilePath } = options || {};

  const backupStep = await renameWithRetry(videoPath, backupPath);
  if (!backupStep.ok) {
    return { ok: false, stage: 'backup', error: backupStep.error, rollback: true };
  }

  const productStep = await moveFile(finalFilePath, videoPath);
  if (productStep.ok) return { ok: true };

  const rollback = await renameWithRetry(backupPath, videoPath);
  return {
    ok: false,
    stage: 'swap',
    error: productStep.error,
    rollback: rollback.ok,
    finalKept: finalFilePath,
  };
}

/**
 * staging 校验（§8.3）。
 * options = {
 *   stagingPath, source:{durationMs,width,height,audioCodec}, driftAllowMs,
 *   ffmpegPath, probeMedia, walkMp4Structure, decodeHead, log, sleep
 * }
 * 返回 {ok, degraded, problems, structure, headFrames, bytes, productDurationMs, probe}。
 * 不抛异常（内部探测异常计为问题）。
 */
async function verifyStaging(options) {
  const {
    stagingPath,
    source,
    driftAllowMs,
    ffmpegPath,
    probeMedia,
    walkMp4Structure,
    decodeHead,
    log,
    sleep,
  } = options || {};

  const waitFor = typeof sleep === 'function' ? sleep : delay;
  const problems = [];
  const sourceInfo = source || { durationMs: 0, width: 0, height: 0, audioCodec: '' };

  /* 1) 探测产物（最多 3 次，间隔 400ms，见 §7.4 / §8.3） */
  let probe = null;
  for (let attempt = 0; attempt < RENDER.probeAttempts; attempt += 1) {
    try {
      probe = await probeMedia({ ffmpegPath, filePath: stagingPath, timeoutMs: RENDER.probeTimeoutMs });
    } catch (error) {
      probe = null;
    }
    if (probe && Number(probe.durationMs) > 0) break;
    if (attempt < RENDER.probeAttempts - 1) {
      // eslint-disable-next-line no-await-in-loop
      await waitFor(RENDER.probeRetryBaseMs);
    }
  }

  const productDurationMs = Number(probe && probe.durationMs) || 0;
  if (productDurationMs === 0) {
    problems.push('duration-0');
  } else if (Math.abs(productDurationMs - Number(sourceInfo.durationMs || 0)) > Number(driftAllowMs || 0)) {
    problems.push('drift-' + (productDurationMs - Number(sourceInfo.durationMs || 0)));
  }

  const probeWidth = Number(probe && probe.width) || 0;
  const probeHeight = Number(probe && probe.height) || 0;
  if (Number(sourceInfo.width) > 0 && Number(sourceInfo.height) > 0 && probeWidth > 0 && probeHeight > 0) {
    if (probeWidth !== Number(sourceInfo.width) || probeHeight !== Number(sourceInfo.height)) {
      problems.push('size-' + probeWidth + 'x' + probeHeight);
    }
  }

  if (sourceInfo.audioCodec && !(probe && probe.audioCodec)) {
    problems.push('audio-missing');
  }

  /* 2) 结构走查 */
  let structure = 'ok';
  if (typeof walkMp4Structure === 'function') {
    try {
      const walked = await walkMp4Structure(stagingPath);
      if (!walked || walked.ok !== true) {
        structure = (walked && walked.reason) || 'failed';
        problems.push('struct-' + structure);
      }
    } catch (error) {
      structure = (error && error.code) || 'error';
      problems.push('struct-' + structure);
    }
  } else {
    structure = 'unavailable';
    problems.push('struct-unavailable');
  }

  /* 3) 头部解码 */
  let headFrames = 0;
  let headOk = false;
  if (typeof decodeHead === 'function') {
    try {
      const decoded = await decodeHead({ ffmpegPath, filePath: stagingPath, seconds: RENDER.headDecodeSeconds });
      headOk = Boolean(decoded && decoded.ok === true);
      headFrames = Number(decoded && decoded.frames) || 0;
    } catch (error) {
      headOk = false;
    }
  }
  if (!headOk) problems.push('head-undecodable');

  /* 4) 空文件属硬失败 */
  const stat = await statSafe(stagingPath);
  const bytes = stat ? stat.size : 0;
  if (bytes <= 0) problems.push('empty-file');

  /* 5) 判定：结构/解码/空文件为硬失败；仅「探测读不出时长」且其余通过时降级通过 */
  const hardFailure = problems.some(
    (problem) => problem.indexOf('struct-') === 0 || problem === 'head-undecodable' || problem === 'empty-file'
  );
  let ok = false;
  let degraded = false;
  if (!hardFailure) {
    if (problems.length === 0) {
      ok = true;
    } else if (problems.length === 1 && problems[0] === 'duration-0') {
      ok = true;
      degraded = true;
    }
  }

  if (typeof log === 'function') {
    log(
      ok ? 'info' : 'warn',
      'RIG_VERIFY_RESULT ' + JSON.stringify({ ok, degraded, problems, structure, headFrames, bytes })
    );
  }

  return { ok, degraded, problems, structure, headFrames, bytes, productDurationMs, probe };
}

module.exports = {
  delay,
  callLog,
  callNotify,
  statSafe,
  exists,
  deleteFileSafe,
  renameWithRetry,
  moveFile,
  atomicWriteText,
  atomicWriteJson,
  readJsonObject,
  sha256File,
  writeSha256,
  writeReport,
  uniquePath,
  salvageStaging,
  isolateStaging,
  commitStaging,
  swapSource,
  verifyStaging,
};
