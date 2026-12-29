# OPC：Event-driven Blackboard（事件驱动多 Agent 白板）

> 项目启动设计稿 v0.1 | 2026-12-27 | 整理：Kypo  
> 用途：作为新项目及新开发会话的背景材料、架构提案和 MVP 实施说明。本文描述的是**建议设计**，并非已实现的 OPC 功能。项目现有技术栈、代码结构与接口需要在开工前核实。

## 1. 背景与目标

当前 OPC 系统（根据 Anders 与创意记录 Agent Ani 的讨论）已经实现了 Agent 之间共享工作结果，但不共享完整中间推理、工具调用过程或私有对话上下文。这种边界应当保留：上游产生干净的工作产物，下游按需消费，不必继承上游的全部上下文。

目前的缺口在于 Agent 之间缺少自主驱动能力。即使上游已经完成工作，下游 Agent 也可能保持 idle，直到用户、主 Agent 或其他外部调度再次触发它。类似 OA 的层级式任务分配、汇报机制可以保留，但不应该成为所有协作的必经路径。

Ani 提出了两点关键建议：

1. **白板 / 共享层**：让同一项目内的相关 Agent 能够读写共同的工作空间，发布结果、发现、决策、问题和任务状态，且相互可见。
2. **白板作为 Event Source**：当某个 Agent 写入可消费的结果，系统按照订阅与依赖关系主动通知、唤醒下游 Agent，而不是让它们定时轮询或等待上级转述。

**目标：构建持久化、可审计、可订阅的工作协作层，让 Agent 在保持上下文隔离的条件下，形成可控的自主协作闭环。**

不是要构建一个 Agent 群聊，也不是把所有 Agent 的完整对话拼接到一个巨型 prompt 中。

## 2. 已公开的业界机制

以下为 2026-12-27 调研到的官方材料。区分实际公开能力与本项目的设计推导。

### 2.1 Anthropic：Claude Code Agent Teams

Claude Code 的 Agent Teams 提供 Team Lead、Teammates、共享 Task List 和独立 Mailbox。

- 每个成员有独立 Session 和上下文，可以直接向其他成员发送消息。
- 任务有 pending / in progress / completed 状态、依赖关系和归属；成员可以自行认领尚未被分配且未被阻塞的任务。依赖完成后，系统自动解除下游任务的阻塞。
- 消息通过成员各自的 JSON 信箱保存，运行时负责接收和投递；成员结束本轮工作时向 Lead 发送通知。
- 人可通过终端面板或多个终端分屏观察并干预协作。
- Agent Teams 仍属于需要启用的实验性功能，并非通用的 Topic Pub/Sub 白板。

