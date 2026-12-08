/* 分批改路演练台前端（原生 JS，无外部依赖） */
"use strict";

const state = {
  config: null,          // 当前录入的拓扑
  switched: {},          // rid -> true 表示已切到新下一跳
  result: null,          // 最近一次 /api/analyze 返回
  paused: false,         // 出现拒绝后暂停后续批次
  formDirty: false,
};

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------
async function init() {
  document.querySelectorAll(".sample-btn").forEach((btn) =>
    btn.addEventListener("click", () => loadSample(btn.dataset.sample)));
  $("#add-router").addEventListener("click", addRouterRow);
  $("#remove-router").addEventListener("click", removeRouterRow);
  $("#plan-btn").addEventListener("click", onPlanClick);
  $("#replan-btn").addEventListener("click", () => submitAnalyze());
  $("#reset-btn").addEventListener("click", resetDrill);
  ["net0", "net1", "batch-limit"].forEach((id) =>
    $("#" + id).addEventListener("input", markDirty));
  await loadSample("six_routers");
}

function markDirty() { state.formDirty = true; }

// ---------------------------------------------------------------------------
// 录入表格
// ---------------------------------------------------------------------------
async function loadSample(key) {
  const resp = await fetch("/api/samples");
  const samples = await resp.json();
  const sample = samples[key];
  state.config = {
    network_ids: sample.network_ids.slice(),
    batch_limit: sample.batch_limit,
    routers: sample.routers.map((r) => ({
      id: r.id,
      hops: Object.fromEntries(
        sample.network_ids.map((n) => [n, r.hops[n].slice()])),
    })),
  };
  state.switched = {};
  state.paused = false;
  state.formDirty = false;
  $("#sample-hint").textContent = sample.hint;
  renderInputTable();
  log("info", `已载入${sample.label}`);
  await submitAnalyze();
}

function renderInputTable() {
  const nets = state.config.network_ids;
  $("#net0").value = nets[0] || "";
  $("#net1").value = nets[1] || "";
  $("#batch-limit").value = state.config.batch_limit;

  const head = $("#router-head");
  let headHtml = "<th>路由器 ID</th>";
  nets.forEach((n) => {
    headHtml += `<th colspan="2">网段 ${esc(n)} 下一跳</th>`;
  });
  headHtml += "<th>当前状态</th>";
  head.innerHTML = headHtml;

  const body = $("#router-body");
  // 二级表头（旧/新）放在数据行之前
  let subRowHtml = '<tr class="sub-head"><th></th>';
  nets.forEach((n) => {
    subRowHtml += `<th class="mono">旧 →</th><th class="mono">新 →</th>`;
  });
  subRowHtml += "<th></th></tr>";

  body.innerHTML = subRowHtml + state.config.routers.map((r, idx) => {
    let html = `<tr data-idx="${idx}">
      <td><input class="rid-input" value="${esc(r.id)}" data-field="id"></td>`;
    nets.forEach((n) => {
      const [oldH, newH] = r.hops[n];
      html += `<td><input class="hop-input" data-net="${esc(n)}" data-kind="0" value="${esc(oldH)}"></td>
               <td><input class="hop-input" data-net="${esc(n)}" data-kind="1" value="${esc(newH)}"></td>`;
    });
    const isNew = state.switched[r.id];
    html += `<td><span class="device-chip ${isNew ? "chip-new" : "chip-old"}">
      ${isNew ? "已切新" : "仍旧"}</span></td></tr>`;
    return html;
  }).join("");

  body.querySelectorAll("input").forEach((inp) =>
    inp.addEventListener("input", markDirty));
}

function addRouterRow() {
  if (state.config.routers.length >= 8) {
    showError("最多录入 8 台路由器");
    return;
  }
  const idx = state.config.routers.length + 1;
  const rid = uniqueRouterId("R" + idx);
  const hops = Object.fromEntries(
    state.config.network_ids.map((n) => [n, ["DIRECT", "DIRECT"]]));
  state.config.routers.push({ id: rid, hops });
  renderInputTable();
  markDirty();
}

function uniqueRouterId(base) {
  const existing = new Set(state.config.routers.map((r) => r.id));
  let candidate = base, i = 1;
  while (existing.has(candidate)) candidate = base + "-" + i++;
  return candidate;
}

