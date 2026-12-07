/* 旧单复测端到端:对运行中的服务走一遍页面④区的完整流程。
 *
 * 前提:服务已在 BASE_URL(默认 http://127.0.0.1:8765)运行。
 * 通常由 tests/smoke_e2e.py 在起好 gunicorn 后调用,也可手动:
 *   BASE_URL=http://127.0.0.1:8000 node tests/e2e_retest_flow.js
 *
 * 流程与页面演示一致:载入样例 -> 试算 -> 签发 -> 列表筛已签发 ->
 * 取旧单详情 -> 选实验室 -> 用样例配对生成匹配表/错表 -> 浏览器同款
 * RetestCore 管线核对。
 */
"use strict";
const assert = require("node:assert");
const R = require("../app/static/retest.js");

const BASE = process.env.BASE_URL || "http://127.0.0.1:8765";

async function api(path, opts = {}) {
  const res = await fetch(BASE + path, {
    headers: { "Content-Type": "application/json" }, ...opts,
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || (body && body.ok === false)) {
    throw new Error(`${opts.method || "GET"} ${path} -> HTTP ${res.status}: `
      + JSON.stringify(body));
  }
  return body;
}

/* 与页面 buildDemoCsv 相同:样例配对生成 CSV,perturb 时第 3 件旧读数 +0.5 */
function buildCsv(labCode, pairs, perturb) {
  const lines = ["工件号,旧读数,新读数"];
  pairs.forEach((p, i) => {
    let x = p.x;
    if (perturb && i === 2) x = Math.round((x + 0.5) * 1000) / 1000;
    lines.push(`${labCode}-${String(i + 1).padStart(3, "0")},${x},${p.y}`);
  });
  return lines.join("\n") + "\n";
}

async function main() {
  // 1. 载入样例、试算、签发(与页面①②区操作一致)
  await api("/api/samples/load", { method: "POST" });
  const trial = await api("/api/trial", {
    method: "POST",
    body: JSON.stringify({
      lab_codes: ["L1", "L2", "L3", "L4"],
      params: { a_old: 1, b_old: 0, a_new: 1, b_new: 0 },
    }),
  });
  const sheetId = trial.sheet_id;
  await api(`/api/sheets/${sheetId}/issue`, { method: "POST" });

  // 2. 页面④区:列表筛已签发 -> 取旧单 -> 选实验室 L1
  const list = await api("/api/sheets");
  const issued = list.sheets.filter((s) => s.status === "issued")
    .map((s) => s.sheet_id);
  assert.ok(issued.includes(sheetId), "已签发列表应含新单");
  const sheet = await api(`/api/sheets/${sheetId}`);
  for (const k of ["a_old", "b_old", "a_new", "b_new"]) {
    assert.ok(k in sheet.params, `单内参数缺 ${k}`);
  }
  const lab = sheet.snapshot.find((s) => s.lab_code === "L1");
  assert.ok(lab, "单内快照应含 L1");
  for (const k of ["n", "sum_x", "sum_y", "sum_xx", "sum_yy", "sum_xy"]) {
    assert.ok(k in lab, `单内快照缺 ${k}`);
  }

  const samples = await api("/api/samples");
  const sampleL1 = samples.labs.find((l) => l.lab_code === "L1");
  const sampleL2 = samples.labs.find((l) => l.lab_code === "L2");

  // 3. 匹配表:核对通过;阈值 1.0 时 L1 有 5 件超差,行号 5-9
  const scan1 = await R.scanBlob(
    new Blob([buildCsv("L1", sampleL1.pairs, false)]),
    { params: sheet.params, threshold: 1.0 });
  const v1 = R.verifySummary(scan1.stats, lab);
  assert.ok(v1.ok, "匹配表应核对通过: " + JSON.stringify(v1.mismatches));
  assert.strictEqual(scan1.totalMatches, 5);
  assert.deepStrictEqual(scan1.matches.map((m) => m.rowNo), [5, 6, 7, 8, 9]);
  assert.deepStrictEqual(scan1.matches.map((m) => m.id),
    ["L1-004", "L1-005", "L1-006", "L1-007", "L1-008"]);
  console.log("PASS 匹配表核对通过,5 件超差,行号 5-9");

  // 4. 错表(一件旧读数 +0.5):n 相同,Σx/Σx²/Σxy 被点名
  const scan2 = await R.scanBlob(
    new Blob([buildCsv("L1", sampleL1.pairs, true)]),
    { params: sheet.params, threshold: 1.0 });
  const v2 = R.verifySummary(scan2.stats, lab);
  assert.ok(!v2.ok, "错表应核对失败");
  assert.deepStrictEqual(v2.mismatches.map((m) => m.key).sort(),
    ["sum_x", "sum_xx", "sum_xy"]);
  console.log("PASS 错表核对失败,点名 Σx/Σx²/Σxy");

  // 5. 拿错实验室的表(L2 对 L1 快照):配对数不符
  const scan3 = await R.scanBlob(
    new Blob([buildCsv("L2", sampleL2.pairs, false)]),
    { params: sheet.params, threshold: 1.0 });
  const v3 = R.verifySummary(scan3.stats, lab);
  assert.ok(!v3.ok, "别室的表应核对失败");
  assert.ok(v3.mismatches.some((m) => m.key === "n"), "应点名配对数 n");
  console.log("PASS 别室的表核对失败,点名配对数 n");

  console.log("\n旧单复测端到端 3 项通过");
}

main().catch((e) => { console.error("FAIL", e.message); process.exit(1); });
