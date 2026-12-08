"""分批路由切换演练的核心规划逻辑（纯标准库实现，不依赖 Flask）。

业务模型
--------
- 录入 n 台路由器（1 <= n <= 8），每个网段（最多两个）在每台路由器上都有
  一个旧下一跳和一个新下一跳；下一跳可以是另一台路由器，或 ``DIRECT``
  （表示该网段直连，本设备直接送达，不再转发）。
- 每台路由器在一次切换中 *同时* 把两个网段的下一跳从旧改成新，不存在
  只切一个网段的中间态。
- 安全判定：对任意状态（每台设备处于 OLD/NEW），逐网段逐设备沿下一跳
  跟踪。能到达 DIRECT 即连通；在路由器之间成环或指向不存在的设备即失败，
  失败时返回完整转发路径，便于指出“卡在哪些转发路径”。
- 批次安全性：同批设备无论先改哪台、后改哪台，中途任意时刻都必须连通，
  即要求该批次的 *每个子集*（共 2^k 种切换顺序下的中间状态）都安全。
"""

from __future__ import annotations

from collections import deque
from itertools import combinations

MAX_ROUTERS = 8
MAX_NETWORKS = 2
DIRECT = "DIRECT"


class ValidationError(ValueError):
    """输入数据不合法。"""


# ---------------------------------------------------------------------------
# 输入校验与规整
# ---------------------------------------------------------------------------
def validate_and_normalize(payload):
    """校验前端入参，返回规整后的结构。

    返回::

        {
            "network_ids": ["A", "B"],
            "batch_limit": 2,
            "routers": [
                {"id": "R1", "hops": {"A": ("R2", "R3"), "B": (...)}},
                ...
            ],
            "switched": {"R1": False, ...},
        }
    """
    if not isinstance(payload, dict):
        raise ValidationError("请求体必须是 JSON 对象")

    network_ids = payload.get("network_ids") or ["NET-A", "NET-B"]
    if not isinstance(network_ids, list) or not network_ids:
        raise ValidationError("network_ids 必须是非空数组")
    network_ids = [str(x).strip() for x in network_ids]
    if len(network_ids) > MAX_NETWORKS:
        raise ValidationError(f"最多支持 {MAX_NETWORKS} 个网段")
    if len(set(network_ids)) != len(network_ids):
        raise ValidationError("网段名称不能重复")

    raw_routers = payload.get("routers")
    if not isinstance(raw_routers, list) or not raw_routers:
        raise ValidationError("至少录入 1 台路由器")
    if len(raw_routers) > MAX_ROUTERS:
        raise ValidationError(f"最多支持 {MAX_ROUTERS} 台路由器")

    ids = []
    for r in raw_routers:
        if not isinstance(r, dict):
            raise ValidationError("路由器条目必须是对象")
        rid = str(r.get("id", "")).strip()
        if not rid:
            raise ValidationError("存在未命名的路由器")
        ids.append(rid)
    if len(set(ids)) != len(ids):
        raise ValidationError("路由器 ID 不能重复")
    id_set = set(ids)

    routers = []
    for r in raw_routers:
        rid = str(r["id"]).strip()
        hops_in = r.get("hops")
        if not isinstance(hops_in, dict):
            raise ValidationError(f"{rid} 缺少 hops 配置")
        hops = {}
        for net in network_ids:
            entry = hops_in.get(net)
            if not isinstance(entry, (list, tuple)) or len(entry) != 2:
                raise ValidationError(f"{rid} 在网段 {net} 上需要 [旧下一跳, 新下一跳]")
            old_nh = _normalize_hop(entry[0], rid, net, id_set)
            new_nh = _normalize_hop(entry[1], rid, net, id_set)
            hops[net] = (old_nh, new_nh)
        routers.append({"id": rid, "hops": hops})

    try:
        batch_limit = int(payload.get("batch_limit", len(ids)))
    except (TypeError, ValueError):
        raise ValidationError("单批设备数上限必须是整数")
    if batch_limit < 1:
        raise ValidationError("单批设备数上限至少为 1")
    if batch_limit > len(ids):
        batch_limit = len(ids)

    switched_in = payload.get("switched", {}) or {}
    if not isinstance(switched_in, dict):
        raise ValidationError("switched 必须是对象")
    switched = {}
    for rid in ids:
        switched[rid] = bool(switched_in.get(rid, False))

    return {
        "network_ids": network_ids,
        "batch_limit": batch_limit,
        "routers": routers,
        "switched": switched,
    }