function removeRouterRow() {
  if (state.config.routers.length <= 1) {
    showError("至少保留 1 台路由器");
    return;
  }
  const removed = state.config.routers.pop();
  delete state.switched[removed.id];
  renderInputTable();
  markDirty();
}

function readForm() {
  const nets = [$("#net0").value.trim(), $("#net1").value.trim()].filter(Boolean);
  if (nets.length === 0) throw new Error("至少填写一个网段名称");
  const limit = parseInt($("#batch-limit").value, 10);
  if (!Number.isFinite(limit) || limit < 1) throw new Error("单批设备数上限必须 >= 1");

  const routers = [];
  const seen = new Set();
  document.querySelectorAll("#router-body tr[data-idx]").forEach((tr) => {
    const rid = tr.querySelector(".rid-input").value.trim();
    if (!rid) throw new Error("存在空的路由器 ID");
    if (seen.has(rid)) throw new Error(`路由器 ID 重复：${rid}`);
    seen.add(rid);
    const hops = {};
    nets.forEach((n) => { hops[n] = ["", ""]; });
    tr.querySelectorAll(".hop-input").forEach((inp) => {
      hops[inp.dataset.net][parseInt(inp.dataset.kind, 10)] = inp.value.trim();
    });
    routers.push({ id: rid, hops });
  });
  return { network_ids: nets, batch_limit: limit, routers };
}

function showError(msg) {
  const el = $("#input-error");
  el.textContent = msg;
  el.hidden = false;
}
function clearError() { $("#input-error").hidden = true; }

// ---------------------------------------------------------------------------
// 分析请求
// ---------------------------------------------------------------------------
async function onPlanClick() {
  if (state.formDirty && Object.values(state.switched).some(Boolean)) {
    if (!confirm("拓扑已修改，将基于当前已切换设备的转发表重新分析，是否继续？")) return;
  }
  await submitAnalyze();
}

