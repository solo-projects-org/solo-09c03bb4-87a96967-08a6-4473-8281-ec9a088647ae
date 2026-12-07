/* 旧单复测:本机 CSV 流式核对与超差筛查(纯逻辑,不依赖 DOM)。
 *
 * 数据流:
 *   本机 CSV 文件 --(分块流式读取,只在内存保留当前块)--> 增量 CSV 解析器
 *     --> 逐行累计充分统计量(n, Σx, Σy, Σx², Σy², Σxy)
 *     --> 与核查单内保存的原摘要核对(n 必须完全相同,其余沿用服务端
 *         routes._close 的相对容差 1e-9)
 *     --> 核对通过后,逐行按单内参数换算 d = (a_new·y + b_new) − (a_old·x + b_old),
 *         |d| 超过阈值的工件进入限量缓存(最多 MAX_KEPT_MATCHES 条),供分页查看。
 *
 * 内存边界:无论 CSV 多少行,常驻内存只有:当前文本块、解析中的当前行、
 * 六项累计量、以及不超过 MAX_KEPT_MATCHES 条超差明细。原表不整表入内存,
 * 也不上传服务器。
 *
 * 本文件同时被浏览器(页面 <script>)与 node(单元测试)加载:
 * 不访问 window/document,导出见文件末尾。
 */
"use strict";

/* 与服务端 routes.py 中 _close 相同的复算容差: |a-b| <= 1e-9 * max(1,|a|,|b|) */
const VERIFY_TOL = 1e-9;

/* 内存中保留的超差明细上限("有限批次");超出部分只计数不保留 */
const MAX_KEPT_MATCHES = 2000;

/* 分页每页条数(页面使用,测试不依赖) */
const PAGE_SIZE = 50;

class CsvError extends Error {}

class ScanAborted extends Error {
  constructor() { super("扫描已取消:单号/实验室/文件/阈值已变更,在途结果失效"); }
}

function closeEnough(actual, expected) {
  const scale = Math.max(1.0, Math.abs(actual), Math.abs(expected));
  return Math.abs(actual - expected) <= VERIFY_TOL * scale;
}

/* ---------------------------------------------------------------- CSV 解析
 * 增量式解析器:支持引号字段、引号内逗号/换行、"" 转义、CRLF/LF、
 * 跨块任意切分(包括 \r\n 被切开)。整行空白(无任何字符)的行跳过。
 */
function createCsvParser() {
  let field = "";        // 当前字段已累积的字符
  let record = [];       // 当前行已完成的字段
  let inQuotes = false;  // 是否在引号字段内
  let quotedField = false; // 当前字段以引号开头
  let afterQuote = false;  // 引号字段刚闭合(只应再接分隔符/换行)
  let skipLf = false;    // 上一字符是 \r,若紧接 \n 则跳过
  let lineNo = 0;        // 已产出的记录数(表头为第 1 行)

  function endRecord(out) {
    record.push(field);
    field = "";
    // 整行空白(单个空字段且未加引号)视为空行跳过
    const blank = record.length === 1 && record[0] === "" && !quotedField;
    if (!blank) {
      out.push({ cells: record, line: lineNo + 1 });
      lineNo += 1;
    }
    record = [];
    quotedField = false;
    afterQuote = false;
  }

  function push(text) {
    const out = [];
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (skipLf) {
        skipLf = false;
        if (c === "\n") continue;
      }
      if (inQuotes) {
        if (c === '"') {
          if (i + 1 < text.length && text[i + 1] === '"') {
            field += '"';
            i += 1;
          } else {
            inQuotes = false;
            afterQuote = true;
          }
        } else {
          field += c;
        }
        continue;
      }
      if (c === "\r") {
        endRecord(out);
        skipLf = true;
        continue;
      }
      if (c === "\n") {
        endRecord(out);
        continue;
      }
      if (c === ",") {
        record.push(field);
        field = "";
        quotedField = false;
        afterQuote = false;
        continue;
      }
      if (c === '"' && field === "" && !afterQuote) {
        inQuotes = true;
        quotedField = true;
        continue;
      }
      // 引号字段闭合后直接跟普通字符:宽松并入字段内容
      afterQuote = false;
      field += c;
    }
    return out;
  }

  function end() {
    if (inQuotes) {
      throw new CsvError("CSV 引号未闭合:文件结束时仍在引号字段内");
    }
    const out = [];
    if (field !== "" || record.length > 0) endRecord(out);
    return out;
  }

  return { push, end, get lineNo() { return lineNo; } };
}

