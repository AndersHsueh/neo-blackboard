# 白板架构与运行机制

> 最后更新:2026-12-30

## 摘要

宿主把工作成果写成不可变事实，路由器按显式订阅和依赖关系生成持久任务，Runtime 为每个 Agent 串行领取并执行任务。不同 Agent 可以并行，工作流之间用独立 ID 隔离。最需要长期保持的是业务事件、投递语义、权限边界和故障恢复条件。当前实现适用于单机可信宿主，可用多进程访问同一本地 SQLite 文件。

## 读图

```mermaid
flowchart TB
  U[宿主管理员] -->|授权和订阅| R[(agents / rules)]
  U -->|发布| B[Board]
  B -->|事务一| E[(events / Outbox)]
  E --> D[Dispatcher]
  R --> D
  D -->|事务二| J[(arrivals / jobs)]
  J -->|事务三 领取和租约| T[Runtime]
  T -->|受限输入| H[独立 Handler 或工作进程]
  H -->|Result 或空确认| C[事务四 校验租约并提交]
  C -->|ACK| J
  C -->|可选新成果| E
  U -->|暂停或停止| T
```

四个事务在同一个 SQLite 文件内独立提交。每次写操作以 BEGIN IMMEDIATE 获得写入权。处理模型请求和运行子进程都在事务外。工作进程即使运行很久，也不会一直占用数据库写锁。

## 代码边界

| 模块 | 唯一职责 | 扩展时的约束 |
|---|---|---|
| [types.ts](../mvp/src/types.ts) | Grant、Filter、Subscription、Fact、Input、Result 和 Handler | 新增可选字段要能读取旧数据。破坏旧语义的业务事件用新的 type |
| [board.ts](../mvp/src/board.ts) | 可信宿主入口、事务边界、控制、查询与提交后通知 | 业务逻辑调用 Board，不直接操作表 |
| [contracts.ts](../mvp/src/contracts.ts) | 校验数据与授权、生成事实、处理幂等和修订 | 作者、项目、工作流、父事件和时间由宿主确定 |
| [storage.ts](../mvp/src/storage.ts) | SQLite 连接、迁移、项目策略、审计记录 | schema 只能向前追加迁移 |
| [router.ts](../mvp/src/router.ts) | 按发布时点匹配、合并依赖、入队 | 不调用模型或外部服务 |
| [inbox.ts](../mvp/src/inbox.ts) | 原子认领、租约校验、重试、死信、ACK | 新结果与完成状态必须共同提交 |
| [runtime.ts](../mvp/src/runtime.ts) | 合并通知、补扫、调度、续租、超时、取消 | 不解释业务事件内容 |
| [process.ts](../mvp/src/process.ts) | JSON 子进程和 Neo CLI 协议 | 由宿主配置命令、环境和权限 |
| [demo.ts](../mvp/src/demo.ts) 与 [cli.ts](../mvp/cli.ts) | 角色、示例业务和运维入口 | 业务工作流可以替换，核心模块不依赖示例 |
| [contracts-v2.ts](../mvp/src/contracts-v2.ts) | 组织、任命代次、任务、业务动作、尝试租约、提交、验收、损益契约与迁移 | 白板 schema v5（`contract_*` 表）接入 Board/Goals/Room，亦兼容独立 v1→v2 迁移 |

## 一次发布如何完成

1. **发布。** `publish(author, result, key, previousId?)` 校验 Topic 写权限和字段，生成 UUID。events 的一行同时保存白板事实和待投递标记，消除了先写白板再单独发通知的故障窗口。根事件的 ID 即 workflow。外部幂等键按项目和作者隔离。相同键、相同内容返回原事实，内容不一致则拒绝。结果回写使用独立的 job 键空间。
2. **路由。** 每批最多取默认 64 条待投递记录，按 seq 顺序匹配。Router 把命中的依赖槽、任务与 routed 标志在同一事务内更新。任意入队失败则整批回滚。提交后各消费者独立尝试，某个 Handler 失败不会撤销其他 Agent 的完成状态。
3. **认领。** 当前 Agent 必须 active。先检查未过期运行和过期任务，再按到期时间和插入顺序选择可运行任务。认领时重查读取授权与运行预算，生成仅本次可用的 token。数据库部分唯一索引保证每个项目的每个 Agent 至多有一条 running 记录。不同 Agent 可由不同进程处理。
4. **完成。** 用项目、Agent、job ID、token、running 状态和截止时间共同验证所有权。宿主从数据库重读父事件。若有输出，在同一事务中追加成果、写审计和 ACK。空返回只做 ACK。旧 worker 即使稍后返回也无法续租、确认、报告失败或写入结果。

