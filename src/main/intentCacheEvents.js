/**
 * 缓存观测事件（T04 抽出；T08 加轮转）。
 *
 * 为什么单独一个模块：事件的「变化原因」是**观测口径**（加字段、加类型、加轮转），
 * 和匹配逻辑（词表、相似度）无关。混在 intentCache.js 里会让那个文件越过 300 行。
 *
 * 纪律：
 *   · 只 append，异步写，写失败只计数；
 *   · 事件里不带答案正文（只带长度/词/原因），避免把业务内容写进日志文件；
 *   · **8MB 轮转**：超过就把当前文件改名 `.1`（覆盖旧 `.1`），不删历史、不静默丢数据；
 *     每 200 次写入才 stat 一次，不让轮转检查变成每轮 IO。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const CONF = require('./intentCacheConfig');

const MAX_BYTES = 8 * 1024 * 1024;
const CHECK_EVERY = 200;

const counters = { hit: 0, skip: 0, save: 0, expired: 0, tooLongSkip: 0, writeFail: 0, configInvalid: 0, escape: 0, reask: 0 };
let writeQueue = Promise.resolve();
let sinceCheck = 0;

function eventsPath(cfg) { return path.join(CONF.userDataDir(cfg), 'intent-cache-events.jsonl'); }

/** 超过 maxBytes 就把当前文件挪到 `.1`（覆盖上一次的 `.1`）。返回是否轮转过。 */
function rotateIfNeeded(cfg, maxBytes) {
  const p = eventsPath(cfg);
  const limit = Number(maxBytes) > 0 ? Number(maxBytes) : MAX_BYTES;
  try {
    const st = fs.statSync(p);
    if (st.size < limit) return false;
    fs.renameSync(p, p + '.1');
    return true;
  } catch { return false; }
}

/** 追加一行：异步、排队、失败只计数。 */
function recordEvent(cfg, ev) {
  let line;
  try {
    line = JSON.stringify(Object.assign({ ts: new Date().toISOString() }, ev)) + '\n';
  } catch { return writeQueue; }
  const p = eventsPath(cfg);
  writeQueue = writeQueue
    .then(() => fs.promises.appendFile(p, line, 'utf8'))
    .then(() => {
      sinceCheck += 1;
      if (sinceCheck >= CHECK_EVERY) { sinceCheck = 0; rotateIfNeeded(cfg); }
    })
    .catch(() => { counters.writeFail += 1; });
  return writeQueue;
}

function flushEvents() { return writeQueue; }
function stats() { return Object.assign({}, counters); }
function resetStats() { for (const k of Object.keys(counters)) counters[k] = 0; }
function bump(k, n) { if (Object.prototype.hasOwnProperty.call(counters, k)) counters[k] += (n == null ? 1 : n); }

module.exports = {
  MAX_BYTES, counters, eventsPath, recordEvent, flushEvents, stats, resetStats, bump, rotateIfNeeded,
};
