'use strict';

/**
 * dshAcceptance —— 把 DSH(ACP) 的工具事件映射成豆芽的「成果卡 / 验收读数」。
 * 输入形态以 src/main/dshClient.js 的 summarize()（prompt() 的返回值）为准：
 *   toolCalls: [{ toolCallId, title, kind, status, rawInput, content }]
 *     · title/kind/rawInput 来自 `session/update` 的 `tool_call`；
 *     · status 被后续 `tool_call_update.status` 覆盖（summarize: `if (u.status) c.status = u.status`）；
 *   updates: 原始 session/update 数组，元素可能包成 `{update:{...}}`（summarize 里 `(p&&p.update)||p`）。
 *   stopReason: session/prompt 响应的 r.stopReason，summarize() 单独返回；本模块按可选入参接收，缺省 'unknown'。
 *
 * 术语对齐：runtimeEvidence.js 用 pass / fail / unverified + why/gaps；artifactCustody.audit() 用
 * ok / tampered / missing + unverified（"无法核验"，条目键 path/status/reason）；acceptanceReadings.js
 * 的纪律是"读不到就是读不到"。故 status 取 pass / fail / cancelled / unverified，
 * unverified 只放"没做到 / 无法核验"，绝不混进 deliverables。
 *
 * 本模块是纯函数：零依赖、不读盘、不联网。它只回答「ACP 事件说做了什么」，回答不了
 * 「文件此刻是否真在盘上、内容对不对」——后者归 artifactCustody.audit()；该缺口显式进 unverified，
 * 绝不用 status='pass' 冒充「已验证」。
 */

const SOURCE = 'dsH';
/** ACP `tool_call.kind` 里代表"写文件"的取值。delete / move 刻意不算：它们改文件但不是交付物。 */
const WRITE_KINDS = new Set([
  'write', 'edit', 'create', 'patch', 'save', 'apply',
  'append', 'insert', 'update', 'modify', 'replace', 'put', 'mkdir', 'touch',
]);
/** ACP `tool_call.kind` 里代表"只读查看"的取值。 */
const READ_KINDS = new Set(['read', 'search', 'fetch', 'think']);
/** `tool_call.title` 的读/写动作词：只认动作词不认 file/fs 名词；词界取「行首或非字母」前缀。 */
const READ_TITLE_RE = /(^|[^a-z])(read|readfile|view|list|cat|head|tail|grep|glob|search|find|inspect|open|show|fetch|download|query|look)|(读取|查看|列出|搜索|浏览|打开|下载)/;
const WRITE_TITLE_RE = /(^|[^a-z])(write|writefile|edit|create|new|patch|apply|save|append|insert|modify|update|replace|mkdir|touch|put|generate|export)|(写入|写文件|保存|创建|新建|编辑|修改|追加|导出|生成)/;
/** title 里的命令类动作（ACP `kind='execute'` 之外的兜底）。 */
const COMMAND_RE = /(^|[^a-z])(bash|shell|sh|zsh|pwsh|powershell|cmd|terminal|exec|execute|run|command|node|python|npm|pnpm|yarn|git|make|go|cargo|java)([^a-z]|$)/;

function textOf(v) { return typeof v === 'string' ? v : (v == null ? '' : String(v)); }
function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function asArray(v) { return Array.isArray(v) ? v : []; }

/** 标题同时出现读写词时读优先（保守：不把"查看"当成交付）。 */
function signalOf(s) {
  const t = textOf(s).toLowerCase();
  if (!t) return '';
  if (READ_TITLE_RE.test(t)) return 'read';
  if (WRITE_TITLE_RE.test(t)) return 'write';
  return '';
}

/**
 * 把一条调用归类成 write / read / command / other。判据优先级：
 *   ① `tool_call.kind==='execute'` ⇒ command（协议类别，最可靠）；
 *   ② `tool_call.title` 是具体操作名，比 kind 细：标题显式说 read 时即使 kind 是 edit 也按读处理
 *      —— 这也是"判据不是恒真"的反控锚点（title 改成 read 应提取不到交付物）；
 *   ③ title 的命令词 ⇒ command；④ 最后才用 kind 的写/读集合。
 */
