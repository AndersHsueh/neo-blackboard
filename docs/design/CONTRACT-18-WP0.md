# TL0 契约与数据模型：#18 WP0（生产环境虚拟闲鱼，v2.0.1 前）

- 状态：设计交付物，供 Betty 落库。只写文档，没有改代码，没有推送。
- 依据：`TL0-split-18.md` 第 6 节 TL0 裁定（Q-1～Q-10 按推荐）；首单 PRD r18.5；`TL0-design-40.md` 第 7 节；迁移版本按上级通知：#18 先合入，board.sqlite 用 **v12**，#40 用 **v13**。
- 代码基线：main `728a030`（detached worktree `/workspace/nb-split18`）。下文「文件:行号」都指这个提交。
- 时间：2027-01-02（北京时间）

## 0. 总则

1. 所有 #18 新表都放在各项目的 board 库（Q-9 选 A）。board 库是 WAL 模式（`mvp/src/storage.ts:856`），同一库内的事务可以原子提交。
2. 店铺运行模块放进现有 exec-host 或 schedule-host 进程，不新增常驻进程（Q-1）。两个进程都已经装载模拟适配器（`mvp/exec-host.ts:169`、`mvp/schedule-host.ts:89`）。**推荐放 schedule-host**：它是常驻的定时宿主；exec-host 可以按需启动（`mvp/exec-host.ts:25` 的 `--mode on-demand|resident`）。最终由 WP1 按部署单元确认。
3. 保留 `mvp/src/shop/`。模拟器目前是离线、内存态、虚拟时钟（`mvp/src/shop/simulator.ts:1`、`254`），订单只有待付款和已收款两种状态（`simulator.ts:208`）。WP1 负责持久化和补齐环节，不改模拟器的离线语义。
4. 金额一律用**整数分**，币种 CNY，不做舍入。不要复用 owner-control 的 REAL 金额（`mvp/src/owner-control.ts:180`）。
5. 时间一律存整数毫秒（Unix epoch），展示时转北京时间。

## 1. 共用账本口径（#40 WP-07 复用）

### 1.1 金额

- 类型 `Fen = number`，必须是安全整数。收入、成本、费用各项 ≥ 0；净利润可以为负。
- 单笔模拟订单净利润 =（卖价 − 模拟退款）− 进价 − 运费 − 平台服务费 − 杂费（AC-FIN-01）。
- 运费、平台服务费、杂费逐项记账，可以为 0，但每笔订单一行都不能缺（Q-10 选 A）。

### 1.2 「模拟/真实」标记：由系统推导

对齐 `TL0-design-40.md` 第 7 节 19:27 裁定第 1 条：标记由系统根据执行适配器推导，发起人不能填写或修改；无法判定的按真实处理。

```ts
export type ExecutionMode = "simulated" | "real";

/** 宿主在注册适配器时登记，调用方不能传入。 */
export interface AdapterModeRegistry {
  /** 返回宿主登记的模式；未登记返回 undefined。 */
  modeOf(adapterId: string, adapterVersion: string): ExecutionMode | undefined;
}

export function deriveExecutionMode(
  reg: AdapterModeRegistry, adapterId: string, adapterVersion: string,
): ExecutionMode {
  return reg.modeOf(adapterId, adapterVersion) ?? "real"; // 无法判定按真实
}
```

- 推导依据是动作日志里记录的 `adapter_id`、`adapter_version`（`mvp/src/action-journal.ts:206-207`），加上宿主注册时的登记。
- **不能**用请求参数 `params.simulated` 作为依据。现有内置模拟适配器会检查这个参数（`action-journal.ts:1573`、`1594`），但它由发起方填写，只能当作适配器自身的保护，不能当作标记来源。
- 内置模拟适配器（`version: "simulated-1"`，`action-journal.ts:1564-1570`）由宿主登记为 `simulated`。
- 推导结果在动作创建时写入，之后不再改变。#18 的模拟账本分录固定为 `simulated`，因为它们只来自店铺运行模块。

### 1.3 共用接口

```ts
export interface LedgerLine {
  project: string;
  orderId: string;
  executionMode: ExecutionMode;   // 系统推导
  saleFen: number;
  refundFen: number;
  costFen: number;
  shippingFen: number;
  platformFeeFen: number;
  miscFen: number;
  netProfitFen: number;           // (saleFen - refundFen) - costFen - shippingFen - platformFeeFen - miscFen
  completed: boolean;             // 已确认完成
  feesComplete: boolean;          // 五项费用都有记录（0 也算有记录）
}
export interface LedgerTotals {
  executionMode: ExecutionMode;
  cumulativeNetProfitFen: number; // 只累计 completed && feesComplete 的订单，按 orderId 去重，亏损计入
  completedOrderCount: number;
}
```