### 版本、订阅与依赖

事实的 `id` 唯一，`parents` 表示因果输入，`workflow` 表示本次协作，`previousId` 表示同一条成果的前一版。后三者不可混用。修订必须由同项目、同作者在原 Topic 上发起，前一版只允许一个直接后继。以旧版本为基准的并发修改会被拒绝。每次外部修订开始新的工作流，已有轮次继续按原输入执行。若业务要求只接受最新版，消费端仍需检查版本。

订阅生效范围为 `after_seq < seq <= through_seq`，未退订时上界开放。先发布后订阅不会补收历史，退订前发布的事件仍可投递。重新订阅会获得新的规则 ID。暂停和离线期间已订阅的工作保留。订阅变更不会自动重放已有事实。

- 单条件规则按 topic、type 和可选 from 匹配。多个单条件同时命中同一 Agent，只生成一条事件任务。
- 多条件规则要求每个槽指定生产者，按规则 ID、workflow 和槽号保存第一份匹配结果。全部齐备才生成一条汇合任务，输入按声明顺序排列。不同规则代表不同任务，单条件与汇合规则同时匹配可能分别触发。
- 例如同一轮前端先完成两次，仍然缺后端槽。另一轮后端结果不能补这个槽。若要多轮验收，使用新的根事件或修订重新开一轮。Room 监督默认在依赖部分到达五分钟后提醒一次，缺失上游不会被自动取消，可用 audit 的 arrive 和 enqueue 区分部分到达与已入队。

## 调度和故障恢复

```mermaid
stateDiagram-v2
  [*] --> ready
  ready --> running: 原子认领
  running --> done: 有效租约下确认
  running --> ready: 失败或租约过期后退避
  running --> dead: 重试耗尽或结果超预算
  ready --> dead: 运行预算耗尽或读取被拒
  ready --> cancelled: 人工停止
  running --> cancelled: 人工停止
```

本进程在提交后通知 Runtime。跨进程监听数据库目录里 WAL 的变化。通知可能丢失或重复，真正的待办以数据库为准。Runtime 启动时扫描一次，默认每秒补扫，处理漏通知、延迟重试和租约过期。Agent 无需轮询。空闲时自动运行，普通忙时事件留在 Inbox。接入 Neo 的显式等待工具时，可以在工具批次结束的安全边界接收同一工作流的附加输入。

| 情况 | 具体结果 |
|---|---|
| 发布后调度器退出 | 待路由行仍在，重启后重新调度 |
| 路由中断 | 整批写入回滚，原事件继续待投递 |
| worker 被强杀 | 下次该 Agent 可领取时回收已过期租约，按失败策略退避 |
| 输出落库但 ACK 写入失败 | 整个完成事务回滚，不留下孤立成果 |
| 外部操作已发生但进程崩溃 | 下次尝试可能再执行，外部服务须持久识别稳定的 Input.id |
| paused、offline、awaiting_approval | 禁止新领取，已领取任务可完成。解除后处理积压 |
| stopped | 取消未完成任务，清理该角色依赖槽，拒绝旧租约。恢复时跳过停止期间和此前尚未路由的事件 |
| Runtime.stop() | 结束当前调度器，取消本机执行并按失败策略退回或转死信。其他进程仍可接手 |

默认租约 30 秒，约每 10 秒续租。默认处理超时 60 秒。最多尝试 3 次，首次退避 200 毫秒，之后翻倍，封顶 60 秒。每个工作流最多 128 条事件，含根事件，最大深度 16，根深度为 0。可为每个 Agent 设置每工作流 runLimit，计入重试。事件数和深度在提交输出时检查，所以仍可能消耗最后一次运行成本。死信在 jobs 中保留原因和次数，不自动重放。需要人工检查外部副作用后再决定是否发起新的工作流。

交付按至少一次设计。租约保护数据库提交，不能阻止过期进程继续影响外部世界。进程内 Handler 必须配合 AbortSignal 终止 I/O。核心预算按工作流计算。交互项目另记 Neo 的实际用量回调，可配置估算单价。未限制全部进程的并发，无法直接读取真实账单。

### schedule-host 运行约束

schedule-host 每次触发并派发日程后，在同一个 tick 循环内执行到期的长期目标巡检，不调用模型。