async function submitAnalyze() {
  clearError();
  let form;
  try {
    form = readForm();
  } catch (e) {
    showError(e.message);
    return;
  }
  state.config = form;
  const payload = {
    network_ids: form.network_ids,
    batch_limit: form.batch_limit,
    routers: form.routers,
    // 只保留当前拓扑中仍存在的设备状态
    switched: Object.fromEntries(
      form.routers.map((r) => [r.id, Boolean(state.switched[r.id])])),
  };
  const resp = await fetch("/api/analyze", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await resp.json();
  if (!resp.ok) {
    showError(data.error || "分析失败");
    return;
  }
  state.result = data;
  state.switched = { ...data.switched };
  state.formDirty = false;
  renderInputTable();
  renderResults();
}

function resetDrill() {
  state.switched = {};
  state.paused = false;
  log("info", "演练重置：全部路由器回到旧下一跳");
  submitAnalyze();
}

// ---------------------------------------------------------------------------
// 结果渲染
// ---------------------------------------------------------------------------
function renderResults() {
  const r = state.result;
  $("#drill-card").hidden = false;
  $("#fwd-card").hidden = false;

  const doneCount = Object.values(state.switched).filter(Boolean).length;
  $("#progress-text").innerHTML =
    `已切换 <b>${doneCount}</b> / ${r.router_ids.length} 台` +
    (state.paused ? '　<span class="path-bad">（已暂停：等待重新规划）</span>' : "");
  $("#paused-banner").hidden = !state.paused;
  $("#done-banner").hidden = !r.all_done;
  $("#replan-btn").hidden = r.all_done || !state.paused;

  renderPlan(r);
  renderFeasibleBatches(r);
  renderForwarding(r);
  renderDiagnosis(r);
}

function renderPlan(r) {
  const area = $("#plan-area");
  if (r.all_done) { area.innerHTML = '<p class="path-ok">✅ 切换方案已全部执行完毕。</p>'; return; }
  if (!r.plan) {
    area.innerHTML = '<p class="path-bad">⚠ 从当前状态出发不存在可行批次序列，请查看下方卡点诊断。</p>';
    return;
  }
  if (r.plan.length === 0) { area.innerHTML = ""; return; }

  area.innerHTML = r.plan.map((batch, i) => {
    const chips = batch.map((rid) =>
      `<span class="device-chip ${state.switched[rid] ? "chip-new" : "chip-old"}">${esc(rid)}</span>`
    ).join(" ");
    const isFirst = i === 0;
    return `<div class="plan-batch ${isFirst ? "active" : ""}">
      <div class="batch-title">第 ${i + 1} 批（${batch.length} 台）：${chips}</div>
      ${isFirst ? batchControls(batch, "plan") :
        `<p class="hint">${state.paused ? "原计划已暂停，待本批复核通过后再继续" : "等待上一批完成"}</p>`}
    </div>`;
  }).join("");
  area.querySelectorAll("[data-action='execute']").forEach((btn) =>
    btn.addEventListener("click", () => executeBatch(btn.dataset.source)));
}

function renderFeasibleBatches(r) {
  const card = $("#batches-card");
  if (r.all_done || !r.feasible_batches.length) { card.hidden = true; return; }
  card.hidden = false;
  const safe = r.feasible_batches.filter((b) => b.feasible);
  const unsafe = r.feasible_batches.filter((b) => !b.feasible);

  $("#batches-area").innerHTML =
    `<p><b class="path-ok">安全批次 ${safe.length} 个</b>，
      不安全批次 ${unsafe.length} 个（展开可见失败的切换子集与环路路径）。</p>` +
    r.feasible_batches.map((b, bi) => batchCardHtml(b, bi)).join("");

  document.querySelectorAll("#batches-area [data-action='execute']").forEach((btn) =>
    btn.addEventListener("click", () => executeBatch(btn.dataset.source)));
}

function batchCardHtml(batch, bi) {
  const head = `<div class="batch-box" style="${batch.feasible ? "" : "background:#fef2f2;border-color:#fca5a5"}">
    <div class="batch-title">
      <span class="${batch.feasible ? "path-ok" : "path-bad"}">
        ${batch.feasible ? "✔ 安全" : "✘ 不安全"}</span>
      批次：${batch.routers.map(esc).join("、")}
      （${batch.routers.length} 台，校验 ${batch.checks.length} 个切换子集）
    </div>`;
  const ctrl = batch.feasible ? batchControls(batch.routers, "feasible-" + bi) : "";
  const failChecks = batch.checks.filter((c) => !c.ok);
  const evidence = `<details><summary>查看子集校验明细（${failChecks.length} 个失败子集）</summary>
    <table class="subset-table"><thead><tr><th>已切子集</th><th>结果</th><th>失败转发路径</th></tr></thead><tbody>
    ${batch.checks.map((c) => `<tr>
      <td class="mono">${c.switched_in_subset.length ? c.switched_in_subset.map(esc).join(",") : "（空集，切换前）"}</td>
      <td class="${c.ok ? "path-ok" : "path-bad"}">${c.ok ? "通" : "不通"}</td>
      <td class="mono">${c.failures.map((f) =>
        `[${esc(f.network)}] ${esc(f.router)}: ${esc(f.path_text)}`).join("<br>") || "—"}</td>
    </tr>`).join("")}
    </tbody></table></details>`;
  return head + ctrl + evidence + "</div>";
}

function batchControls(routers, source) {
  return `<div>
    ${routers.map((rid) => `<label class="device-row mono">
      <span class="device-chip chip-old">${esc(rid)}</span>
      下发结果：
      <input type="radio" name="res-${source}-${esc(rid)}" value="ok" checked> 成功
      <input type="radio" name="res-${source}-${esc(rid)}" value="deny"> 拒绝
    </label>`).join("")}
    <button type="button" class="primary" data-action="execute" data-source="${esc(source)}"
      data-routers='${esc(JSON.stringify(routers))}'>确认本批下发结果</button>
  </div>`;
}

async function executeBatch(source) {
  const btn = document.querySelector(`[data-source="${CSS.escape(source)}"][data-action="execute"]`);
  const routers = JSON.parse(btn.dataset.routers);
  const okDevices = [];
  const deniedDevices = [];
  routers.forEach((rid) => {
    const val = document.querySelector(
      `input[name="res-${source}-${rid}"]:checked`).value;
    if (val === "ok") okDevices.push(rid);
    else deniedDevices.push(rid);
  });

  okDevices.forEach((rid) => { state.switched[rid] = true; });
  if (deniedDevices.length) {
    state.paused = true;
    log("bad", `批次 [${routers.join("、")}] 下发：成功 ${okDevices.join("、") || "无"}；` +
      `拒绝 ${deniedDevices.join("、")}，后续批次暂停`);
  } else {
    state.paused = false;  // 重排后整批复核通过，演练继续
    log("ok", `批次 [${routers.join("、")}] 全部下发成功，按新下一跳转发`);
  }
  await submitAnalyze();
  if (state.result && state.result.diagnosis && deniedDevices.length) {
    log("bad", "重新规划失败：剩余设备无安全批次，详见卡点诊断");
  } else if (deniedDevices.length) {
    log("info", "已按当前转发表重新规划剩余设备的切换批次");
  }
}

// ---------------------------------------------------------------------------
// 转发表
// ---------------------------------------------------------------------------
function renderForwarding(r) {
  const nets = r.network_ids;
  let html = `<table><thead><tr><th>路由器</th><th>状态</th>` +
    nets.map((n) => `<th>到 ${esc(n)} 的转发路径</th>`).join("") + `</tr></thead><tbody>`;

  r.router_ids.forEach((rid) => {
    const isNew = state.switched[rid];
    html += `<tr><td><b>${esc(rid)}</b></td>
      <td><span class="fwd-switch ${isNew ? "fwd-new" : "fwd-old"}">
        ${isNew ? "新下一跳" : "旧下一跳"}</span></td>`;
    nets.forEach((n) => {
      const entry = r.current_state.networks[n].find((e) => e.router === rid);
      html += `<td class="mono ${entry.ok ? "path-ok" : "path-bad"}">
        ${entry.ok ? "✔" : "✘"} ${esc(entry.path_text)}</td>`;
    });
    html += "</tr>";
  });
  html += "</tbody></table>";
  html = (r.current_state.ok
    ? '<p class="path-ok">✔ 当前转发表下，每台路由器到两个网段均可达。</p>'
    : '<p class="path-bad">✘ 当前转发表存在不通路径（见下表红色行）。</p>') + html;
  $("#fwd-area").innerHTML = html;
}

// ---------------------------------------------------------------------------
// 卡点诊断
// ---------------------------------------------------------------------------
function renderDiagnosis(r) {
  const card = $("#diag-card");
  if (!r.diagnosis) { card.hidden = true; return; }
  card.hidden = false;
  const d = r.diagnosis;
  let html = `<div class="diag-block"><b>结论：</b>${esc(d.reason)}</div>`;

  html += "<h3>基线校验</h3>" + d.endpoints.map((ep) =>
    `<div class="diag-block ${ep.ok ? "good" : ""}">
      <b>${esc(ep.title)}：${ep.ok ? "全网可达" : "本身就不通"}</b>
      ${failureList(ep.failures)}</div>`).join("");

  html += "<h3>逐台试切（当前状态下只切一台）</h3>";
  html += `<table><thead><tr><th>试切设备</th><th>结果</th><th>卡住的转发路径</th></tr></thead><tbody>` +
    d.singletons.map((s) => `<tr>
      <td><b>${esc(s.router)}</b></td>
      <td class="${s.ok ? "path-ok" : "path-bad"}">${s.ok ? "通" : "成环/不通"}</td>
      <td class="mono">${s.failures.map((f) =>
        `[${esc(f.network)}] ${esc(f.router)}: ${esc(f.path_text)}`).join("<br>") || "—"}</td>
    </tr>`).join("") + "</tbody></table>";

  if (d.pairs && d.pairs.length) {
    html += `<h3>两台同时试切仍失败的组合</h3>` +
      d.pairs.map((p) => `<div class="diag-block">
        <b>${esc(p.routers.join(" + "))}</b>${failureList(p.failures)}</div>`).join("");
  }
  $("#diag-area").innerHTML = html;
}

function failureList(failures) {
  if (!failures.length) return "";
  return `<ul class="mono" style="margin:6px 0 0;padding-left:18px">` +
    failures.map((f) => `<li>[${esc(f.network)}] 从 ${esc(f.router)} 出发：
      <span class="path-bad">${esc(f.path_text)}</span></li>`).join("") + "</ul>";
}

// ---------------------------------------------------------------------------
// 日志
// ---------------------------------------------------------------------------
function log(level, msg) {
  const li = document.createElement("li");
  li.className = level;
  const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  li.textContent = `[${time}] ${msg}`;
  $("#log-list").prepend(li);
}

document.addEventListener("DOMContentLoaded", init);