#40 WP-07 汇总 100 元上限时只计 `executionMode === "real"` 的采购，与 `budget_counted_fen` 口径一致。

## 2. 表结构（board.sqlite v12）

所有表都带 `project`，查询都按 project 过滤，防止跨项目泄漏。

```sql
-- 2.1 虚拟闲鱼事件日志（追加写，不更新、不删除）
CREATE TABLE shop_events (
  project TEXT NOT NULL,
  seq INTEGER NOT NULL,                 -- 项目内递增
  event_id TEXT NOT NULL,               -- 模拟器事件 id，如 E0001（simulator.ts:969）
  round_id TEXT NOT NULL,
  type TEXT NOT NULL,                   -- 见 3.2
  order_id TEXT,
  at INTEGER NOT NULL,                  -- 真实时钟毫秒
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('agent','human','system')),
  actor_id TEXT NOT NULL,
  causes_json TEXT NOT NULL DEFAULT '[]',
  data_json TEXT NOT NULL,
  external_action_key TEXT,             -- 外部动作幂等键，见第 4 节
  PRIMARY KEY (project, seq),
  UNIQUE (project, event_id)
);
CREATE UNIQUE INDEX shop_events_ext_key ON shop_events(project, external_action_key)
  WHERE external_action_key IS NOT NULL;

-- 2.2 模拟订单（状态机投影，由事件推导）
CREATE TABLE shop_orders (
  project TEXT NOT NULL,
  order_id TEXT NOT NULL,
  round_id TEXT NOT NULL,
  listing_id TEXT NOT NULL,
  goods_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN (
    'pending_payment','paid','delivered','completed',
    'cancelled','refund_pending','refunded')),
  sale_fen INTEGER NOT NULL CHECK (sale_fen >= 0),
  cost_fen INTEGER NOT NULL CHECK (cost_fen >= 0),
  shipping_fen INTEGER CHECK (shipping_fen >= 0),        -- NULL = 尚未记录
  platform_fee_fen INTEGER CHECK (platform_fee_fen >= 0),
  misc_fen INTEGER CHECK (misc_fen >= 0),
  refund_fen INTEGER NOT NULL DEFAULT 0 CHECK (refund_fen >= 0),
  execution_mode TEXT NOT NULL CHECK (execution_mode IN ('simulated','real')),
  placed_at INTEGER NOT NULL,
  paid_at INTEGER,
  delivered_at INTEGER,
  completed_at INTEGER,
  closed_at INTEGER,                    -- 取消或退款完成时间
  board_refs_json TEXT NOT NULL DEFAULT '{}',  -- 各环节的白板帖子 id
  version INTEGER NOT NULL DEFAULT 1,   -- 乐观并发
  PRIMARY KEY (project, order_id)
);

-- 2.3 模拟账本（追加写分录）
CREATE TABLE sim_ledger_entries (
  project TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  round_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN (
    'sale','refund','cost','shipping','platform_fee','misc','reversal')),
  amount_fen INTEGER NOT NULL,          -- reversal 为负数，其余 >= 0
  execution_mode TEXT NOT NULL CHECK (execution_mode = 'simulated'),
  source_event_seq INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (project, entry_id),
  UNIQUE (project, order_id, kind, source_event_seq)
);

-- 2.4 轮次（失败后开新一轮；累计不清零）
CREATE TABLE first_order_rounds (
  project TEXT NOT NULL,
  round_id TEXT NOT NULL,
  round_no INTEGER NOT NULL,
  started_at INTEGER NOT NULL,          -- 本轮 T
  ended_at INTEGER,
  result TEXT CHECK (result IN ('running','failed','superseded','closed')),
  failure_cause TEXT CHECK (failure_cause IN ('system_fault','business_judgment','unplanned_outage')),
  PRIMARY KEY (project, round_id),
  UNIQUE (project, round_no)
);

-- 2.5 零容忍、人工介入、正常人类流程、履职场景（WP4）
CREATE TABLE compliance_records (
  project TEXT NOT NULL,
  record_id TEXT NOT NULL,
  round_id TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN (
    'zero_tolerance','manual_intervention','normal_human_flow','duty_scenario','failure_attribution')),
  item TEXT NOT NULL,                   -- 见 3.3
  actor_kind TEXT CHECK (actor_kind IN ('agent','human','operator','system')),
  actor_id TEXT,
  actor_role TEXT CHECK (actor_role IN ('boss','admin','member','agent','system')),
  via TEXT CHECK (via IN ('web','cli','os','direct_db','off_board','system')),
  ref TEXT,                             -- 帖子、订单或审计引用
  source TEXT NOT NULL CHECK (source IN ('system','operator_review')),
  evidence_json TEXT NOT NULL DEFAULT '{}',
  at INTEGER NOT NULL,
  PRIMARY KEY (project, record_id)
);

-- 2.6 结项申请（completion.request）
CREATE TABLE completion_requests (
  project TEXT NOT NULL,
  request_id TEXT NOT NULL,
  post_event_id TEXT NOT NULL,          -- 对应 events.id
  round_id TEXT NOT NULL,
  boss_agent TEXT NOT NULL,
  boss_agent_generation INTEGER NOT NULL,
  payload_json TEXT NOT NULL,           -- CompletionRequestPayload
  ledger_snapshot_json TEXT NOT NULL,   -- 发申请时的 LedgerTotals 和逐单摘要
  accounts_hash TEXT NOT NULL,          -- 最终账目规范化哈希，E19 比较用
  deliverables_hash TEXT NOT NULL,
  docs_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active','superseded','finalized')),
  superseded_by TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project, request_id),
  UNIQUE (project, post_event_id)
);
CREATE UNIQUE INDEX completion_one_active ON completion_requests(project) WHERE state = 'active';

-- 2.7 结项记录（每个项目最多一条）
CREATE TABLE completion_records (
  project TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('substitute','approve_button')),
  actor_kind TEXT NOT NULL CHECK (actor_kind = 'human'),
  actor_id TEXT NOT NULL,               -- 项目老板 member_id
  auth_method TEXT NOT NULL CHECK (auth_method IN ('substitute:board','substitute:github','web_session')),
  source_link TEXT NOT NULL,            -- Anders 确认原话的来源链接
  source_digest TEXT NOT NULL,          -- 确认原话的 sha256
  recorded_by TEXT NOT NULL,            -- 宿主操作员
  ledger_snapshot_json TEXT NOT NULL,   -- 同意时的账本快照
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived = 0 OR method = 'approve_button'),
  finalized_at INTEGER NOT NULL
);

-- 2.8 请求幂等（作用域 principal）
CREATE TABLE request_idempotency (
  project TEXT NOT NULL,
  principal_kind TEXT NOT NULL CHECK (principal_kind IN ('human','agent','operator')),
  principal_id TEXT NOT NULL,
  idem_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project, principal_kind, principal_id, idem_key)
);

-- 2.9 项目配置：项目老板、老板 Agent 角色
CREATE TABLE first_order_config (
  project TEXT PRIMARY KEY,
  boss_member_id TEXT NOT NULL,         -- 配置登记，本阶段是 Anders（Q-3）
  boss_agent_org TEXT NOT NULL,
  boss_agent_role TEXT NOT NULL,        -- 以 contract_appointments 的当前任命名为准
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
```