- 内存回调和自定义规则不能跨进程使用。独立的 schedule-host 只使用宿主通过 registerSnapshotFileSource 持久化登记的只读 JSON 快照；没有登记快照的目标记为 undetermined。自定义规则在该进程中不可用时，同样记为 undetermined。
- 需要自定义验收回调的目标，schedule-host 无法执行巡检，该次尝试记为失败并告警。
- reviews.sqlite 和白板库放在同一目录。
- schedule-host 执行巡检时始终启用契约权限检查。
- 快照文件与知识版本文件采用父目录 realpath + dev/ino 核对（打开前核对一次，以 O_NOFOLLOW|O_NONBLOCK 打开 fd 并比对 fd dev/ino 后再核对一次父目录）；两次核对之间替换 0700 父目录的极窄竞态要求攻击者具备宿主目录写权限，属于威胁模型之外。符号链接、FIFO、目录或无父目录身份的旧快照记录会被拒绝，巡检记为 undetermined 并写审计。
- 巡检连接的 SQLite busy_timeout 为 200ms，单次 tick 内巡检总时限为 1000ms，超时计入一次失败尝试。每个周期最多尝试 3 次，reviews.sqlite 的 review_inspection_state.attempts 记录尝试次数；巡检完成后才写 last_run。中间失败只写审计，仅在 3 次用尽时向项目宿主告警一次，随后进入下一周期。

## 信任边界与接入

Board 是本机特权 API。宿主负责认证调用者并绑定角色。直接拥有 Board、数据库文件或同等系统权限的进程属于可信范围。Agent 只能拿到独立的 Input 副本，包含任务 ID、项目、角色、工作流、尝试次数和本次输入事实。宿主保留租约和管理员接口。注册同一个角色时若授权不同会拒绝，避免重启时意外扩大权限。白板文本中的审批、角色声明和命令都不能改变这些权限。

外部 worker 从 stdin 读一个 JSON，向 stdout 写一个 Result 对象或 null。Result 仅允许 topic、type、summary 和可选 artifacts。summary 上限 16384 个 UTF-16 码元，最多 32 个含 uri 和 version 的引用。默认 stdout 上限 256 KiB。无效输出走失败重试。默认只转交 PATH 和显式配置的环境变量。stderr 和异常正文不会由 Runtime 复制到白板。未经检查的模型输出仍可能在合法摘要中包含敏感信息，发布前由适配器负责清理。

[Neo 接入样例](../mvp/test-case/neo-local.test.ts) 使用独立工作目录和临时 HOME，以 `--safe-mode --plan --output-format json -p -` 启动真实 CLI，提取成功响应的 answer。这个单次 CLI 适配器每任务启动一个新进程。下文的常驻 NeoActor 提供独立的会话恢复和工具间收件能力。进程隔离不等同于 OS 沙箱，接入不可信程序需要受限账号或容器。Artifact 仅记录引用，下载、权限校验和内容完整性属于外部存储适配器的职责。

## Neo 常驻会话与工具间投递

[NeoActor](../mvp/src/neo/actor.ts) 绑定一个项目和一个角色。[独立进程](../mvp/src/neo/worker.ts) 从本地 Neo 源码加载 Agent、配置、工具注册表与会话存储。对接时核对的 Neo 提交为 70879b1。该进程只开放指定的 await_board 工具，关闭用户 hooks，使用独立的工作目录和 HOME。模型端点和凭证通过 Neo 的 loadConfig 读取，审计只记录角色、事件、Session ID、运行状态与计量信息。源码内部接口不受外部协议兼容保证，升级 Neo 时须运行 neo-local。

```mermaid
sequenceDiagram
    participant B as Board
    participant A as 分析员 Session
    participant E as 编辑 Session
    B->>A: 初始数据
    B->>E: 开始起草
    E->>E: 调用 await_board
    A->>B: 发布统计并进入 idle
    B->>E: 工具返回后 pollInbox 注入统计
    E->>B: 发布草稿，原子确认两份输入
    Note over E: 宿主强制结束编辑进程
    B->>A: 草稿唤醒原进程
    A->>B: 根据私有原始输入复核
    B->>E: 新进程恢复同一 Session
    E->>B: 发布最终简报
```

