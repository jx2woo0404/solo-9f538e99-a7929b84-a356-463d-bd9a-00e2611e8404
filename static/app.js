/* 分批改路演练台前端（原生 JS，无外部依赖） */
"use strict";

const state = {
  config: null,          // 当前录入的拓扑
  switched: {},          // rid -> true 表示已切到新下一跳
  result: null,          // 最近一次被采纳的 /api/analyze 返回
  paused: false,         // 设备拒绝或重排失败后暂停后续批次
  replanFailed: false,   // 重排失败：从当前转发表出发无完整安全批次序列
  formDirty: false,
  analyzing: false,      // 有分析请求在途（在途期间锁定全部下发按钮）
  epoch: 0,              // 分析代际：发起新请求/重置时递增，迟到响应按代际丢弃
  batchSeq: 0,           // 已确认批次序号（下发记录编号）
  records: [],           // 下发记录（批次结果 + 重置标记），分析响应不得改动
  lastBatch: null,       // 最近一批确认结果：拒绝/重排失败时仍标明谁已切、谁仍旧
  resetStatus: "idle",   // idle | pending | done | failed
};

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const now = () => new Date().toLocaleTimeString("zh-CN", { hour12: false });

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------
async function init() {
  document.querySelectorAll(".sample-btn").forEach((btn) =>
    btn.addEventListener("click", () => loadSample(btn.dataset.sample)));
  $("#add-router").addEventListener("click", addRouterRow);
  $("#remove-router").addEventListener("click", removeRouterRow);
  $("#plan-btn").addEventListener("click", onPlanClick);
  $("#replan-btn").addEventListener("click", () => submitAnalyze("replan"));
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
  state.replanFailed = false;
  state.formDirty = false;
  state.result = null;
  state.records = [];
  state.lastBatch = null;
  state.batchSeq = 0;
  state.resetStatus = "idle";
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
// 分析请求（代际戳防慢响应竞态）
// ---------------------------------------------------------------------------
async function onPlanClick() {
  if (state.formDirty && Object.values(state.switched).some(Boolean)) {
    if (!confirm("拓扑已修改，将基于当前已切换设备的转发表重新分析，是否继续？")) return;
  }
  await submitAnalyze("manual");
}

async function submitAnalyze(reason = "analyze") {
  clearError();
  let form;
  try {
    form = readForm();
  } catch (e) {
    showError(e.message);
    if (reason === "reset") state.resetStatus = "failed";
    renderResults();
    return null;
  }
  state.config = form;

  // 代际递增：此前发出的所有分析响应一律视为过期
  const myEpoch = ++state.epoch;
  state.analyzing = true;
  lockBatchControls();
  updateStatusBadges();

  const payload = {
    network_ids: form.network_ids,
    batch_limit: form.batch_limit,
    routers: form.routers,
    // 只保留当前拓扑中仍存在的设备状态
    switched: Object.fromEntries(
      form.routers.map((r) => [r.id, Boolean(state.switched[r.id])])),
  };

  let resp = null;
  let data = null;
  let netErr = null;
  try {
    resp = await fetch("/api/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    data = await resp.json();
  } catch (e) {
    netErr = e;
  }

  if (myEpoch !== state.epoch) {
    // 迟到响应：演练状态已更新（新批次/重置/重新规划），直接丢弃，
    // 不得改回转发表、批次或下发记录
    log("info", "已丢弃一份过期的分析响应（演练状态已更新）");
    return null;
  }
  state.analyzing = false;

  if (netErr) {
    showError("分析请求失败：" + netErr.message);
    if (reason === "reset") state.resetStatus = "failed";
    log("bad", "分析请求失败；已确认进度与下发记录保持不变");
    renderResults();
    return null;
  }
  if (!resp.ok) {
    showError((data && data.error) || "分析失败");
    if (reason === "reset") state.resetStatus = "failed";
    log("bad", "分析被拒绝：" + ((data && data.error) || resp.status));
    renderResults();
    return null;
  }

  state.result = data;
  state.switched = { ...data.switched };
  state.formDirty = false;
  if (reason === "reset") state.resetStatus = "done";

  if (data.all_done) {
    state.paused = false;
    state.replanFailed = false;
  } else if (data.plan && data.plan.length) {
    if (state.replanFailed) {
      log("ok", "重新规划成功：已从已确认进度恢复，可继续下发");
    } else if (state.paused) {
      log("info", "已按当前转发表重新规划剩余批次，可继续下发");
    }
    state.paused = false;
    state.replanFailed = false;
  } else if (state.lastBatch || state.paused) {
    // 重排失败：从已确认进度出发没有任何完整安全批次序列。
    // 暂停下发并保留进度与记录，等待值班员重试/调整拓扑/重置。
    state.paused = true;
    state.replanFailed = true;
    log("bad", "重新规划失败：剩余设备无安全批次序列；下发已暂停，" +
      "已确认进度与下发记录保留，可重试");
  }

  renderInputTable();
  renderResults();
  return data;
}

function resetDrill() {
  // 立即使所有在途分析响应失效：回到全旧后，迟到的分析不得改回
  // 转发表、批次或下发记录
  state.epoch += 1;
  state.analyzing = false;
  state.switched = {};
  state.paused = false;
  state.replanFailed = false;
  state.lastBatch = null;
  state.result = null;
  state.records.push({ type: "reset", time: now() });
  state.resetStatus = "pending";
  log("info", "演练重置：全部路由器回到旧下一跳，等待全旧基线分析…");
  if (state.config) renderInputTable();
  submitAnalyze("reset");   // 不等待：重置可在分析在途时发起
  renderResults();
}

// ---------------------------------------------------------------------------
// 下发安全闸：只放行按当前转发表判定安全的批次
// ---------------------------------------------------------------------------
function controlsAllowed() {
  return !state.analyzing && !state.paused && !state.replanFailed;
}

function lockedHint() {
  if (state.analyzing) return "分析进行中，下发操作已锁定…";
  if (state.replanFailed) return "重排失败，下发已暂停：请重试重新规划或调整拓扑";
  return "已暂停：等待按当前转发表重新规划";
}

function isBatchCurrentlySafe(routers) {
  const r = state.result;
  if (!r || r.all_done || !routers.length) return false;
  // 已切设备不得重复下发
  if (routers.some((rid) => state.switched[rid])) return false;
  const key = (arr) => JSON.stringify(arr.slice().sort());
  const want = key(routers);
  // 推荐方案首批
  if (Array.isArray(r.plan) && r.plan.length && key(r.plan[0]) === want) return true;
  // 候选区安全批次
  return (r.feasible_batches || []).some((b) => b.feasible && key(b.routers) === want);
}

function lockBatchControls() {
  document.querySelectorAll("[data-action='execute']").forEach((btn) => {
    btn.disabled = true;
  });
}

// ---------------------------------------------------------------------------
// 结果渲染
// ---------------------------------------------------------------------------
function renderResults() {
  const r = state.result;
  const showDrill = Boolean(r) || state.analyzing || state.records.length > 0;
  $("#drill-card").hidden = !showDrill;
  updateStatusBadges();

  const total = r ? r.router_ids.length : (state.config ? state.config.routers.length : 0);
  const doneCount = Object.values(state.switched).filter(Boolean).length;
  $("#progress-text").innerHTML = `已切换 <b>${doneCount}</b> / ${total} 台` +
    (state.paused ? '　<span class="path-bad">（已暂停：等待重新规划）</span>' : "");

  // 设备拒绝：标明本批谁已切、谁仍旧
  const lb = state.lastBatch;
  const denied = lb ? lb.routers.filter((o) => !o.ok).map((o) => o.rid) : [];
  const okDevs = lb ? lb.routers.filter((o) => o.ok).map((o) => o.rid) : [];
  const pausedBanner = $("#paused-banner");
  if (state.paused && lb && denied.length) {
    pausedBanner.innerHTML =
      `本批存在设备拒绝：<b>${esc(okDevs.join("、") || "无")}</b> 已切新；` +
      `<b class="path-bad">${esc(denied.join("、"))}</b> 拒绝，仍按旧下一跳转发。` +
      "后续批次已暂停，按当前转发表重新规划后可继续。";
    pausedBanner.hidden = false;
  } else {
    pausedBanner.hidden = true;
  }

  // 重排失败：提示 + 暂停 + 可从已确认进度重试
  const failBanner = $("#replan-failed-banner");
  if (state.replanFailed && lb) {
    failBanner.innerHTML = "<b>重新规划失败：</b>从当前转发表（已确认进度）出发，" +
      "剩余设备没有任何安全的批次序列。下发已暂停；已确认进度与下发记录均已保留，" +
      "可点右侧“重试重新规划”，或调整拓扑后重新生成方案，亦可重置演练。";
    failBanner.hidden = false;
  } else {
    failBanner.hidden = true;
  }

  const allDone = Boolean(r && r.all_done);
  $("#done-banner").hidden = !allDone;
  const replanBtn = $("#replan-btn");
  replanBtn.hidden = allDone || !(state.paused || state.replanFailed);
  replanBtn.textContent = state.replanFailed
    ? "重试重新规划（从已确认进度）" : "按当前转发表重新规划";

  renderLastBatch();
  renderRecords();

  if (!r) {
    $("#plan-area").innerHTML = state.analyzing
      ? '<p class="hint">分析中，等待最新规划结果…</p>' : "";
    $("#batches-card").hidden = true;
    $("#fwd-card").hidden = true;
    $("#diag-card").hidden = true;
    return;
  }
  $("#fwd-card").hidden = false;
  renderPlan(r);
  renderFeasibleBatches(r);
  renderForwarding(r);
  renderDiagnosis(r);
}

function renderLastBatch() {
  const area = $("#last-batch-area");
  const lb = state.lastBatch;
  if (!lb) { area.innerHTML = ""; return; }
  const chips = lb.routers.map((o) =>
    `<span class="device-chip ${o.ok ? "chip-new" : "chip-deny"}">` +
    `${esc(o.rid)} ${o.ok ? "已切新" : "拒绝·仍旧"}</span>`).join(" ");
  area.innerHTML = `<div class="last-batch">` +
    `<b>本批确认结果（第 ${lb.seq} 批，${esc(lb.time)}）：</b>${chips}</div>`;
}

function renderRecords() {
  const area = $("#records-area");
  if (!state.records.length) { area.innerHTML = ""; return; }
  const items = state.records.map((rec) => {
    if (rec.type === "reset") {
      return `<li class="rec-reset">[${esc(rec.time)}] —— 演练重置：回到全旧转发表 ——</li>`;
    }
    const chips = rec.routers.map((o) =>
      `<span class="device-chip ${o.ok ? "chip-new" : "chip-deny"}">` +
      `${esc(o.rid)} ${o.ok ? "已切新" : "拒绝·仍旧"}</span>`).join(" ");
    return `<li>[${esc(rec.time)}] 第 ${rec.seq} 批下发确认：${chips}</li>`;
  }).join("");
  area.innerHTML = `<h3>下发记录</h3><ol class="records">${items}</ol>`;
}

function updateStatusBadges() {
  $("#analyze-status").hidden = !state.analyzing;
  const rs = $("#reset-status");
  const text = {
    pending: "重置中：等待全旧基线分析…",
    done: "✔ 已回到全旧转发表（重置完成）",
    failed: "✘ 重置后分析失败，请检查录入后重试",
  }[state.resetStatus];
  rs.hidden = !text;
  rs.textContent = text || "";
  rs.className = "badge" + (state.resetStatus === "done" ? " badge-ok"
    : state.resetStatus === "failed" ? " badge-bad" : "");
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
    let body;
    if (isFirst) {
      body = controlsAllowed() ? batchControls(batch, "plan")
        : `<p class="hint">${lockedHint()}</p>`;
    } else {
      body = `<p class="hint">${state.paused ? "原计划已暂停，待本批复核通过后再继续" : "等待上一批完成"}</p>`;
    }
    return `<div class="plan-batch ${isFirst ? "active" : ""}">
      <div class="batch-title">第 ${i + 1} 批（${batch.length} 台）：${chips}</div>
      ${body}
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
  const ctrl = batch.feasible
    ? (controlsAllowed() ? batchControls(batch.routers, "feasible-" + bi)
      : `<p class="hint">${lockedHint()}</p>`)
    : "";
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
  // 过期防护一：分析在途期间（慢响应），旧批次一律不得重复下发
  if (state.analyzing) {
    log("bad", "分析进行中，本次下发已拒绝（防止慢响应期间重复点击旧批次）");
    return;
  }
  // 过期防护二：暂停期间（设备拒绝待重排 / 重排失败）禁止下发
  if (state.paused || state.replanFailed) {
    log("bad", "下发已暂停：请先按当前转发表重新规划");
    return;
  }
  const btn = document.querySelector(`[data-source="${CSS.escape(source)}"][data-action="execute"]`);
  if (!btn) return;
  const routers = JSON.parse(btn.dataset.routers);
  // 过期防护三：只放行按当前转发表判定安全的批次；
  // 过期批次拒绝下发，已确认进度与下发记录保持不变
  if (!isBatchCurrentlySafe(routers)) {
    log("bad", `批次 [${routers.join("、")}] 已过期：与当前转发表不匹配或不再安全，` +
      "已拒绝下发；已确认进度与下发记录保持不变");
    return;
  }

  const outcomes = routers.map((rid) => {
    const radio = document.querySelector(`input[name="res-${source}-${rid}"]:checked`);
    return { rid, ok: !radio || radio.value === "ok" };
  });
  const okDevices = outcomes.filter((o) => o.ok).map((o) => o.rid);
  const denied = outcomes.filter((o) => !o.ok).map((o) => o.rid);

  okDevices.forEach((rid) => { state.switched[rid] = true; });
  state.batchSeq += 1;
  const record = { type: "batch", seq: state.batchSeq, time: now(), routers: outcomes };
  state.records.push(record);
  state.lastBatch = record;
  state.resetStatus = "idle";

  if (denied.length) {
    state.paused = true;
    log("bad", `第 ${record.seq} 批 [${routers.join("、")}]：成功 ${okDevices.join("、") || "无"}；` +
      `拒绝 ${denied.join("、")}（仍按旧下一跳转发），后续批次暂停，按当前转发表重新规划…`);
  } else {
    log("ok", `第 ${record.seq} 批 [${routers.join("、")}] 全部下发成功，按新下一跳转发`);
  }
  await submitAnalyze("replan");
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
  li.textContent = `[${now()}] ${msg}`;
  $("#log-list").prepend(li);
}

document.addEventListener("DOMContentLoaded", init);
