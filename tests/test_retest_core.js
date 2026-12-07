/* retest.js 核心逻辑的 node 单元测试。
 * 运行: node tests/test_retest_core.js
 * 期望统计量由 Python 独立计算后硬编码,避免与实现互相印证。
 */
"use strict";
const assert = require("node:assert");
const R = require("../app/static/retest.js");

const PARAMS = { a_old: 0.9, b_old: 0.2, a_new: 1.05, b_new: -0.4 };
const IDENTITY = { a_old: 1, b_old: 0, a_new: 1, b_new: 0 };

const CSV_TEXT = [
  "工件号,旧读数,新读数",
  "W-001,10.5,11.2",
  "W-002,12,12.9",
  "W-003,9.75,10.1",
  "W-004,11.25,12.6",
  "W-005,13.5,14.05",
  "",
].join("\r\n");

/* Python 参照值(见 README 实测一节) */
const EXPECTED = {
  n: 5, sum_x: 57.0, sum_y: 60.85000000000001,
  sum_xx: 658.125, sum_yy: 750.0224999999999, sum_xy: 702.3,
};
const EXPECTED_D = {
  "W-001": 1.709999999999999, "W-002": 2.1450000000000014,
  "W-003": 1.2300000000000004, "W-004": 2.505000000000001,
  "W-005": 2.0025000000000013,
};

let passed = 0;
function ok(name, fn) {
  try {
    fn();
    passed += 1;
    console.log("PASS", name);
  } catch (e) {
    console.error("FAIL", name, "\n  ", e.message);
    process.exitCode = 1;
  }
}
function throwsCsv(fn, needle) {
  try { fn(); } catch (e) {
    assert.ok(e instanceof R.CsvError, `应为 CsvError,实际 ${e}`);
    assert.ok(e.message.includes(needle), `消息应含「${needle}」,实际「${e.message}」`);
    return;
  }
  throw new Error("应抛出 CsvError 但未抛出");
}

/* ---------------- 解析器 ---------------- */
ok("解析:CRLF + 引号字段 + 转义引号 + 引号内换行/逗号", () => {
  const p = R.createCsvParser();
  const rows = [];
  for (const r of p.push('a,b\r\n"x,""y""","z\n1"\r\n')) rows.push(r);
  for (const r of p.end()) rows.push(r);
  assert.deepStrictEqual(rows.map((r) => r.cells),
    [["a", "b"], ['x,"y"', "z\n1"]]);
  assert.deepStrictEqual(rows.map((r) => r.line), [1, 2]);
});

ok("解析:跨块切分(\\r 与 \\n 分开、引号分开)", () => {
  const p = R.createCsvParser();
  const rows = [];
  for (const chunk of ["a,b\r", "\n\"q", "\",2\r", "\n3,4\n"]) {
    for (const r of p.push(chunk)) rows.push(r);
  }
  for (const r of p.end()) rows.push(r);
  assert.deepStrictEqual(rows.map((r) => r.cells),
    [["a", "b"], ["q", "2"], ["3", "4"]]);
});

ok("解析:整行空白跳过,行号保持连续", () => {
  const p = R.createCsvParser();
  const rows = [];
  for (const r of p.push("h1,h2\n\n\n1,2\n\n3,4")) rows.push(r);
  for (const r of p.end()) rows.push(r);
  assert.deepStrictEqual(rows.map((r) => r.line), [1, 2, 3]);
});

ok("解析:引号未闭合报具体原因", () => {
  const p = R.createCsvParser();
  p.push("a,b\n\"open,2\n");
  throwsCsv(() => p.end(), "引号未闭合");
});

/* ---------------- 表头 ---------------- */
ok("表头:中文列名与英文别名都能识别", () => {
  const m1 = R.mapHeader(["工件号", "旧读数", "新读数"]);
  assert.deepStrictEqual(m1, { id: 0, old: 1, new: 2 });
  const m2 = R.mapHeader([" remark ", "Workpiece_ID", "OLD", "y"]);
  assert.deepStrictEqual(m2, { id: 1, old: 2, new: 3 });
});

