// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (c) 2026 ZCQ_12088016606

/*
 * FocusRig - 净室实现；依据 docs/净室重写/01-功能规格-冻结.md；GPL-3.0-or-later。
 *
 * 分析引擎 · 等距网格运动场与滞回静止场（规格 §5.2）。
 * 输入：按轨迹时刻升序排列的指针采样（内部字段 videoT/time/x/y/order）。
 * 输出：静止场候选原料（锚点、代表点、显著度、时长）。
 */

'use strict';

const { ANALYSIS } = require('../config');

/** 数值夹紧。 */
function clamp(value, min, max) {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/** 已排序数组的中位数（偶数个取中间两数平均）。 */
function medianOfSorted(sorted) {
  const size = sorted.length;
  const middle = Math.floor(size / 2);
  if (size % 2 === 1) return sorted[middle];
  return (sorted[middle - 1] + sorted[middle]) / 2;
}

/** 分量中位数：x、y 各自独立排序后取中位。 */
function componentMedian(samples) {
  const xs = new Array(samples.length);
  const ys = new Array(samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    xs[index] = samples[index].x;
    ys[index] = samples[index].y;
  }
  xs.sort((a, b) => a - b);
  ys.sort((a, b) => a - b);
  return { x: medianOfSorted(xs), y: medianOfSorted(ys) };
}

/**
 * 等距网格原始位置：对每个网格时刻取「videoT ≤ g_k 的最后一个指针事件」；
 * 不存在或该事件距 g_k 超过 gapToleranceMs 时该点无效（null）。
 */
function buildRawField(points, durationMs) {
  const step = ANALYSIS.gridMs;
  const count = Math.floor(durationMs / step) + 1;
  const raw = new Array(count);
  let cursor = 0;
  for (let k = 0; k < count; k += 1) {
    const at = k * step;
    while (cursor < points.length && points[cursor].videoT <= at) cursor += 1;
    if (cursor === 0) {
      raw[k] = null;
      continue;
    }
    const sample = points[cursor - 1];
    if (at - sample.videoT > ANALYSIS.gapToleranceMs) {
      raw[k] = null;
      continue;
    }
    raw[k] = { x: sample.x, y: sample.y };
  }
  return raw;
}

/**
 * 平滑与速度：连续网格点按 sm = smoothing*raw + (1-smoothing)*sm_prev；
 * 不连续处重置并令该点速度为 null。速度单位为归一化屏幕宽度/秒。
 */
function buildSpeedField(raw) {
  const count = raw.length;
  const smooth = new Array(count);
  const speed = new Array(count);
  const factor = ANALYSIS.smoothing;
  const seconds = ANALYSIS.gridMs / 1000;
  for (let k = 0; k < count; k += 1) {
    const current = raw[k];
    if (!current) {
      smooth[k] = null;
      speed[k] = null;
      continue;
    }
    const previous = k > 0 ? smooth[k - 1] : null;
    if (!previous) {
      smooth[k] = { x: current.x, y: current.y };
      speed[k] = null;
      continue;
    }
    const point = {
      x: factor * current.x + (1 - factor) * previous.x,
      y: factor * current.y + (1 - factor) * previous.y,
    };
    smooth[k] = point;
    const dx = point.x - previous.x;
    const dy = point.y - previous.y;
    speed[k] = Math.sqrt(dx * dx + dy * dy) / seconds;
  }
  return speed;
}

/** 滞回状态机：moving/still 两态，产出静止段网格区间 [startIdx, endIdx]。 */
function findStillSpans(speed) {
  const spans = [];
  let state = 'moving';
  let stillRun = 0;
  let spanStart = -1;
  let lastValid = -1;

  const close = (endIdx) => {
    if (spanStart >= 0 && endIdx >= spanStart) spans.push({ startIdx: spanStart, endIdx });
    spanStart = -1;
  };

  for (let k = 0; k < speed.length; k += 1) {
    const value = speed[k];
    if (value !== null) lastValid = k;
    if (value === null) {
      if (state === 'still') {
        close(k - 1);
        state = 'moving';
      }
      stillRun = 0;
      continue;
    }
    if (state === 'moving') {
      if (value <= ANALYSIS.stillEnterSpeed) stillRun += 1;
      else stillRun = 0;
      if (stillRun >= ANALYSIS.settleTicks) {
        state = 'still';
        spanStart = k - ANALYSIS.settleTicks + 1;
      }
    } else if (value >= ANALYSIS.stillExitSpeed) {
      close(k - 1);
      state = 'moving';
      stillRun = 0;
    }
  }
  if (state === 'still') {
    close(lastValid >= spanStart ? lastValid : spanStart);
  }
  return spans;
}

/** 静止段显著度：按时长在 [quietMinMs, quietMaxMs] 上线性映射。 */
function scoreFor(lenMs) {
  const range = ANALYSIS.quietMaxMs - ANALYSIS.quietMinMs;
  const ratio = clamp((lenMs - ANALYSIS.quietMinMs) / range, 0, 1);
  return ANALYSIS.quietMinScore + (ANALYSIS.quietMaxScore - ANALYSIS.quietMinScore) * ratio;
}

/** 锚点时间权重：越接近完全静止权重越大，下限 0.001；速度无效时按 0.001 参与计算。 */
function factorFor(value) {
  const speed = value === null ? 0.001 : value;
  const factor = ANALYSIS.stillExitSpeed - speed;
  return factor > 0.001 ? factor : 0.001;
}

/**
 * 生成静止场候选原料（规格 §5.2）。
 * @param {Array} points 指针采样，按 videoT 升序；元素 {videoT,time,x,y,order}
 * @param {number} durationMs 视频时长
 * @returns {Array} 元素 {anchorMs, aim:{x,y}, score, lenMs}
 */
function buildQuietSpans(points, durationMs) {
  const step = ANALYSIS.gridMs;
  const raw = buildRawField(points, durationMs);
  const speed = buildSpeedField(raw);
  const stillSpans = findStillSpans(speed);
  const quiet = [];
  let sampleCursor = 0;

  for (let index = 0; index < stillSpans.length; index += 1) {
    const span = stillSpans[index];
    const lenMs = (span.endIdx - span.startIdx + 1) * step;
    if (lenMs < ANALYSIS.quietMinMs || lenMs > ANALYSIS.quietMaxMs) continue;
    const gridStart = span.startIdx * step;
    const gridEnd = span.endIdx * step;
    while (sampleCursor < points.length && points[sampleCursor].videoT < gridStart) sampleCursor += 1;
    let endCursor = sampleCursor;
    while (endCursor < points.length && points[endCursor].videoT <= gridEnd) endCursor += 1;
    if (endCursor - sampleCursor < 2) continue;
    const samples = points.slice(sampleCursor, endCursor);
    const aim = componentMedian(samples);
    let momentSum = 0;
    let factorSum = 0;
    for (let k = span.startIdx; k <= span.endIdx; k += 1) {
      const factor = factorFor(speed[k]);
      momentSum += k * step * factor;
      factorSum += factor;
    }
    const anchor = clamp(Math.round(momentSum / factorSum), gridStart, gridEnd);
    quiet.push({ anchorMs: anchor, aim: { x: aim.x, y: aim.y }, score: scoreFor(lenMs), lenMs });
  }

  if (quiet.length > ANALYSIS.maxCandidates) {
    const decorated = quiet.map((item, index) => ({ item, index }));
    decorated.sort((a, b) => {
      const byScore = b.item.score - a.item.score;
      if (byScore !== 0) return byScore;
      const byAnchor = a.item.anchorMs - b.item.anchorMs;
      if (byAnchor !== 0) return byAnchor;
      return a.index - b.index;
    });
    return decorated.slice(0, ANALYSIS.maxCandidates).map((entry) => entry.item);
  }
  return quiet;
}

module.exports = { buildQuietSpans };