def _normalize_hop(value, router_id, net, id_set):
    hop = str(value if value is not None else "").strip()
    if not hop:
        raise ValidationError(f"{router_id} 在网段 {net} 上存在空下一跳")
    if hop.upper() == DIRECT:
        return DIRECT
    if hop not in id_set:
        raise ValidationError(
            f"{router_id} 在网段 {net} 上的下一跳 {hop} 不是已录入的路由器"
            "（直连请填 DIRECT）"
        )
    return hop


# ---------------------------------------------------------------------------
# 转发路径跟踪
# ---------------------------------------------------------------------------
def _effective_hop(router, net, is_new):
    return router["hops"][net][1 if is_new else 0]


def trace_path(routers_by_id, start_router_id, net, switched):
    """从 start_router_id 出发跟踪某个网段的转发路径。

    返回 ``(ok, path)``：
    - ok=True  时 path 为路由器 ID 序列，末尾元素为 DIRECT；
    - ok=False 时 path 为路由器 ID 序列，末位重复出现的设备即环点
      （或末尾为 None 表示悬空下一跳，规整后理论上不会出现）。
    """
    path = [start_router_id]
    current = start_router_id
    seen = {start_router_id}
    while True:
        router = routers_by_id.get(current)
        if router is None:  # 悬空（防御性分支，正常输入已被拦截）
            path.append(None)
            return False, path
        nh = _effective_hop(router, net, bool(switched.get(current)))
        if nh == DIRECT:
            path.append(DIRECT)
            return True, path
        if nh in seen:  # 成环
            path.append(nh)
            return False, path
        seen.add(nh)
        path.append(nh)
        current = nh


def format_path(path):
    """把 trace_path 的路径格式化为可读字符串。"""
    return " -> ".join("(直连)" if p == DIRECT else ("(悬空)" if p is None else p) for p in path)


# ---------------------------------------------------------------------------
# 评估引擎（带缓存）
# ---------------------------------------------------------------------------
class Engine:
    def __init__(self, network_ids, routers):
        self.network_ids = network_ids
        self.routers = routers
        self.by_id = {r["id"]: r for r in routers}
        self.ids = [r["id"] for r in routers]
        self._cache = {}

    def evaluate(self, switched):
        """评估一个状态：返回全量转发路径与是否全网段全设备连通。"""
        key = tuple(bool(switched.get(r)) for r in self.ids)
        cached = self._cache.get(key)
        if cached is not None:
            return cached

        all_ok = True
        networks = {}
        for net in self.network_ids:
            entries = []
            for rid in self.ids:
                ok, path = trace_path(self.by_id, rid, net, switched)
                if not ok:
                    all_ok = False
                entries.append({"router": rid, "ok": ok, "path": path,
                                "path_text": format_path(path)})
            networks[net] = entries

        result = {"ok": all_ok, "networks": networks}
        self._cache[key] = result
        return result

    def feasible_batches(self, switched, limit):
        """枚举在当前状态下可安全下发的批次（含每个子集的安全证据）。"""
        remaining = [r for r in self.ids if not switched[r]]
        batches = []
        for size in range(1, min(limit, len(remaining)) + 1):
            for combo in combinations(remaining, size):
                check = self._check_batch(switched, combo)
                batches.append({
                    "routers": list(combo),
                    "feasible": check["feasible"],
                    "checks": check["checks"],
                })
        # 安全批次优先，大批次优先，便于前端展示与 BFS 取用
        batches.sort(key=lambda b: (not b["feasible"], -len(b["routers"]),
                                    tuple(self.ids.index(x) for x in b["routers"])))
        return batches

    def _check_batch(self, switched, batch):
        """同批设备的任意切换子集（任意下发顺序的中间态）都必须安全。"""
        members = list(batch)
        checks = []
        feasible = True
        for k in range(len(members) + 1):
            for subset in combinations(members, k):
                trial = dict(switched)
                for rid in subset:
                    trial[rid] = True
                result = self.evaluate(trial)
                checks.append({
                    "switched_in_subset": list(subset),
                    "ok": result["ok"],
                    "failures": _collect_failures(result),
                })
                if not result["ok"]:
                    feasible = False
        return {"feasible": feasible, "checks": checks}

    def plan(self, switched, limit):
        """BFS 求批次数最少的完整切换方案；无解返回 None。"""
        if all(switched.values()):
            return []
        start = tuple(switched[r] for r in self.ids)
        # (状态掩码, 方案)
        queue = deque([(start, [])])
        visited = {start}
        while queue:
            mask, steps = queue.popleft()
            cur = {rid: bool(bit) for rid, bit in zip(self.ids, mask)}
            remaining = [r for r in self.ids if not cur[r]]
            # 大批次优先：BFS 下第一个抵达全量状态的方案批次数最少
            for size in range(min(limit, len(remaining)), 0, -1):
                for combo in combinations(remaining, size):
                    if not self._check_batch(cur, combo)["feasible"]:
                        continue
                    new_mask = tuple(
                        bit or (rid in combo) for rid, bit in zip(self.ids, mask)
                    )
                    if new_mask in visited:
                        continue
                    new_steps = steps + [list(combo)]
                    if all(new_mask):
                        return new_steps
                    visited.add(new_mask)
                    queue.append((new_mask, new_steps))
        return None

    def diagnose(self, switched, limit):
        """排不通时给出卡点诊断。"""
        diag = {"endpoints": [], "singletons": [], "pairs": []}

        all_old = {rid: False for rid in self.ids}
        all_new = {rid: True for rid in self.ids}
        diag["endpoints"].append(self._endpoint_check("全旧配置（演练前基线）", all_old))
        diag["endpoints"].append(self._endpoint_check("全新配置（演练后目标）", all_new))

        remaining = [r for r in self.ids if not switched[r]]
        for rid in remaining:
            trial = dict(switched)
            trial[rid] = True
            result = self.evaluate(trial)
            diag["singletons"].append({
                "router": rid,
                "ok": result["ok"],
                "failures": _collect_failures(result),
            })

        # 两台同时切的诊断仅在单台全灭且设备数有限时补充，避免页面信息过载
        stuck = [s for s in diag["singletons"] if not s["ok"]]
        if len(stuck) >= 2 and len(remaining) <= MAX_ROUTERS:
            for a, b in combinations(remaining, 2):
                trial = dict(switched)
                trial[a] = trial[b] = True
                result = self.evaluate(trial)
                if not result["ok"]:
                    diag["pairs"].append({
                        "routers": [a, b],
                        "failures": _collect_failures(result),
                    })
        return diag

    def _endpoint_check(self, title, switched_state):
        result = self.evaluate(switched_state)
        return {
            "title": title,
            "ok": result["ok"],
            "failures": _collect_failures(result),
        }


