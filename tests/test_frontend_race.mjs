/* 前端慢响应/竞态回归测试（Node >= 18，无外部依赖）。
 *
 * 用 vm 加载 static/app.js，注入 DOM/fetch 桩，模拟值班员在慢响应下的操作：
 *  场景1 慢响应期间重复点击旧批次        → 必须被拒绝，进度不被二次修改
 *  场景2 过期/不安全批次、含已切设备批次  → 拒绝下发，进度与下发记录保留
 *  场景3 重置后在途响应迟到              → 不得改回转发表、批次或下发记录
 *  场景4 重排失败                       → 暂停、保留本批明细与记录、可重试恢复
 *
 * 运行：node tests/test_frontend_race.mjs
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let src = readFileSync(join(ROOT, "static", "app.js"), "utf8");
// 导出内部状态与函数，便于断言与驱动
src += `
;globalThis.__test__ = {
  get state() { return state; },
  executeBatch, submitAnalyze, resetDrill, isBatchCurrentlySafe,
};`;

// ---------------------------------------------------------------------------
// DOM 桩
// ---------------------------------------------------------------------------
function makeEl(id) {
  return {
    id: id || "", hidden: false, disabled: false, textContent: "", innerHTML: "",
    value: "", className: "", dataset: {}, style: {},
    addEventListener() {}, appendChild() {}, prepend() {},
    querySelector() { return makeEl(); },
    querySelectorAll() { return []; },
    classList: { add() {}, remove() {}, toggle() {} },
  };
}

function makeDocument() {
  const registry = new Map();
  return {
    querySelector(sel) {
      if (!registry.has(sel)) registry.set(sel, makeEl(sel));
      return registry.get(sel);
    },
    querySelectorAll() { return []; },
    createElement() { return makeEl(); },
    addEventListener() {},
  };
}

// ---------------------------------------------------------------------------
// fetch 桩：请求挂起，测试手动控制何时返回（模拟慢响应/乱序）
// ---------------------------------------------------------------------------
function makeFetch() {
  const calls = [];
  const pending = [];
  const f = (url, opts) => new Promise((resolve) => {
    calls.push({ url, opts });
    pending.push(resolve);
  });
  f.calls = calls;
  f.pendingCount = () => pending.length;
  f.replyNext = (data, ok = true) => {
    const resolve = pending.shift();
    if (!resolve) throw new Error("没有待响应的请求");
    resolve({ ok, json: async () => data });
  };
  return f;
}

// ---------------------------------------------------------------------------
// 分析响应夹具（结构对齐 app/planner.py 的 analyze 输出）
// ---------------------------------------------------------------------------
const IDS = ["R1", "R2", "R3", "R4", "R5", "R6"];
const NETS = ["NET-A", "NET-B"];

function analyzeResp(switchedMap, plan, feasible = []) {
  const networks = {};
  for (const n of NETS) {
    networks[n] = IDS.map((rid) => ({
      router: rid, ok: true, path: [rid, "DIRECT"], path_text: `${rid} -> (直连)`,
    }));
  }
  return {
    network_ids: NETS, router_ids: IDS, batch_limit: 2,
    switched: Object.fromEntries(IDS.map((r) => [r, Boolean(switchedMap[r])])),
    all_done: IDS.every((r) => switchedMap[r]),
    current_state: { ok: true, networks },
    feasible_batches: feasible,
    plan, diagnosis: null,
  };
}
const feasibleBatch = (routers) => ({ routers, feasible: true, checks: [] });

// ---------------------------------------------------------------------------
// 测试脚手架
// ---------------------------------------------------------------------------
let PASS = 0, FAIL = 0;
function check(name, cond, detail = "") {
  if (cond) { PASS += 1; console.log(`  PASS  ${name}`); }
  else { FAIL += 1; console.log(`  FAIL  ${name}  ${detail}`); }
}
const tick = () => new Promise((r) => setTimeout(r, 0));

function boot() {
  const document = makeDocument();
  const fetch = makeFetch();
  const sandbox = {
    document, fetch,
    CSS: { escape: (s) => String(s) },
    confirm: () => true,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  const T = sandbox.__test__;
  // 表单桩：readForm 需要网段名与单批上限
  document.querySelector("#net0").value = "NET-A";
  document.querySelector("#net1").value = "NET-B";
  document.querySelector("#batch-limit").value = "2";
  // 日志捕获
  const logs = [];
  document.querySelector("#log-list").prepend = (li) => logs.unshift(li.textContent);
  return { document, fetch, T, logs };
}

function seedResult(T, data) {
  T.state.result = data;
  T.state.switched = { ...data.switched };
}

function presetBatch(document, source, routers, outcomes = {}) {
  const btn = document.querySelector(`[data-source="${source}"][data-action="execute"]`);
  btn.dataset.routers = JSON.stringify(routers);
  for (const rid of routers) {
    document.querySelector(`input[name="res-${source}-${rid}"]:checked`).value =
      outcomes[rid] || "ok";
  }
}

// ---------------------------------------------------------------------------
// 场景1：慢响应期间重复点击旧批次 → 拒绝
// ---------------------------------------------------------------------------
async function scenario1() {
  console.log("\n[场景1] 慢响应期间重复点击旧批次 → 拒绝");
  const { document, fetch, T, logs } = boot();
  seedResult(T, analyzeResp({}, [["R1", "R4"], ["R2", "R5"], ["R3", "R6"]],
    [feasibleBatch(["R1", "R4"])]));
  presetBatch(document, "plan", ["R1", "R4"], { R4: "deny" });

  const p1 = T.executeBatch("plan");   // 第 1 批：R1 成功、R4 拒绝，重排迟迟未返回
  check("确认后进入分析中（按钮已锁定）", T.state.analyzing === true);
  check("R1 已切、R4 仍旧", T.state.switched.R1 === true && !T.state.switched.R4);
  check("已暂停等待重排", T.state.paused === true);
  check("分析请求已发出 1 次", fetch.calls.length === 1);

  // 重排未返回，值班员再次点击同一旧批次（这次把 R4 标成成功）
  presetBatch(document, "plan", ["R1", "R4"], { R4: "ok" });
  await T.executeBatch("plan");
  check("重复点击被拒绝：未再发分析请求", fetch.calls.length === 1);
  check("重复点击未改动进度：R4 仍旧", !T.state.switched.R4);
  check("下发记录未被重复写入", T.state.records.length === 1);
  check("拒绝留痕", logs.some((l) => l.includes("分析进行中")));

  // 重排结果终于返回
  fetch.replyNext(analyzeResp({ R1: true }, [["R4"], ["R2", "R5"], ["R3", "R6"]],
    [feasibleBatch(["R4"])]));
  await p1;
  check("重排成功后解除暂停", T.state.paused === false);
  check("方案以最新响应为准", T.state.result.plan[0].join(",") === "R4");
}

// ---------------------------------------------------------------------------
// 场景2：过期/不安全批次拒绝，进度与下发记录保留
// ---------------------------------------------------------------------------
async function scenario2() {
  console.log("\n[场景2] 过期批次拒绝下发，进度与记录保留");
  const { document, fetch, T, logs } = boot();
  // 当前转发表：R1 已切；安全集合 = 方案首批 {R4} 或候选 {R4}
  seedResult(T, analyzeResp({ R1: true }, [["R4"], ["R2", "R5"], ["R3", "R6"]],
    [feasibleBatch(["R4"])]));
  T.state.records.push({ type: "batch", seq: 1, time: "t",
    routers: [{ rid: "R1", ok: true }, { rid: "R4", ok: false }] });

  // 旧方案里的 {R2,R5} 已不在当前安全集合中
  presetBatch(document, "stale", ["R2", "R5"]);
  await T.executeBatch("stale");
  check("过期批次被拒绝：未发分析请求", fetch.calls.length === 0);
  check("过期批次未改动进度", !T.state.switched.R2 && !T.state.switched.R5);
  check("下发记录保留", T.state.records.length === 1);
  check("拒绝留痕", logs.some((l) => l.includes("已过期")));

  // 含已切设备 R1 的批次同样拒绝
  presetBatch(document, "stale2", ["R1", "R4"]);
  await T.executeBatch("stale2");
  check("含已切设备的批次被拒绝", fetch.calls.length === 0 && !T.state.switched.R4);

  // 按当前转发表安全的批次正常放行
  presetBatch(document, "cur", ["R4"]);
  const p = T.executeBatch("cur");
  check("当前安全批次放行", fetch.calls.length === 1 && T.state.switched.R4 === true);
  fetch.replyNext(analyzeResp({ R1: true, R4: true }, [["R2", "R5"], ["R3", "R6"]]));
  await p;
  check("下发记录追加为 2 条", T.state.records.length === 2);
}

// ---------------------------------------------------------------------------
// 场景3：等待分析时发起重置；迟到的分析不得改回
// ---------------------------------------------------------------------------
async function scenario3() {
  console.log("\n[场景3] 重置在途分析可发起；迟到响应不得改回");
  const { document, fetch, T, logs } = boot();
  seedResult(T, analyzeResp({ R1: true, R4: true }, [["R2", "R5"], ["R3", "R6"]],
    [feasibleBatch(["R2", "R5"])]));
  T.state.records.push({ type: "batch", seq: 1, time: "t",
    routers: [{ rid: "R1", ok: true }] });

  // 一次普通重排在途（慢响应）
  const p1 = T.submitAnalyze("replan");
  check("重排在途", T.state.analyzing === true && fetch.pendingCount() === 1);

  // 等待分析时发起重置
  T.resetDrill();
  check("重置后立即回到全旧", Object.values(T.state.switched).every((v) => !v));
  check("重置状态=进行中", T.state.resetStatus === "pending");
  check("重置留下记录标记", T.state.records.some((r) => r.type === "reset"));
  check("重置触发了全旧基线分析", fetch.pendingCount() === 2);

  // 迟到的重排响应（旧代际）先返回
  fetch.replyNext(analyzeResp({ R1: true, R4: true }, [["R2", "R5"]]));
  await p1;
  check("迟到响应被丢弃：转发表仍全旧",
    Object.values(T.state.switched).every((v) => !v));
  check("迟到响应未改回批次", T.state.result === null);
  check("迟到响应未动下发记录",
    T.state.records.filter((r) => r.type === "reset").length === 1 &&
    T.state.records.filter((r) => r.type === "batch").length === 1);
  check("丢弃留痕", logs.some((l) => l.includes("过期")));

  // 全旧基线分析返回 → 重置完成
  const allOld = analyzeResp({}, [["R1", "R4"], ["R2", "R5"], ["R3", "R6"]],
    [feasibleBatch(["R1", "R4"])]);
  fetch.replyNext(allOld);
  await tick();
  check("重置状态=完成", T.state.resetStatus === "done");
  check("全旧基线方案已生效",
    T.state.result && T.state.result.plan.length === 3);
}

// ---------------------------------------------------------------------------
// 场景4：重排失败 → 提示、暂停、保留、可从已确认进度重试
// ---------------------------------------------------------------------------
async function scenario4() {
  console.log("\n[场景4] 重排失败：暂停、保留明细与记录、重试恢复");
  const { document, fetch, T } = boot();
  seedResult(T, analyzeResp({}, [["R1", "R4"], ["R2", "R5"], ["R3", "R6"]],
    [feasibleBatch(["R1", "R4"])]));
  presetBatch(document, "plan", ["R1", "R4"], { R4: "deny" });

  const p1 = T.executeBatch("plan");
  fetch.replyNext(analyzeResp({ R1: true }, null, []));  // 重排失败：无完整方案
  await p1;
  check("重排失败后暂停下发", T.state.paused === true && T.state.replanFailed === true);
  check("本批明细保留：R1 已切 / R4 拒绝仍旧",
    T.state.lastBatch &&
    T.state.lastBatch.routers.some((o) => o.rid === "R1" && o.ok) &&
    T.state.lastBatch.routers.some((o) => o.rid === "R4" && !o.ok));
  check("已确认进度保留", T.state.switched.R1 === true && !T.state.switched.R4);
  check("下发记录保留", T.state.records.length === 1);

  // 暂停期间任何下发都被拒绝
  presetBatch(document, "x", ["R4"]);
  await T.executeBatch("x");
  check("暂停期间下发被拒绝", fetch.calls.length === 1 && !T.state.switched.R4);

  // 从已确认进度重试重排，成功后恢复
  const p2 = T.submitAnalyze("replan");
  fetch.replyNext(analyzeResp({ R1: true }, [["R4"], ["R2", "R5"], ["R3", "R6"]],
    [feasibleBatch(["R4"])]));
  await p2;
  check("重试成功后恢复下发", T.state.paused === false && T.state.replanFailed === false);
  check("进度与记录未丢", T.state.switched.R1 === true && T.state.records.length === 1);
}

// ---------------------------------------------------------------------------
async function main() {
  await scenario1();
  await scenario2();
  await scenario3();
  await scenario4();
  console.log(`\n结果：${PASS} 通过 / ${FAIL} 失败`);
  process.exit(FAIL ? 1 : 0);
}

main();
