// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (c) 2026 ZCQ_12088016606

/*
 * FocusRig - 净室实现
 * 仅依据 docs/净室重写/01-功能规格-冻结.md 实现（§3.5 状态文件、§3.6 命名与报告）。
 *
 * 本文件集中给出全部产物命名规则、userData 状态文件路径，以及恢复流程使用的
 * 残留文件名匹配模式；其它模块不得就地拼接文件名。
 *
 * 许可：GPL-3.0-or-later（与项目整体协议一致）
 */

'use strict';

const path = require('path');

/* 轨迹后缀（§3.1） */
const TRACE_EXT = '.camtrace.jsonl';
/* 成品标记（§3.6） */
const PRODUCT_MARK = '_光标追踪';
/* 成品容器扩展名（§3.6） */
const PRODUCT_EXT = '.mp4';
/* 临时出片标记（§3.6） */
const BUILDING_MARK = '.building';
/* 原片备份标记（§3.6） */
const BACKUP_MARK = '_原始';
/* 隔离/退让标记（§3.6） */
const OLD_PRODUCT_MARK = '_旧成品_';
const BAD_FILE_MARK = '_坏文件_';
const SALVAGE_MARK = '_中断可播_';
const VERIFY_FAIL_MARK = '_校验失败_';
/* 追溯报告与指纹（§3.6） */
const REPORT_SUFFIX = '.rig-report.json';
const SHA_SUFFIX = '.sha256';

/* userData 状态文件名（§3.5） */
const STATE_FILE_NAMES = Object.freeze({
  pending: 'focus-rig-pending.json',
  staging: 'focus-rig-staging.json',
  swap: 'focus-rig-swap.json',
});

/* 单盘空间换算基准（§8.2 / §10 使用 GB 语义） */
const GIB = 1024 * 1024 * 1024;

function resolvePath(filePath) {
  return path.resolve(String(filePath));
}

function dirOf(filePath) {
  return path.dirname(resolvePath(filePath));
}

/** 视频主名：源视频文件名去掉扩展名（§3.6）。 */
function videoMainName(videoPath) {
  const base = path.basename(resolvePath(videoPath));
  const ext = path.extname(base);
  return ext ? base.slice(0, -ext.length) : base;
}

/** 源扩展名（保留原大小写，用于备份命名）。 */
function sourceExt(videoPath) {
  return path.extname(path.basename(resolvePath(videoPath)));
}

/** 源扩展名小写形式，用于判断是否 WebM（§8.5）。 */
function normalizedSourceExt(videoPath) {
  return sourceExt(videoPath).toLowerCase();
}

/** 是否为 WebM 源（WebM 源不换名，§8.5）。 */
function isWebmSource(videoPath) {
  return normalizedSourceExt(videoPath) === '.webm';
}

/** 轨迹路径：`<视频主名>.camtrace.jsonl`（§3.6）。 */
function tracePath(videoPath) {
  return path.join(dirOf(videoPath), videoMainName(videoPath) + TRACE_EXT);
}

/** 成品路径：`<视频主名>_光标追踪.mp4`（§3.6）。 */
function finalPath(videoPath) {
  return path.join(dirOf(videoPath), videoMainName(videoPath) + PRODUCT_MARK + PRODUCT_EXT);
}

/** 临时出片路径：`<视频主名>_光标追踪.building.mp4`（§3.6）。 */
function stagingVideoPath(videoPath) {
  return path.join(dirOf(videoPath), videoMainName(videoPath) + PRODUCT_MARK + BUILDING_MARK + PRODUCT_EXT);
}

/** 成品主名：去掉 `.mp4` 的成品文件名（§3.6）。 */
function productMainName(finalFilePath) {
  const base = path.basename(resolvePath(finalFilePath));
  if (base.toLowerCase().endsWith(PRODUCT_EXT)) return base.slice(0, -PRODUCT_EXT.length);
  const ext = path.extname(base);
  return ext ? base.slice(0, -ext.length) : base;
}

