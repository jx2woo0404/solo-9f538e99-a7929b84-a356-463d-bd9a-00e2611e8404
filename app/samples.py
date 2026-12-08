"""演练页内置样例。

样例 1（two_chains）：6 台路由器、两个网段、单批上限 2。
两条互相独立的三节点链路，换路把转发方向整体反转（旧 R1→R2→R3→直连，
新 直连←R1←R2←R3）。链头先切可逐台推进，链尾先切立刻成环；两条链路
互不影响，可以穿插。演练中可制造设备拒绝后按当前转发表重新规划。

样例 2（opposite_order）：4 台路由器、两个网段、单批上限 2。
两个网段要求的首切设备完全相反：NET-A 只能从 R1 开始切，NET-B 只能从
R4 开始切。全旧/全新各自连通，但任何单台、任意两台先切都会在某个网段
绕成环，属于无解场景，用于演示“卡在哪些转发路径”的诊断输出。
"""

SAMPLES = {
    "six_routers": {
        "label": "样例1：6 台 / 单批 2 台（可完成，含拒绝重排）",
        "network_ids": ["NET-A", "NET-B"],
        "batch_limit": 2,
        "routers": [
            # 链路一 R1-R2-R3：旧方向 R1→R2→R3→直连，新方向反转，R1 直连
            {"id": "R1", "hops": {"NET-A": ["R2", "DIRECT"], "NET-B": ["R2", "DIRECT"]}},
            {"id": "R2", "hops": {"NET-A": ["R3", "R1"], "NET-B": ["R3", "R1"]}},
            {"id": "R3", "hops": {"NET-A": ["DIRECT", "R2"], "NET-B": ["DIRECT", "R2"]}},
            # 链路二 R4-R5-R6，结构同上
            {"id": "R4", "hops": {"NET-A": ["R5", "DIRECT"], "NET-B": ["R5", "DIRECT"]}},
            {"id": "R5", "hops": {"NET-A": ["R6", "R4"], "NET-B": ["R6", "R4"]}},
            {"id": "R6", "hops": {"NET-A": ["DIRECT", "R5"], "NET-B": ["DIRECT", "R5"]}},
        ],
        "switched": {},
        "hint": (
            "两条独立三节点链路换路反转方向：每条链路只能从链头（R1/R4）开始切，"
            "链尾先切会立刻成环；两条链路互不影响，可穿插下发，适合演示拒绝后重排。"
        ),
    },
    "opposite_order": {
        "label": "样例2：4 台 / 单批 2 台（顺序冲突，排不通）",
        "network_ids": ["NET-A", "NET-B"],
        "batch_limit": 2,
        "routers": [
            # NET-A：旧 R1→R2→R3→R4→直连，新反向，只能从 R1 开始切
            # NET-B：旧 R1 直连、R4→R3→R2→R1，新反向，只能从 R4 开始切
            {"id": "R1", "hops": {"NET-A": ["R2", "DIRECT"], "NET-B": ["DIRECT", "R2"]}},
            {"id": "R2", "hops": {"NET-A": ["R3", "R1"], "NET-B": ["R1", "R3"]}},
            {"id": "R3", "hops": {"NET-A": ["R4", "R2"], "NET-B": ["R2", "R4"]}},
            {"id": "R4", "hops": {"NET-A": ["DIRECT", "R3"], "NET-B": ["R3", "DIRECT"]}},
        ],
        "switched": {},
        "hint": (
            "全旧、全新配置各自都通，但 NET-A 只能从 R1 开始切、NET-B 只能从 R4 "
            "开始切；任何一台或两台先切都会在另一个网段绕成环，无法完成切换。"
        ),
    },
}
