# MVP实施与验收

> 最后更新:2026-12-29

## 摘要

素材建议先确认现有项目边界，再分阶段构建事件闭环。Fake Runtime 可先验证订阅和投递，再接入真实 Runtime。已实现本地 CLI、子进程和 Neo 适配，当前验证范围见 [[白板架构与运行机制]]。

## 内容

可选方案是 PostgreSQL 加 Dispatcher，持久事件以数据库为准；技术选型须先检查现有系统。阶段依次覆盖白板与事件、订阅与 Inbox、Runtime 适配、依赖与安全、可视化。验收覆盖订阅唤醒、排队、崩溃恢复、去重、并发依赖、授权及预算；CLI、API 和测试日志可先证明核心闭环。

## 本地实测记录

2026-12-29 用 Bun 1.3.13 运行 [full-test](../mvp/test-case/full-test)，10 组 38 项、214 条断言通过，无跳过。严格 TypeScript 检查通过。可执行入口及前置条件见 [README](../mvp/README.md)。

| 设计目标 | 本次证据 |
|---|---|
| 自动唤醒、忙时排队、离线恢复、人工控制 | demo、runtime、recovery，含常驻服务和独立发布进程 |
| 事务一致性、租约、失败恢复 | races，多进程争抢、SIGKILL、入队与 ACK 故障注入 |
| 隔离、幂等、合并依赖、预算 | permissions、routing、budgets，含 130 个工作流与 390 个完成任务 |
| 独立进程和 Neo 接入 | process、neo-local，真实 Neo CLI 配合本地模拟模型 |
| 会话检查点和运行中收件 | session，验证 ACK 回滚、暂停、工作流隔离和陈旧租约 |

### 在线工作流实测

2026-12-29，真实 Neo Agent 使用 MiniMax-M4 独立完成 [测试验收简报](../outputs/Neo在线协作-验收简报-20261229/report.md) 和 [样例对账](../outputs/Neo在线协作-样例对账-20261229/report.md)。前者使用本轮 full-test 的 [本地计数](../outputs/Neo在线协作-验收简报-20261229/counts.json)，后者使用内置样例。在线运行单独验收，不计入离线回归。

[验收轨迹](../outputs/Neo在线协作-验收简报-20261229/trace.jsonl) 中分析员进程 9239 进入 idle 后被草稿唤醒。编辑进程 9240 在工具间接收统计，提交后被强制结束。新进程 9282 以同一 Session ID 恢复 6 条历史消息，并在最终简报中正确复述未出现在前序白板事实里的交接编号。可在 [白板与审计](../outputs/Neo在线协作-验收简报-20261229/evidence.json) 核对输入与因果关系。

尚未系统评估模型准确率、长会话压缩、跨机器调度或长时间负载。当前提供 CLI 展示和控制，未实现图形面板。

### 已打开终端实测

先启动 Desk1、Desk2 两个独立 Neo 交互终端，随后在第三个窗口启动白板。Desk1 自主选择 dev-pomo 并订阅，Desk2 用 LIST 发现后订阅并发布提案，两边依次收件、评审、定稿。三次跨终端投递均有 Neo 原生回执。两个进程 PID 分别为 20097 和 20460，接入前后保持不变。此轮实测的是空闲唤醒，忙时投递沿用原生机制，未在本次交互终端中单独验证。

[白板实录](../outputs/Neo终端白板-20261229/白板实录.md) · [事件日志](../outputs/Neo终端白板-20261229/events.log) · [Desk1](../outputs/Neo终端白板-20261229/Desk1.png) · [Desk2](../outputs/Neo终端白板-20261229/Desk2.png) · [Board](../outputs/Neo终端白板-20261229/Board.png)

增加 terminal 测试后完整回归为 11 组 40 项、225 条断言通过，类型检查通过。上一节的 10 组数字是此前在线简报的输入。

### 2026-12-29 交付验收与限制

本轮按 [[从消息投递到自主交付]] 的七项核查修整。白板 [full-test](../mvp/test-case/full-test) 逐组调用 20 个入口，76 项通过，518 条断言，无失败或跳过。包含真实 Neo 进程配合本地模型替身的启动、恢复和项目隔离测试。在线实验单独计证，见 [复现步骤和用量](../mvp/LIVE-ACCEPTANCE.md)。