function classifyCall(call) {
  if (!isObj(call)) return 'other';
  const title = textOf(call.title).toLowerCase();
  const kind = textOf(call.kind).toLowerCase();
  if (kind === 'execute') return 'command';
  const titleSignal = signalOf(title);
  if (titleSignal) return titleSignal;
  if (COMMAND_RE.test(title)) return 'command';
  if (WRITE_KINDS.has(kind)) return 'write';
  if (READ_KINDS.has(kind)) return 'read';
  return 'other';
}

/** 归一写操作名（title 优先、kind 兜底），供成果卡显示"新建还是改写"。 */
function writeOpOf(call) {
  const t = textOf(call.title).toLowerCase() || textOf(call.kind).toLowerCase();
  if (/patch|apply/.test(t)) return 'patch';
  if (/append/.test(t)) return 'append';
  if (/edit|modify|update|insert|replace/.test(t)) return 'edit';
  if (/create|new|mkdir|touch/.test(t)) return 'create';
  return 'write';
}

/**
 * 从 `tool_call.rawInput` 取目标路径。ACP 不给 rawInput 的 schema，只认 DSH 工具常见四键：
 * file_path / filePath / path / target。只认字符串；数组/嵌套（多文件 patch 的 files[]）不猜，
 * 留空让 buildAcceptance 报 'write_without_path' —— 宁可报"路径不可判"，也不虚构交付物。
 */
