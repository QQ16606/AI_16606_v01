// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (c) 2026 ZCQ_12088016606

/*
 * FocusRig - 净室实现；依据 docs/净室重写/01-功能规格-冻结.md；GPL-3.0-or-later。
 *
 * 分析引擎入口（规格 §5）：
 *   时间映射 → 等距网格运动场（滞回） → 动作证据状态机 →
 *   统一候选 → 全局加权区间调度 → 计划自检。
 *
 * 对外仅暴露 analyze(options) 与 assertPlan(plan)（规格附录 A）。
 */

'use strict';

const { ANALYSIS, CAMERA } = require('../config');
const { buildQuietSpans } = require('./motion');
const { collectEvidence } = require('./evidence');
const { scheduleShots } = require('./schedule');

const SHOT_CLASSES = Object.freeze(['tap', 'double', 'secondary', 'middle', 'press', 'mark', 'quiet']);
const ACTION_CLASSES = Object.freeze(['tap', 'double', 'secondary', 'middle', 'press', 'mark']);
const BASIS_VALUES = Object.freeze(['actions', 'quiet', 'none']);
const STAT_KEYS = Object.freeze([
  'pointerEvents',
  'buttonEvents',
  'keyEvents',
  'evidenceCount',
  'quietCount',
  'candidateCount',
  'selectedCount',
]);

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function clamp(value, min, max) {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function inputError(message) {
  const error = new Error(message);
  error.code = 'E_ANALYZE_INPUT';
  return error;
}

function planError(message) {
  const error = new Error('运镜计划校验失败：' + message);
  error.code = 'E_PLAN_INVALID';
  return error;
}

/* ------------------------------------------------------------------ *
 * 输入整理（规格 §5.1）
 * ------------------------------------------------------------------ */

function readViewport(meta) {
  const holder = meta && typeof meta === 'object' ? meta.viewport : null;
  const viewport = holder && typeof holder === 'object' ? holder : {};
  return {
    width: isFiniteNumber(viewport.width) ? viewport.width : 0,
    height: isFiniteNumber(viewport.height) ? viewport.height : 0,
  };
}

function readOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw inputError('analyze 需要 options 对象');
  }
  if (!isFiniteNumber(options.durationMs) || options.durationMs < 0) {
    throw inputError('options.durationMs 必须为非负有限数');
  }
  return {
    durationMs: options.durationMs,
    shift: isFiniteNumber(options.timelineShiftMs) ? options.timelineShiftMs : 0,
    allowZoomMarks: options.allowZoomMarks === true,
    events: Array.isArray(options.events) ? options.events : [],
    viewport: readViewport(options.meta),
  };
}

function normalizePosition(value) {
  if (!isFiniteNumber(value)) return null;
  return clamp(value, 0, 1);
}

/**
 * 时间映射：videoT = t - timelineShiftMs；只保留 [−videoTimeLeadMs, durationMs] 内的事件，
 * 内部时间夹到 [0, durationMs]。未知 kind/phase/button 与非法坐标直接丢弃。
 */
function mapEvents(events, shift, durationMs) {
  const points = [];
  const inputs = [];
  const lead = ANALYSIS.videoTimeLeadMs;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (!event || typeof event !== 'object') continue;
    if (!isFiniteNumber(event.t)) continue;
    const videoT = event.t - shift;
    if (videoT < -lead || videoT > durationMs) continue;
    const time = clamp(videoT, 0, durationMs);
    const x = normalizePosition(event.x);
    const y = normalizePosition(event.y);
    if (x === null || y === null) continue;
    if (event.kind === 'pointer') {
      points.push({ order: index, videoT, time, x, y });
    } else if (event.kind === 'button') {
      if (event.phase !== 'down' && event.phase !== 'up') continue;
      if (event.button !== 'primary' && event.button !== 'secondary' && event.button !== 'middle') continue;
      inputs.push({ order: index, kind: 'button', videoT, time, x, y, button: event.button, phase: event.phase });
    } else if (event.kind === 'key') {
      if (event.phase !== 'down' && event.phase !== 'up') continue;
      if (typeof event.key !== 'string') continue;
      inputs.push({ order: index, kind: 'key', videoT, time, x, y, key: event.key, phase: event.phase });
    }
  }
  points.sort((a, b) => (a.videoT - b.videoT) || (a.order - b.order));
  inputs.sort((a, b) => (a.videoT - b.videoT) || (a.order - b.order));
  let buttonEvents = 0;
  let keyEvents = 0;
  for (let index = 0; index < inputs.length; index += 1) {
    if (inputs[index].kind === 'button') buttonEvents += 1;
    else keyEvents += 1;
  }
  return { points, inputs, pointerEvents: points.length, buttonEvents, keyEvents };
}