1. **空闲唤醒。** Runtime 认领到已订阅事件后调用 NeoActor.send。若进程仍在并且已提交的快照指针匹配，直接在原 Agent 上开始下一轮。不同角色的 Session、模型上下文和工具表分别保存在独立进程中。一个项目的同一角色跨工作流共享会话，需要隔离历史时请分配不同项目或角色。
2. **运行中收件。** 宿主显式声明本轮需要的一个来源、Topic 和事件类型。模型调用 await_board 后，宿主从已路由的待办中取同项目、同角色、同工作流、未尝试的单事件投递。Neo 的 src/agent/sendTurn.ts 在工具回填之后、下次请求之前调用 pollInbox，注入带来源的数据。采集到消息和模型实际消费是两个步骤。没有注入证据时本轮不能成功。该机制不打断流式解码，不重入 Agent.send。普通任务仍排队等待下一轮。演示每个主任务最多尝试一次，等待和模型调用共用 120 秒上限。
3. **确认和恢复。** 每次成功的模型轮次用 Neo saveSession 写入新的私有快照目录。宿主在同一 SQLite 事务中复核租约和附加输入，写入新成果与所有父事件 ID、主任务和附加任务的 ACK、检查点路径。事务前崩溃可能留下未引用文件，无法覆盖旧指针。新进程调用 loadSession、adoptSession、applyRestored 载入已提交的历史，沿用原 Session ID。文件缺失时失败，不静默重开新会话。备份和迁移需要保留数据库、快照和原路径。
4. **边界。** 仅恢复最后一次成功提交的会话，未完成的模型请求按任务重试策略处理。该适配器只管理自己创建的 Neo 进程。已有交互终端使用下文的信箱接入方式。此处验证的是独立 worker 重启，未验证整机断电、跨主机迁移或无限长上下文。白板提供可靠投递，业务正确性仍需额外验收。示例中的数值检查只覆盖关键数字，不等于完整语义审计。

## 已打开的 Neo 交互终端

[terminal.ts](../mvp/terminal.ts) 解析已存活的会话并按 ID 绑定成员。[Room](../mvp/src/neo/room.ts) 作为独立 Neo Mailbox 身份上线。它不持有模型会话、角色表、业务提示或阶段顺序。用户在终端指定工作目标，Agent 通过原生 send_message 自行选题、订阅、发布和退订。协议和启动命令见 [README](../mvp/README.md)。

1. 身份取自 Neo 信封的 from.session。只接纳启动时选中的成员。房间是权限边界，成员共享逻辑 Topic room，用户自选的主题映射为事件 type。每次 PUB 按原信封 ID 幂等写入独立根事件。不同 PUB 不会自动合成同一因果工作流。
2. 桥接器每 300 毫秒检查自己的命令信箱，收到 SUB 或 UNSUB 就更新 Board 规则。LIST 可发现当前成员的订阅，READ 可读取相应主题最近三条。白板核心照常按发布时点匹配。同一作者的回声在桥接层确认并跳过，不再次触发模型。
3. 有效投递通过 Neo Mailbox.send 写入目标信箱。交互终端由 Neo src/cli/repl.ts 的空闲 tick 或 src/cli/sessionStart.ts 的 pollInbox 接收。用户审批、入站策略和自动轮次上限仍由 Neo 控制。信箱回执出现后才确认目标投递。收件只确认消息消费。交付与验收查看业务任务和 Goal。
4. 投递编号保存在白板自己的信箱目录内。重启时可检查待收、暂存或已收状态，缺回执按任务策略重试。文件写入和 SQLite 不是一个事务，极端崩溃仍可能重复通知。普通信箱同一系统用户可访问，不提供恶意本机进程隔离。旧订阅属于原 Session ID，不自动转给同名新会话。

## 目标、协作和验收

```mermaid
flowchart LR
  P[Project] --> R[Room]
  P --> K[共享 Wiki]
  P --> U[用量记录]
  R <--> N[Neo Sessions]
  N --> K
  K -->|审核后发布变更| R
  R --> G[Goal]
  G --> T[Task]
  T --> A[带版本的产物]
  A --> V[独立验收与宿主测试]
  V -->|打回| T
  V -->|集成复验| G
  G -->|持久通知| R
```

[项目注册](../mvp/PROJECTS.md) 由操作者指定。Neo 按启动目录选择项目，项目可包含多个工作目录。每个项目有自己的信箱、会话、记忆、用量与房间。Room 再按 Session ID 限定成员。目标和验收权限保存在房间中。终端改名不会自动获得旧身份，操作者可显式绑定稳定的任务身份。这个绑定不迁移旧 Session 的收件箱和订阅。

[目标服务](../mvp/GOALS.md) 在独立的 goals.sqlite 中持久化状态。事件、投递、业务任务、目标各自有独立的完成条件。一个目标可以有多项任务，普通讨论不会自动生成任务。宿主不分派角色。认领使用限时凭据，提交带版本，验收绑定版本并排除作者。所有当前任务通过后，由独立身份发起终验。宿主可固定检查脚本指纹或选用 [Git 集成策略](../mvp/WORKSPACES.md)。检查在写锁之外执行，提交验收结论前再次核对快照。同步检查仍会占用当前 Room 的事件循环。

