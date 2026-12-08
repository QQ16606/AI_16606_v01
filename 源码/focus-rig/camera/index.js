// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (c) 2026 ZCQ_12088016606

/*
 * FocusRig - 净室实现：相机状态模型 + ffmpeg 表达式编译
 * 依据：docs/净室重写/01-功能规格-冻结.md §3.3 / §6 / 附录 A（冻结 v1.0）
 * 仅依据冻结规格与通用编程知识独立实现，未阅读任何旧实现。
 * 许可：GPL-3.0-or-later（与项目整体协议一致）
 */

'use strict';

const { ANALYSIS, CAMERA } = require('../config');

/* 镜头分类（规格 §3.3）。 */
const SHOT_CLASSES = Object.freeze([
  'tap',
  'double',
  'secondary',
  'middle',
  'press',
  'mark',
  'quiet',
]);
const SHOT_CLASS_SET = new Set(SHOT_CLASSES);
const BASIS_SET = new Set(['actions', 'quiet', 'none']);

/*
 * ffmpeg 6.1.1 的 zoompan 会把 zoom 钳到 [1,10]（实测：z=10/20/50 渲染结果一致），
 * 而相机的完全推近值就是 plan.camera.depth，因此可表达范围是 (1,10]。
 * 这是相机模块对计划可编译性的一条附加约束；超出范围的计划不能渲染出与
 * cameraStateAt 一致的画面，故按 E_PLAN_INVALID 拒绝。
 */
const MAX_EXPRESSIBLE_DEPTH = 10;

/* ---------- 计划校验（规格 §3.3） ---------- */