function filePathOf(rawInput) {
  if (!isObj(rawInput)) return '';
  for (const key of ['file_path', 'filePath', 'path', 'target']) {
    const v = rawInput[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

/**
 * 去重键：纯函数没 cwd，无法把相对/绝对路径解析到同一目标，只做字面归一（分隔符、./、重复斜杠、尾斜杠、小写）。
 * 归一不了的差异（'./a.md' vs '<cwd>/a.md'）会变成两条交付物 —— 已知语义缺口。
 */
function dedupeKey(p) {
  return textOf(p)
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/** 归一 `tool_call_update.status`：ACP 终态是 completed / failed（agentEngineDsh.js 也只认这两个）；
 *  cancelled/aborted 是取消；pending / in_progress / 缺失 = 没有终态 ⇒ unverified（不猜成功）。 */
function normStatus(raw) {
  const s = textOf(raw).toLowerCase().trim();
  if (s === 'completed' || s === 'complete' || s === 'success' || s === 'succeeded' || s === 'done' || s === 'ok') return 'pass';
  if (s === 'failed' || s === 'failure' || s === 'error') return 'fail';
  if (s === 'cancelled' || s === 'canceled' || s === 'aborted' || s === 'interrupted') return 'cancelled';
  return 'unverified';
}

/** 只有 'end_turn' 才算正常收尾（见 buildAcceptance 判据 5）；缺省 'unknown' 不冒充正常。 */
function normStopReason(raw) {
  const s = textOf(raw).trim();
  return s || 'unknown';
}

function emptyCall(id) {
  return { toolCallId: id || '', title: '', kind: '', status: '', rawInput: null };
}

/**
 * 合并工具调用全集（键 = toolCallId）。先按时间重放 updates（tool_call 建档、tool_call_update 覆盖
 * status/title，与 summarize 同口径），再用 toolCalls 覆盖（summarize 汇总后的最终态）；顺序反了会被早期 pending 覆盖。
 */
function collectCalls(toolCalls, updates) {
  const byId = new Map();
  let anon = 0;
  for (const raw of asArray(updates)) {
    const u = raw && raw.update ? raw.update : raw;
    if (!isObj(u)) continue;
    const kind = textOf(u.sessionUpdate);
    const id = textOf(u.toolCallId);
    if (kind === 'tool_call') {
      const key = id ? 'id:' + id : 'anon:' + (anon++);
      if (!byId.has(key)) {
        const c = emptyCall(id);
        c.title = textOf(u.title);
        c.kind = textOf(u.kind);
        c.status = textOf(u.status);
        c.rawInput = isObj(u.rawInput) ? u.rawInput : null;
        byId.set(key, c);
      }
    } else if (kind === 'tool_call_update' && id) {
      // 与 summarize 同口径：无 toolCallId 的 update 忽略，不凭空造调用。
      const c = byId.get('id:' + id) || emptyCall(id);
      if (u.status) c.status = textOf(u.status);
      if (u.title) c.title = textOf(u.title);
      if (!c.rawInput && isObj(u.rawInput)) c.rawInput = u.rawInput;
      byId.set('id:' + id, c);
    }
  }
  asArray(toolCalls).forEach((c, i) => {
    if (!isObj(c)) return;
    const id = textOf(c.toolCallId);
    const dst = byId.get(id ? 'id:' + id : 'tc:' + i) || emptyCall(id);
    if (textOf(c.title)) dst.title = textOf(c.title);
    if (textOf(c.kind)) dst.kind = textOf(c.kind);
    if (textOf(c.status)) dst.status = textOf(c.status);
    if (isObj(c.rawInput)) dst.rawInput = c.rawInput;
    byId.set(id ? 'id:' + id : 'tc:' + i, dst);
  });
  return Array.from(byId.values());
}

/**
 * 提取写文件类目标路径。判据：classifyCall==='write' 且 rawInput 有路径键（见 filePathOf）。
 * status 由 tool_call_update.status 归一（失败/取消由此标出）；同一归一路径只留一条，
 * status 取**最后一次**（Map 原地覆盖，保留首次出现的位置，成果卡顺序不跳）。
 * @returns {Array<{path:string, kind:string, status:string, source:string, rawStatus:string, rawKind:string, toolCallId:string, attempts:number}>}
 */
function extractArtifacts(toolCalls) {
  const out = new Map();
  for (const call of collectCalls(toolCalls, null)) {
    if (classifyCall(call) !== 'write') continue;
    const p = filePathOf(call.rawInput);
    if (!p) continue; // 写工具但路径不可判 ⇒ 不虚构路径，交给 buildAcceptance 报 unverified
    const entry = {
      path: p,
      kind: writeOpOf(call),
      status: normStatus(call.status),
      source: SOURCE,
      rawStatus: textOf(call.status),
      rawKind: textOf(call.kind),
      toolCallId: textOf(call.toolCallId),
      attempts: 1,
    };
    const prev = out.get(dedupeKey(p));
    if (prev) {
      entry.attempts = prev.attempts + 1;
      Object.assign(prev, entry); // 保留最后状态，不删了重加（否则顺序被挪到队尾）
    } else {
      out.set(dedupeKey(p), entry);
    }
  }
  return Array.from(out.values());
}

/**
 * 汇总验收读数。字段依据：
 *   · writes/reads/commands/others = classifyCall 分出的**调用条数**（含失败/取消的尝试）；
 *   · failed/cancelled/pending     = tool_call_update.status 归一后的调用条数；
 *   · toolCount                    = 去重后调用条数（toolCallId 为键）；
 *   · writePaths                   = 去重后的写目标路径数（extractArtifacts 口径）；
 *   · stopReason                   = session/prompt 的 r.stopReason，缺省 'unknown'。
 * 同路径重试两次是 writes=2 / writePaths=1（调用数 vs 路径数）。
 */
function summarizeEvidence(input) {
  const c = input || {};
  const calls = collectCalls(c.toolCalls, c.updates);
  const counts = { writes: 0, reads: 0, commands: 0, others: 0, failed: 0, cancelled: 0, pending: 0 };
  for (const call of calls) {
    const cls = classifyCall(call);
    if (cls === 'write') counts.writes += 1;
    else if (cls === 'read') counts.reads += 1;
    else if (cls === 'command') counts.commands += 1;
    else counts.others += 1;
    const st = normStatus(call.status);
    if (st === 'fail') counts.failed += 1;
    else if (st === 'cancelled') counts.cancelled += 1;
    else if (st === 'unverified') counts.pending += 1;
  }
  return Object.assign(counts, {
    toolCount: calls.length,
    writePaths: extractArtifacts(calls).length,
    stopReason: normStopReason(c.stopReason),
  });
}

/**
 * 生成「成果卡 / 验收结论」。
 * @param {{toolCalls?:Array, updates?:Array, userAskedForFile?:boolean, stopReason?:string}|null} input
 * @returns {{deliverables:Array, evidence:object, unverified:Array}}
 *   deliverables = status 为 pass（completed）的写目标；evidence = summarizeEvidence 读数；
 *   unverified = 逐条"没做到 / 无法核验"，条目 {status:'unverified', code, why, path?/paths?}。
 * ⚠️ 纯函数不读盘 ⇒ **即使 deliverables 非空也必然带一条 existence_unverified**（硬边界，非可选）。
 */
function buildAcceptance(input) {
  const c = input || {};
  const calls = collectCalls(c.toolCalls, c.updates);
  const artifacts = extractArtifacts(calls);
  const evidence = summarizeEvidence({ toolCalls: calls, updates: c.updates, stopReason: c.stopReason });

  const deliverables = [];
  for (const a of artifacts) {
    if (a.status !== 'pass') continue; // 只有 ACP 明确 completed 的写才进成果卡
    deliverables.push({ path: a.path, kind: a.kind, status: 'pass', source: SOURCE, toolCallId: a.toolCallId, attempts: a.attempts });
  }

  const unverified = [];
  const flag = (code, why, extra) => unverified.push(Object.assign({ status: 'unverified', code, why }, extra || {}));

  // 判据 1：交付物为空时必须说清是"没写"还是"写了但路径不可判"（依据 classifyCall + rawInput 四键）。
  if (!artifacts.length) {
    if (evidence.writes > 0) {
      flag('write_without_path', '有 ' + evidence.writes + ' 条写文件类工具调用，但 tool_call.rawInput 没有 file_path/filePath/path/target ⇒ 写到哪个路径不可判');
    } else if (c.userAskedForFile === true) {
      flag('wanted_file_but_no_write', '用户要文件，但本轮没有写文件类工具调用（title/kind 都不含写动作）'
        + (evidence.commands ? '；另有 ' + evidence.commands + ' 条命令类调用，命令可能产出文件，但 ACP 事件没给路径' : ''));
    }
  }

  // 判据 2：失败 / 取消 / 无终态逐个标出（依据 tool_call_update.status）。
  for (const a of artifacts) {
    const base = { path: a.path, toolCallId: a.toolCallId };
    if (a.status === 'fail') flag('write_failed', '写 ' + a.path + ' 的最后一次 ACP 状态是 failed', base);
    else if (a.status === 'cancelled') flag('write_cancelled', '写 ' + a.path + ' 的最后一次 ACP 状态是 cancelled', base);
    else if (a.status === 'unverified') flag('write_not_confirmed', '写 ' + a.path + ' 只有 pending/in_progress，没有 completed/failed 终态 ⇒ 不能当成写完', base);
  }

  // 判据 3：有写尝试却零 completed ⇒ 成果卡为空，必须显式说明。
  if (artifacts.length && !deliverables.length) {
    flag('no_completed_write', artifacts.length + ' 个写目标里没有任何一个状态是 completed ⇒ 本轮没有可交付成果');
  }

  // 判据 4：纯函数不读盘 —— completed 只是 ACP 自称写了，不证明路径此刻存在、内容正确。
  // 这正是"只有一个写调用但目标存在性未知"那条：无论几个，一律不许升级成「已验证」。
  if (deliverables.length) {
    flag('deliverable_existence_unverified',
      '本模块是纯函数，不读盘：以下路径的存在性与内容只有 ACP status=completed 自述，未经 artifactCustody.audit() 核验',
      { paths: deliverables.map((d) => d.path) });
  }

  // 判据 5：只有 stopReason='end_turn' 才算正常收尾（agentEngineDsh.js 同判据）；缺省记 'unknown'。
  if (evidence.stopReason !== 'end_turn') {
    flag('turn_end_unverified', 'stopReason=' + evidence.stopReason + ' ⇒ 本轮没有以 end_turn 正常结束，事件流可能不完整');
  }

  return { deliverables, evidence, unverified };
}

module.exports = {
  extractArtifacts,
  summarizeEvidence,
  buildAcceptance,
};