任务变更与通知同事务写入。Room 用通知 UUID 幂等发布到 `goal.<id>` 后再确认出队。订阅者可以从空闲中唤醒，晚加入者查询 STATUS 和 HISTORY。异常监督检查任务租约、目标期限、停滞、反复打回、死信和未汇合的依赖。异常只发提醒或依已知规则转移状态，宿主不会伪造缺少的成果。

[共享知识审核](../mvp/KNOWLEDGE.md) 与工作记忆分开。获准的原始引文和正文写入页面、索引和日志后产生变更记录，Room 按 ID 发布 `knowledge.updated`。原始文件、模型内部上下文和任务租约不得作为通知正文。普通 Wiki 查询不发广播。

终端用 PUB 开新话题，用 REPLY 带父事件。白板依据库中事实确定项目、目标、父链和深度。受管房间使用 `--goal` 绑定目标。房间和成员的命令计数跨重启累计，连开根事件也会消耗额度。命令额度用完后拒绝并通知，操作者核实后可以增加上限。目标命令预算和期限另行检查。终局阻止受管房间的新讨论和该目标的新工作，Neo 已在执行的模型请求与已排队的信件仍可能产生费用。

[项目待办](../mvp/approvals.ts) 汇总待审知识、发布中断记录和当前工作区策略下未过期的合并请求。工作区策略显式绑定项目。查询不代替审批，决定仍由知识库与集成模块分别校验，其他 Neo 工具保留终端权限提示。详见 [工作区与审批](../mvp/WORKSPACES.md)。

## 组织、任务、执行尝试与业务动作契约（v2）

[contracts-v2.ts](../mvp/src/contracts-v2.ts) 定义带版本的**创建、任命、派发、提交、验收、撤权**六类契约（每份契约必须带 `v: 2`；`v: 1` 及未知版本一律拒绝写入，`UNSUPPORTED_VERSION`；旧记录只作为只读历史保留）。白板存储 [storage.ts](../mvp/src/storage.ts) 默认仍使用 **schema v4**；显式升级到 **schema v5** 后，在白板主库内新增 8 张 `contract_*` 表，由 `board.contracts` 直接附着在同一 SQLite 连接上并写入白板 `audit_log`；同时保留独立契约库模式（兼容旧 v1 契约库迁移）。[goals.ts](../mvp/src/goals.ts)（通过可选 `contracts` 绑定）在 `CLAIM/SUBMIT/ACCEPT/REJECT` 时校验实时任命代次并同步写入提交与审阅记录；[room.ts](../mvp/src/neo/room.ts)（通过可选 `contractOrg`）在成员收到 Neo 投递回执完成 `board.complete` 时自动记录契约投递 ACK，并拦截已撤权成员的写命令。

### 标识与其签发方

| 字段 | 签发方 | 唯一性范围 | 说明 |
|---|---|---|---|
| `project_id` | 宿主（与 Board 项目同名） | 每个白板库 | 契约封套自带 `project`，与账本不一致即 `PROJECT_MISMATCH` |
| `agent_id` | 宿主注册（白板 agents） | 每项目 | 契约层不新建 agent，只记录任命与签署者 |
| `role_id` | 创建契约的创建者（creator） | 每 org | 角色能力集 `dispatch / submit / accept / settle` 在创建时声明并固化为策略 |
| 任命代次 `generation` | 账本派生 | 每 (project, org, role) | 每次任命在已消耗代次上 +1；同一角色同一时刻至多一个未撤销任命（部分唯一索引） |
| `event_id` | 白板 `publish/complete`（UUID） | 全局 | 派发/ACK 可引用；配置 `boardDb` 时回查 events 表校验项目归属，否则 `PROJECT_MISMATCH`/`UNKNOWN_EVENT` |
| `workflow` | 白板（根事件 ID） | 全局 | 派发时从 event 行推导；显式传入不一致即 `WORKFLOW_MISMATCH` |
| `task_id` | 派发契约调用方命名，账本登记 | 每 (project, org) | 一个 task 只绑定一个业务动作 |
| `action_id` | 业务调用方声明的稳定幂等键 | 每 (project, org) | **重试只复用 action_id**；换 task 或换目标角色即 `ACTION_CONFLICT` |
| `attempt` / `attempt_id` | 账本（序号 + UUID） | 序号每 action；UUID 全局 | 同一 action 每次派发/重试 attempt 递增，attempt_id 与租约 token 全新生成 |
| 租约 `token` / `lease_until` | 账本（UUID + 期限） | 每 attempt | 只出现在派发返回值中；`report`/`history` 永不回显 token |
| 成果版本 `version` | 账本派生 | 每 (project, org, task) | 提交即递增；验收绑定最新版本，否则 `STALE_VERSION` |
| 验收记录 | 独立验收角色签署 | 每 (task, version) 一条 | 提交者不能验收自己的成果（`SELF_REVIEW`） |
| 业务结果 `profit` | 账本按 `revenue - cost`（整数最小单位）计算 | 每 (project, org, action) 一条 | 只在已验收后登记；重复相同数值幂等，不同数值 `OUTCOME_CONFLICT` |