/* ---------------------------------------------------------------- 表头识别 */
const HEADER_ALIASES = {
  id: ["工件号", "工件编号", "件号", "编号", "序号", "工件",
       "workpiece", "workpiece_id", "part", "part_id", "item", "id", "no"],
  old: ["旧读数", "旧值", "原读数", "旧量具读数", "旧量具",
        "old", "old_reading", "reading_old", "before", "x"],
  new: ["新读数", "新值", "新量具读数", "新量具",
        "new", "new_reading", "reading_new", "after", "y"],
};

const ROLE_LABEL = { id: "工件号", old: "旧读数", new: "新读数" };

function _normHeader(cell) {
  return cell.replace(/^\uFEFF/, "").trim().toLowerCase();
}

/* 把表头行映射为 {id, old, new} 三个列下标;对不上时抛出带具体原因的 CsvError */
function mapHeader(cells) {
  if (cells.length === 1) {
    const only = cells[0] || "";
    if (only.includes(";") || only.includes("\t") || only.includes("|")) {
      throw new CsvError(
        "未检测到逗号分隔:表头像是由分号/制表符/竖线分隔,请另存为逗号分隔的 CSV");
    }
  }
  const map = {};
  const usedBy = new Array(cells.length).fill(null);
  for (const role of ["id", "old", "new"]) {
    const aliases = HEADER_ALIASES[role];
    const hits = [];
    cells.forEach((cell, idx) => {
      if (aliases.includes(_normHeader(cell))) hits.push(idx);
    });
    if (hits.length > 1) {
      throw new CsvError(
        `表头有多列可对应「${ROLE_LABEL[role]}」:` +
        hits.map((i) => `第${i + 1}列「${cells[i]}」`).join("、") + ",无法确定");
    }
    if (hits.length === 1) {
      map[role] = hits[0];
      usedBy[hits[0]] = role;
    }
  }
  const missing = ["id", "old", "new"].filter((r) => !(r in map));
  if (missing.length) {
    const detail = missing.map((r) =>
      `「${ROLE_LABEL[r]}」(可接受列名:${HEADER_ALIASES[r].join("/")})`).join(";");
    throw new CsvError(
      `表头缺少必需列:${detail}。实际表头为:${cells.join(" | ") || "(空)"}`);
  }
  return map;
}

/* ---------------------------------------------------------------- 核对 */
const SUM_FIELDS = [
  ["n", "配对数 n"],
  ["sum_x", "Σx(旧读数和)"],
  ["sum_y", "Σy(新读数和)"],
  ["sum_xx", "Σx²(旧读数平方和)"],
  ["sum_yy", "Σy²(新读数平方和)"],
  ["sum_xy", "Σxy(两列乘积和)"],
];

/* actual/expected 均含 n 与五个和。配对数须完全相同,其余沿用复算容差。 */
function verifySummary(actual, expected) {
  const fields = SUM_FIELDS.map(([key, label]) => {
    const a = actual[key];
    const e = expected[key];
    const ok = key === "n" ? a === e : closeEnough(a, e);
    return { key, label, actual: a, expected: e, ok };
  });
  const mismatches = fields.filter((f) => !f.ok);
  return { ok: mismatches.length === 0, fields, mismatches };
}

/* 单内参数换算后的差值 d = 换算后新读数 − 换算后旧读数 */
function convertDiff(x, y, params) {
  return (params.a_new * y + params.b_new) - (params.a_old * x + params.b_old);
}

/* ---------------------------------------------------------------- 扫描器
 * createScanner({params, threshold, maxKeep}) -> {push, finish, rowsRead}
 * push(text) 喂入解码后的文本块;finish() 收尾并返回结果。
 * 行号:表头为第 1 行,首行数据为第 2 行(与表格软件显示一致)。
 */