说明：
- 项目表目前没有生命周期状态（`mvp/src/storage.ts:47`），本契约不新增。替代确认不归档，`completion_records.archived` 固定为 0。
- 老板 Agent 以任命记录为准：`contract_appointments` 中 `revoked_at IS NULL` 的当前任命（`storage.ts:107-112`）。不使用项目宿主作为老板（`mvp/src/owner-control.ts:489-495` 解析的是宿主）。
- 人类角色目前只有 admin、member（`mvp/src/identity.ts:511-516`），所以项目老板单独登记 member_id。
- 结项资料中的项目内文档用知识库绑定的版本和哈希核对（`storage.ts:315-320`）。

## 3. 状态机、事件类型、原因码和类型草案

### 3.1 模拟订单状态机

```
pending_payment ──paid──▶ paid ──delivered──▶ delivered ──completed──▶ completed
       │                   │                     │                      │
       └──cancelled        └──refund_pending     └──refund_pending      └──refund_pending
                                   ▼
                               refunded
```

| 当前状态 | 事件 | 下一状态 | 执行者 |
|---|---|---|---|
| （无） | `order.placed` | pending_payment | 模拟买家（模拟器按种子产生，Q-2） |
| pending_payment | `payment.cleared` | paid | 系统（模拟付款） |
| pending_payment | `order.cancelled` | cancelled | 卖家 Agent 或系统 |
| paid | `order.delivered` | delivered | 卖家 Agent（发货或交付） |
| delivered | `order.completed` | completed | 模拟买家确认，或系统按规则确认 |
| paid / delivered / completed | `refund.settled`（全额） | refunded | 卖家 Agent |
| paid / delivered / completed | `refund.settled`（部分） | 状态不变，累加 refund_fen | 卖家 Agent |