### 状态转换

- **任命**：`live → revoked`（创建者发起；带旧 generation 撤权 → `STALE_GENERATION`）。撤权不删行，只写 `revoked_at/revoked_by`；再次任命产生 `generation + 1`。持有已撤销代次的派发、ACK、提交、验收、结算全部 `STALE_GENERATION`。
- **动作/任务**：`dispatched → submitted → accepted | rejected`；`rejected → dispatched`（重新派发 = 新 attempt）；`accepted → settled`（登记损益）。只有 `dispatched` 或 `rejected` 可重试；`submitted/accepted/settled` 重试一律 `STATE_CONFLICT`。
- **尝试**：`leased → acked → submitted`，重试时旧尝试置 `superseded`。租约校验 `token` 匹配且 `now < lease_until`，否则 `LEASE_INVALID`；重试/过期后旧 token 立即失效。
- **三种结果互不等价**：`acknowledge` 只记录投递 ACK（引用的白板事件须在同一 workflow），不改验收，不产生损益；`accept` 只绑定提交版本；`settle` 要求存在 `accepted` 验收记录，否则 `NOT_ACCEPTED`。`report()` 分别返回 `ack`、`acceptance`、`outcome` 三个字段。

启用契约绑定的 Goals 时，所有写命令（包括已缓存写命令的重放）都在执行前检查当前任命：`GOPEN/TASK/CANCEL/FAIL` 需要 `dispatch`；`CLAIM/START/RENEW/RELEASE/SUBMIT` 需要 `submit`，且已有租约必须对应当前角色与代次；`ACCEPT/REJECT/FINISH`（包括终验失败记录）需要 `accept`；`BLOCK/RESUME` 按操作者身份检查对应能力。同一员工保留其他角色，不能替代所需能力。未启用契约的 Goals 保持原有行为。完全相同的验收请求可幂等重放，内容不同则报冲突。

### 错误码与兼容策略

错误统一抛 `ContractError`，消息前缀即错误码：`SCHEMA_UPGRADE_REQUIRED`、`INVALID_CONTRACT`、`UNSUPPORTED_VERSION`、`PROJECT_MISMATCH`、`UNKNOWN_ORG`、`UNKNOWN_ROLE`、`UNKNOWN_AGENT`、`UNKNOWN_EVENT`、`WORKFLOW_MISMATCH`、`UNKNOWN_TASK`、`UNKNOWN_ACTION`、`STALE_GENERATION`、`FORBIDDEN`、`ACTION_CONFLICT`、`TASK_CONFLICT`、`STATE_CONFLICT`、`LEASE_INVALID`、`STALE_VERSION`、`SELF_REVIEW`、`NOT_ACCEPTED`、`OUTCOME_CONFLICT`。兼容策略：白板主库用 `PRAGMA user_version` 管理（默认 v4，仅显式按步升级：v5 新增 `contract_*` 表，v6 新增 `member_*` 表，均不改动既有 11 张白板表），独立契约库用独立 `PRAGMA user_version` 管理（当前 v2）；比当前更新的文件一律拒绝打开（fail closed）；旧白板库 v4 的历史 `events`/`jobs`/`audit_log` 与旧独立契约库 v1 的历史行（无 `action/attempt_id/generation/actor_generation`）原样保留可读，`history()` 对 v1 行标记 `legacy: true`。

### 迁移与回退

提供两条可演练的迁移与回退路径（均须先在副本上演练，不得假设生产库可重建）：