/* ------------------------------------------------------------------ *
 * 候选镜头（规格 §5.4）
 * ------------------------------------------------------------------ */

function makeCandidate(className, anchorMs, startMs, endMs, score, aim) {
  return {
    class: className,
    anchorMs,
    startMs,
    endMs,
    enterMs: ANALYSIS.enterMs,
    exitMs: ANALYSIS.exitMs,
    score,
    aim: { x: aim.x, y: aim.y },
    atMs: anchorMs,
  };
}

function buildActionCandidates(evidenceList) {
  const candidates = [];
  for (let index = 0; index < evidenceList.length; index += 1) {
    const item = evidenceList[index];
    const startMs = item.atMs - ANALYSIS.preHoldMs;
    candidates.push(makeCandidate(item.class, item.atMs, startMs, startMs + item.holdMs, item.score, item.aim));
  }
  return candidates;
}

function buildQuietCandidates(quietSpans) {
  const candidates = [];
  for (let index = 0; index < quietSpans.length; index += 1) {
    const span = quietSpans[index];
    const holdMs = clamp(
      Math.round(span.lenMs * ANALYSIS.quietHoldFactor),
      ANALYSIS.quietHoldMinMs,
      ANALYSIS.quietHoldMaxMs
    );
    const startMs = span.anchorMs - holdMs / 2;
    candidates.push(makeCandidate('quiet', span.anchorMs, startMs, startMs + holdMs, span.score, span.aim));
  }
  return candidates;
}

/** 裁剪与丢弃：起点不低于 0、终点不超过时长、保持段不短于 minHoldMs、忙碌区间非空。 */
function finalizeCandidate(candidate, durationMs) {
  const startMs = Math.max(0, Math.round(candidate.startMs));
  const endMs = Math.min(durationMs, Math.round(candidate.endMs));
  if (endMs - startMs < ANALYSIS.minHoldMs) return null;
  const busyStart = Math.max(0, startMs - candidate.enterMs);
  const busyEnd = Math.min(durationMs, endMs + candidate.exitMs);
  if (busyEnd <= busyStart) return null;
  return {
    class: candidate.class,
    anchorMs: candidate.anchorMs,
    startMs,
    endMs,
    enterMs: candidate.enterMs,
    exitMs: candidate.exitMs,
    score: candidate.score,
    aim: candidate.aim,
    atMs: candidate.atMs,
    busyStart,
    busyEnd,
  };
}

/** 候选过多时按 (score 降序, atMs 升序) 保留前 maxCandidates 个。 */
function limitCandidates(candidates) {
  if (candidates.length <= ANALYSIS.maxCandidates) return candidates;
  const decorated = candidates.map((item, index) => ({ item, index }));
  decorated.sort((a, b) => {
    const byScore = b.item.score - a.item.score;
    if (byScore !== 0) return byScore;
    const byAt = a.item.atMs - b.item.atMs;
    if (byAt !== 0) return byAt;
    const byBusyEnd = a.item.busyEnd - b.item.busyEnd;
    if (byBusyEnd !== 0) return byBusyEnd;
    return a.index - b.index;
  });
  return decorated.slice(0, ANALYSIS.maxCandidates).map((entry) => entry.item);
}

function compareClassName(a, b) {
  if (a.class < b.class) return -1;
  if (a.class > b.class) return 1;
  return 0;
}

/** 调度确定性遍历顺序：(busyEnd, busyStart, atMs, aim.x, aim.y, class) 升序。 */
function sortForScheduling(candidates) {
  const decorated = candidates.map((item, index) => ({ item, index }));
  decorated.sort((a, b) => {
    return (
      (a.item.busyEnd - b.item.busyEnd) ||
      (a.item.busyStart - b.item.busyStart) ||
      (a.item.atMs - b.item.atMs) ||
      (a.item.aim.x - b.item.aim.x) ||
      (a.item.aim.y - b.item.aim.y) ||
      compareClassName(a.item, b.item) ||
      (a.index - b.index)
    );
  });
  return decorated.map((entry) => entry.item);
}