/** 旧成品退让：`<成品主名>_旧成品_<unixms>.mp4`（§3.6）。 */
function oldProductPath(finalFilePath, unixMs) {
  return path.join(dirOf(finalFilePath), productMainName(finalFilePath) + OLD_PRODUCT_MARK + String(unixMs) + PRODUCT_EXT);
}

/** 坏文件退让：`<成品主名>_坏文件_<unixms>.mp4`（§3.6）。 */
function badFileProductPath(finalFilePath, unixMs) {
  return path.join(dirOf(finalFilePath), productMainName(finalFilePath) + BAD_FILE_MARK + String(unixMs) + PRODUCT_EXT);
}

/** 校验失败隔离：`<成品主名>_校验失败_<unixms>.mp4`（§3.6）。 */
function verifyFailPath(finalFilePath, unixMs) {
  return path.join(dirOf(finalFilePath), productMainName(finalFilePath) + VERIFY_FAIL_MARK + String(unixMs) + PRODUCT_EXT);
}

/** 把毫秒时长换成抢救文件名里的秒数（§3.6：`<秒>s`，至少 1 秒）。 */
function salvageSeconds(durationMs) {
  const seconds = Math.round(Number(durationMs) / 1000);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 1;
}

/** 失败抢救：`<成品主名>_中断可播_<秒>s.mp4`（§3.6）。 */
function salvageVideoPath(finalFilePath, seconds) {
  const value = Number.isFinite(Number(seconds)) && Number(seconds) > 0 ? Math.round(Number(seconds)) : 1;
  return path.join(dirOf(finalFilePath), productMainName(finalFilePath) + SALVAGE_MARK + String(value) + 's' + PRODUCT_EXT);
}

/**
 * 追溯报告：`<输出文件去扩展名>.rig-report.json`（§3.6 / 接线澄清）。
 * 传入最终对外输出文件路径：WebM 源为 `_光标追踪.mp4`，MP4 源为源视频路径。
 */
function reportPath(finalFile) {
  const base = path.basename(resolvePath(finalFile));
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  return path.join(dirOf(finalFile), stem + REPORT_SUFFIX);
}

/** 指纹：`<最终文件>.sha256`（§3.6）。 */
function shaSidecarPath(finalFile) {
  return resolvePath(finalFile) + SHA_SUFFIX;
}

/** 原片备份主命名：`<视频主名>_原始<源扩展名>`（§3.6）。 */
function backupPath(videoPath) {
  return path.join(dirOf(videoPath), videoMainName(videoPath) + BACKUP_MARK + sourceExt(videoPath));
}

/** 原片备份备选命名：`<视频主名>_原始_<unixms><源扩展名>`（原备份已存在时使用，永不覆盖）。 */
function backupAltPath(videoPath, unixMs) {
  return path.join(
    dirOf(videoPath),
    videoMainName(videoPath) + BACKUP_MARK + '_' + String(unixMs) + sourceExt(videoPath)
  );
}

/** 同目录 `<视频主名>_原始` 前缀（恢复发现用：出现过说明已处理过，§8.6）。 */
function backupPrefix(videoPath) {
  return videoMainName(videoPath) + BACKUP_MARK;
}

/* ---------- userData 状态文件路径（§3.5） ---------- */

function pendingStatePath(userDataDir) {
  return path.join(path.resolve(String(userDataDir)), STATE_FILE_NAMES.pending);
}

function stagingStatePath(userDataDir) {
  return path.join(path.resolve(String(userDataDir)), STATE_FILE_NAMES.staging);
}

function swapStatePath(userDataDir) {
  return path.join(path.resolve(String(userDataDir)), STATE_FILE_NAMES.swap);
}

/** 一次性拿到三类状态文件路径，便于注入与测试。 */
function statePaths(userDataDir) {
  return {
    pending: pendingStatePath(userDataDir),
    staging: stagingStatePath(userDataDir),
    swap: swapStatePath(userDataDir),
  };
}

