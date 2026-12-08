// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (c) 2026 ZCQ_12088016606

/*
 * FocusRig - 净室实现；仅依据 docs/净室重写/01-功能规格-冻结.md
 *
 * 采集会话生命周期（规格 §4 与附录 A）：
 *   - 把 collector.ps1 / collector.cs 复制到 userData 下的固定文件名后运行；
 *   - 按 §4.1 的命令行启动 powershell.exe，按 §4.2 构建子进程环境；
 *   - 就绪探测（读取轨迹头 originUnixMs）、停止/强杀、退出码与输出尾部日志。
 * 采集器只读输入状态，不接触录制链路，也不改变录制参数。
 *
 * 许可：GPL-3.0-or-later（与项目整体协议一致）
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const { TRACE } = require('../config');
const { readTraceHeader } = require('./trace-reader');

/* 源脚本名（本目录，只读）与 userData 下的固定运行时文件名。 */
const SOURCE_SCRIPT_NAMES = Object.freeze({
  collector: 'collector.ps1',
  helper: 'collector.cs',
});
const RUNTIME_SCRIPT_NAMES = Object.freeze({
  collector: 'focus-rig-collector.ps1',
  helper: 'focus-rig-pointer.cs',
});

const POWERSHELL_EXE = 'powershell.exe';
const READY_POLL_MS = 40;
/* 受限环境下管道不可用时，退回这两个日志文件记录 stdout/stderr 尾部。 */
const OUTPUT_LOG_NAMES = Object.freeze({
  stdout: 'focus-rig-collector.out.log',
  stderr: 'focus-rig-collector.err.log',
});
/* 规格 §4.2：Windows 环境块上限约 32K；超过 28,000 字符时按值长度裁剪。 */
const ENV_BLOCK_LIMIT = 28000;
/* 规格 §4.2：必须剔除的 Electron 注入变量。 */
const ELECTRON_INJECTED_VARIABLES = Object.freeze([
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ASAR',
  'ELECTRON_NO_ATTACH_CONSOLE',
]);
/* 规格 §4.2：裁剪时保留系统与编译器必需项（按大写比较）。 */
const ESSENTIAL_ENV_NAMES = Object.freeze([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'SYSTEMDRIVE',
  'USERNAME',
  'USERDOMAIN',
  'COMPUTERNAME',
  'ALLUSERSPROFILE',
  'PUBLIC',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'COMMONPROGRAMW6432',
  'OS',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER',
  'NUMBER_OF_PROCESSORS',
  'PSMODULEPATH',
]);

const OUTPUT_TAIL_CHARS = 2000;

function delay(milliseconds) {
  return new Promise(function wait(resolve) {
    /* 定时器必须保持引用：就绪等待依赖它推进轮询，不能被事件循环提前丢弃。 */
    setTimeout(resolve, milliseconds);
  });
}

/* 日志适配：接受函数式或对象式 logger，任何日志异常都不得影响采集。 */
function createLogSink(log) {
  return function emit(level, message) {
    const text = '[focus-rig.capture] ' + String(message);
    try {
      if (typeof log === 'function') {
        if (log.length >= 2) {
          log(level, text);
        } else {
          log(text);
        }
        return;
      }
      if (log && typeof log === 'object') {
        let writer = null;
        if (level === 'error') {
          writer = log.error || log.warn || log.info;
        } else if (level === 'warn') {
          writer = log.warn || log.info || log.log;
        } else {
          writer = log.info || log.log;
        }
        if (typeof writer === 'function') {
          writer.call(log, text);
        }
      }
    } catch (error) {
      /* 日志失败必须静默：采集流程优先。 */
    }
  };
}

/* Windows 环境块估算：KEY=VALUE 加一个终止符，按字符计（规格 §4.2）。 */
function measureEnvChars(environment) {
  let chars = 0;
  const keys = Object.keys(environment);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    chars += key.length + environment[key].length + 1;
  }
  return chars;
}