/** 输出镜头对象：固定 8 个字段，不附加内部字段。 */
function buildShots(selected) {
  const shots = [];
  for (let index = 0; index < selected.length; index += 1) {
    const candidate = selected[index];
    shots.push({
      class: candidate.class,
      anchorMs: candidate.anchorMs,
      startMs: candidate.startMs,
      endMs: candidate.endMs,
      enterMs: candidate.enterMs,
      exitMs: candidate.exitMs,
      aim: { x: candidate.aim.x, y: candidate.aim.y },
      score: candidate.score,
    });
  }
  return shots;
}

/* ------------------------------------------------------------------ *
 * 计划自检（规格 §5.6 / §3.3）
 * ------------------------------------------------------------------ */

function checkShot(shot, durationMs, index, basis) {
  const label = 'shots[' + index + ']';
  if (!shot || typeof shot !== 'object' || Array.isArray(shot)) throw planError(label + ' 必须是对象');
  if (SHOT_CLASSES.indexOf(shot.class) < 0) throw planError(label + '.class 非法');
  if (basis === 'actions' && ACTION_CLASSES.indexOf(shot.class) < 0) {
    throw planError(label + '：basis 为 actions 时镜头只能来自动作证据');
  }
  if (basis === 'quiet' && shot.class !== 'quiet') {
    throw planError(label + '：basis 为 quiet 时镜头只能来自静止场');
  }
  if (!isFiniteNumber(shot.anchorMs)) throw planError(label + '.anchorMs 必须为有限数');
  if (!isFiniteNumber(shot.startMs)) throw planError(label + '.startMs 必须为有限数');
  if (!isFiniteNumber(shot.endMs)) throw planError(label + '.endMs 必须为有限数');
  if (!(shot.startMs >= 0)) throw planError(label + '.startMs 必须不小于 0');
  if (!(shot.startMs < shot.endMs)) throw planError(label + ' 要求 startMs < endMs');
  if (!(shot.endMs <= durationMs)) throw planError(label + '.endMs 不得超过 durationMs');
  if (!(shot.endMs - shot.startMs >= ANALYSIS.minHoldMs)) {
    throw planError(label + ' 保持段短于 minHoldMs');
  }
  if (!(shot.startMs <= shot.anchorMs && shot.anchorMs <= shot.endMs)) {
    throw planError(label + ' 锚点必须落在镜头区间内');
  }
  if (!isFiniteNumber(shot.enterMs) || !(shot.enterMs >= 0)) throw planError(label + '.enterMs 非法');
  if (!isFiniteNumber(shot.exitMs) || !(shot.exitMs >= 0)) throw planError(label + '.exitMs 非法');
  if (!isFiniteNumber(shot.score) || !(shot.score > 0)) throw planError(label + '.score 必须为正数');
  const aim = shot.aim;
  if (!aim || typeof aim !== 'object' || Array.isArray(aim)) throw planError(label + '.aim 必须是对象');
  if (!isFiniteNumber(aim.x) || aim.x < 0 || aim.x > 1) throw planError(label + '.aim.x 必须在 [0,1]');
  if (!isFiniteNumber(aim.y) || aim.y < 0 || aim.y > 1) throw planError(label + '.aim.y 必须在 [0,1]');
}

function checkCamera(camera) {
  if (!camera || typeof camera !== 'object' || Array.isArray(camera)) throw planError('camera 必须是对象');
  if (!isFiniteNumber(camera.depth)) throw planError('camera.depth 必须为有限数');
  const park = camera.park;
  if (!park || typeof park !== 'object' || Array.isArray(park)) throw planError('camera.park 必须是对象');
  if (!isFiniteNumber(park.x) || !isFiniteNumber(park.y)) throw planError('camera.park 坐标必须为有限数');
}

function checkStats(stats, shotCount) {
  if (!stats || typeof stats !== 'object' || Array.isArray(stats)) throw planError('stats 必须是对象');
  for (let index = 0; index < STAT_KEYS.length; index += 1) {
    const key = STAT_KEYS[index];
    const value = stats[key];
    if (!isFiniteNumber(value) || value < 0) throw planError('stats.' + key + ' 必须为非负有限数');
  }
  if (stats.selectedCount !== shotCount) throw planError('stats.selectedCount 必须等于镜头数');
}