function createScanner(opts) {
  const params = opts.params;
  const threshold = opts.threshold;
  const maxKeep = opts.maxKeep || MAX_KEPT_MATCHES;

  const parser = createCsvParser();
  let headerMap = null;
  let headerCols = 0;
  const stats = { n: 0, sum_x: 0, sum_y: 0, sum_xx: 0, sum_yy: 0, sum_xy: 0 };
  const matches = [];
  let totalMatches = 0;

  function parseNumber(raw, roleLabel, line) {
    const t = raw.trim();
    if (t === "") {
      throw new CsvError(`第 ${line} 行${roleLabel}为空`);
    }
    const v = Number(t);
    if (!Number.isFinite(v)) {
      throw new CsvError(`第 ${line} 行${roleLabel}「${raw}」不是有限数值`);
    }
    return v;
  }

  function handleRow(row) {
    const { cells, line } = row;
    if (headerMap === null) {
      headerMap = mapHeader(cells);
      headerCols = cells.length;
      return;
    }
    if (cells.length !== headerCols) {
      throw new CsvError(
        `第 ${line} 行字段数为 ${cells.length},与表头的 ${headerCols} 列不一致`);
    }
    const id = cells[headerMap.id].trim();
    if (id === "") {
      throw new CsvError(`第 ${line} 行工件号为空`);
    }
    const x = parseNumber(cells[headerMap.old], "旧读数", line);
    const y = parseNumber(cells[headerMap.new], "新读数", line);

    stats.n += 1;
    stats.sum_x += x;
    stats.sum_y += y;
    stats.sum_xx += x * x;
    stats.sum_yy += y * y;
    stats.sum_xy += x * y;

    const d = convertDiff(x, y, params);
    if (Math.abs(d) > threshold) {
      totalMatches += 1;
      if (matches.length < maxKeep) {
        matches.push({ rowNo: line, id, x, y, d, absD: Math.abs(d) });
      }
    }
  }

  function push(text) {
    for (const row of parser.push(text)) handleRow(row);
  }

  function finish() {
    for (const row of parser.end()) handleRow(row);
    if (headerMap === null) {
      throw new CsvError("文件为空:连表头行都没有");
    }
    return {
      stats,
      matches,
      totalMatches,
      truncated: totalMatches > matches.length,
      maxKeep,
    };
  }

  return {
    push,
    finish,
    get rowsRead() { return stats.n; },
    get headerSeen() { return headerMap !== null; },
  };
}

/* 浏览器:分块流式读取本机 Blob/File,解码 UTF-8(严格,坏字节即报具体原因)。
 * shouldContinue() 返回 false 时中止(换单/换实验室/换文件使在途结果失效)。
 */
async function scanBlob(blob, opts, shouldContinue, onProgress) {
  const scanner = createScanner(opts);
  const reader = blob.stream().getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    for (;;) {
      if (shouldContinue && !shouldContinue()) {
        await reader.cancel();
        throw new ScanAborted();
      }
      const { done, value } = await reader.read();
      if (done) break;
      let text;
      try {
        text = decoder.decode(value, { stream: true });
      } catch (e) {
        throw new CsvError(
          "文件不是有效的 UTF-8 文本(可能是 GBK 或旧版 Excel 格式)," +
          "请另存为 UTF-8 编码的 CSV 后重试");
      }
      scanner.push(text);
      if (onProgress) onProgress(scanner.rowsRead);
    }
    const tail = decoder.decode();
    if (tail) scanner.push(tail);
  } catch (e) {
    try { await reader.cancel(); } catch (_) { /* 忽略取消时的异常 */ }
    throw e;
  }
  return scanner.finish();
}

/* 测试/演示便捷入口:一次性喂入整段文本 */
function scanText(text, opts) {
  const scanner = createScanner(opts);
  scanner.push(text);
  return scanner.finish();
}

const RetestCore = {
  VERIFY_TOL,
  MAX_KEPT_MATCHES,
  PAGE_SIZE,
  CsvError,
  ScanAborted,
  closeEnough,
  createCsvParser,
  mapHeader,
  verifySummary,
  convertDiff,
  createScanner,
  scanBlob,
  scanText,
  SUM_FIELDS,
  HEADER_ALIASES,
};

if (typeof module !== "undefined" && module.exports) {
  module.exports = RetestCore;
}