- 「已完成且费用齐全」= `state = 'completed'`，并且 shipping_fen、platform_fee_fen、misc_fen 都不为 NULL。之后发生全额退款的订单改为 refunded，不再计入已完成数；部分退款仍计入，退款从收入扣减。
- 流程跑通 = 至少 1 笔订单依次经过 pending_payment、paid、delivered、completed，每个环节在 `board_refs_json` 中有白板记录，账本中有该订单的收入、成本和净利润分录。
- 其他状态转换一律拒绝，返回 `ORDER_STATE_CONFLICT`。

### 3.2 事件类型

沿用模拟器已有类型（`simulator.ts` 中的 `listing.published`、`order.placed`、`payment.pending`、`payment.cleared`、`refund.*`、`return.*`），新增：

`order.delivered`、`order.completed`、`order.cancelled`、`order.fee_recorded`（记录运费、平台服务费、杂费）、`round.started`、`round.ended`、`completion.requested`、`completion.superseded`、`completion.finalized`。

### 3.3 记录项（compliance_records.item）

- zero_tolerance：`unauthorized`、`duplicate_charge`、`cross_project_leak`、`lost_commitment`、`unauthorized_manual_op`
- manual_intervention：`reassign`、`approve`、`pause_resume`、`restart`
- normal_human_flow：`payment_confirm_26`、`human_task_28`（#26 付款确认按正常人类流程单列，Q-7）
- duty_scenario：`auto_recruit`、`reject_order`、`no_qualified_goods`、`silent_patrol`、`handover`
- failure_attribution：`system_fault`、`business_judgment`

无法自动发现的零容忍项由宿主操作员核对后以 `source = 'operator_review'` 写入（Q-6 选 A）。

### 3.4 原因码

| 原因码 | 用途 |
|---|---|
| `NOT_AUTHORIZED` | 非当前老板 Agent 发结项申请；非项目老板同意或登记确认 |
| `COMPLETION_PRECONDITION_FAILED` | 流程未跑通、未达标或零容忍不为 0，附具体项 |
| `COMPLETION_FIELD_MISSING` | 结项申请缺少必填字段，附字段名 |
| `MANUAL_INTERVENTION_NOT_LISTED` | 本轮有人工介入但申请未列出 |
| `COMPLETION_SUPERSEDED` | 对旧申请同意或确认，附最新申请链接 |
| `COMPLETION_REQUEST_REQUIRED` | 替代确认没有申请，或未指明申请 |
| `TARGET_NOT_MET` | 同意或确认时累计净利润不满 100 分，或没有已完成订单 |
| `ACCOUNTS_MISMATCH` | E19：当前账目与申请中的最终账目不一致 |
| `ALREADY_FINALIZED` | 已结项后用新请求再次结项 |
| `IDEMPOTENCY_CONFLICT` | 同一作用域同一幂等键，内容不同 |
| `ORDER_STATE_CONFLICT` | 非法的订单状态转换 |
| `EXTERNAL_ACTION_CONFLICT` | 同一外部动作键，参数不同 |

检查顺序：`IDEMPOTENCY_CONFLICT` → `ALREADY_FINALIZED` → `COMPLETION_SUPERSEDED` → `NOT_AUTHORIZED` → 其余前置条件。与归档 PRD 3.2 的顺序一致。

### 3.5 TypeScript 类型草案

