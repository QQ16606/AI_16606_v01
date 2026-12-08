// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (c) 2026 ZCQ_12088016606

/*
 * FocusRig - 净室实现；依据 docs/净室重写/01-功能规格-冻结.md；GPL-3.0-or-later。
 *
 * 分析引擎 · 全局加权区间调度（规格 §5.5）。
 * 输入：按调度键排序后的候选镜头；输出：互不冲突、总显著度最大的镜头子集。
 */

'use strict';

const { ANALYSIS } = require('../config');

function compareClass(a, b) {
  if (a.class < b.class) return -1;
  if (a.class > b.class) return 1;
  return 0;
}

/**
 * p(i)：满足 busyEnd + shotGapMs ≤ busyStart 的最大 j（j < i）。
 * 候选按 busyEnd 升序排列，可二分查找。
 */
function lastCompatible(candidates, index) {
  const limit = candidates[index].busyStart - ANALYSIS.shotGapMs;
  let low = 0;
  let high = index - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (candidates[middle].busyEnd <= limit) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}

/** 显著度降序、atMs 升序的确定性比较。 */
function compareByScore(a, b) {
  return (
    (b.score - a.score) ||
    (a.atMs - b.atMs) ||
    (a.busyEnd - b.busyEnd) ||
    (a.busyStart - b.busyStart) ||
    (a.aim.x - b.aim.x) ||
    (a.aim.y - b.aim.y) ||
    compareClass(a, b)
  );
}

/** 输出前按 startMs 升序的确定性比较。 */
function compareByStart(a, b) {
  return (
    (a.startMs - b.startMs) ||
    (a.atMs - b.atMs) ||
    (a.busyEnd - b.busyEnd) ||
    (a.busyStart - b.busyStart) ||
    (a.aim.x - b.aim.x) ||
    (a.aim.y - b.aim.y) ||
    compareClass(a, b)
  );
}

/**
 * 全局加权区间调度（规格 §5.5）。
 * @param {Array} candidates 已按 (busyEnd, busyStart, atMs, aim.x, aim.y, class) 升序
 * @returns {Array} 选中候选，按 startMs 升序
 */
function scheduleShots(candidates) {
  const count = candidates.length;
  if (count === 0) return [];
  const best = new Array(count);
  const picked = new Array(count);
  const previous = new Array(count);

  for (let index = 0; index < count; index += 1) {
    const compatible = lastCompatible(candidates, index);
    const take = (compatible >= 0 ? best[compatible] : 0) + candidates[index].score;
    const skip = index > 0 ? best[index - 1] : 0;
    if (take > skip + 1e-9) {
      best[index] = take;
      picked[index] = true;
      previous[index] = compatible;
    } else {
      // 同分不取：偏好更少镜头、更早候选。
      best[index] = skip;
      picked[index] = false;
      previous[index] = -1;
    }
  }

  const selected = [];
  let index = count - 1;
  while (index >= 0) {
    if (picked[index]) {
      selected.push(candidates[index]);
      index = previous[index];
    } else {
      index -= 1;
    }
  }
  selected.reverse();

  let output = selected;
  if (output.length > ANALYSIS.maxShots) {
    output = output.slice().sort(compareByScore).slice(0, ANALYSIS.maxShots);
  }
  output.sort(compareByStart);
  return output;
}

module.exports = { scheduleShots };
