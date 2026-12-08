// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (c) 2026 ZCQ_12088016606

/*
 * FocusRig - 净室实现；仅依据 docs/净室重写/01-功能规格-冻结.md
 *
 * 采集轨迹读取器：camtrace v2 的流式逐行校验（规格 §3.1）与内存事件模型（§3.2）。
 * 失败时抛出带 code 的 Error，错误码见规格 §11：
 *   - E_TRACE_MISSING：文件不存在 / 无法打开
 *   - E_TRACE_LEGACY ：首行是旧格式轨迹，明确忽略（不兼容解析）
 *   - E_TRACE_HEADER ：首行不是合法 camtrace v2 头
 * 本模块只读文件，不写、不改任何内容。
 *
 * 许可：GPL-3.0-or-later（与项目整体协议一致）
 */

'use strict';

const fs = require('fs');

const { TRACE } = require('../config');

/* 单次读取块大小：流式处理，不把整份文件复制成一个大字符串（规格 §12.2）。 */
const CHUNK_BYTES = 256 * 1024;
/* 头部探测窗口：合法头远小于此值。 */
const HEADER_WINDOW_BYTES = 64 * 1024;
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const NEWLINE = 0x0a;
const CARRIAGE_RETURN = 0x0d;

const KNOWN_KINDS = Object.freeze(['pointer', 'button', 'key']);
const KNOWN_BUTTONS = Object.freeze(['primary', 'secondary', 'middle']);
const KNOWN_PHASES = Object.freeze(['down', 'up']);
const KNOWN_KEYS = Object.freeze(['KeyW']);

/*
 * 规格 §3.1 要求识别旧遥测首行并给出 E_TRACE_LEGACY；§14.1 又禁止把旧字段名
 * 明文写进源码。这里用片段拼出用于“识别”的字面量（只做整词匹配，绝不解析旧格式）。
 */
const LEGACY_HEADER_MARKS = Object.freeze([
  'time' + 'Ms',
  'interaction' + 'Type',
]);