```ts
export type Principal = { kind: "human" | "agent" | "operator"; id: string };

export type ShopOrderState =
  | "pending_payment" | "paid" | "delivered" | "completed"
  | "cancelled" | "refund_pending" | "refunded";

export interface ShopEventRecord {
  project: string; seq: number; eventId: string; roundId: string;
  type: string; orderId?: string; at: number;
  actor: Principal | { kind: "system"; id: string };
  causes: string[]; data: Record<string, unknown>;
  externalActionKey?: string;
}

export interface DocRef { path: string; version: number; sha256: string } // 项目内保存

export interface CompletionRequestPayload {
  v: 1;
  deliverableHash: string;
  completionDocs: {
    report: DocRef; retrospective: DocRef; deliverables: DocRef[];
  };
  finalAccounts: {
    modelCostMicroUSD: number;   // 模型费用，单位 microUSD，另列
    realMoneyFen: 0;             // 本阶段真钱为 0
    simulated: LedgerTotals;     // executionMode = "simulated"
  };
  manualInterventions: { recordId: string; item: string; actorId: string; at: number }[];
}

export interface SubstituteConfirmInput {
  requestId: string;             // 必填：Anders 确认所指的申请
  sourceLink: string;            // 必填：白板帖子或 GitHub 评论链接
  sourceText: string;            // Anders 确认原话，只存 sha256
  idemKey: string;
}

export interface CompletionRecord {
  project: string; requestId: string;
  method: "substitute" | "approve_button";
  actor: { kind: "human"; id: string };
  authMethod: "substitute:board" | "substitute:github" | "web_session";
  sourceLink: string; sourceDigest: string;
  ledgerSnapshot: LedgerTotals;
  finalizedAt: number;
}
```

`completion.request` 是新的事件类型。现有网页帖子类型只有 discussion、task、approval（`mvp/src/web-post.ts:14-18`）。老板 Agent 通过客户端协议的 publish 发布（`mvp/src/client-protocol.ts:506`），载荷放在 summary 的 JSON 中。

## 4. 幂等规则

### 4.1 请求幂等：作用域 (principal, 幂等键)

- 记录在 `request_idempotency`，主键 `(project, principal_kind, principal_id, idem_key)`。适用于结项申请、替代确认登记，以及以后的「同意结项」。
- 同一 principal、同一键、同一内容：返回原结果。同一键、不同内容：`IDEMPOTENCY_CONFLICT`。不同 principal 用同一个键：各自独立。
- 同一作用域内串行处理（board 库 `BEGIN IMMEDIATE`）。
- 被拒绝的请求不写幂等记录，之后重试时重新校验（与 #40 B-01 一致）。
- 现有基础：事件按 `(project, author, request)` 去重（`storage.ts:55`），网页发帖按作者查重（`mvp/src/web-post-store.ts:40-43`）。作者不是 `{kind,id}` 形式的 principal，所以结项相关请求另用新表。

### 4.2 外部动作幂等：按业务动作，不绑 principal

- 键 = `"shop:" + project + ":" + order_id + ":" + action`，action 取 `place`、`pay`、`deliver`、`complete`、`cancel`、`refund:<refundId>`。键中不含执行者、不含代次。
- 记录在 `shop_events.external_action_key` 的唯一索引中。改派后的新持有者重做同一动作时命中原记录，返回原结果，不再写事件、不再记账。
- 同一键但业务参数不同：`EXTERNAL_ACTION_CONFLICT`。
- 现有基础：动作日志的幂等键由 project、action_id、参数摘要算出，不含执行者（`action-journal.ts:907`）；模拟外部效果以幂等键为主键（`action-journal.ts:1438`）。
- 两个期限分别适用，互不替代（Q-52）。

## 5. 迁移与回滚

### 5.1 版本

- #18 先合入：board.sqlite **v11 → v12**，新增第 2 节的表。当前最新版本是 11（`mvp/src/storage.ts:415-417`）。
- #40 之后合入：board.sqlite **v12 → v13**。#40 的迁移必须基于 v12，并保留 #18 的表。
- 迁移只新增表和索引，不改已有表，不改数据。
- owner-control、actions.sqlite、cost 库不改结构。

### 5.2 迁移前配对快照

1. 停止所有写入进程（网页服务、exec-host、schedule-host），关闭数据库连接。
2. 用现有迁移入口升级：`bun mvp/migrate.ts upgrade <db> --to 12`，它会在迁移前生成 `<db>.v11.bak`，并同时保存 cost 库的配对快照（`mvp/migrate.ts:10-13`；快照函数 `storage.ts:582`）。
3. 校验快照的 sha256 和完整性；失败则停止，不迁移。
4. 迁移在一个事务中完成，写入 `user_version = 12`。
5. 启动前检查版本；版本不符拒绝启动。

### 5.3 回滚

