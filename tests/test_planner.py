"""规划引擎关键路径自测（纯标准库 unittest，python -I 可直接运行）。"""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app.planner import (  # noqa: E402
    DIRECT,
    Engine,
    ValidationError,
    analyze,
    trace_path,
    validate_and_normalize,
)
from app.samples import SAMPLES  # noqa: E402


def sample_payload(key, switched=None, limit=None):
    s = SAMPLES[key]
    return {
        "network_ids": s["network_ids"],
        "batch_limit": limit if limit is not None else s["batch_limit"],
        "routers": s["routers"],
        "switched": switched or {},
    }


def make_engine(payload):
    cfg = validate_and_normalize(payload)
    return Engine(cfg["network_ids"], cfg["routers"])


class TestTraceAndEvaluation(unittest.TestCase):
    def setUp(self):
        self.engine = make_engine(sample_payload("six_routers"))
        self.all_old = {rid: False for rid in self.engine.ids}

    def test_all_old_reachable(self):
        result = self.engine.evaluate(self.all_old)
        self.assertTrue(result["ok"])
        ok, path = trace_path(self.engine.by_id, "R1", "NET-A", self.all_old)
        self.assertTrue(ok)
        self.assertEqual(path, ["R1", "R2", "R3", DIRECT])

    def test_all_new_reachable_reversed(self):
        all_new = {rid: True for rid in self.engine.ids}
        result = self.engine.evaluate(all_new)
        self.assertTrue(result["ok"])
        ok, path = trace_path(self.engine.by_id, "R3", "NET-A", all_new)
        self.assertTrue(ok)
        self.assertEqual(path, ["R3", "R2", "R1", DIRECT])

    def test_loop_detected_midway(self):
        # 链尾 R3 先切：R3 新下一跳回指 R2，R2 旧下一跳指向 R3 => 成环
        switched = dict(self.all_old)
        switched["R3"] = True
        ok, path = trace_path(self.engine.by_id, "R2", "NET-A", switched)
        self.assertFalse(ok)
        self.assertEqual(path, ["R2", "R3", "R2"])  # 末位重复即环点

    def test_batch_requires_every_subset_safe(self):
        # {R2, R3} 同批：只切 R2 时 R1<->R2 成环、只切 R3 时 R2<->R3 成环
        check = self.engine._check_batch(self.all_old, ("R2", "R3"))
        self.assertFalse(check["feasible"])
        failed = {tuple(c["switched_in_subset"]) for c in check["checks"] if not c["ok"]}
        self.assertEqual(failed, {("R2",), ("R3",), ("R2", "R3")})

    def test_safe_pair_batch_across_independent_chains(self):
        # R1 与 R4 分属两条独立链路，同批任意子集都安全
        check = self.engine._check_batch(self.all_old, ("R1", "R4"))
        self.assertTrue(check["feasible"])
        self.assertEqual(len(check["checks"]), 4)  # 2^2 个子集