- 第一轮同时打开两个项目各两个 Neo。四个 Session 均读取本项目知识，收到同伴消息，未检出另一项目的试验编号。[阶段函数](../outputs/Neo自主协作-20261229/pomodoro.json) 通过 7201 个整数秒检查，[媒体预算](../outputs/Neo自主协作-20261229/media.json) 通过篇数和余额检查，均由独立成员完成终验。
- 第二轮四个 Neo 交付 [timer.py](../outputs/Neo自主协作-20261229/timer.py)。两次打回后 Pine 交第三版，Mint 独立验收。期间有桥接重启、提高房间额度和暂停普通讨论。模型限额中断后 operator 对同一版本重新运行测试并完成 FINISH。[审计](../outputs/Neo自主协作-20261229/timer.json) 中 operatorFinish 为 true。目标成功与所有成员收到最终通知是两个条件，后者未验证。
- 三份审计均已从持久数据重新生成并逐字比对，三个交付物经当前检查器复验通过。第二轮记录 206 次用量回调，prompt 9,449,316，completion 197,628。未配置单价，没有可核实的美元账单或单 Agent 对照。新版讨论限额在离线测试中验证，未重跑全程无人介入的四人实验。

配套 Neo 严格验证在源码与测试逐文件匹配的隔离副本执行，使用空 HOME、短真实临时目录和配套 bot-comments。开启 NEO_STRICT_SKIPS=1，scripts/verify.sh 返回 ALL GREEN，类型检查、3623 项测试与 57 个 PTY 场景通过。此前个人环境、临时路径别名与长路径导致过失败，尤其终端截图中断言文字被换行。复验未放宽断言。详见 [恢复说明](../outputs/Neo自主协作-20261229/恢复说明.md)。

## 关联主题

[[事件驱动白板]]、[[事件路由与投递]]、[[Agent运行与唤醒]]、[[协作流程与数据契约]]、[[可靠性与权限]]、[[业界协作机制]]

## 来源

- raw/OPC-Event-Driven-Blackboard.md#L245 | quote: 优先复用 OPC 现有数据库、服务语言、Agent 注册与调度机制。若是全新项目且暂无既定约束，建议：
- raw/OPC-Event-Driven-Blackboard.md#L248 | quote: - 单独 Dispatcher/Worker 进程：持久化事件路由、投递、重试、Runtime 调用。
- raw/OPC-Event-Driven-Blackboard.md#L250 | quote: - 简单 REST/RPC API 或 MCP 工具适配器。实时前端可用 SSE 或 WebSocket 订阅白板更新。
- raw/OPC-Event-Driven-Blackboard.md#L268 | quote: - **Phase 0：确认边界。** 检查项目代码、现有 Agent 生命周期/消息接口、数据库与鉴权；明确白板与现有 OA 层是集成还是独立模块。
- raw/OPC-Event-Driven-Blackboard.md#L269 | quote: - **Phase 1：共享白板 + Event Log。** 实现最小 schema、发布/查询 API、版本与事务性事件；写单元及集成测试。
- raw/OPC-Event-Driven-Blackboard.md#L270 | quote: - **Phase 2：订阅 + Dispatcher + Inbox。** 实现显式订阅、持久投递与幂等去重。先使用 Fake Agent Runtime 验证机制，无需支付模型调用成本。
- raw/OPC-Event-Driven-Blackboard.md#L271 | quote: - **Phase 3：Runtime 唤醒适配。** 接入真实 OPC Agent 或单一选定后端，支持 idle、busy、offline、暂停及失败恢复。
- raw/OPC-Event-Driven-Blackboard.md#L272 | quote: - **Phase 4：任务依赖、权限、审计与控制。** 完成原子认领、依赖解锁、重试、预算、停止及权限边界。
- raw/OPC-Event-Driven-Blackboard.md#L273 | quote: - **Phase 5：可视化白板。** 用真实数据展示 Topic、条目、任务和 Agent 状态；验证人可理解并干预完整工作流。
- raw/OPC-Event-Driven-Blackboard.md#L300 | quote: 至少构建一个可重复运行的端到端测试，包含三个以上独立 Agent（允许 Fake Runtime），并证明：
- raw/OPC-Event-Driven-Blackboard.md#L314 | quote: 最小演示形式：命令行 + API + 测试日志即可证明核心机制；UI 可作为后续交付，不应阻塞 MVP 事件闭环验证。
