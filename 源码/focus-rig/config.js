// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (c) 2026 ZCQ_12088016606

/*
 * FocusRig - 净室采集/运镜/出片引擎
 * 仅依据 docs/净室重写/01-功能规格-冻结.md 实现。
 *
 * 本文件是全部可调参数的唯一来源（规格 §10）。业务模块不得就地写魔法数。
 *
 * 许可：GPL-3.0-or-later（与项目整体协议一致）
 */

'use strict';

const TRACE = Object.freeze({
  format: 'focus-rig-trace',
  revision: 2,
  pollMs: 20,
  flushMs: 120,
  flushBytes: 8192,
  readyTimeoutMs: 8000,
  stopWaitMs: 1500,
  maxEvents: 2000000,
});

const ANALYSIS = Object.freeze({
  gridMs: 40,
  gapToleranceMs: 500,
  smoothing: 0.4,
  settleTicks: 3,
  stillEnterSpeed: 0.06,
  stillExitSpeed: 0.18,
  quietMinMs: 500,
  quietMaxMs: 3000,
  videoTimeLeadMs: 250,
  tapMaxHoldMs: 450,
  tapPairGapMs: 450,
  tapPairRadius: 0.055,
  markDebounceMs: 200,
  buttonDebounceMs: 200,
  dragCancelRadius: 0.04,
  quietMinScore: 0.55,
  quietMaxScore: 1.0,
  quietHoldFactor: 0.8,
  quietHoldMinMs: 850,
  quietHoldMaxMs: 1800,
  preHoldMs: 350,
  enterMs: 650,
  exitMs: 750,
  shotGapMs: 300,
  minHoldMs: 600,
  maxShots: 64,
  maxCandidates: 600,
  scores: Object.freeze({
    tap: 1.0,
    double: 1.7,
    secondary: 0.85,
    middle: 0.75,
    press: 0.55,
    mark: 1.1,
  }),
  holds: Object.freeze({
    tap: 1150,
    double: 1600,
    secondary: 1000,
    middle: 1000,
    press: 900,
    mark: 1100,
  }),
});

const CAMERA = Object.freeze({
  depth: 2.2,
  parkX: 0.5,
  parkY: 0.5,
  minFps: 1,
  maxFps: 240,
  defaultFps: 30,
  cfrSlack: 0.05,
});

const RENDER = Object.freeze({
  stallWarnMs: 60000,
  stallKillMs: 300000,
  minFreeGB: 2.0,
  progressEveryMs: 10000,
  diskPollMs: 10000,
  encoder: Object.freeze({
    codec: 'libx264',
    preset: 'ultrafast',
    crf: 20,
    pixFmt: 'yuv420p',
  }),
  containerFlags: '+frag_keyframe+empty_moov+default_base_moof',
  audio: Object.freeze({
    copyCodecs: Object.freeze(['aac', 'mp3', 'ac3', 'eac3', 'alac']),
    transcodeBitrate: '192k',
    primingSamples: 1024,
  }),
  probeTimeoutMs: 20000,
  probeAttempts: 3,
  probeRetryBaseMs: 400,
  headDecodeSeconds: 2,
});

const EXPORT = Object.freeze({
  maxAttempts: 5,
  recoveryDelayMs: 4000,
  busyRetryMs: 60000,
  driftBaseMs: 1500,
  driftCapRatio: 0.01,
  estimateSpaceRatio: 1.1,
  minSalvageBytes: 1048576,
  minSalvageDurationMs: 1000,
});

module.exports = { TRACE, ANALYSIS, CAMERA, RENDER, EXPORT };