/*
 * 构建采集子进程环境（规格 §4.2）：
 *   全量继承 → 剔除 Electron 注入变量 → 超过 28,000 字符时按“值长度从大到小”
 *   删除非必需变量，保留系统/编译器必需项。
 * 返回 {env, sizeBefore, sizeAfter, removed, injected}，供调用方记录日志。
 */
function buildCollectorEnv(baseEnvironment) {
  const source = baseEnvironment || process.env || {};
  const environment = {};
  const injected = [];
  const sourceKeys = Object.keys(source);
  for (let i = 0; i < sourceKeys.length; i += 1) {
    const key = sourceKeys[i];
    const value = source[key];
    if (value === undefined || value === null) {
      continue;
    }
    if (ELECTRON_INJECTED_VARIABLES.indexOf(key) >= 0) {
      injected.push(key);
      continue;
    }
    environment[key] = String(value);
  }

  const essential = {};
  for (let i = 0; i < ESSENTIAL_ENV_NAMES.length; i += 1) {
    essential[ESSENTIAL_ENV_NAMES[i]] = true;
  }

  let size = measureEnvChars(environment);
  const sizeBefore = size;
  const removed = [];
  if (size > ENV_BLOCK_LIMIT) {
    const droppable = Object.keys(environment).filter(function keepEssential(key) {
      return essential[key.toUpperCase()] !== true;
    });
    droppable.sort(function byValueLengthThenName(a, b) {
      const lengthDiff = environment[b].length - environment[a].length;
      if (lengthDiff !== 0) {
        return lengthDiff;
      }
      return a < b ? -1 : (a > b ? 1 : 0);
    });
    for (let i = 0; i < droppable.length && size > ENV_BLOCK_LIMIT; i += 1) {
      const key = droppable[i];
      size -= key.length + environment[key].length + 1;
      delete environment[key];
      removed.push(key);
    }
  }

  return {
    env: environment,
    sizeBefore: sizeBefore,
    sizeAfter: size,
    removed: removed,
    injected: injected,
  };
}

function countNonAsciiBytes(bytes) {
  let count = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] > 0x7f) {
      count += 1;
    }
  }
  return count;
}

function appendTail(previous, chunk) {
  const combined = previous + chunk;
  if (combined.length > OUTPUT_TAIL_CHARS) {
    return combined.slice(-OUTPUT_TAIL_CHARS);
  }
  return combined;
}

/*
 * 创建采集控制器（规格 §4.3 / 附录 A）。
 * begin 与附录签名一致为同步返回 {ok, captureId}；已有会话时先同步强杀旧进程。
 * awaitReady / stop 返回 Promise；kill / isRunning 同步。
 */
