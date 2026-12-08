"""端到端 HTTP 冒烟：完整模拟值班员在网页上的演练流程。

用法：python -I tests/e2e_http.py [base_url]
需要先启动服务（run_wsgi.py 或 Docker Compose 中的 Flask 服务）。
"""

import json
import sys
import urllib.request

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8000"
PASS, FAIL = 0, 0


def call(method, path, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(
        BASE + path, data=data,
        headers={"Content-Type": "application/json"}, method=method)
    try:
        with urllib.request.urlopen(req) as resp:
            return resp.status, json.loads(resp.read())
    except urllib.error.HTTPError as exc:
        return exc.code, json.loads(exc.read())


def check(name, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  PASS  {name}")
    else:
        FAIL += 1
        print(f"  FAIL  {name}  {detail}")


def main():
    status, samples = call("GET", "/api/samples")
    check("GET /api/samples", status == 200 and "six_routers" in samples)

    s1 = samples["six_routers"]
    print("\n[场景1] 样例1 初次规划")
    status, r = call("POST", "/api/analyze", {
        "network_ids": s1["network_ids"], "batch_limit": s1["batch_limit"],
        "routers": s1["routers"], "switched": {}})
    check("规划存在且为 3 批", status == 200 and r["plan"] is not None
          and len(r["plan"]) == 3, str(r.get("plan")))
    check("当前转发表全网可达", r["current_state"]["ok"])
    check("每个安全批次都有子集证据",
          all(len(b["checks"]) == 2 ** len(b["routers"])
              for b in r["feasible_batches"] if b["feasible"]))

    print("\n[场景2] 第一批下发，R4 拒绝、R1 成功 → 暂停并重排")
    switched = {"R1": True}  # R4 拒绝，保持旧下一跳
    status, r2 = call("POST", "/api/analyze", {
        "network_ids": s1["network_ids"], "batch_limit": s1["batch_limit"],
        "routers": s1["routers"], "switched": switched})
    check("已改成功的 R1 照常转发（当前表仍通）", r2["current_state"]["ok"])
    check("重排方案不包含已完成的 R1",
          r2["plan"] is not None and all("R1" not in b for b in r2["plan"]))
    check("重排方案可覆盖剩余 5 台",
          sorted(x for b in r2["plan"] for x in b) ==
          ["R2", "R3", "R4", "R5", "R6"])

    print("\n[场景3] 按重排方案逐批执行到底，中途状态全部保持连通")
    for batch in r2["plan"]:
        for rid in batch:
            switched[rid] = True
        status, step = call("POST", "/api/analyze", {
            "network_ids": s1["network_ids"], "batch_limit": s1["batch_limit"],
            "routers": s1["routers"], "switched": switched})
        check(f"批次 {batch} 后全网连通", step["current_state"]["ok"])
    final = step
    check("全部切换完成", final["all_done"] and final["plan"] == [])
    check("终态转发表全部走新路径",
          all(e["ok"] for net in final["current_state"]["networks"].values()
              for e in net))

    print("\n[场景4] 样例2 无解：必须指出卡住的转发路径")
    s2 = samples["opposite_order"]
    status, r3 = call("POST", "/api/analyze", {
        "network_ids": s2["network_ids"], "batch_limit": s2["batch_limit"],
        "routers": s2["routers"], "switched": {}})
    check("无可行方案", r3["plan"] is None)
    check("没有任何安全批次",
          all(not b["feasible"] for b in r3["feasible_batches"]))
    diag = r3["diagnosis"]
    check("全旧/全新基线均通", all(e["ok"] for e in diag["endpoints"]))
    check("4 台逐台试切全部失败",
          len(diag["singletons"]) == 4 and all(not s["ok"] for s in diag["singletons"]))
    check("诊断给出具体环路路径",
          all("->" in f["path_text"] for s in diag["singletons"] for f in s["failures"]))

    print("\n[场景5] 重排失败：已确认进度保留，当前转发表仍通并给出诊断")
    # X 已切后，Y/Z 互相牵制：Z 可切但切完 Y 必成环 → 无完整批次序列
    deadend = {
        "network_ids": ["NET-A"],
        "batch_limit": 2,
        "routers": [
            {"id": "X", "hops": {"NET-A": ["Y", "DIRECT"]}},
            {"id": "Y", "hops": {"NET-A": ["DIRECT", "Z"]}},
            {"id": "Z", "hops": {"NET-A": ["Y", "Y"]}},
        ],
    }
    status, r4 = call("POST", "/api/analyze", {**deadend, "switched": {"X": True}})
    check("已确认的 X 保持已切状态", r4["switched"]["X"] is True)
    check("当前转发表仍全网可达", r4["current_state"]["ok"])
    check("重排无完整方案", r4["plan"] is None)
    check("给出卡点诊断且逐台试切有失败",
          r4["diagnosis"] is not None
          and any(not s["ok"] for s in r4["diagnosis"]["singletons"]))
    singles = [b for b in r4["feasible_batches"] if len(b["routers"]) == 1]
    check("候选区仍按当前转发表判定安全批次（唯一安全单台为 Z）",
          [b["routers"] for b in singles if b["feasible"]] == [["Z"]])

    print(f"\n结果：{PASS} 通过 / {FAIL} 失败")
    sys.exit(1 if FAIL else 0)


if __name__ == "__main__":
    main()