ok("表头:缺列时报出缺哪列及可接受列名", () => {
  throwsCsv(() => R.mapHeader(["工件号", "旧读数"]), "缺少必需列");
  try { R.mapHeader(["工件号", "旧读数"]); } catch (e) {
    assert.ok(e.message.includes("新读数"), "应点名新读数列");
  }
});

ok("表头:多列同义时报歧义", () => {
  throwsCsv(() => R.mapHeader(["工件号", "旧读数", "old", "新读数"]), "多列");
});

ok("表头:分号/制表符分隔给出明确提示", () => {
  throwsCsv(() => R.mapHeader(["工件号;旧读数;新读数"]), "逗号分隔");
});

ok("表头:UTF-8 BOM 不影响识别", () => {
  const m = R.mapHeader(["﻿工件号", "旧读数", "新读数"]);
  assert.deepStrictEqual(m, { id: 0, old: 1, new: 2 });
});

/* ---------------- 扫描与统计 ---------------- */
ok("扫描:充分统计量与 Python 参照值一致", () => {
  const r = R.scanText(CSV_TEXT, { params: IDENTITY, threshold: Infinity });
  assert.strictEqual(r.stats.n, EXPECTED.n);
  for (const k of ["sum_x", "sum_y", "sum_xx", "sum_yy", "sum_xy"]) {
    assert.strictEqual(r.stats[k], EXPECTED[k], k);
  }
  assert.strictEqual(r.totalMatches, 0);
});

ok("扫描:按单内参数换算并筛超差,行号含表头", () => {
  const r = R.scanText(CSV_TEXT, { params: PARAMS, threshold: 2.0 });
  assert.strictEqual(r.totalMatches, 3);
  const byId = Object.fromEntries(r.matches.map((m) => [m.id, m]));
  for (const [id, d] of Object.entries(EXPECTED_D)) {
    if (Math.abs(d) > 2.0) {
      assert.ok(byId[id], `应含 ${id}`);
      assert.strictEqual(byId[id].d, d);
    }
  }
  assert.deepStrictEqual(r.matches.map((m) => m.rowNo), [3, 5, 6]);
  assert.strictEqual(r.truncated, false);
});

ok("扫描:超差明细限量缓存,超出只计数", () => {
  const r = R.scanText(CSV_TEXT,
    { params: PARAMS, threshold: 0.0, maxKeep: 2 });
  assert.strictEqual(r.totalMatches, 5);
  assert.strictEqual(r.matches.length, 2);
  assert.strictEqual(r.truncated, true);
});

ok("扫描:逐行错误给出具体行号与原因", () => {
  throwsCsv(
    () => R.scanText("工件号,旧读数,新读数\nA,1\n",
      { params: IDENTITY, threshold: 1 }),
    "第 2 行字段数为 2");
  throwsCsv(
    () => R.scanText("工件号,旧读数,新读数\nA,abc,2\n",
      { params: IDENTITY, threshold: 1 }),
    "第 2 行旧读数「abc」不是有限数值");
  throwsCsv(
    () => R.scanText("工件号,旧读数,新读数\nA,1,\n",
      { params: IDENTITY, threshold: 1 }),
    "第 2 行新读数为空");
  throwsCsv(
    () => R.scanText("工件号,旧读数,新读数\n,1,2\n",
      { params: IDENTITY, threshold: 1 }),
    "第 2 行工件号为空");
  throwsCsv(() => R.scanText("", { params: IDENTITY, threshold: 1 }), "文件为空");
});

ok("扫描:列顺序任意、含无关列也能读", () => {
  const r = R.scanText("备注,新读数,工件号,旧读数\nq,12.9,W-002,12\n",
    { params: IDENTITY, threshold: 0 });
  assert.strictEqual(r.stats.n, 1);
  assert.strictEqual(r.stats.sum_x, 12);
  assert.strictEqual(r.stats.sum_y, 12.9);
  assert.strictEqual(r.matches[0].id, "W-002");
});