function createCaptureController(options) {
  const settings = options || {};
  const emit = createLogSink(settings.log);
  let userDataDir = settings.userDataDir;
  if (typeof userDataDir !== 'string' || userDataDir.length === 0) {
    userDataDir = path.join(os.tmpdir(), 'focus-rig');
  }
  userDataDir = path.resolve(userDataDir);

  let session = null;
  let captureSequence = 0;

  function runtimeScriptPaths() {
    return {
      collector: path.join(userDataDir, RUNTIME_SCRIPT_NAMES.collector),
      helper: path.join(userDataDir, RUNTIME_SCRIPT_NAMES.helper),
    };
  }

  function materializeRuntimeScripts() {
    fs.mkdirSync(userDataDir, { recursive: true });
    const targets = runtimeScriptPaths();
    const pairs = [
      { sourceName: SOURCE_SCRIPT_NAMES.collector, target: targets.collector, label: '采集脚本' },
      { sourceName: SOURCE_SCRIPT_NAMES.helper, target: targets.helper, label: '采样助手' },
    ];
    for (let i = 0; i < pairs.length; i += 1) {
      const pair = pairs[i];
      const bytes = fs.readFileSync(path.join(__dirname, pair.sourceName));
      const nonAscii = countNonAsciiBytes(bytes);
      if (nonAscii > 0) {
        emit('error', 'CAP_SCRIPT_ASCII 警告：' + pair.label + ' 含 ' + nonAscii + ' 个非 ASCII 字节（规格要求 ASCII-only）');
      }
      fs.writeFileSync(pair.target, bytes);
    }
    return targets;
  }

  function forceKill(record, reason) {
    if (!record || !record.child || record.exited) {
      return;
    }
    const child = record.child;
    emit('info', 'CAP_KILL captureId=' + record.captureId + ' pid=' + String(child.pid || 0) + (reason ? ' reason=' + reason : ''));
    try {
      if (process.platform === 'win32' && child.pid) {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else {
        child.kill('SIGKILL');
      }
    } catch (error) {
      emit('warn', 'CAP_KILL_FAIL captureId=' + record.captureId + ' ' + (error && error.message));
    }
    try {
      child.kill('SIGKILL');
    } catch (error) {
      /* 进程已退出即可。 */
    }
  }

  /* 受限运行环境（例如沙箱）可能不允许把子进程 stdout/stderr 接到命名管道；
     此时退回文件重定向，进程退出后仍能读取输出尾部（规格 §4.3 排障要求）。 */
  function spawnCollectorProcess(args, environmentInfo, captureId) {
    const baseOptions = {
      cwd: userDataDir,
      env: environmentInfo.env,
      windowsHide: true,
    };
    try {
      const pipedChild = spawn(POWERSHELL_EXE, args, Object.assign({}, baseOptions, { stdio: ['ignore', 'pipe', 'pipe'] }));
      return { child: pipedChild, logFiles: null };
    } catch (error) {
      emit('warn', 'CAP_STDIO_FALLBACK captureId=' + captureId + ' 无法创建输出管道（' + (error && error.code) + '），退回日志文件重定向');
    }
    const stdoutPath = path.join(userDataDir, OUTPUT_LOG_NAMES.stdout);
    const stderrPath = path.join(userDataDir, OUTPUT_LOG_NAMES.stderr);
    let stdoutFd = null;
    let stderrFd = null;
    try {
      stdoutFd = fs.openSync(stdoutPath, 'w');
      stderrFd = fs.openSync(stderrPath, 'w');
      const redirectChild = spawn(
        POWERSHELL_EXE,
        args,
        Object.assign({}, baseOptions, { stdio: ['ignore', stdoutFd, stderrFd] })
      );
      return { child: redirectChild, logFiles: { stdout: stdoutPath, stderr: stderrPath } };
    } finally {
      if (stdoutFd !== null) {
        try {
          fs.closeSync(stdoutFd);
        } catch (closeError) {
          /* 父进程副本关闭失败不影响子进程继承的句柄。 */
        }
      }
      if (stderrFd !== null) {
        try {
          fs.closeSync(stderrFd);
        } catch (closeError) {
          /* 同上。 */
        }
      }
    }
  }

  function readOutputTail(filePath) {
    try {
      const fd = fs.openSync(filePath, 'r');
      try {
        const size = fs.fstatSync(fd).size;
        const length = Math.min(size, OUTPUT_TAIL_CHARS);
        const buffer = Buffer.allocUnsafe(length);
        if (length > 0) {
          fs.readSync(fd, buffer, 0, length, size - length);
        }
        return buffer.toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      return '';
    }
  }

  function startCollector(tracePath, scripts, environmentInfo) {
    captureSequence += 1;
    const captureId = 'cap-' + Date.now().toString(36) + '-' + captureSequence.toString(36);
    const args = [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scripts.collector,
      '-TraceFile',
      tracePath,
      '-HelperFile',
      scripts.helper,
    ];
    const launched = spawnCollectorProcess(args, environmentInfo, captureId);
    const child = launched.child;

    const record = {
      captureId: captureId,
      tracePath: tracePath,
      startedAt: Date.now(),
      child: child,
      logFiles: launched.logFiles,
      exited: false,
      exitCode: null,
      exitSignal: null,
      spawnError: null,
      stdoutTail: '',
      stderrTail: '',
    };

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', function onStdout(text) {
        record.stdoutTail = appendTail(record.stdoutTail, text);
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', function onStderr(text) {
        record.stderrTail = appendTail(record.stderrTail, text);
      });
    }
    child.on('error', function onSpawnError(error) {
      record.spawnError = error;
      record.exited = true;
      emit('error', 'CAP_SPAWN_ERROR captureId=' + captureId + ' ' + (error && error.message));
    });
    child.on('exit', function onExit(code, signal) {
      record.exited = true;
      record.exitCode = code;
      record.exitSignal = signal;
      if (record.logFiles !== null) {
        record.stdoutTail = appendTail(record.stdoutTail, readOutputTail(record.logFiles.stdout));
        record.stderrTail = appendTail(record.stderrTail, readOutputTail(record.logFiles.stderr));
      }
      const stdoutTail = record.stdoutTail.trim();
      const stderrTail = record.stderrTail.trim();
      emit(
        code === 0 ? 'info' : 'warn',
        'CAP_EXIT captureId=' + captureId +
        ' code=' + String(code) +
        (signal ? ' signal=' + signal : '') +
        (stdoutTail ? ' stdout=' + stdoutTail : '') +
        (stderrTail ? ' stderr=' + stderrTail : '')
      );
      if (session === record) {
        session = null;
      }
    });

    return record;
  }

  function begin(beginOptions) {
    const requestedTracePath = (beginOptions || {}).tracePath;
    if (typeof requestedTracePath !== 'string' || requestedTracePath.length === 0) {
      return {
        ok: false,
        error: { code: 'E_CAPTURE_ARGUMENT', message: '采集开始缺少 tracePath 参数' },
      };
    }
    const tracePath = path.resolve(requestedTracePath);

    /* 若已有采集会话先停止（同步接口，用强杀实现）；退出事件日志仍会记录。 */
    if (session) {
      const previous = session;
      session = null;
      forceKill(previous, 'begin 替换旧会话');
    }

    /* 清空/创建轨迹文件：避免就绪探测读到上一次运行残留的头部。 */
    try {
      fs.mkdirSync(path.dirname(tracePath), { recursive: true });
      fs.writeFileSync(tracePath, Buffer.alloc(0));
    } catch (error) {
      emit('error', 'CAP_TRACE_PREPARE_FAIL tracePath=' + tracePath + ' ' + (error && error.message));
      return {
        ok: false,
        error: { code: 'E_CAPTURE_TRACE', message: '无法创建轨迹文件：' + (error && error.message) },
      };
    }

    let scripts;
    try {
      scripts = materializeRuntimeScripts();
    } catch (error) {
      emit('error', 'CAP_SCRIPT_WRITE_FAIL ' + (error && error.message));
      return {
        ok: false,
        error: { code: 'E_CAPTURE_SCRIPT', message: '无法写入采集脚本：' + (error && error.message) },
      };
    }

    const environmentInfo = buildCollectorEnv(process.env);
    if (environmentInfo.injected.length > 0) {
      emit('info', 'CAP_ENV_DROP_INJECTED 剔除 Electron 注入变量：' + environmentInfo.injected.join(','));
    }
    if (environmentInfo.removed.length > 0) {
      emit(
        'warn',
        'CAP_ENV_TRIM 环境块超限 ' + environmentInfo.sizeBefore + ' -> ' + environmentInfo.sizeAfter +
        ' 字符，移除 ' + environmentInfo.removed.length + ' 项：' + environmentInfo.removed.join(',')
      );
    }

    let record;
    try {
      record = startCollector(tracePath, scripts, environmentInfo);
    } catch (error) {
      emit('error', 'CAP_SPAWN_FAILED tracePath=' + tracePath + ' ' + (error && error.message));
      return {
        ok: false,
        error: { code: 'E_CAPTURE_SPAWN_FAILED', message: '无法启动采集进程：' + (error && error.message) },
      };
    }
    if (!record.child.pid) {
      record.exited = true;
      const spawnMessage = record.spawnError ? record.spawnError.message : 'powershell 进程未能启动';
      emit('error', 'CAP_SPAWN_FAILED tracePath=' + tracePath + ' ' + spawnMessage);
      return {
        ok: false,
        error: { code: 'E_CAPTURE_SPAWN_FAILED', message: '无法启动采集进程：' + spawnMessage },
      };
    }

    session = record;
    emit(
      'info',
      'CAP_BEGIN captureId=' + record.captureId +
      ' pid=' + String(record.child.pid) +
      ' tracePath=' + tracePath +
      ' collector=' + scripts.collector +
      ' helper=' + scripts.helper
    );
    return { ok: true, captureId: record.captureId };
  }

  function resolveReadyTimeout(timeoutMs) {
    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs >= 0) {
      return Math.floor(timeoutMs);
    }
    return TRACE.readyTimeoutMs;
  }

  async function awaitReady(readyOptions) {
    const limitMs = resolveReadyTimeout(readyOptions && readyOptions.timeoutMs);
    const current = session;
    const startedAt = Date.now();
    if (!current) {
      emit('warn', 'CAP_READY_NO_SESSION 当前没有采集会话，就绪等待直接返回');
      return { ready: false, waitedMs: 0 };
    }
    let lastReason = '轨迹头尚未出现';
    for (;;) {
      let meta = null;
      try {
        meta = readTraceHeader(current.tracePath);
      } catch (error) {
        lastReason = (error && (error.code || error.message)) || 'unknown';
        meta = null;
      }
      let waitedMs = Date.now() - startedAt;
      if (meta) {
        emit(
          'info',
          'CAP_READY captureId=' + current.captureId + ' waitedMs=' + waitedMs +
          ' originUnixMs=' + meta.originUnixMs +
          ' viewport=' + meta.viewport.width + 'x' + meta.viewport.height
        );
        return { ready: true, waitedMs: waitedMs };
      }
      waitedMs = Date.now() - startedAt;
      if (current.exited) {
        emit(
          'warn',
          'CAP_READY_FAIL captureId=' + current.captureId + ' waitedMs=' + waitedMs +
          ' reason=采集进程已退出 code=' + String(current.exitCode) + ' last=' + lastReason
        );
        return { ready: false, waitedMs: waitedMs };
      }
      if (waitedMs >= limitMs) {
        emit(
          'warn',
          'CAP_READY_TIMEOUT captureId=' + current.captureId + ' waitedMs=' + waitedMs +
          ' last=' + lastReason
        );
        return { ready: false, waitedMs: waitedMs };
      }
      const slice = Math.min(READY_POLL_MS, Math.max(1, limitMs - waitedMs));
      await delay(slice);
    }
  }

  function stop() {
    return new Promise(function settle(resolve) {
      const current = session;
      if (!current) {
        resolve({ ok: true });
        return;
      }
      session = null;
      if (current.exited) {
        resolve({ ok: true });
        return;
      }
      let finished = false;
      let timer = null;
      const finish = function finish(ok) {
        if (finished) {
          return;
        }
        finished = true;
        if (timer !== null) {
          clearTimeout(timer);
        }
        resolve({ ok: ok });
      };
      timer = setTimeout(function onStopTimeout() {
        emit('warn', 'CAP_STOP_TIMEOUT captureId=' + current.captureId + ' 超过 ' + TRACE.stopWaitMs + ' ms 未退出，补加强杀');
        forceKill(current, 'stop 超时补杀');
        finish(true);
      }, TRACE.stopWaitMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
      current.child.once('exit', function onStopExit() {
        finish(true);
      });
      forceKill(current, 'stop');
    });
  }

  function kill() {
    const current = session;
    session = null;
    if (current) {
      forceKill(current, '同步强杀');
    }
  }

  function isRunning() {
    return session !== null && !session.exited;
  }

  return {
    begin: begin,
    awaitReady: awaitReady,
    stop: stop,
    kill: kill,
    isRunning: isRunning,
  };
}

module.exports = {
  createCaptureController: createCaptureController,
  buildCollectorEnv: buildCollectorEnv,
  RUNTIME_SCRIPT_NAMES: RUNTIME_SCRIPT_NAMES,
  ENV_BLOCK_LIMIT: ENV_BLOCK_LIMIT,
};