/* ---------- 残留成品文件名匹配（§8.6 第 4 步） ---------- */

const PATTERNS = Object.freeze({
  building: new RegExp('^(.+)' + PRODUCT_MARK + '\\.building\\.mp4$', 'u'),
  salvage: new RegExp('^(.+)' + PRODUCT_MARK + SALVAGE_MARK + '(\\d+)s\\.mp4$', 'u'),
  final: new RegExp('^(.+)' + PRODUCT_MARK + '\\.mp4$', 'u'),
  marked: new RegExp(
    '^(.+)' + PRODUCT_MARK + '(' + VERIFY_FAIL_MARK + '|' + OLD_PRODUCT_MARK + '|' + BAD_FILE_MARK + ')(\\d+)\\.mp4$',
    'u'
  ),
  backupSuffix: new RegExp(BACKUP_MARK + '(?:_\\d+)?$', 'u'),
});

const MARKED_CATEGORY = Object.freeze({
  [VERIFY_FAIL_MARK]: 'verifyFail',
  [OLD_PRODUCT_MARK]: 'oldProduct',
  [BAD_FILE_MARK]: 'badFile',
});

/**
 * 判断一个文件名是否为恢复流程要扫描的残留成品（§8.6 第 4 步），
 * 命中返回 `{category, videoMainName, productMainName, seconds?}`，否则 null。
 * category ∈ final | building | salvage | verifyFail | oldProduct | badFile。
 */
function matchResidualProduct(fileName) {
  const name = String(fileName || '');
  if (!name) return null;

  let m = PATTERNS.building.exec(name);
  if (m) return { category: 'building', videoMainName: m[1], productMainName: m[1] + PRODUCT_MARK };

  m = PATTERNS.salvage.exec(name);
  if (m) {
    return {
      category: 'salvage',
      videoMainName: m[1],
      productMainName: m[1] + PRODUCT_MARK,
      seconds: Number(m[2]),
    };
  }

  m = PATTERNS.marked.exec(name);
  if (m) {
    return {
      category: MARKED_CATEGORY[m[2]],
      videoMainName: m[1],
      productMainName: m[1] + PRODUCT_MARK,
      unixMs: Number(m[3]),
    };
  }

  m = PATTERNS.final.exec(name);
  if (m) return { category: 'final', videoMainName: m[1], productMainName: m[1] + PRODUCT_MARK };

  return null;
}

/** 备份文件名（`<主名>_原始<扩展名>` 或 `_原始_<unixms>`）。 */
function isBackupFileName(fileName) {
  const name = String(fileName || '');
  if (!name) return false;
  const ext = path.extname(name);
  const base = ext ? name.slice(0, -ext.length) : name;
  return PATTERNS.backupSuffix.test(base);
}

/** 视频主名以 `_原始` 结尾：恢复发现必须跳过（§8.6）。 */
function isBackupMainName(videoMain) {
  return PATTERNS.backupSuffix.test(String(videoMain || ''));
}

module.exports = {
  GIB,
  TRACE_EXT,
  PRODUCT_MARK,
  PRODUCT_EXT,
  BUILDING_MARK,
  BACKUP_MARK,
  OLD_PRODUCT_MARK,
  BAD_FILE_MARK,
  SALVAGE_MARK,
  VERIFY_FAIL_MARK,
  REPORT_SUFFIX,
  SHA_SUFFIX,
  STATE_FILE_NAMES,
  resolvePath,
  dirOf,
  videoMainName,
  sourceExt,
  normalizedSourceExt,
  isWebmSource,
  tracePath,
  finalPath,
  stagingVideoPath,
  productMainName,
  oldProductPath,
  badFileProductPath,
  verifyFailPath,
  salvageSeconds,
  salvageVideoPath,
  reportPath,
  shaSidecarPath,
  backupPath,
  backupAltPath,
  backupPrefix,
  pendingStatePath,
  stagingStatePath,
  swapStatePath,
  statePaths,
  matchResidualProduct,
  isBackupFileName,
  isBackupMainName,
};