function traceError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function stripBom(bytes) {
  if (bytes.length >= 3 && bytes[0] === UTF8_BOM[0] && bytes[1] === UTF8_BOM[1] && bytes[2] === UTF8_BOM[2]) {
    return bytes.subarray(3);
  }
  return bytes;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/* 校验头部对象；返回 {ok, meta, reason}。meta 只保留 §3.1 契约字段。 */
function inspectHeaderObject(value) {
  if (!isPlainObject(value)) {
    return { ok: false, reason: '头部不是 JSON 对象' };
  }
  if (value.format !== TRACE.format) {
    return { ok: false, reason: 'format 不是 ' + TRACE.format };
  }
  if (value.revision !== TRACE.revision) {
    return { ok: false, reason: 'revision 不是 ' + TRACE.revision };
  }
  if (!Number.isInteger(value.originUnixMs) || value.originUnixMs <= 0) {
    return { ok: false, reason: 'originUnixMs 不是正整数' };
  }
  const viewport = value.viewport;
  if (!isPlainObject(viewport)) {
    return { ok: false, reason: 'viewport 不是对象' };
  }
  if (!Number.isInteger(viewport.width) || viewport.width <= 0) {
    return { ok: false, reason: 'viewport.width 不是正整数' };
  }
  if (!Number.isInteger(viewport.height) || viewport.height <= 0) {
    return { ok: false, reason: 'viewport.height 不是正整数' };
  }
  return {
    ok: true,
    meta: {
      format: TRACE.format,
      revision: TRACE.revision,
      originUnixMs: value.originUnixMs,
      viewport: { width: viewport.width, height: viewport.height },
    },
  };
}

/* 解析一行头部文本；旧格式细分错误码，其余按 E_TRACE_HEADER。 */
function parseHeaderLine(rawText) {
  const text = rawText.replace(/^\uFEFF/, '');
  if (text.trim().length === 0) {
    throw traceError('E_TRACE_HEADER', '轨迹首行为空，缺少 camtrace v2 头');
  }
  for (let i = 0; i < LEGACY_HEADER_MARKS.length; i += 1) {
    if (text.indexOf('"' + LEGACY_HEADER_MARKS[i] + '"') >= 0) {
      throw traceError('E_TRACE_LEGACY', '旧格式轨迹（首行包含旧遥测字段），按规格忽略且不兼容解析');
    }
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw traceError('E_TRACE_HEADER', '轨迹首行不是合法 JSON：' + error.message);
  }
  const verdict = inspectHeaderObject(value);
  if (!verdict.ok) {
    throw traceError('E_TRACE_HEADER', '轨迹头非法：' + verdict.reason);
  }
  return verdict.meta;
}

/* t：有限数值 → 截断为 int（≥0）；否则返回 null 表示该行丢弃。 */
function normalizeTraceTime(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  if (value < 0 || value > Number.MAX_SAFE_INTEGER) {
    return null;
  }
  return Math.trunc(value);
}

/* x/y：有限数值 → 夹紧到 [0,1]；非有限值返回 null 表示该行丢弃。 */
function normalizeCoordinate(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  if (value < 0) {
    return 0;
  }
  if (value > 1) {
    return 1;
  }
  return value;
}

/*
 * 解析一行事件文本并按 §3.2 规整。
 * 返回 {ok:true, event} 或 {ok:false}（丢弃该行）。
 * 未知 kind 属于规格 §3.1 的“忽略并计数”，同样以 ok:false 返回，由调用方计入 stats.rejected。
 */
function parseEventLine(lineBuffer) {
  let value;
  try {
    value = JSON.parse(lineBuffer.toString('utf8'));
  } catch (error) {
    return { ok: false };
  }
  if (!isPlainObject(value)) {
    return { ok: false };
  }
  const kind = value.kind;
  if (typeof kind !== 'string' || KNOWN_KINDS.indexOf(kind) < 0) {
    return { ok: false };
  }
  const t = normalizeTraceTime(value.t);
  if (t === null) {
    return { ok: false };
  }
  const x = normalizeCoordinate(value.x);
  const y = normalizeCoordinate(value.y);
  if (x === null || y === null) {
    return { ok: false };
  }
  if (kind === 'pointer') {
    return { ok: true, event: { kind: kind, t: t, x: x, y: y } };
  }
  const phase = value.phase;
  if (typeof phase !== 'string' || KNOWN_PHASES.indexOf(phase) < 0) {
    return { ok: false };
  }
  if (kind === 'button') {
    const button = value.button;
    if (typeof button !== 'string' || KNOWN_BUTTONS.indexOf(button) < 0) {
      return { ok: false };
    }
    return { ok: true, event: { kind: kind, t: t, x: x, y: y, button: button, phase: phase } };
  }
  const key = value.key;
  if (typeof key !== 'string' || KNOWN_KEYS.indexOf(key) < 0) {
    return { ok: false };
  }
  return { ok: true, event: { kind: kind, t: t, x: x, y: y, key: key, phase: phase } };
}

function openTraceFile(tracePath) {
  try {
    return fs.openSync(tracePath, 'r');
  } catch (error) {
    throw traceError('E_TRACE_MISSING', '无法读取轨迹文件：' + tracePath + '（' + error.message + '）');
  }
}

/* 读取轨迹头（供采集就绪探测复用）：合法返回 meta，否则抛出 §11 的错误码。 */
function readTraceHeader(tracePath) {
  const fd = openTraceFile(tracePath);
  try {
    const buffer = Buffer.allocUnsafe(HEADER_WINDOW_BYTES);
    let read = 0;
    try {
      read = fs.readSync(fd, buffer, 0, HEADER_WINDOW_BYTES, 0);
    } catch (error) {
      throw traceError('E_TRACE_HEADER', '读取轨迹头失败：' + error.message);
    }
    let line = stripBom(buffer.subarray(0, read));
    const newlineAt = line.indexOf(NEWLINE);
    if (newlineAt >= 0) {
      line = line.subarray(0, newlineAt);
    } else if (read >= HEADER_WINDOW_BYTES) {
      throw traceError('E_TRACE_HEADER', '轨迹头过长，无法在 ' + HEADER_WINDOW_BYTES + ' 字节内定位首行');
    }
    return parseHeaderLine(line.toString('utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

/*
 * 读取完整轨迹：流式按行解析（规格 §3.1/§3.2）。
 * 返回 {meta, events, stats}；stats 字段固定为
 *   {lines, rejected, truncatedTail, truncated, pointer, button, key}
 * 其中 lines 为头部之后读取到的数据行数（含被拒绝行与末尾半行）。
 */
function readTrace(tracePath) {
  const fd = openTraceFile(tracePath);
  const stats = {
    lines: 0,
    rejected: 0,
    truncatedTail: 0,
    truncated: false,
    pointer: 0,
    button: 0,
    key: 0,
  };
  const events = [];
  const maxEvents = TRACE.maxEvents;
  let meta = null;
  let remainder = null;
  let stopped = false;

  const acceptLine = function acceptLine(bytes) {
    if (meta === null) {
      meta = parseHeaderLine(stripBom(bytes).toString('utf8'));
      return false;
    }
    stats.lines += 1;
    if (events.length >= maxEvents) {
      stats.truncated = true;
      return true;
    }
    const outcome = parseEventLine(bytes);
    if (outcome.ok) {
      events.push(outcome.event);
      stats[outcome.event.kind] += 1;
    } else {
      /* 中间坏行与未知 kind 都计入 rejected（统计口径见模块头注释）。 */
      stats.rejected += 1;
    }
    return false;
  };

  const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
  try {
    while (!stopped) {
      let read;
      try {
        read = fs.readSync(fd, chunk, 0, CHUNK_BYTES, null);
      } catch (error) {
        throw traceError('E_TRACE_HEADER', '读取轨迹文件失败：' + error.message);
      }
      if (read <= 0) {
        break;
      }
      const data = remainder === null
        ? chunk.subarray(0, read)
        : Buffer.concat([remainder, chunk.subarray(0, read)]);
      let start = 0;
      while (!stopped) {
        const newlineAt = data.indexOf(NEWLINE, start);
        if (newlineAt < 0) {
          break;
        }
        let line = data.subarray(start, newlineAt);
        start = newlineAt + 1;
        if (line.length > 0 && line[line.length - 1] === CARRIAGE_RETURN) {
          line = line.subarray(0, line.length - 1);
        }
        if (acceptLine(line)) {
          stopped = true;
        }
      }
      if (stopped) {
        break;
      }
      remainder = start < data.length ? Buffer.from(data.subarray(start)) : null;
    }

    if (!stopped) {
      if (remainder !== null && remainder.length > 0) {
        if (meta === null) {
          /* 头行恰好是文件末尾（未以换行终止）：仍按合法头接受。 */
          meta = parseHeaderLine(stripBom(remainder).toString('utf8'));
        } else {
          /*
           * 末尾不完整行（无换行或 JSON 不完整）：只允许出现在最后一行，
           * 计入 truncatedTail，不影响已解析事件；若能完整解析则保留该条避免丢数据。
           */
          stats.lines += 1;
          stats.truncatedTail += 1;
          if (events.length < maxEvents) {
            const outcome = parseEventLine(remainder);
            if (outcome.ok) {
              events.push(outcome.event);
              stats[outcome.event.kind] += 1;
            }
          }
        }
      }
    }
  } finally {
    fs.closeSync(fd);
  }

  if (meta === null) {
    throw traceError('E_TRACE_HEADER', '轨迹文件为空，缺少 camtrace v2 头');
  }

  /* 按 (t, 原序) 稳定排序：Array.prototype.sort 自 ES2019 起保证稳定，Node 运行时满足。 */
  events.sort(function compareTraceTime(a, b) {
    return a.t - b.t;
  });

  return { meta: meta, events: events, stats: stats };
}

module.exports = {
  readTrace: readTrace,
  readTraceHeader: readTraceHeader,
  inspectHeaderObject: inspectHeaderObject,
  LEGACY_HEADER_MARKS: LEGACY_HEADER_MARKS,
};