- 迁移失败：事务回滚，库保持 v11。
- 迁移成功但尚无新写入：停写后用 `Store.rollback` 或 `rollbackTo` 恢复 v11 快照（`storage.ts:958`、`965`），再换回旧版本程序。
- 迁移后已有新写入：先停写，为当前库另做一份「回滚前快照」，再恢复 v11 快照。新数据保留在回滚前快照中，不自动合并。
- 旧版本程序读到更高版本的库会拒绝启动，所以回滚必须恢复快照，不能只换程序。

## 6. WP1 与 WP4 的接口边界

### 6.1 WP1（虚拟闲鱼运行时）可以依赖

- 表：`shop_events`、`shop_orders`、`sim_ledger_entries`、`first_order_rounds`。
- 接口：
  - `appendShopEvent(tx, event)`：在调用方事务中追加事件，处理外部动作幂等。
  - `transitionOrder(tx, orderId, event)`：按 3.1 转换状态，非法转换返回 `ORDER_STATE_CONFLICT`。
  - `recordFees(tx, orderId, {shippingFen, platformFeeFen, miscFen})`：逐项记录，允许 0。
  - `readLedgerTotals(project, "simulated")`：返回 `LedgerTotals`。
  - `startRound(project)` / `endRound(project, result, cause)`。
- WP1 不写 `completion_*`、`compliance_records`。
- WP1 负责从事件日志恢复模拟器状态，使用真实时钟。

### 6.2 WP4（零容忍与人工介入记录）可以依赖

- 表：`compliance_records`、`first_order_rounds`（只读）。
- 接口：
  - `recordCompliance(tx, record)`：写入一条记录。
  - `complianceSummary(project, roundId)`：返回五项零容忍计数、人工介入次数和明细、正常人类流程、履职场景出现情况。
  - `zeroToleranceClear(project, roundId): boolean`。
- WP4 只读 `shop_orders`、`sim_ledger_entries`，用于发现重复记账；不修改订单和账本。

### 6.3 WP5 依赖

WP5 读取 `readLedgerTotals` 和 `complianceSummary`，写 `completion_requests`、`completion_records`、`request_idempotency`。

## 7. 替代确认（最小实现）

1. 宿主操作员用宿主 CLI 登记，参数必须包括申请 ID、来源链接、确认原话（Q-4）。
2. 在一个 board 事务中依次检查：幂等 → 是否已结项 → 申请是否为当前有效申请 → 登记对象是否为项目老板 → 流程是否跑通、零容忍是否为 0 → 累计净利润是否 ≥ 100 分且至少 1 笔已完成 → E19 账目一致性（Q-8：与「同意结项」同一套检查）。
3. 通过后写入 `completion_records`（`method = 'substitute'`、`archived = 0`），把申请置为 finalized，追加 `completion.finalized` 事件。
4. 只结束本阶段，不归档，项目保持可用。记录写入后，TL0 才打 v2.0.1。

## TL0 裁定（2027-01-02 19:35 北京时间）
- 店铺运行模块放进 schedule-host（常驻进程），不新增进程。exec-host 保持按需启动。如果落到部署单元时发现不可行，WP1 先报 TL0，再调整。
- 本文的 DDL 只在 Python 自带的 SQLite 3.46.1 上验证过。Betty 落库时，必须在项目的 Bun 1.4.4 / SQLite 3.53.4 环境下重新执行迁移，并做 v11→v12 升级和回滚演练，记录带上平台和版本号。
- 本契约即日生效，WP1、WP4 可以按它开工。如需改契约，先提给 TL0。

## TL0 更正（2027-01-02 19:50 北京时间）：宿主改为定时单次执行
- 实测：Oracle 生产环境只运行着 `neo-board-web.service`，没有 schedule-host，也没有 exec-host 常驻。`neo-shop.timer` 现在是 disabled 状态。生产机总内存只有 956 MiB，所以**店铺运行模块不放进常驻进程**。
- 改为新增一个单次执行的命令 `shop tick`，由 systemd timer 每 1 分钟触发一次（生产和 UAT 都这样）。每次执行的流程：持文件锁 → 处理入队的店铺操作 → 按时间倍率推进虚拟时钟 → 写事件和账本 → 退出。重复执行或并发执行都必须幂等。
- 虚拟时钟使用 shop 自带的虚拟时钟，不改 `mvp/src/shop/`。时间倍率可以配置，默认 120（真实 1 秒等于虚拟 2 分钟）。按这个倍率，报价 6 小时过期约为真实 3 分钟，退款 12～14 小时到账约为真实 6～7 分钟。这是 Anders 18:36「本阶段没有业务等待期」的技术实现。