1. **白板主库 v4 → v5 → v6（`storage.ts` / `Board`）**：`new Board()` 和 `new Store()` 打开已有 v4 库时保持 v4，不创建 `contract_*` 表，也不生成 `.v4.bak`。新建的空库（包括内存库）同样创建为 v4，以便 v1.0.4 可以直接打开；v4 之前的老库仍按 v1.0.4 的原有规则升级到 v4。因此 Oracle 上运行到 2027-01-05 的 v1.0.4 实验不会因新代码打开库而失效。独立契约库的行为见下一条。

   v4 库上访问 `board.contracts`、传入 `GoalOptions.contracts` 或 `RoomOptions.contractOrg` 都会抛出 `SCHEMA_UPGRADE_REQUIRED`，错误信息包含迁移命令；不会自动升级，也不会静默降级为不带契约的流程。

   迁移前停止所有写入进程并关闭连接。在仓库根目录执行：

   版本含义：v5 已随 v1.0.5 发布，内容固定为 8 张 `contract_*` 表和 `contract_live_appointment` 索引，与 v1.0.5 完全一致。#3 的 `member_bindings`、`member_handovers` 及其索引属于新的 v6。因此迁移按步执行：v4 → v5 → v6；v5 → v6 可以单独执行，v1.0.5 迁移出的 v5 库可以直接升到 v6。契约在 v5 和 v6 上都可用，在 v4 上抛 `SCHEMA_UPGRADE_REQUIRED`；membership 需要 v6，在 v4 或 v5 库上构造时抛 `SCHEMA_UPGRADE_REQUIRED`，提示中写明需要 v6 并给出迁移命令。

   迁移前停止所有写入进程并关闭连接。在仓库根目录执行：

   ```bash
   bun mvp/migrate.ts status /path/to/board.sqlite                                  # 输出 schemaVersion 与 latestSchemaVersion
   bun mvp/migrate.ts upgrade /path/to/board.sqlite                                 # 按步升到最新 v6
   bun mvp/migrate.ts upgrade /path/to/board.sqlite --to 5                          # 只升到 v5
   bun mvp/migrate.ts upgrade /path/to/board.sqlite --backup /path/to/custom.bak    # 指定起始版本那一步的快照文件
   bun mvp/migrate.ts rollback /path/to/board.sqlite --to 5                         # v6 退到 v5，使用 <board.sqlite>.v5.bak
   bun mvp/migrate.ts rollback /path/to/board.sqlite --to 4                         # v6（或 v5）退到 v4，使用 <board.sqlite>.v4.bak
   bun mvp/migrate.ts rollback /path/to/board.sqlite --backup /path/to/board.sqlite.v4.bak
   ```

   对应 API：`Board.migrate(dbPath, { backupFile?, to? })`。已打开的实例可用 `board.migrate({ backupFile?, to? })`，内存库只能用这个实例方法，且不生成磁盘快照。迁移不会创建不存在的数据库文件，也不会改动独立契约库。目标版本低于当前版本时 `upgrade` 报错并提示改用 rollback。

   每一步迁移前，文件库都先用 `VACUUM INTO` 生成一致快照，按被离开的版本命名：v4 → v5 之前生成 `<board.sqlite>.v4.bak`，v5 → v6 之前生成 `<board.sqlite>.v5.bak`。然后每一步在各自的 `BEGIN IMMEDIATE` 事务内执行：v4 → v5 追加 8 张 `contract_*` 表和 `contract_live_appointment` 索引并设为 5；v5 → v6 追加 `member_bindings`、`member_handovers` 及索引并设为 6。迁移期间若检测到其他连接写入，该步事务会中止；此前已完成的步骤保留，重试时从当前版本继续。命令输出中的 `backup` 是起始版本那一步的快照；`--backup` 只用于起始版本那一步，后续步骤使用默认命名。重复迁移已到达目标版本的库不改动数据，也不覆盖快照。已有快照一律不覆盖：若已有快照与当前库内容一致则复用；内容不同时，默认路径会另存为 `<board.sqlite>.v4.bak.1`、`.2` 等，显式指定的 `backupFile` 则会报错。以命令输出中的 `backup` 字段为准。

   **回退步骤**：
   1. 停止所有读写该库的进程并关闭连接。如需保留升级后写入的数据，先用 SQLite 一致性备份另存当前库。
   2. 执行上面的 `rollback` 命令，或调用 `Board.rollback(path, backupFile)` / `Board.rollbackTo(path, to, backupFile?)`，使用目标版本对应的快照。回退可以按步走：v6 用 v5 快照退到 v5，再用 v4 快照退到 v4；也可以用 v4 快照从 v6 直接退到 v4。`--to <version>` 会核对快照版本必须等于该版本；快照版本高于当前库版本时拒绝恢复。也可以手动恢复：`rm -f "<board.sqlite>-wal" "<board.sqlite>-shm" && cp "<备份文件>" "<board.sqlite>"`。若升级后启用过契约并写入了 `goals.sqlite`，同时恢复升级前的目标库副本；建议迁移前一并备份所有相关文件。
   3. 运行 `bun mvp/migrate.ts status <board.sqlite>`，确认版本。退到 v5 后可以启动 v1.0.5；退到 v4 后可以启动 v1.0.4。新代码重新打开恢复后的库仍保持 v4，需要时再显式迁移。

   迁移生成新快照后立即执行 `PRAGMA quick_check`，检查失败则删除该快照并停止迁移。回退前同样检查快照完整性并拒绝用目标库自身作为快照，恢复时清理 `-wal`、`-shm` 和 `-journal`，再通过临时文件加 `rename` 替换目标库。回退会丢弃快照之后写入该库的数据；快照本身的历史数据保持不变。