/**
 * 计划自检：检查规格 §3.3 的全部约束；失败抛出 code='E_PLAN_INVALID'。
 * @param {object} plan 运镜计划
 */
function assertPlan(plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw planError('plan 必须是对象');
  if (plan.revision !== 1) throw planError('revision 必须为 1');
  if (!isFiniteNumber(plan.durationMs) || plan.durationMs < 0) throw planError('durationMs 必须为非负有限数');
  if (!isFiniteNumber(plan.timelineShiftMs)) throw planError('timelineShiftMs 必须为有限数');
  const viewport = plan.viewport;
  if (!viewport || typeof viewport !== 'object' || Array.isArray(viewport)) throw planError('viewport 必须是对象');
  if (!isFiniteNumber(viewport.width) || !isFiniteNumber(viewport.height)) {
    throw planError('viewport 尺寸必须为有限数');
  }
  if (BASIS_VALUES.indexOf(plan.basis) < 0) throw planError('basis 非法');
  if (!Array.isArray(plan.shots)) throw planError('shots 必须是数组');

  const shots = plan.shots;
  for (let index = 0; index < shots.length; index += 1) {
    checkShot(shots[index], plan.durationMs, index, plan.basis);
  }
  if (shots.length === 0 && plan.basis !== 'none') throw planError('无镜头时 basis 必须为 none');
  if (shots.length > 0 && plan.basis === 'none') throw planError('basis 为 none 时不得有镜头');
  for (let index = 1; index < shots.length; index += 1) {
    const previous = shots[index - 1];
    const current = shots[index];
    if (!(current.startMs >= previous.startMs)) throw planError('shots 必须按 startMs 升序');
    const busyStart = current.startMs - current.enterMs;
    const busyEnd = previous.endMs + previous.exitMs;
    if (!(busyStart >= busyEnd + ANALYSIS.shotGapMs)) {
      throw planError('相邻镜头忙碌区间重叠或间隔不足 shotGapMs');
    }
  }
  checkCamera(plan.camera);
  checkStats(plan.stats, shots.length);
}

/* ------------------------------------------------------------------ *
 * 主流程
 * ------------------------------------------------------------------ */

/**
 * 分析轨迹事件并生成运镜计划（规格 §5）。
 * @param {object} options {events, meta, durationMs, timelineShiftMs, allowZoomMarks}
 * @returns {object} camera plan v1
 */
function analyze(options) {
  const input = readOptions(options);
  const mapped = mapEvents(input.events, input.shift, input.durationMs);
  const quietSpans = buildQuietSpans(mapped.points, input.durationMs);
  const evidenceList = collectEvidence(mapped.points, mapped.inputs, input.allowZoomMarks);

  let basis = 'none';
  let candidates = [];
  if (evidenceList.length > 0) {
    basis = 'actions';
    candidates = buildActionCandidates(evidenceList);
  } else if (quietSpans.length > 0) {
    basis = 'quiet';
    candidates = buildQuietCandidates(quietSpans);
  }

  const finalized = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = finalizeCandidate(candidates[index], input.durationMs);
    if (candidate) finalized.push(candidate);
  }
  const limited = limitCandidates(finalized);
  const scheduled = scheduleShots(sortForScheduling(limited));
  const shots = buildShots(scheduled);
  const finalBasis = shots.length === 0 ? 'none' : basis;

  const plan = {
    revision: 1,
    durationMs: input.durationMs,
    timelineShiftMs: input.shift,
    viewport: { width: input.viewport.width, height: input.viewport.height },
    basis: finalBasis,
    shots,
    camera: { depth: CAMERA.depth, park: { x: CAMERA.parkX, y: CAMERA.parkY } },
    stats: {
      pointerEvents: mapped.pointerEvents,
      buttonEvents: mapped.buttonEvents,
      keyEvents: mapped.keyEvents,
      evidenceCount: evidenceList.length,
      quietCount: quietSpans.length,
      candidateCount: limited.length,
      selectedCount: shots.length,
    },
  };
  assertPlan(plan);
  return plan;
}

module.exports = { analyze, assertPlan };