/* ---------------- 核对 ---------------- */
ok("核对:配对数必须完全相同", () => {
  const v = R.verifySummary({ ...EXPECTED, n: 4 }, EXPECTED);
  assert.strictEqual(v.ok, false);
  assert.deepStrictEqual(v.mismatches.map((m) => m.key), ["n"]);
});

ok("核对:五个和在复算容差(相对 1e-9)内通过", () => {
  const actual = { ...EXPECTED };
  actual.sum_x = EXPECTED.sum_x * (1 + 5e-10);   // 容差内
  actual.sum_xy = EXPECTED.sum_xy * (1 - 5e-10); // 容差内
  const v = R.verifySummary(actual, EXPECTED);
  assert.ok(v.ok, JSON.stringify(v.mismatches));
});

ok("核对:超出容差被点名,且与服务器 _close 同界", () => {
  const actual = { ...EXPECTED };
  actual.sum_x = EXPECTED.sum_x * (1 + 2e-9);    // 超容差
  const v = R.verifySummary(actual, EXPECTED);
  assert.strictEqual(v.ok, false);
  assert.deepStrictEqual(v.mismatches.map((m) => m.key), ["sum_x"]);
  // 小量级值走绝对容差 1e-9
  const small = { n: 1, sum_x: 0, sum_y: 0, sum_xx: 0, sum_yy: 0, sum_xy: 0 };
  const v2 = R.verifySummary({ ...small, sum_y: 5e-10 }, small);
  assert.ok(v2.ok);
  const v3 = R.verifySummary({ ...small, sum_y: 2e-9 }, small);
  assert.ok(!v3.ok);
});

/* ---------------- 流式读取(scanBlob) ---------------- */
async function blobTests() {
  {
    // 数十万行量级抽验:20 万行流式读,统计量与解析解一致
    const n = 200000;
    const chunk = "工件号,旧读数,新读数\n" +
      Array.from({ length: n }, (_, i) => `P${i},1,2`).join("\n") + "\n";
    const blob = new Blob([chunk]);
    const r = await R.scanBlob(blob, { params: IDENTITY, threshold: 100 });
    assert.strictEqual(r.stats.n, n);
    assert.strictEqual(r.stats.sum_x, n);
    assert.strictEqual(r.stats.sum_xy, 2 * n);
    assert.strictEqual(r.totalMatches, 0); // d = 1,阈值 100
  }
  {
    // 非 UTF-8 字节(GBK 的「中」)报具体编码原因
    const blob = new Blob([new Uint8Array([0xD6, 0xD0, 0x2C, 0x31])]);
    let caught = null;
    try { await R.scanBlob(blob, { params: IDENTITY, threshold: 1 }); }
    catch (e) { caught = e; }
    assert.ok(caught instanceof R.CsvError, "应为 CsvError");
    assert.ok(caught.message.includes("UTF-8"), caught.message);
  }
  {
    // shouldContinue 返回 false 时在途扫描中止
    const blob = new Blob(["工件号,旧读数,新读数\n" + "A,1,2\n".repeat(1000)]);
    let caught = null;
    try {
      await R.scanBlob(blob, { params: IDENTITY, threshold: 1 }, () => false);
    } catch (e) { caught = e; }
    assert.ok(caught instanceof R.ScanAborted, `应为 ScanAborted,实际 ${caught}`);
  }
  console.log("PASS 流式读取:20 万行统计、坏编码中止、取消中止");
  passed += 1;
}

blobTests()
  .then(() => {
    console.log(`\n${passed} 项通过`);
    if (process.exitCode) process.exit(process.exitCode);
  })
  .catch((e) => { console.error("FAIL 流式读取", e); process.exit(1); });