class TestPlanning(unittest.TestCase):
    def test_six_router_plan_exists_and_completes(self):
        result = analyze(sample_payload("six_routers"))
        self.assertIsNotNone(result["plan"])
        self.assertEqual(len(result["plan"]), 3)  # 批次数最少的方案
        switched = {}
        for batch in result["plan"]:
            self.assertLessEqual(len(batch), 2)
            for rid in batch:
                switched[rid] = True
            step = analyze(sample_payload("six_routers", switched=switched))
            self.assertTrue(step["current_state"]["ok"])
        self.assertTrue(all(switched.values()))

    def test_limit_one_still_plannable_head_first(self):
        result = analyze(sample_payload("six_routers", limit=1))
        self.assertIsNotNone(result["plan"])
        self.assertEqual(len(result["plan"]), 6)
        # 链头 R1/R4 必须先于同链其他设备
        order = [b[0] for b in result["plan"]]
        self.assertLess(order.index("R1"), order.index("R2"))
        self.assertLess(order.index("R2"), order.index("R3"))

    def test_opposite_order_unsolvable_with_diagnosis(self):
        result = analyze(sample_payload("opposite_order"))
        self.assertIsNone(result["plan"])
        self.assertEqual(
            [b for b in result["feasible_batches"] if b["feasible"]], [])
        diag = result["diagnosis"]
        # 全旧、全新基线都通
        self.assertTrue(all(ep["ok"] for ep in diag["endpoints"]))
        # 每台单独试切都失败，且能指出具体环路路径
        self.assertEqual(len(diag["singletons"]), 4)
        self.assertTrue(all(not s["ok"] for s in diag["singletons"]))
        for s in diag["singletons"]:
            self.assertTrue(s["failures"])
            self.assertIn("->", s["failures"][0]["path_text"])
        # 任意两台同切同样失败
        self.assertEqual(len(diag["pairs"]), 6)

    def test_replan_after_partial_denial(self):
        result = analyze(sample_payload("six_routers"))
        first_batch = result["plan"][0]
        # 第一批只成功一台（另一台“拒绝”），已成功设备照常转发
        switched = {first_batch[0]: True}
        replanned = analyze(sample_payload("six_routers", switched=switched))
        self.assertTrue(replanned["current_state"]["ok"])
        self.assertIsNotNone(replanned["plan"])
        for batch in replanned["plan"]:
            self.assertNotIn(first_batch[0], batch)

    def test_replan_chain_tail_denial(self):
        # 链路一已全部切完，链路二 R4、R5 已切、R6 拒绝：剩余 R6 单台可收尾
        switched = {rid: rid in ("R1", "R2", "R3", "R4", "R5")
                    for rid in ("R1", "R2", "R3", "R4", "R5", "R6")}
        replanned = analyze(sample_payload("six_routers", switched=switched))
        self.assertTrue(replanned["current_state"]["ok"])
        self.assertEqual(replanned["plan"], [["R6"]])

    def test_all_done_state(self):
        switched = {f"R{i}": True for i in range(1, 7)}
        result = analyze(sample_payload("six_routers", switched=switched))
        self.assertTrue(result["all_done"])
        self.assertEqual(result["plan"], [])
        self.assertTrue(result["current_state"]["ok"])

    def test_replan_failure_state_keeps_progress_and_diagnoses(self):
        # 可达但无解的中间状态：X 已切（当前转发表仍通），剩余 Y/Z 互相牵制，
        # Z 可切但切完 Y 必成环 —— 重排失败时必须保留进度并给出诊断。
        payload = {
            "network_ids": ["NET-A"],
            "batch_limit": 2,
            "routers": [
                {"id": "X", "hops": {"NET-A": ["Y", "DIRECT"]}},
                {"id": "Y", "hops": {"NET-A": ["DIRECT", "Z"]}},
                {"id": "Z", "hops": {"NET-A": ["Y", "Y"]}},
            ],
            "switched": {"X": True},
        }
        result = analyze(payload)
        self.assertTrue(result["switched"]["X"])          # 已确认进度保留
        self.assertTrue(result["current_state"]["ok"])    # 当前转发表仍全网可达
        self.assertIsNone(result["plan"])                 # 重排失败：无完整批次序列
        diag = result["diagnosis"]
        self.assertIsNotNone(diag)
        singles = {s["router"]: s["ok"] for s in diag["singletons"]}
        self.assertFalse(singles["Y"])   # Y 一切即与 Z 成环
        self.assertTrue(singles["Z"])    # Z 单切可达，但之后 Y 卡死
        # 候选区仍按当前转发表判定：唯一安全单台批次是 Z
        feasible_singles = [b["routers"] for b in result["feasible_batches"]
                            if b["feasible"] and len(b["routers"]) == 1]
        self.assertEqual(feasible_singles, [["Z"]])
        # 全新配置本身不通（Y<->Z 互指），诊断基线应能指出
        self.assertFalse(diag["endpoints"][1]["ok"])


class TestValidation(unittest.TestCase):
    def test_unknown_next_hop_rejected(self):
        payload = sample_payload("six_routers")
        payload["routers"][0]["hops"]["NET-A"][0] = "R99"
        with self.assertRaises(ValidationError):
            analyze(payload)

    def test_duplicate_router_id_rejected(self):
        payload = sample_payload("six_routers")
        payload["routers"][1]["id"] = payload["routers"][0]["id"]
        with self.assertRaises(ValidationError):
            analyze(payload)

    def test_too_many_routers_rejected(self):
        payload = sample_payload("six_routers")
        payload["routers"] = payload["routers"] + [
            {"id": f"X{i}", "hops": {"NET-A": ["R1", "R1"], "NET-B": ["R1", "R1"]}}
            for i in range(3)]
        with self.assertRaises(ValidationError):
            analyze(payload)

    def test_empty_hop_rejected(self):
        payload = sample_payload("six_routers")
        payload["routers"][0]["hops"]["NET-A"][1] = "  "
        with self.assertRaises(ValidationError):
            analyze(payload)

    def test_direct_accepted_case_insensitive(self):
        payload = sample_payload("six_routers")
        payload["routers"][0]["hops"]["NET-A"][1] = "direct"
        result = analyze(payload)
        self.assertIn("R1", result["router_ids"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