def _collect_failures(evaluation):
    failures = []
    for net, entries in evaluation["networks"].items():
        for entry in entries:
            if not entry["ok"]:
                failures.append({
                    "network": net,
                    "router": entry["router"],
                    "path": entry["path"],
                    "path_text": entry["path_text"],
                })
    return failures


# ---------------------------------------------------------------------------
# 顶层入口
# ---------------------------------------------------------------------------
def analyze(payload):
    """对外唯一分析入口，返回前端直接可渲染的完整结果。"""
    cfg = validate_and_normalize(payload)
    engine = Engine(cfg["network_ids"], cfg["routers"])
    switched = cfg["switched"]

    current = engine.evaluate(switched)
    all_done = all(switched.values())

    response = {
        "network_ids": cfg["network_ids"],
        "router_ids": [r["id"] for r in cfg["routers"]],
        "batch_limit": cfg["batch_limit"],
        "switched": switched,
        "all_done": all_done,
        "current_state": _serialize_evaluation(current),
        "feasible_batches": [],
        "plan": None,
        "diagnosis": None,
    }

    if all_done:
        response["plan"] = []
        return response

    if not current["ok"]:
        # 当前转发表已经不通（通常是改了录入数据），先指出卡点
        response["diagnosis"] = {
            "reason": "当前转发表本身存在不通的转发路径，请先修正录入数据",
            **engine.diagnose(switched, cfg["batch_limit"]),
        }
        return response

    batches = engine.feasible_batches(switched, cfg["batch_limit"])
    response["feasible_batches"] = batches
    plan = engine.plan(switched, cfg["batch_limit"])
    response["plan"] = plan

    if plan is None:
        response["diagnosis"] = {
            "reason": "从当前状态出发，没有任何批次能保证同批任意下发顺序下全网连通",
            **engine.diagnose(switched, cfg["batch_limit"]),
        }
    return response


def _serialize_evaluation(evaluation):
    return {
        "ok": evaluation["ok"],
        "networks": evaluation["networks"],
    }
