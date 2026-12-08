// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (c) 2026 ZCQ_12088016606

/*
 * FocusRig - 净室实现；依据 docs/净室重写/01-功能规格-冻结.md；GPL-3.0-or-later。
 *
 * 分析引擎 · 动作证据状态机（规格 §5.3）。
 * 输入：按键/鼠标键边沿事件与指针采样；输出：动作证据列表。
 */

'use strict';

const { ANALYSIS } = require('../config');

/** 证据对象：class 为证据类别，score/holdMs 来自冻结参数。 */
function makeEvidence(name, atMs, aim) {
  return {
    class: name,
    atMs,
    aim: { x: aim.x, y: aim.y },
    score: ANALYSIS.scores[name],
    holdMs: ANALYSIS.holds[name],
  };
}

/** 首个 time ≥ 目标值的下标（指针采样按 time 非降序）。 */
function lowerBoundByTime(points, target) {
  let low = 0;
  let high = points.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (points[middle].time < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** 按下到抬起之间（含两端）指针相对按下点的最大位移。 */
function maxDragDistance(points, down, upTime) {
  let start = lowerBoundByTime(points, down.time);
  let maxSquared = 0;
  for (let index = start; index < points.length; index += 1) {
    const point = points[index];
    if (point.time > upTime) break;
    const dx = point.x - down.x;
    const dy = point.y - down.y;
    const squared = dx * dx + dy * dy;
    if (squared > maxSquared) maxSquared = squared;
  }
  return Math.sqrt(maxSquared);
}

/**
 * 双击合并：仅针对 tap 证据，按时间升序相邻配对；
 * 间隔 ≤ tapPairGapMs 且距离 ≤ tapPairRadius 时合并为一条 double，两个 tap 都被消耗。
 */
function mergeTapPairs(evidenceList) {
  const taps = evidenceList
    .map((item, index) => ({ item, index }))
    .filter((entry) => entry.item.class === 'tap')
    .sort((a, b) => (a.item.atMs - b.item.atMs) || (a.index - b.index));
  const consumed = new Set();
  const merged = [];
  let index = 0;
  while (index < taps.length) {
    if (index + 1 < taps.length) {
      const current = taps[index].item;
      const next = taps[index + 1].item;
      const gap = next.atMs - current.atMs;
      const dx = next.aim.x - current.aim.x;
      const dy = next.aim.y - current.aim.y;
      const distance = Math.sqrt(dx * dx + dy * dy);
      if (gap <= ANALYSIS.tapPairGapMs && distance <= ANALYSIS.tapPairRadius) {
        merged.push(
          makeEvidence('double', current.atMs, {
            x: (current.aim.x + next.aim.x) / 2,
            y: (current.aim.y + next.aim.y) / 2,
          })
        );
        consumed.add(taps[index].index);
        consumed.add(taps[index + 1].index);
        index += 2;
        continue;
      }
    }
    index += 1;
  }
  const result = [];
  for (let position = 0; position < evidenceList.length; position += 1) {
    if (!consumed.has(position)) result.push(evidenceList[position]);
  }
  return result.concat(merged);
}

/**
 * 遍历按键/鼠标键事件，产出动作证据（规格 §5.3）。
 * @param {Array} points 指针采样，按 time 非降序
 * @param {Array} inputs 按键/鼠标键事件，按 time 非降序
 * @param {boolean} allowZoomMarks 是否允许 W 标记
 * @returns {Array} 证据列表
 */
function collectEvidence(points, inputs, allowZoomMarks) {
  const evidence = [];
  const push = (name, atMs, aim) => evidence.push(makeEvidence(name, atMs, aim));
  let pendingPrimary = null;
  let lastSecondaryDown = null;
  let lastMiddleDown = null;
  let lastMarkDown = null;

  for (let index = 0; index < inputs.length; index += 1) {
    const input = inputs[index];
    if (input.kind === 'button') {
      if (input.button === 'primary') {
        if (input.phase === 'down') {
          // 旧按下缺少抬起：按长按降级关闭，再记录新的按下。
          if (pendingPrimary) push('press', pendingPrimary.time, pendingPrimary);
          pendingPrimary = { time: input.time, x: input.x, y: input.y };
        } else if (pendingPrimary) {
          const pressMs = input.time - pendingPrimary.time;
          const drag = maxDragDistance(points, pendingPrimary, input.time);
          if (drag > ANALYSIS.dragCancelRadius) {
            // 拖动：按下期间位移超过取消半径，不产生动作证据（规格 §13.1 验收项 4）。
          } else if (pressMs <= ANALYSIS.tapMaxHoldMs) {
            push('tap', pendingPrimary.time, pendingPrimary);
          } else {
            push('press', pendingPrimary.time, pendingPrimary);
          }
          pendingPrimary = null;
        }
      } else if (input.phase === 'down') {
        if (input.button === 'secondary') {
          if (lastSecondaryDown === null || input.time - lastSecondaryDown >= ANALYSIS.buttonDebounceMs) {
            lastSecondaryDown = input.time;
            push('secondary', input.time, input);
          }
        } else if (input.button === 'middle') {
          if (lastMiddleDown === null || input.time - lastMiddleDown >= ANALYSIS.buttonDebounceMs) {
            lastMiddleDown = input.time;
            push('middle', input.time, input);
          }
        }
      }
    } else if (input.kind === 'key') {
      if (allowZoomMarks && input.key === 'KeyW' && input.phase === 'down') {
        if (lastMarkDown === null || input.time - lastMarkDown >= ANALYSIS.markDebounceMs) {
          lastMarkDown = input.time;
          push('mark', input.time, input);
        }
      }
    }
  }
  if (pendingPrimary) push('press', pendingPrimary.time, pendingPrimary);
  return mergeTapPairs(evidence);
}

module.exports = { collectEvidence };