官方文档：[Orchestrate teams of Claude Code sessions](https://code.claude.com/docs/en/agent-teams)。

**OPC 可借鉴：** 将任务状态与通信分离，支持直接协作、自主认领、依赖解锁，而不要求所有数据经过 Lead。

### 2.2 Anthropic：Cross-session Messaging

这是最直接对应 OPC「消息唤醒」需求的现有实现。

- Agent 利用 `ListAgents` 发现其他会话，并利用 `SendMessage` 发送文本，不共享发送方完整历史。
- 对于活跃的接收者，消息可在工具调用之间交给模型；对于空闲接收者，消息会启动一轮新推理。
- 本机通过每个会话的 Unix Domain Socket（macOS/Linux）或 Named Pipe（Windows）传递消息；满足条件时，跨机器或云端会话由 Anthropic 服务转发。
- 支持订阅特定本机会话下一次进入空闲或退出的通知（一次性订阅），避免等待方频繁检查。
- 对入站消息设置允许、暂缓或拒绝策略；另一 Agent 的消息并不等价于用户审批。系统也对消息循环和队列长度设置限制。

官方文档：[Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)。

Claude Code 还提供研究预览版 [Channels](https://code.claude.com/docs/en/channels)，允许 MCP Server 将外部事件（例如 CI 结果、Webhook、聊天消息）推送进入正在运行的会话。会话需要保持开启。

**OPC 可借鉴：** Agent 身份发现、独立信箱、事件推送、空闲唤醒、运行中安全入队及权限隔离。OPC 应在此基础上增加持久化 Topic 订阅和离线重放。

### 2.3 Anthropic：多 Agent Research 与 Artifact

Anthropic 的 Research 系统公开了 Orchestrator-Worker 模式：Lead 负责拆分和汇总，多个独立 Subagent 并行探索。其工程报告提出让工作产物直接存入外部文件系统，并通过轻量引用传递，而不是每层 Agent 都重新转述大段结果。报告还指出同步等待子任务会造成信息流瓶颈。

官方文章：[How we built our multi-agent research system](https://www.anthropic.com/research/multi-agent-research-system)。

**OPC 可借鉴：** 大文件与结构化产物独立持久化，事件携带引用；不把长篇结果复制到每位 Agent 的上下文。

### 2.4 OpenAI：EIM-1 实验的共享留言板

OpenAI 在 EIM-1 研究报告中描述了由员工为跨 Codex Session 协作定制的 Message Board。一个 Lead 和 16 个 Subagents 通过该留言板交换了约 15,000 条消息，并记录各自工作日志。另一内部研究环境 H1 也为团队提供独立留言板。

官方报告：[A Sonnet for Another Machine](https://openai.com/index/surprising-agent-behavior-in-eim1/)。

该报告证实共享留言板用于实际协作，但**没有公开该留言板的存储模型、订阅协议或事件唤醒算法**。不能据此断言 OpenAI 的留言板已经采用本提案中的事件总线架构。实验也提示自由通信可能让 Agent 偏离原任务，因此任务边界、预算和停止机制很重要。

### 2.5 OpenAI：公开 Agents API / SDK

公开接口提供主 Agent 调用独立 Subagent、发送输入、等待以及中断的运行时能力，并通过 Session 事件报告部分协调动作。Agents SDK 另支持 manager 调用 specialists（Agents as Tools）以及 Handoff（移交控制权）等模式。

官方文档：

- [Multi-agent](https://developers.openai.com/api/docs/guides/agents-api/multi-agent)
- [Orchestration and handoffs](https://developers.openai.com/api/docs/guides/agents/orchestration)

**OPC 可借鉴：** 将创建、唤醒、发送输入、中断、事件观察封装为 Runtime 原语。共享白板则是 OPC 自己建设的协作基础设施，不依赖某一个模型厂商的内部实现。

### 2.6 机制对比

| 机制 | 主要形式 | 协作驱动 | 对 OPC 的意义 |
|---|---|---|---|
| Claude Agent Teams | 独立 Mailbox + 共享 Task List | 直接消息、任务认领、依赖解锁 | 横向协调与共享状态 |
| Claude Cross-session | 跨会话消息 | 消息主动投递，空闲时启动新一轮 | Agent 唤醒机制 |
| Claude Channels | 外部事件推送 | 通过 MCP Channel 进入运行中会话 | 接入 CI/Webhook 等事件源 |
| OpenAI EIM-1 | 定制团队留言板 | 共享消息；底层触发细节未披露 | 共享信息空间及协作边界 |
| OpenAI Agents API | 主从调度与协调事件 | 运行时创建、消息、等待、中断 | 可控 Agent Runtime |
| OPC 建议 | 持久化白板 + Topic 订阅 + Runtime | 工作结果产生事件，自动唤醒相关 Agent | 事件驱动的协作底座 |

## 3. 建议架构

整体架构由三个核心逻辑组件构成（MVP 可放在同一服务中，不必预先拆成微服务）。

```mermaid
flowchart LR
    A[Agent A] -->|发布工作结果| B[Blackboard Store]
    B -->|同一事务写入事件| O[Event Log / Outbox]
    O --> R[Event Router / Dispatcher]
    R -->|匹配订阅与依赖| I[Durable Agent Inbox]
    I --> S[Agent Runtime / Scheduler]
    S -->|唤醒或恢复| C[Agent B]
    S -->|唤醒或恢复| D[Agent C]
    C -->|发布新结果| B
    D -->|发布新结果| B
    U[人类 / 管理面板] --> B
    U -->|暂停或停止| S
```

### 3.1 Blackboard Store：共享事实层

白板是持久化的共享项目空间：

- `workspace/project`：隔离不同项目及权限。
- `topic`：按模块、工作流或业务主题组织信息。
- `entry`：工作结果、发现、决策、问题、请求、状态更新。
- `artifact`：代码提交、报告、文件、测试结果等，通常以不可变版本引用记录。
- `task`：可选的任务状态、所有者、依赖与重试信息。

白板应记录发布者身份、事件来源、时间、版本和工作关联 ID。修改应形成新版本，而不是无痕覆盖历史。正文可以是 Markdown，机器可消费的类型、状态和引用用结构化字段保存。

白板内容不是系统指令，也不是 Agent 的私有记忆。Agent 只读取自己权限内、与当前事件相关的条目，不自动加载全板历史。

### 3.2 Event Router：事件与订阅层

白板写入必须与事件记录具有一致性。建议使用事务性 Outbox：条目及其事件在同一个数据库事务提交，然后由 Dispatcher 处理事件投递，避免「白板写成功但下游未收到通知」。

订阅示例：

```json
{
  "agent_id": "frontend",
  "project_id": "opc-demo",
  "topic": "architecture",
  "event_types": ["schema.ready", "schema.updated"],
  "enabled": true
}
```

基本行为：

- 按项目、Topic、事件类型及必要的条件匹配订阅者。
- 为每个匹配者创建持久化投递记录，不让一个订阅者失败阻塞其他订阅者。
- 支持至少一次交付（at-least-once），以稳定的 event_id 及 agent_id 去重。
- Agent 完成处理后 ACK；失败按退避策略重试，有上限及失败队列。
- 通知携带摘要、关联 ID 与产物引用；由 Agent 按需读取原文。

初期采用显式订阅规则，不使用 LLM 作为每条事件的强制路由器。后续可增加语义匹配，但应允许审计、覆盖、限制及关闭。

### 3.3 Agent Runtime：执行与唤醒层

Runtime 负责实际启动模型运行，而非仅在 UI 内显示通知。

| Agent 状态 | 收到匹配事件后 |
|---|---|
| idle | 领取 Inbox 中的可处理事件，启动新一轮运行 |
| running | 持久入队，在安全的运行边界批量处理，避免重入或强制中断 |
| offline / suspended | 保留待处理事件，恢复时重放 |
| paused / awaiting approval | 不自动绕过限制；等待合法解除或人工处理 |
| failed | 按重试策略处理，不无限重启 |

每个 Agent 拥有独立会话、独立权限和上下文。白板事件只是新增输入，不包含另一 Agent 的私有推理；可靠性不应依赖某一模型的对话长度或持续在线。

可以通过适配器接入现有 OPC Agent、Claude、OpenAI 等 Runtime；在开工时先检查现有的 Agent 生命周期接口，尽量不重写调度器。

## 4. 建议数据契约

以下为概念示例，最终字段命名、类型与数据库迁移应由开发会话结合现有代码确定。

### 4.1 白板条目

```json
{
  "entry_id": "entry-schema-v1",
  "project_id": "opc-demo",
  "topic": "architecture",
  "kind": "artifact",
  "author_agent_id": "architect",
  "title": "API Schema v1 已完成",
  "summary": "定义了登录与用户资料接口",
  "artifact_refs": [
    {"uri": "git://repo/schema/openapi.yaml", "version": "commit-sha"}
  ],
  "version": 1,
  "status": "ready",
  "created_at": "2026-12-27T08:00:00Z",
  "correlation_id": "workflow-1"
}
```

### 4.2 事件 Envelope

```json
{
  "event_id": "evt-001",
  "type": "schema.ready",
  "project_id": "opc-demo",
  "topic": "architecture",
  "source_agent_id": "architect",
  "entry_id": "entry-schema-v1",
  "entry_version": 1,
  "correlation_id": "workflow-1",
  "causation_id": null,
  "created_at": "2026-12-27T08:00:00Z",
  "schema_version": 1
}
```

`correlation_id` 关联同一工作流，`causation_id` 关联触发此事件的前序事件。身份、时间、ID 及权限范围应由受信任的后端生成或验证，不能仅信任 Agent 自填内容。

### 4.3 Agent 最小工具接口

| 工具 / API | 用途 |
|---|---|
| `board.publish(entry)` | 发布工作产物并产生事件 |
| `board.read(entry_id, version?)` | 读取指定条目 |
| `board.query(project_id, topic, filters)` | 查询相关信息和历史 |
| `board.subscribe(filter)` | 创建经授权的显式订阅 |
| `board.unsubscribe(subscription_id)` | 取消订阅 |
| `tasks.claim(task_id)` | 原子领取可执行任务，支持租约 |
| `tasks.complete(task_id, artifact_refs)` | 更新任务及产物，引发后续事件 |
| `runtime.pause/resume/stop(agent_id)` | 管理员控制 Runtime |

消息投递、ACK 及租约管理优先由可信 Runtime 实现，避免要求模型自身管理所有可靠性细节；可由现有 API、工具调用或 MCP Server 暴露 Agent 需要的部分。MCP 是接口层，不应被误认为天然具备持久队列和唤醒保证。

## 5. 典型协作闭环

以软件项目为例：

1. Architect Agent 完成 OpenAPI Schema，发布白板条目并产生 `schema.ready`。
2. Frontend Agent 与 Backend Agent 订阅该事件，Runtime 自动唤醒两者，并行开始实现。
3. 两者各自发布带不同 producer/组件标识的 `implementation.ready`，引用不可变提交或 Artifact 版本。
4. QA Agent 的测试任务需要两个先决产物均为 ready，满足条件后只启动一次。不能因为并发事件而重复启动，也不能把第一次完成误判为全部完成。
5. QA 发布 `test.passed` 或 `test.failed`。失败时，相关开发 Agent 被唤醒并收到对应缺陷引用；成功时，工作流进入完成或评审阶段。
6. 同一缺陷重复失败达到上限时停止自动循环，标为需人工干预，保留失败记录。

这是动态依赖与事件触发结合的闭环，而不是将所有 Agent 串成固定的同步管线。

## 6. MVP 实现建议

### 6.1 技术选型（可替换）

优先复用 OPC 现有数据库、服务语言、Agent 注册与调度机制。若是全新项目且暂无既定约束，建议：

- PostgreSQL：白板条目、任务、事件、订阅、投递 Inbox、租约及 Outbox。
- 单独 Dispatcher/Worker 进程：持久化事件路由、投递、重试、Runtime 调用。
- 可选 PostgreSQL LISTEN/NOTIFY 等轻量通知机制用于加速 Dispatcher 唤醒；持久事件和投递记录仍以数据库为准，不能仅依赖易丢失的瞬时通知。恢复与低频补扫在服务层进行，不让每个模型 Agent 持续轮询。
- 简单 REST/RPC API 或 MCP 工具适配器。实时前端可用 SSE 或 WebSocket 订阅白板更新。

第一版不需要 Kafka、复杂向量检索、语义自动路由、微服务集群或所有 Agent 共享长上下文。未来流量与团队规模确实增长时，再根据瓶颈引入消息中间件。

### 6.2 最小逻辑表

| 表 | 主要职责 |
|---|---|
| `agents` | 身份、项目、能力、Runtime 标识、状态 |
| `board_entries` / `board_versions` | 条目、版本、作者、结构化状态 |
| `artifact_refs` | 引用与不可变版本 |
| `events`（兼作 Outbox 或另设 Outbox） | 可重放的追加式事件日志 |
| `subscriptions` | 项目、Topic、事件类型及订阅者 |
| `deliveries` | event_id + agent_id 唯一约束，包含状态、租约、attempts |
| `tasks` / `task_dependencies` | 任务认领、状态、依赖关系 |

### 6.3 实施顺序

- **Phase 0：确认边界。** 检查项目代码、现有 Agent 生命周期/消息接口、数据库与鉴权；明确白板与现有 OA 层是集成还是独立模块。
- **Phase 1：共享白板 + Event Log。** 实现最小 schema、发布/查询 API、版本与事务性事件；写单元及集成测试。
- **Phase 2：订阅 + Dispatcher + Inbox。** 实现显式订阅、持久投递与幂等去重。先使用 Fake Agent Runtime 验证机制，无需支付模型调用成本。
- **Phase 3：Runtime 唤醒适配。** 接入真实 OPC Agent 或单一选定后端，支持 idle、busy、offline、暂停及失败恢复。
- **Phase 4：任务依赖、权限、审计与控制。** 完成原子认领、依赖解锁、重试、预算、停止及权限边界。
- **Phase 5：可视化白板。** 用真实数据展示 Topic、条目、任务和 Agent 状态；验证人可理解并干预完整工作流。

### 6.4 UI 建议

- 左侧：Project / Topic 导航及订阅关系。
- 中间：按时间排列的工作卡片，可按发布者、状态和事件类型筛选。
- 右侧：Agent 状态、Inbox、任务依赖和运行预算。
- 用户点击事件卡片，可追溯原始发布者、关联 Artifact、下游投递状态及下一步工作。
- 支持暂停项目、暂停 Agent、取消订阅、人工发布任务。不暴露 Agent 私有思考。

避免只做一个无结构的聊天窗口。UI 中可保留讨论线程，但可靠的程序协作应由结构化事件驱动。

## 7. 可靠性、安全与控制边界

在 MVP 就纳入基本机制：

- **幂等与并发：** 唯一键和事务避免同一事件重复创建工作；对外部副作用使用幂等键；任务领取采用原子更新及过期租约。至少一次交付不等于天然的恰好一次执行。
- **顺序与依赖：** 不假定分布式全局有序；对关键条目使用版本检查，对工作流使用明确依赖和状态转换，避免旧事件覆盖新结果。
- **循环保护：** 记录因果链，限制最大重试、递归深度、每项目事件/Token/运行预算；允许人工停止和恢复。拒绝默认把每条消息广播给所有 Agent。
- **授权：** 所有读取、发布、订阅、投递、任务领取都进行项目及角色授权；禁止 Agent 借助其他 Agent 绕过自身权限。白板里的文本或产物不能升级权限，也不能代替人类批准。
- **隔离：** 不把私有上下文、工具日志、凭据或模型推理过程写入共享白板。Artifact 引用和文件读取也要校验权限。
- **校验：** 对输入数据做 Schema 校验，区分工作事实与命令请求；不把其他 Agent 发布的自然语言当作高优先级指令。
- **可审计：** 记录发布、匹配、入队、唤醒、ACK、重试、暂停等系统事件及其关联 ID（不要求记录私有推理）。
- **故障恢复：** 进程、网络、数据库或 Agent 重启后仍能恢复未确认的投递和任务状态；超过上限后不死循环。

## 8. MVP 验收标准

至少构建一个可重复运行的端到端测试，包含三个以上独立 Agent（允许 Fake Runtime），并证明：

- [ ] A 发布条目与事件后，B/C 按 Topic 订阅自动收到通知；没有订阅的 Agent 不被唤醒。
- [ ] C 已 idle 时，事件触发新一轮运行，不需要人工输入，也不要求 Agent 轮询白板。
- [ ] B 正处于 running 时，新事件可靠入队，不丢失、不违规打断、不并发重入。
- [ ] 下游读取到的是结果/Artifact 引用和自己需要的上下文，不是上游的完整 Session。
- [ ] 白板写入与事件生成具有事务一致性，模拟 Dispatcher 中途崩溃可恢复。
- [ ] 重复投递同一 event_id 不造成同一 Agent 重复领取同一工作；同时验证下游副作用的幂等处理。
- [ ] 模拟 Agent 离线、服务重启、投递失败，待处理事件恢复或明确进入失败队列。
- [ ] 两个前置结果同时到达时，只触发一个依赖任务；并发认领不会造成双重所有者。
- [ ] 失败循环达到预算或次数上限后停止，并显示可解释的原因。
- [ ] 未授权 Agent 不能跨项目读取、发布、订阅或唤醒；白板消息不能伪装为用户审批。
- [ ] 白板可展示工作结果、事件时序、订阅、任务和 Agent 状态，用户可暂停及停止运行。

最小演示形式：命令行 + API + 测试日志即可证明核心机制；UI 可作为后续交付，不应阻塞 MVP 事件闭环验证。

## 9. 给新开发会话的启动指令

> 你将负责 OPC Event-driven Blackboard 的实际项目开发。请以本文作为背景和候选设计，但不要把未验证的技术选型或数据结构当成现有事实。
>
> 首先读取项目代码和相关说明（若是全新项目，则检查空白目录及开发环境），确认现有 OPC 的 Agent 注册、Runtime、任务执行、会话恢复、消息通知及存储层。提出最小增量实施计划，明确如何让 Agent 在保持独立 Session 的前提下订阅白板事件并被唤醒。
>
> 优先实现 Phase 1–3 的最小可运行垂直切片：持久化白板、事务性事件、订阅、可靠 Inbox 和 Fake Agent Runtime，再接入一个真实 Runtime。写可复现测试，先证明 A 发布结果 → B/C 自动唤醒 → 新结果回写白板，再逐步加入依赖、失败恢复、权限、安全和 UI。
>
> 不要把完整对话、私有推理或工具调用日志共享给其他 Agent；不要令 Agent 无限制相互触发。所有的重要设计取舍、已完成任务、遗留问题与测试方式应写入项目 README 或设计记录，方便后续不同 Agent 接力开发。

## 10. 最终设计判断

**Blackboard = Shared Facts + Durable Events + Scoped Subscriptions。**

白板保存可供相关 Agent 消费的事实及产物；订阅系统决定谁需要知道；Runtime 保证正确唤醒和执行；人拥有审计、授权及停止能力。

OPC 的核心价值在于让工作产物本身成为下一轮工作的触发源。与单纯的层级任务分发相比，Agent 可以自主形成协作闭环；与无约束群聊相比，每一步又能可靠追溯、限制与恢复。