2. **独立契约库 v1 → v2（`ContractsV2`）**：把单行 `roles` 重建为按代次保存的 `appointments`（保留 generation 1），对 `tasks/submissions/reviews` 只做末列追加，再新建 `actions/attempts/outcomes`。迁移前用 `VACUUM INTO` 生成一致快照（默认 `<db>.v1.bak`，可用 `backupFile` 指定）；回退调用 `ContractsV2.rollback(path, backupFile)`，其完整性检查、同路径防护和原子替换与白板主库一致。

两条路径的完整演练见 [contracts-v2.test.ts](../mvp/test-case/contracts-v2.test.ts)。在线验证（真实模型/远端服务）不纳入离线套件；如需进行须单独记录版本、输入、结果与人工介入，不公开凭证与原始私有会话。

## 跨会话员工身份、在线增员与撤权（Membership）

[membership.ts](../mvp/src/neo/membership.ts) 直接复用 contracts-v2 的 `contract_appointments` 作为员工身份、岗位、任命代次与撤权的唯一事实来源（不另建身份表），仅在白板 schema v6 的显式迁移（v5 → v6）中附加临时会话绑定表 `member_bindings` 与宿主授权交接表 `member_handovers`。v5 已随 v1.0.5 发布，保持不变；v4 或 v5 库上启用 membership 时抛 `SCHEMA_UPGRADE_REQUIRED`，提示需要 v6 并给出迁移命令。

- **原子宿主操作**：`join`（在线增员，不重启房间）、`reconnect`（合法换进程，保留原代次与员工订阅）、`transfer`（换人接岗，撤销前任代次、签发继任者 `generation + 1`、仅写入宿主授权的交接条目）、`deactivate`（撤权停用，解绑会话并调用 `board.releaseJobs` 退回未完成任务）。所有变更操作仅限宿主发起。
- **鉴权与隔离**：`Room` 启用 `membership` 时按 `(project, org, session)` 实时校验绑定与 `contract_appointments` 中的活跃任命，绝不按显示名匹配（防同名冒用），严格按项目隔离（防跨项目读取）；领取任务（`board.claim`）与自回声判断统一使用稳定员工身份 `agent` 而非临时会话 `s`。

## 升级与排障

- 增加角色只需注册授权、声明订阅并绑定 Handler。增加模型后端只实现 Handler。业务事件和调度器相互独立。新增触发语义须先写出任务去重键、输入顺序、重放范围和失败行为。
- 白板 SQLite schema 默认为 v4，显式启用契约时升级为 v5，显式启用 membership 时升级为 v6。v1 定义事件、订阅、任务与审计，v2 增加修订关系和活跃任务索引，v3 保存项目和角色的私有会话检查点指针，v4 增加命令计数和告警去重记录。旧事实缺 version 时按第一版处理。项目策略在首次创建时保存，重新打开时显式冲突会报错。升级前停止写入者并用 SQLite 一致性备份，先在副本上执行迁移与恢复测试。旧程序拒绝未知的新版本。回滚需要同时恢复匹配的程序与数据快照。
- SQLite WAL 适用于单机本地磁盘。多进程仍共享一把数据库写锁。当前按项目匹配规则，历史和审计查询没有分页或自动清理。若写锁竞争、规则量、历史规模或多机需求成为实际瓶颈，需替换存储和通知实现。迁移到 PostgreSQL 需重写 SQL、锁与通知逻辑，并通过相同的并发及崩溃测试。单独换连接串无法完成迁移。
- 排障先用 status 检查订阅、模式、待路由数、任务状态和失败原因。再用 audit 按 ref 关联 publish、arrive、enqueue、claim、retry、dead、ack、control。ack 的 ref 是任务 ID，detail 是新事件 ID 或空串。审计数据与业务数据同库，不能抵御有写权限的管理员篡改。
- 可复现入口见 [README](../mvp/README.md)。[races](../mvp/test-case/races.test.ts) 注入第二次入队和 ACK 写入失败并验证恢复。[routing](../mvp/test-case/routing.test.ts) 验证重叠订阅、修订、停止时点和 130 个工作流的独立汇合。[recovery](../mvp/test-case/recovery.test.ts) 将补扫延长到 60 秒，在 3 秒窗口内验证跨进程唤醒，并验证旧库升级。此处是功能验收，未测吞吐极限或长期运行稳定性。