function planInvalid(message) {
  const err = new Error('运镜计划非法：' + message);
  err.code = 'E_PLAN_INVALID';
  return err;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isUnitNumber(value) {
  return isFiniteNumber(value) && value >= 0 && value <= 1;
}

function isPositiveInt(value) {
  return isFiniteNumber(value) && Number.isInteger(value) && value > 0;
}

function assertShot(shot, index, durationMs) {
  const at = 'shots[' + index + ']';
  if (!isPlainObject(shot)) throw planInvalid(at + ' 必须是对象');
  if (!SHOT_CLASS_SET.has(shot.class)) throw planInvalid(at + '.class 非法');
  const numericFields = ['startMs', 'endMs', 'anchorMs', 'enterMs', 'exitMs', 'score'];
  for (const field of numericFields) {
    if (!isFiniteNumber(shot[field])) throw planInvalid(at + '.' + field + ' 必须是有限数');
  }
  if (!(shot.startMs >= 0)) throw planInvalid(at + '.startMs 必须 ≥ 0');
  if (!(shot.endMs <= durationMs)) throw planInvalid(at + '.endMs 必须 ≤ durationMs');
  if (!(shot.startMs < shot.endMs)) throw planInvalid(at + ' 要求 startMs < endMs');
  if (shot.endMs - shot.startMs < ANALYSIS.minHoldMs) {
    throw planInvalid(at + ' 保持时长必须 ≥ ' + ANALYSIS.minHoldMs + 'ms');
  }
  if (!(shot.startMs <= shot.anchorMs && shot.anchorMs <= shot.endMs)) {
    throw planInvalid(at + '.anchorMs 必须落在 [startMs, endMs]');
  }
  if (!(shot.enterMs >= 0)) throw planInvalid(at + '.enterMs 必须 ≥ 0');
  if (!(shot.exitMs >= 0)) throw planInvalid(at + '.exitMs 必须 ≥ 0');
  if (!(shot.score > 0)) throw planInvalid(at + '.score 必须 > 0');
  if (!isPlainObject(shot.aim) || !isUnitNumber(shot.aim.x) || !isUnitNumber(shot.aim.y)) {
    throw planInvalid(at + '.aim.x/aim.y 必须都是 0..1 的有限数');
  }
}

function busyRangeOf(shot, durationMs) {
  return {
    start: Math.max(0, shot.startMs - shot.enterMs),
    end: Math.min(durationMs, shot.endMs + shot.exitMs),
  };
}

function assertPlan(plan) {
  if (!isPlainObject(plan)) throw planInvalid('plan 必须是对象');
  if (plan.revision !== 1) throw planInvalid('revision 必须等于 1');
  if (!isFiniteNumber(plan.durationMs) || plan.durationMs <= 0) {
    throw planInvalid('durationMs 必须是 > 0 的有限数');
  }
  if (!isFiniteNumber(plan.timelineShiftMs)) throw planInvalid('timelineShiftMs 必须是有限数');
  if (!isPlainObject(plan.viewport) || !isPositiveInt(plan.viewport.width) || !isPositiveInt(plan.viewport.height)) {
    throw planInvalid('viewport.width/viewport.height 必须是正整数');
  }
  if (!BASIS_SET.has(plan.basis)) throw planInvalid('basis 必须是 actions/quiet/none');
  if (!isPlainObject(plan.camera)) throw planInvalid('camera 必须是对象');
  if (!isFiniteNumber(plan.camera.depth) || !(plan.camera.depth > 1) || plan.camera.depth > MAX_EXPRESSIBLE_DEPTH) {
    throw planInvalid('camera.depth 必须是 (1, ' + MAX_EXPRESSIBLE_DEPTH + '] 的有限数');
  }
  if (!isPlainObject(plan.camera.park) || !isUnitNumber(plan.camera.park.x) || !isUnitNumber(plan.camera.park.y)) {
    throw planInvalid('camera.park.x/park.y 必须都是 0..1 的有限数');
  }
  if (!Array.isArray(plan.shots)) throw planInvalid('shots 必须是数组');
  if (plan.shots.length > ANALYSIS.maxShots) {
    throw planInvalid('镜头数不得超过 ' + ANALYSIS.maxShots);
  }
  if (plan.shots.length === 0) {
    if (plan.basis !== 'none') throw planInvalid('无镜头时 basis 必须为 none');
  } else if (plan.basis === 'none') {
    throw planInvalid('basis 为 none 时 shots 必须为空');
  }

  const durationMs = plan.durationMs;
  for (let i = 0; i < plan.shots.length; i++) {
    assertShot(plan.shots[i], i, durationMs);
    if (i > 0 && plan.shots[i].startMs < plan.shots[i - 1].startMs) {
      throw planInvalid('shots 必须按 startMs 升序');
    }
  }

  for (let i = 0; i < plan.shots.length; i++) {
    const busy = busyRangeOf(plan.shots[i], durationMs);
    if (!(busy.end > busy.start)) {
      throw planInvalid('shots[' + i + '] 的忙碌区间为空');
    }
    if (i > 0) {
      const prev = busyRangeOf(plan.shots[i - 1], durationMs);
      if (busy.start - prev.end < ANALYSIS.shotGapMs) {
        throw planInvalid(
          'shots[' + i + '] 与前一镜头的忙碌区间间隔必须 ≥ ' + ANALYSIS.shotGapMs + 'ms'
        );
      }
    }
  }
}

/* ---------- 相机状态模型（规格 §6.1） ---------- */

function clamp01(value) {
  if (!(value > 0)) return 0;
  if (value > 1) return 1;
  return value;
}

function smoothstep(u) {
  return u * u * (3 - 2 * u);
}

/* 活跃窗口 [startMs-enterMs, endMs+exitMs]，端点均为闭区间（规格 §6.1）。 */
function activeShotAt(shots, atMs) {
  if (!Number.isFinite(atMs)) return null;
  for (let i = 0; i < shots.length; i++) {
    const shot = shots[i];
    const windowStart = shot.startMs - shot.enterMs;
    const windowEnd = shot.endMs + shot.exitMs;
    if (atMs >= windowStart && atMs <= windowEnd) return shot;
  }
  return null;
}

function cameraStateAt(plan, atMs) {
  assertPlan(plan);
  const depth = plan.camera.depth;
  const park = { x: plan.camera.park.x, y: plan.camera.park.y };
  const shot = activeShotAt(plan.shots, atMs);

  if (shot === null) return { scale: 1, center: { x: park.x, y: park.y } };

  let scale;
  if (atMs < shot.startMs) {
    // 推入段 [startMs-enterMs, startMs)：此处 enterMs 必 > 0。
    const progress = clamp01((atMs - (shot.startMs - shot.enterMs)) / shot.enterMs);
    scale = 1 + (depth - 1) * smoothstep(progress);
  } else if (atMs <= shot.endMs) {
    // 保持段 [startMs, endMs]。
    scale = depth;
  } else {
    // 退出段 (endMs, endMs+exitMs]：此处 exitMs 必 > 0。
    const progress = clamp01((atMs - shot.endMs) / shot.exitMs);
    scale = 1 + (depth - 1) * (1 - smoothstep(progress));
  }

  // 相机律：center = park + (aim - park) * ((scale-1)/(depth-1))（规格 §6.1）。
  const ratio = clamp01((scale - 1) / (depth - 1));
  let center;
  if (ratio <= 0) {
    center = { x: park.x, y: park.y };
  } else if (ratio >= 1) {
    center = { x: shot.aim.x, y: shot.aim.y };
  } else {
    center = {
      x: park.x + (shot.aim.x - park.x) * ratio,
      y: park.y + (shot.aim.y - park.y) * ratio,
    };
  }
  return { scale, center };
}

/* ---------- ffmpeg 表达式编译（规格 §6.2） ---------- */

/* 输出能精确回读为同一 double 的最短十进制字面量（避免指数记法，ffmpeg 可解析）。 */
function numberLiteral(value) {
  let text = String(value);
  if (text.indexOf('e') !== -1 || text.indexOf('E') !== -1) {
    text = value.toFixed(12).replace(/0+$/, '').replace(/\.$/, '');
  }
  return text;
}

function secondsLiteral(ms) {
  return numberLiteral(ms / 1000);
}

function normalizeFps(fps) {
  if (!isFiniteNumber(fps)) return CAMERA.defaultFps;
  const rounded = Math.round(fps);
  if (!Number.isFinite(rounded)) return CAMERA.defaultFps;
  return Math.min(CAMERA.maxFps, Math.max(CAMERA.minFps, rounded));
}

function normalizeSize(width, height) {
  if (!isFiniteNumber(width) || !isFiniteNumber(height)) return null;
  const w = Math.round(width);
  const h = Math.round(height);
  if (!(w > 0) || !(h > 0) || !Number.isFinite(w) || !Number.isFinite(h)) return null;
  return { width: w, height: h };
}

/*
 * smoothstep(clamp((T - fromSec) / spanSec, 0, 1)) 的 ffmpeg 表达式。
 * 与 cameraStateAt 使用同一算式（u*u*(3-2u)），时间单位秒。
 */
function smoothstepExpr(timeVar, fromSec, spanMs) {
  const spanSec = secondsLiteral(spanMs);
  const u = 'min(max((' + timeVar + '-(' + fromSec + '))/(' + spanSec + '),0),1)';
  return '(' + u + ')*(' + u + ')*(3-2*(' + u + '))';
}

function compileCamera(options) {
  const opts = isPlainObject(options) ? options : {};
  const plan = opts.plan;
  assertPlan(plan);

  const safeFps = normalizeFps(opts.fps);
  const size = normalizeSize(opts.width, opts.height);
  const depth = plan.camera.depth;
  const depthSpanLiteral = numberLiteral(depth - 1);
  const depthLiteral = numberLiteral(depth);
  const parkX = numberLiteral(plan.camera.park.x);
  const parkY = numberLiteral(plan.camera.park.y);
  const timeVar = '(on/' + safeFps + ')';
  const shots = plan.shots;

  // 分段函数：镜头按时间升序；镜头外常量 1（规格 §6.2）。
  let scaleExpr = '1';
  // 取景中心的目标点：镜头活跃窗口内取该镜头 aim，窗口外取 park（规格 §6.2）。
  let aimXExpr = parkX;
  let aimYExpr = parkY;

  for (let i = shots.length - 1; i >= 0; i--) {
    const shot = shots[i];
    const windowStart = secondsLiteral(shot.startMs - shot.enterMs);
    const windowEnd = secondsLiteral(shot.endMs + shot.exitMs);
    const startSec = secondsLiteral(shot.startMs);
    const endSec = secondsLiteral(shot.endMs);

    const enterExpr =
      shot.enterMs > 0
        ? '(1+(' + depthSpanLiteral + ')*' + smoothstepExpr(timeVar, windowStart, shot.enterMs) + ')'
        : '(' + depthLiteral + ')';
    const exitExpr =
      shot.exitMs > 0
        ? '(1+(' + depthSpanLiteral + ')*(1-' + smoothstepExpr(timeVar, endSec, shot.exitMs) + '))'
        : '1';

    // 三段：推入 / 保持 / 退出（边界与 §6.1 一致：startMs 归保持段，endMs 归保持段）。
    const insideExpr =
      'if(lt(' + timeVar + ',' + startSec + '),' + enterExpr +
      ',if(lte(' + timeVar + ',' + endSec + '),' + depthLiteral + ',' + exitExpr + '))';

    scaleExpr =
      'if(between(' + timeVar + ',' + windowStart + ',' + windowEnd + '),' + insideExpr + ',' +
      scaleExpr + ')';
    aimXExpr =
      'if(between(' + timeVar + ',' + windowStart + ',' + windowEnd + '),' +
      numberLiteral(shot.aim.x) + ',' + aimXExpr + ')';
    aimYExpr =
      'if(between(' + timeVar + ',' + windowStart + ',' + windowEnd + '),' +
      numberLiteral(shot.aim.y) + ',' + aimYExpr + ')';
  }

  // q = (zoom-1)/(depth-1)；zoom 由 ffmpeg 的 zoompan 变量提供（实测为当前帧缩放值）。
  const ratioExpr = '((zoom-1)/(' + depthSpanLiteral + '))';
  const aimPointXExpr = '(' + parkX + '+(' + aimXExpr + '-(' + parkX + '))*' + ratioExpr + ')';
  const aimPointYExpr = '(' + parkY + '+(' + aimYExpr + '-(' + parkY + '))*' + ratioExpr + ')';

  const xExpr =
    'min(max(' + aimPointXExpr + '*iw-iw/(2*zoom),0),iw-iw/zoom)';
  const yExpr =
    'min(max(' + aimPointYExpr + '*ih-ih/(2*zoom),0),ih-ih/zoom)';

  const sizeSuffix = size === null ? '' : ':s=' + size.width + 'x' + size.height;
  const filter =
    'fps=' + safeFps + ",zoompan=z='" + scaleExpr + "':x='" + xExpr + "':y='" + yExpr +
    "':d=1:fps=" + safeFps + sizeSuffix;
  return { filter, fps: safeFps, length: filter.length };
}

module.exports = { cameraStateAt, compileCamera };
