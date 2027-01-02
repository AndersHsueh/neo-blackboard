# TL0 设计稿：#40 网页「待审批」页（审批卡）技术设计与任务拆分

| 项 | 内容 |
|---|---|
| 状态 | 草稿，待 TL0 审定。第 6 节列出需要 TL0 拍板的问题 |
| 作者 | TL0（组长）设计稿，由执行代理起草 |
| 日期 | 2027-01-02（北京时间） |
| 需求依据 | PRD-approvals r7.1，`/workspace/nb-newroles/PRD-approvals.md`，sha256 `59c758e32075fcd608acd5d7ffde57d82abcc726b58f9be0c11bb16ceb2bfa81`（已核对一致），84 条 AC，OR2 已确认全部可测 |
| 关联需求 | 归档 PRD r2 `/workspace/nb-newroles/PRD-archive.md`，sha256 `6dc82ff6030dc81e25adc97610884b53f0be09fec8145b52963cf4672ab4273e`；#29（老板转移） |
| 代码基线 | `origin/main` = `728a030`，detached worktree `/workspace/nb-design40`。下文 `文件:行号` 均指该基线 |
| 边界 | 只写设计，不写生产代码，不推送，不在 GitHub 评论。PRD 中 TL0 已裁定的口径（QAP-01～35、B-01～B-10、18:27/18:28/18:35）一律照用，不重新讨论 |

---

## 0. 代码现状与设计前提

### 0.1 现状核实

| 事实 | 证据 | 对设计的影响 |
|---|---|---|
| board.sqlite 当前 schema 为 v11，迁移按步执行，每步前生成 `<db>.v<当前版本>.bak` | `mvp/src/storage.ts:415-417`、`mvp/migrate.ts:8-13` | #40 的 board 迁移目标版本为 **v12** |
| 迁移备份用 VACUUM INTO，并校验完整性；cost 库作为伴随文件一起备份 | `mvp/src/storage.ts:509-540`、`mvp/src/cost-backup.ts:26-27` | 复用该机制，扩展到 owner-control、approvals 等库 |
| 招聘审批 `decideApproval` 只认 `actor === "operator"`；批准后 `approved_by='operator'`，状态 `open`；拒绝后 `rejected` | `mvp/src/recruitment.ts:1476-1484`、`1497`、`1525` | 需要新增 principal 入口；旧列保持写 `'operator'` |
| 招聘是否再次要求预算审批，取决于 `approved_by !== "operator"` | `mvp/src/recruitment.ts:1209` | 网页、代理、自动审批后 `approved_by` 也必须写 `'operator'`，否则会再次进入待审批 |
| 招聘 `pending_approval` 的原因有 headcount_limit、cost_limit、cost_paused、budget_approval_required | `mvp/src/recruitment.ts:1147-1155`、`1183-1191`、`1208-1226` | 只收前两类中的 budget 与 headcount（QAP-12） |
| 招聘帖状态含 `cancelled` | `mvp/src/recruitment.ts:12-20` | 映射为卡片「已撤回」 |
| 客户端协议对 `recruit.approve/decide/reject/approval` 一律 FORBIDDEN | `mvp/src/client-protocol.ts:754-761` | 保持不变；Agent 代理走新增的 `approval.decide` |
| 采购授权在独立的 owner-control.sqlite，`amount REAL NOT NULL`，没有币种列，没有 user_version | `mvp/src/owner-control.ts:173-201`（`amount REAL` 在 `:180`）、`mvp/src/owner-control.ts:449-453` | 需要给 owner-control 引入版本号并补列 |
| owner-control 默认位于 board.sqlite 同目录 | `mvp/src/daily-review.ts:443-446`、`mvp/src/bootstrap.ts:864` | 每个项目目录各有一份 owner-control.sqlite，**全局 100 元预算不能放在某一个项目的 owner-control 里** |
| 采购批准、拒绝都要求已认证 host 操作者，且操作者等于项目宿主 | `mvp/src/owner-control.ts:539-556` | 网页 principal 入口需要新的授权路径 |
| 采购批准在事务内先检查绑定内容，再检查状态 | `mvp/src/owner-control.ts:808-816`、`830` | 与 B-04 顺序冲突，新入口要按 B-04 重排；旧入口保持原行为（AC-AP-45） |
| 采购过期在批准时把状态写成 expired 然后抛错 | `mvp/src/owner-control.ts:846-850` | 抛错会回滚该事务，过期状态实际没有落库；新入口改为提交过期状态并写 outbox（见 2.3） |
| 采购审计在 owner-control 事务提交之后，另开 board 事务写入 | `mvp/src/owner-control.ts:913-920`、`543-547` | 现有审计不是原子的，#40 改用 outbox |
| 老板解析为组织创建者 | `mvp/src/owner-control.ts:489-495`、`mvp/src/contracts-v2.ts:607-613` | 见 0.2 |
| 人类成员、角色、状态、项目授权在 identity.sqlite，位于 board 同目录 | `mvp/src/identity.ts:29-30`、`101-102`、`511-530` | 审批人 principal 的 human id 取 `member_id` |
| 复核结论来自白板 `review` 话题的帖子，作者即复核人；可信复核人是 `review.reviewers` 或 reviewer 任命 | `mvp/src/deliverable.ts:858-859`、`897-903`、`905-925` | 网页写出的复核结论需要被这个读取逻辑认可 |
| 待复核的交付物保存在 exec-host 的 JSON 状态文件（交付队列），不在 SQLite | `mvp/src/deliverable-queue.ts:36-40`、`341-343`、`367-380` | 复核卡缺少可事务化的来源记录，见 D-03 |
| 网页写操作白名单不含审批接口；非 GET 校验 Origin 与 `x-csrf-token` | `blackboard-web/server.ts:893-899`、`941-945` | 新增接口要加入白名单 |
| 未登录接口返回 401 UNAUTHENTICATED；停用账号返回 403 MEMBER_DISABLED | `blackboard-web/server.ts:519-521`、`928-929` | 沿用 |
| 网页发帖幂等键为请求头 `idempotency-key`，8–64 位 | `blackboard-web/posts-api.ts:254-256` | 沿用格式 |
| 页签为五个，按索引渲染 | `blackboard-web/src/main.tsx:531`、`891`、`1032`、`1093`、`1125`、`1207` | 插入「待审批」后索引整体后移，需要同步改 |
| 刷新为每次结束后约 2000 ms 再刷新 | `blackboard-web/src/main.tsx:283-288` | 待审批数量并入同一轮询 |
| 已有 outbox 先例：webhook outbox、action outbox | `mvp/src/storage.ts:378-393`、`mvp/src/action-journal.ts:245-256` | 审计 outbox 沿用同样的字段风格 |
| 业务动作账本已用整数最小单位和币种（`amount_minor`、`currency`） | `mvp/src/action-journal.ts:204-205` | 金额整数分有先例 |
| shop 是离线模拟器，声明不与真实账本混合 | `mvp/src/shop/bridge.ts:1-3` | 按 B-07 限定迁移范围，不改 shop 代码 |

### 0.2 关键发现：老板身份不能取组织创建者

只读查看本机 hello-world-uat 演练数据 `/workspace/nb-steve-trial/rehearsal/data/hello-world-uat/`：board.sqlite 为 v11，`contract_orgs` 中 `hw-org` 的 `creator` 是 `hw-host`；同目录 identity.sqlite 的 `human_members` 为空。`hw-host` 不是人类成员 ID（人类成员 ID 形如 `human-…`，见 `/workspace/i32f-fixtures/data/identity.sqlite`）。

结论：现有 `resolveOwner()` 返回的是宿主 Agent 名，不能直接作为网页审批人的 principal。#29 要求「每个项目登记 1 个认证过的人类账号作为老板」（`/workspace/nb-newroles/PRD-29.md:199`），并提供老板转移（AC-29-47、AC-29-53）。因此 #40 需要一张「项目老板登记表」，由 #29 写入和维护；#29 交付前的处理见 D-01。

### 0.3 设计原则

1. 卡片不单独存状态（QAP-21、QAP-28）。卡片 = 来源记录 + 审批附加记录 + 规则/代理登记，读取时计算。
2. 每个审批写操作的来源状态、审批附加记录、规则、幂等记录、预算占用、outbox、来源变化记录要么全部生效，要么全部不生效；跨库时用意图日志加前滚恢复达到同等效果（1.1.1）。
3. 审计最终写入部署级审计表，由转发器按事件 ID 幂等投递；60 秒积压告警（QAP-28、B-06）。
4. 所有金额用整数分，币种 CNY（QAP-15）。
5. 迁移前停写并做一致备份，发布可回滚（B-05）。
6. 保留 `shop.ts`、`mvp/src/shop/`，不改 `~/.neo/settings.json`，不覆盖数据库、记忆和密钥。

---

## 1. 数据模型和迁移

### 1.1 数据库布局

| 库 | 位置 | 本次变化 | 版本 |
|---|---|---|---|
| `approvals.sqlite`（新增，部署级） | 与 identity.sqlite 同目录（`mvp/src/identity.ts:101-102`），可由配置覆盖 | 新建：老板登记、规则、代理、幂等、全局预算、legacy、审计表、审计 outbox（本库自身事件）、转发与告警状态、迁移记录 | `user_version` 0 → **1** |
| 各项目 `board.sqlite` | 项目目录 | 招聘审批附加列、复核案件表、复核结论表、来源变化记录、审计 outbox | **v11 → v12** |
| 各项目 `owner-control.sqlite` | 项目目录（`mvp/src/daily-review.ts:443-446`） | 采购金额分、币种、审批人 principal、退回原因、异常原始值、legacy 标记、来源变化记录、审计 outbox | 新增 `user_version`，0 → **1** |
| `identity.sqlite` | 部署目录 | 不改结构，只读 | 保持 v1（`mvp/src/identity.ts:25`） |
| cost 库 | `board.sqlite.cost.sqlite`（`mvp/src/cost-backup.ts:26`） | 不改 | 保持 |

**为什么新增部署级 approvals.sqlite**：规则要在「全部项目」视图汇总；幂等键按用户划分、跨卡片跨项目（B-01）；100 元预算是全部署合计（B-03）。这三类数据都不属于某一个项目库。

**跨库原子性（重要限制）**：审批数据分布在部署级 approvals.sqlite 和各项目的 board.sqlite、owner-control.sqlite 中，而 PRD 要求来源状态、规则、幂等记录和 outbox 在同一事务提交（QAP-28、B-01、B-03）。SQLite 官方文档说明：ATTACH 多库事务只有在主库**不是** WAL 模式时才保证跨库原子提交；主库为 WAL 时，各库分别原子，但不保证作为一个整体原子。本机实验（Linux Debian 13、Bun 1.4.4、SQLite 3.53.4）只证明了事务内抛错时两个 WAL 库都会回滚，**没有**证明进程崩溃或断电时的跨库原子性。因此本设计不把 ATTACH 当作已满足原子性的方案，推荐采用「意图日志 + 前滚恢复」，见 1.1.1 和 D-02。

### 1.1.1 跨库写入协议：意图日志 + 前滚恢复（推荐）

1. **准备**：在 approvals.sqlite 的 `BEGIN IMMEDIATE` 事务中完成全部判断（幂等、状态、权限、规则、预算），写入一条意图记录 `approval_intents`：`intent_id, source_db, card_id, principal, idem_key, request_hash, plan_json, state='prepared', created_at`，然后提交。此时业务结果尚未生效，意图记录同时充当部署级串行标记：其他审批写入在写意图前若发现 `prepared` 意图，先完成它的恢复再继续；两个进程同时写意图时由 approvals.sqlite 的 `BEGIN IMMEDIATE` 串行，后到者会看到前者的 `prepared` 意图。
2. **落来源库**：在来源库（board.sqlite 或 owner-control.sqlite）的单个 `BEGIN IMMEDIATE` 事务中写入来源状态、审批附加列、`approval_changes`、`approval_audit_outbox`，并写入 `approval_applied_intents(intent_id)`。这一步是单库事务，崩溃安全。
3. **完成**：回到 approvals.sqlite，在一个事务中写入规则、代理登记、幂等成功结果、预算相关记录、本库 outbox，并把意图置为 `committed`。
4. **恢复**：启动时和每次审批写入前，处理所有 `prepared` 意图：来源库已有该 `intent_id` 的，执行第 3 步前滚；来源库没有的，把意图置为 `aborted`，不产生任何业务结果。前滚是幂等的。
5. **读取**：存在 `prepared` 意图且来源库已落库的卡片，读取前先完成前滚，因此读者不会看到「来源已批准但规则或幂等未记录」的中间状态。
6. **失败**：第 2 步因业务条件失败时，意图置为 `aborted`，按 B-01 不记录幂等结果。

规则命中发生在新事项产生时，由来源流程（招聘、采购请求、复核案件）调用审批核心，同样走上述协议。

备选方案：把 approvals.sqlite 及所有相关库切换为回滚日志模式（DELETE），再用 ATTACH 获得跨库原子提交。代价是改变现有库的日志模式和并发特性，且 owner-control 明确设置了 WAL（`mvp/src/owner-control.ts:451`），不推荐。

`approval_intents` 属于 approvals.sqlite v1。

### 1.2 审批记录

卡片 ID 采用稳定字符串：

| 类型 | 卡片 ID | 来源记录 |
|---|---|---|
| `recruit.budget` / `recruit.headcount` | `rb:<project>:<posting_id>` / `rh:<project>:<posting_id>` | `recruitment_postings`（`mvp/src/storage.ts:212-233`） |
| `purchase`（AP-T3） | `pu:<project>:<authorization_id>` | `purchase_authorizations`（`mvp/src/owner-control.ts:173-201`） |
| `purchase` 异常金额（B-09） | `px:<project>:<exception_id>` | 新增 `purchase_exceptions` |
| `review`（AP-T2） | `rv:<project>:<case_id>` | 新增 `approval_review_cases`（D-03） |
| `completion.request`（归档 PRD，后续） | `cr:<project>:<request_id>` | 归档功能的结项申请表；本期只预留类型编码 |

**招聘（board.sqlite v12）**：`recruitment_postings` 新增列，旧列不动：

| 列 | 含义 |
|---|---|
| `approval_principal_kind`、`approval_principal_id` | 实际批准或拒绝人的 principal（QAP-23、QAP-26）；自动允许时为 `system` / `rule:<id>` |
| `approval_rule_id` | 依据的规则 ID，可空 |
| `approval_return_reason` | 退回原因码（TOTAL_BUDGET_EXCEEDED 不适用于招聘；招聘可用 DELEGATE_RETURNED、DELEGATE_RULE_REVOKED、DELEGATE_INELIGIBLE 等显示原因） |
| `approval_returned_to_boss` | 1 表示本卡已被退回老板，永久转交规则不再把它交给代理 |
| `approval_decided_at` | 决定时间 |

`approved_by` 继续写 `'operator'`（QAP-26），因为 `:1209` 用它判断是否已批准。

**采购（owner-control.sqlite v1）**：`purchase_authorizations` 新增列：

| 列 | 含义 |
|---|---|
| `amount_fen` INTEGER | 整数分金额；legacy 未确认时为 NULL |
| `currency` TEXT | CNY；新请求缺失时不写授权（B-09） |
| `amount_original` TEXT、`unit_original` TEXT | 迁移前原值和原单位（B-07） |
| `legacy_state` TEXT | `none` / `unconfirmed` / `confirmed` |
| `approver_principal_kind`、`approver_principal_id`、`approval_rule_id` | 实际审批人 |
| `approval_return_reason`、`approval_returned_to_boss` | 退回原因 |
| `budget_counted_fen` INTEGER | 本笔计入全局预算的金额；批准后 expired/revoked 仍计入，核实退款后减少（B-03） |
| `legacy_exec_hold` INTEGER | legacy 卡确认单位前已批准但暂不执行（B-08） |

旧列 `amount REAL` 保留原值，不改写，旧读者不受影响。

新增表 `purchase_exceptions`：`id, project, org, applicant, raw_amount, raw_currency, item, quantity, conditions, status(pending/rejected/superseded), return_reason='AMOUNT_INVALID', created_at, decided_at, decided_by_*`。异常请求不生成采购授权（B-09）。

**复核（board.sqlite v12）**：

- `approval_review_cases`：`id, project, org, task_id, maker_agent, deliverable_hash, bundle_ref, state(pending/withdrawn/superseded), created_at, updated_at`。由 exec-host 在交付物进入 REVIEW_PENDING 时写入（`mvp/src/deliverable.ts:526-533`）。
- `approval_review_decisions`：`id, case_id, project, verdict(pass/reject), reviewer_kind, reviewer_id, deliverable_hash, reason, decided_at, source(web/agent/post), post_seq`。网页和 Agent 代理的复核结论写在这里；`createBoardDeliverableReviewsProvider` 读取复核结论时合并本表，并按 QAP-14 认可项目老板和复核类型当前代理。白板普通帖子仍按原逻辑读取，但普通帖子不能通过审批接口生效（AC-AP-09）。

**结项申请（后续归档功能）**：复用同一套附加列和同一张卡片，不另存审批状态。归档 PRD 要求「帖子和卡片读取同一条来源记录」（PRD-archive 3.2）。本期在类型注册表中预留 `completion.request`，其能力位固定为：只有「同意结项」、不能拒绝、不过期、不能总是允许、不能转交、只有当前老板可操作。

### 1.3 转交与代理（approvals.sqlite）

`approval_delegations`（本次转交，一卡一条有效记录）：

| 列 | 说明 |
|---|---|
| `id` | 代理登记 ID |
| `project`、`card_id`、`approval_type` | 作用对象 |
| `delegate_kind`、`delegate_id` | 代理 principal（human 或 agent） |
| `delegated_by_kind`、`delegated_by_id` | 发起转交的老板 |
| `state` | `active` / `returned` / `ended`（卡片完成、撤回、过期、失效）/ `revoked`（代理被移出项目或停用） |
| `created_at`、`ended_at`、`end_reason` | 时间与原因 |

`approval_rules` 同时保存永久转交规则（见 1.4）。

当前审批人计算顺序：
1. 本卡有 `active` 的本次转交 → 该代理；
2. 否则 `approval_returned_to_boss = 1` → 当前老板；
3. 否则本项目本类型有生效的永久转交，且代理仍有资格、代理不是本卡申请人 → 该代理；
4. 否则 → 当前老板。

永久转交的代理若是某张待审批卡的申请人，该卡留给老板（PRD 5.4 定稿细节）。

代理资格：human 须在 identity.sqlite 中 `status='active'`（`mvp/src/identity.ts:517`）；agent 须是该项目的有效成员。真钱类代理只能是 human（QAP-02）。代理失去资格时，由下一次写操作或后台扫描把相关登记置为 `revoked`，卡片回到老板；可见性从资格失效的时刻起按 5.9 第 1 条计算，不等扫描。

### 1.4 「总是允许」与永久转交规则（approvals.sqlite）

`approval_rules`：

| 列 | 说明 |
|---|---|
| `id` | 规则 ID |
| `project`、`approval_type` | `recruit.budget`、`recruit.headcount`、`review`、`purchase` |
| `kind` | `always_allow` / `delegate` |
| `state` | `active` / `paused`（老板转移后等待新老板确认，仅 always_allow）/ `revoked` / `invalid`（永久转交的代理失效） |
| `delegate_kind`、`delegate_id` | kind=delegate 时的代理 |
| `per_item_limit_fen`、`cumulative_limit_fen` | 真钱类 always_allow 必填，均 ≤ 10000（QAP-01） |
| `cumulative_used_fen` | 该规则自动允许的累计，不含触发单、逐笔批准和代理批准（QAP-15、QAP-29） |
| `created_by_kind`、`created_by_id`、`created_at` | 创建人 |
| `revoked_by_kind`、`revoked_by_id`、`revoked_at` | 撤销人和时间 |
| `paused_at`、`resumed_by`、`resumed_at` | 暂停与恢复 |
| `boss_epoch` | 创建时的老板任期号，用于老板转移后的归属判断 |

约束：同一 `(project, approval_type, kind)` 最多一条 `active` 或 `paused` 规则，用部分唯一索引保证。`review` 不允许 `always_allow`（QAP-04）；`completion.request` 不允许任何规则。替换永久转交时，旧规则记为 `revoked`，新规则插入，同一事务完成。

### 1.5 老板登记（approvals.sqlite）

`project_bosses`：`project PRIMARY KEY, boss_member_id, epoch, assigned_by, assigned_at`。
`project_boss_history`：`project, epoch, boss_member_id, from_at, to_at, changed_by`。

- 当前老板 = `project_bosses.boss_member_id`。
- #29 的老板转移在同一事务中更新本表、`epoch+1`、把该项目所有 `active` 的 always_allow 规则置为 `paused`，并写 outbox。
- 迁移时如何初始化见 D-01。

### 1.6 幂等记录（approvals.sqlite）

`approval_idempotency`：

| 列 | 说明 |
|---|---|
| `principal_kind`、`principal_id` | 作用域：认证后的 principal（B-01） |
| `idem_key` | 请求头或协议字段中的幂等键 |
| `request_hash` | 规范化请求体 SHA-256，含项目、卡片或规则 ID、动作、转交对象、上限、理由、绑定内容或哈希；不含认证头 |
| `response_status`、`response_body` | 成功结果 |
| `created_at` | 时间 |
| 主键 | `(principal_kind, principal_id, idem_key)` |

只保存成功结果；校验失败、状态拒绝、事务回滚都不写（B-01）。

### 1.7 全局预算与 legacy（approvals.sqlite）

`approval_budget`：单行表，`id=1, cap_fen=10000, updated_at`。已用金额不单独存计数，而是按 `budget_counted_fen` 汇总，避免计数漂移；汇总时逐个只读打开各项目 owner-control 库求和；由于审批写入全局串行（1.1.1），求和期间不会有其他审批写入改变预算。

`approval_legacy`：`id, source(owner_control/shop), project, source_db, source_table, source_id, raw_value, raw_unit, factor, currency_note, state(unconfirmed/confirmed), confirmed_fen, confirmed_by, confirmed_at`。

`approval_migrations`：`batch, db_path, from_version, to_version, factor, scope_note, backup_path, backup_sha256, started_at, finished_at, result`。换算系数和 shop 迁移范围写在这里（QAP-29、B-07）。

### 1.8 审计 outbox 与审计表

每个来源库（各 board.sqlite、各 owner-control.sqlite、approvals.sqlite）新增：

`approval_changes`（来源变化记录，用于对账，B-02）：`change_id, source, object_id, change_seq, event_id, at`。
`approval_audit_outbox`：`event_id PRIMARY KEY, source, project, approval_type, card_id, action, result, reason_code, actor_kind, actor_id, rule_id, delegate_chain, detail_json, created_at, attempts, next_attempt_at, delivered_at, last_error`。

approvals.sqlite 中的审计表 `approval_audit`：字段同上，另加 `delivered_at`；`event_id` 唯一，重复投递忽略；同一 `event_id` 内容不同则保留原记录、保留 outbox 事件并告警（B-06）。

`approval_forward_state`：每个来源库一行，记录故障开始时间、是否已告警、是否已升级、当前退避档位。

转发器：
- 运行在网页服务进程内（推荐，见 D-06），每秒扫描各来源库 outbox。
- 退避：1、2、4、8、16、32、64、128、256 秒，之后每 300 秒；事件永不丢弃。
- 第一次转发失败立即告警一次；没有失败但积压超过 60 秒告警一次；超过 30 分钟升级一次；同一次故障各只一次；清空积压后重新计数（B-06）。
- 对账：启动时和每 5 分钟，`approval_changes` 与 outbox 双向对账，再按 event_id 与 `approval_audit` 对账；发现差异只告警，不补写业务结果（B-02）。
- 告警走现有运维告警通道，不新增站外通知。

审计 principal：人工操作为 human/agent/operator；自动操作为 `{kind:"system", id:"rule:<规则ID>"}`，无对应规则的自动过期或退回为 `{kind:"system", id:"system"}`（B-02）。审计只记用户 ID，不记凭证。

### 1.9 迁移步骤与版本号

迁移批次名 `approvals-1`。

1. 停止所有写入进程（网页服务、exec-host、定时器），关闭数据库连接（`mvp/migrate.ts:13`）。
2. 对 board.sqlite、owner-control.sqlite、identity.sqlite、cost 库逐个 VACUUM INTO，生成 `<文件名>.approvals-approvals-1.bak`，权限 600；在 board 同目录写批次清单（路径、原版本、sha256）（B-05）。
3. 校验每个备份的 sha256 和 `PRAGMA integrity_check`；任一失败则停止、告警、不改库。
4. 迁移：
   - 每个 board.sqlite：v11 → v12，新增 1.2、1.8 的列和表。
   - 每个 owner-control.sqlite：user_version 0 → 1，新增列和表；按开发核实的单位换算 `amount_fen`，核实不了的标 `legacy_state='unconfirmed'`。
   - 新建 approvals.sqlite，user_version 1，写入老板登记初始值（D-01）。
   - shop：只迁移已进入采购审批、能关联到审批卡或 owner-control 授权的记录；迁移前由开发列出实际表名和范围（B-07）。不修改 shop 代码和数据文件本身。
5. 每个库的迁移各自在一个事务中完成；任一失败则回滚，并从备份整批恢复所有库，校验通过后才允许启动旧版本；恢复完成前或恢复失败时拒绝启动并告警（B-05）。
6. 启动新版本前检查各库版本；版本不符时拒绝启动。

### 1.10 回滚

- 迁移失败：按 1.9 第 5 步自动恢复。
- 迁移成功但尚无新写入：停写后整批恢复迁移前备份，启动旧版本。
- 迁移后已有新写入：默认阻止回滚；操作者明确确认后，先停写，为当前全部库另做「回滚前快照」，再整批恢复迁移前数据。新数据保留在回滚前快照中，不自动合并，也不自动重放外部执行（B-05）。
- 旧版本程序读到 v12 的 board 会因版本过高拒绝启动（`mvp/src/bootstrap.ts:803`），所以回滚必须恢复备份，不能只换程序。
- 回滚后旧版本仍能读招聘 `approved_by='operator'`，因为旧列没有改变含义。

---

## 2. API 和事件契约

### 2.1 网页接口

所有写接口要求登录会话、同源 Origin 和 `x-csrf-token`，并加入写操作白名单（`blackboard-web/server.ts:893-899`）。principal 由服务端根据会话解析为 `{kind:"human", id: member_id}`，请求体中的身份字段一律忽略。

| 方法与路径 | 用途 | 幂等键 |
|---|---|---|
| `GET /api/approvals?scope=project&project=<id>` 或 `scope=all` | 待审批卡列表；`scope=all` 汇总当前用户能审批的卡，按到期时间从近到远，无到期时间排后 | — |
| `GET /api/approvals/history?...` | 已处理记录 | — |
| `GET /api/approvals/count` | 页签待审批数量，只计当前用户能处理的卡（AC-AP-61） | — |
| `GET /api/approvals/cards/<cardId>` | 卡片详情 | — |
| `POST /api/approvals/cards/<cardId>/decision` | 提交动作 | 必须 |
| `GET /api/approvals/rules?project=<id>` | 规则列表 | — |
| `POST /api/approvals/rules/<ruleId>/revoke` | 撤销规则 | 必须 |
| `POST /api/approvals/rules/<ruleId>/resume` | 新老板确认恢复暂停的总是允许规则 | 必须 |
| `POST /api/approvals/legacy/<legacyId>/confirm-unit` | 当前老板确认 legacy 单位 | 必须 |
| `GET /api/approvals/delegates?project=<id>&type=<type>` | 可转交对象列表 | — |

`decision` 请求体：

```json
{
  "action": "allow | reject | always_allow | delegate_once | delegate_permanent | return_to_boss | agree_completion",
  "project": "<project>",
  "delegate": { "kind": "human | agent", "id": "<id>" },
  "limits": { "perItemFen": 1000, "cumulativeFen": 3000 },
  "reason": "可选",
  "binding": { "item": "...", "amountFen": 1250, "quantity": 1, "conditions": "...", "deliverableHash": "..." },
  "expectedApprover": { "kind": "human | agent", "id": "<id>" }
}
```

- 金额上限由前端把「元」转成整数分后提交；服务端只接受整数分，并再次校验范围（5.9 第 5 条）。
- `agree_completion` 为归档功能预留，本期对该类型返回 INVALID_CONTRACT。
- 采购卡的 `binding` 用于绑定校验（`mvp/src/owner-control.ts:806-814`）；复核卡带 `deliverableHash`。

响应中的卡片：

```json
{
  "cardId": "pu:p1:abc",
  "project": "p1",
  "projectName": "...",
  "type": "purchase",
  "state": "pending | allowed | rejected | withdrawn | expired | invalid",
  "displayState": "pending | delegated | returned | allowed | rejected | withdrawn | expired | invalid",
  "currentApprover": { "kind": "human", "id": "human-..." },
  "viewerRole": "boss | delegate | admin_readonly",
  "applicant": { "kind": "agent", "id": "G1", "displayName": "..." },
  "summary": { },
  "returnReason": "TOTAL_BUDGET_EXCEEDED | LEGACY_UNCONFIRMED | AMOUNT_INVALID | DELEGATE_RETURNED | DELEGATE_RULE_REVOKED | null",
  "labels": ["单位待确认", "金额异常"],
  "expiresAt": 1798900000000,
  "allowedActions": ["allow", "reject", "always_allow", "delegate_once", "delegate_permanent"]
}
```

代理视角只返回 2.3 规定的必要字段，不返回规则列表和项目其他内容（QAP-22）。

### 2.2 Agent 代理协议

客户端协议新增 `approval.decide`（QAP-30）：

```json
{ "op": "approval.decide", "cardId": "rb:p1:xyz", "action": "allow | return_to_boss", "idempotencyKey": "...", "binding": { } }
```

- 身份取 Agent 自己的已认证凭据（`mvp/src/client-auth.ts:828-855`），不接受请求中自报的身份。
- 不做浏览器 CSRF 校验；其余校验与网页完全相同（AC-AP-69）。
- Agent 提交真钱类审批返回 NOT_AUTHORIZED（AC-AP-80）。
- 现有 `recruit.approve` 等仍返回 FORBIDDEN（`mvp/src/client-protocol.ts:754-761`）。
- 无效或不带凭据：按协议现有认证失败返回，不写审批审计。

### 2.3 状态机

来源状态到来源卡片状态的映射：

| 类型 | 待审批 | 已允许 | 已拒绝 | 已撤回 | 已过期 | 已失效 |
|---|---|---|---|---|---|---|
| 招聘 | `pending_approval` 且原因为 budget_approval_required / headcount_limit | `open` 及之后的状态，且有审批记录 | `rejected` | `cancelled` | — | — |
| 采购 | `pending` 且未到期 | `approved`、`consumed` | `rejected` | — | `expired`，或 `pending` 且提交时刻 ≥ `expires_at` | `revoked` |
| 采购异常 | `purchase_exceptions.status='pending'` | — | `rejected` | — | — | `superseded`（申请人重新提交合法金额） |
| 复核 | 案件 `pending` 且没有当前 hash 的结论 | 当前 hash 的结论为 pass | 当前 hash 的结论为 reject | 案件 `withdrawn` | — | 案件 `superseded`（内容 hash 变化） |
| 结项申请（后续） | 申请有效且未同意 | 已同意结项 | 不支持 | 不支持单独撤回 | 不过期 | 被新申请或交付变化作废 |

显示状态：待审批且当前审批人是代理 → 「已转交」（老板视角）或「待审批」（代理视角）；待审批且有退回原因 → 「已退回」。

动作转换：

| 动作 | 允许的身份 | 结果 |
|---|---|---|
| allow | 当前老板；当前代理 | 来源进入已允许；真钱类占用全局预算 |
| reject | 当前老板（含已转交未处理的卡） | 来源进入已拒绝；理由可选；采购无理由时写固定说明「老板未填写拒绝理由」（D-07） |
| always_allow | 当前老板；复核不支持 | 本卡允许 + 新建或替换规则；触发单不计入累计 |
| delegate_once | 当前老板 | 写本次转交登记 |
| delegate_permanent | 当前老板 | 写永久转交规则，本卡一并转交（QAP-16） |
| return_to_boss | 当前代理 | 卡片回到老板，标记已退回 |
| revoke rule | 当前老板、管理员 | 规则撤销；永久转交下的待审批卡回到老板并标注 |
| resume rule | 新老板 | 暂停的 always_allow 恢复，累计保留 |
| confirm-unit | 该记录所属项目的当前老板 | legacy 计入预算；不改变卡片审批结果 |

到期：以数据库提交时刻判断，`now >= expires_at` 即过期（QAP-18）。提交时发现已过期：在同一事务中把来源置为 expired，写 `system` 审计，然后返回 DEADLINE_PASSED。这与现有代码「写 expired 后抛错导致回滚」不同（`mvp/src/owner-control.ts:846-850`），只作用于新审批入口。

新事项产生时的自动判定（招聘进入 pending_approval、采购请求建立、复核案件建立时，在来源事务内执行）：
1. 真钱类且金额异常或缺币种 → 异常记录，退回当前老板，AMOUNT_INVALID。
2. 真钱类且存在未确认 legacy → 当前老板，LEGACY_UNCONFIRMED。
3. 有生效的 always_allow：
   - 真钱类：单笔或累计超规则上限 → 当前老板，标注超出自动允许上限；会使全局已用超过 10000 分 → 当前老板，TOTAL_BUDGET_EXCEEDED；
   - 否则自动允许，principal 为 `system/rule:<id>`，累计加上本笔。
4. 否则按 1.3 计算当前审批人（永久转交优先于老板）。

手动或代理批准真钱类时，若会使全局已用超过 10000 分，拒绝并返回 STATE_CONFLICT，提示「超总预算」，卡片保持待审批（B-03）。等于 10000 分可以。

legacy 卡：确认单位前只能由当前老板手动允许或拒绝，不能总是允许或转交（5.9 第 8 条）。确认前允许的，记录原值并置 `legacy_exec_hold=1`，不执行付款；确认后在执行前同一事务锁定并复查全局预算，超出则退回当前老板，原因 TOTAL_BUDGET_EXCEEDED，释放占用（B-08）。

### 2.4 检查顺序与错误码

按 B-04：

| 顺序 | 条件 | HTTP | 错误码 | 审批审计 |
|---|---|---|---|---|
| 1 | 未登录或会话无效 | 401 | UNAUTHENTICATED | 0 条 |
| 2 | CSRF 或 Origin 失败 | 403 | CSRF_REJECTED | 0 条，只记安全日志 |
| 3 | 账号停用 | 403 | MEMBER_DISABLED | 1 条 |
| 4 | 请求格式错误、幂等键格式错误、动作不支持 | 400 | INVALID_CONTRACT | 1 条 |
| 5 | 同键同内容 | 原状态码 | 回放原结果 | 0 条 |
| 5 | 同键不同内容 | 409 | IDEMPOTENCY_CONFLICT | 0 条 |
| 6 | 卡片不存在或对该用户不可见 | 404 | NOT_FOUND | 1 条 |
| 7 | 已是终态 | 409 | ALREADY_FINALIZED | 1 条 |
| 7 | 结项申请已作废（后续） | 409 | COMPLETION_SUPERSEDED | 1 条 |
| 8 | 未处理但已过期 | 409 | DEADLINE_PASSED | 1 条 |
| 9 | 仍待审批但当前审批人已更换 | 409 | STALE_LEASE | 1 条 |
| 10 | 无权操作 | 403 | NOT_AUTHORIZED | 1 条 |
| 11 | 自己批自己，或转交给申请人 | 403 | SELF_APPROVAL_DENIED | 1 条 |
| 12 | 依赖的规则已撤销 | 409 | RULE_REVOKED | 1 条 |
| 13 | 采购内容变化 | 409 | STATE_CONFLICT（binding_mismatch） | 1 条 |
| 14 | 复核 hash 不匹配 | 409 | STATE_CONFLICT | 1 条 |
| 15 | 其他业务限制：转交对象无效、legacy 卡不允许的操作、手动超总预算、上限非法、项目已归档 | 400/409 | INVALID_CONTRACT / STATE_CONFLICT；后续 PROJECT_ARCHIVED | 1 条 |

退回原因 TOTAL_BUDGET_EXCEEDED、LEGACY_UNCONFIRMED、AMOUNT_INVALID 只写入卡片和审计，不作为提交拒绝码。

### 2.5 幂等

- 作用域为 `(principal_kind, principal_id)`，同一用户的网页与客户端协议共用（B-01）。
- 内容哈希：对象键递归排序，去无意义空白，保留数组顺序；省略字段与显式 null 不合并。
- 幂等记录与业务写入、outbox 在同一事务提交。
- 失败不记录，可用同一键重试。

### 2.6 并发与串行

- 所有审批写操作先在 approvals.sqlite 写入意图（`BEGIN IMMEDIATE`），同一时刻最多一条未完成意图，因此**整个部署的审批写操作全局串行**（1.1.1）。这满足「同一作用域内串行」，也天然覆盖同一卡片、同一规则、同一用户幂等键和全局预算（B-03 的 SQLite 写锁要求）。
- 老板与代理同时提交：先取得写锁的一方生效，后一方重新读取状态后返回 ALREADY_FINALIZED；两次都写审计，一次成功、一次拒绝（QAP-32）。
- 提交时在事务内重新读取老板登记、代理登记和账号状态（AC-AP-49）。
- 规则命中与规则撤销并发：同一写锁串行，撤销提交后的新事项不再命中。
- 全局预算：在事务内汇总已用金额后判断，批准时写 `budget_counted_fen`。

### 2.7 事件

审计事件 `action` 取值：`approval.allowed`、`approval.auto_allowed`、`approval.rejected`、`approval.delegated_once`、`approval.delegated_permanent`、`approval.returned`、`approval.withdrawn`、`approval.expired`、`approval.invalidated`、`rule.created`、`rule.replaced`、`rule.revoked`、`rule.paused`、`rule.resumed`、`rule.hit`、`rule.limit_exceeded`、`legacy.confirmed`、`approval.denied`（被拒绝的操作）、`boss.transferred`（#29 写入）。

事件与来源状态在同一事务写入 outbox，转发后进入 `approval_audit`。

---

## 3. 前端页面和审批卡的组件划分

负责：Coddy。

| 组件 | 职责 | 相关 AC |
|---|---|---|
| `ApprovalsTab`（页签） | 在「实时白板」之后插入「待审批」，显示待审批数量；数量取自现有轮询周期内的 `/api/approvals/count` | AC-AP-01、06、61 |
| `ApprovalsPage` | 页面容器：范围切换、列表、规则区、历史区；处理 401/403 跳转和错误提示 | AC-AP-02、04 |
| `ScopeSwitch` | 「本项目 / 全部项目」切换，默认本项目 | AC-AP-02 |
| `ApprovalList` | 卡片列表；全部项目时按到期时间排序并标明所属项目 | AC-AP-02、62 |
| `ApprovalCard` | 卡片外壳：项目、类型、申请人、时间、状态、标签、退回原因；按类型选择摘要组件 | AC-AP-03 |
| `RecruitSummary` / `PurchaseSummary` / `ReviewSummary` | 各类型摘要；采购显示 CNY 金额；legacy 显示原值和「单位待确认」；异常显示「金额异常」 | AC-AP-03、51、68 |
| `CompletionSummary`（预留） | 结项申请摘要，按钮文字「同意结项」，无拒绝按钮；本期不启用 | 归档 PRD |
| `ApprovalActions` | 按服务端返回的 `allowedActions` 渲染按钮，前端不自行判断权限 | AC-AP-15、30、82 |
| `AlwaysAllowDialog` | 真钱类输入单笔和累计上限（元，最多两位小数），前端校验并转整数分 | AC-AP-20 |
| `DelegateDialog` | 选择转交对象，区分本次与永久 | AC-AP-25、29、31 |
| `RejectDialog` | 可选理由 | AC-AP-17、78 |
| `LegacyConfirmDialog` | 当前老板确认单位 | AC-AP-75 |
| `RuleList` / `RuleItem` | 规则列表、状态、撤销、恢复 | AC-AP-33～36、39 |
| `ApprovalHistory` | 已处理记录 | AC-AP-17 |
| `ApprovalErrorNotice` | 把错误码映射为中文提示，不显示内部码、路径或堆栈 | AC-AP-13、56 |
| `approvalsApi.ts` | 请求封装，生成并在重试时复用幂等键 | AC-AP-41 |

要求：
- 文案只做简体中文（QAP-24）；语言测试切换 `blackboard.locale`（`blackboard-web/src/i18n.tsx:8`）。
- 390px 宽度不出现横向滚动（AC-AP-84）。
- 页签改为六项后，`main.tsx` 中按索引判断的分支（`:891`、`:1032`、`:1093`、`:1125`、`:1207`）都要后移，建议改为具名页签常量，避免索引错位。
- 每次提交生成新的幂等键；网络失败重试时复用同一个键。

---

## 4. 依赖关系：#29 与审计 outbox

### 4.1 对 #29 的依赖

- AC-AP-38、AC-AP-39 依赖 #29 的老板转移。#29 目前只有 PRD 定稿，状态为 status/design，代码中没有老板转移实现。
- #40 需要「当前项目老板 = 已认证人类成员」这一登记。#29 交付前，#40 先建 `project_bosses` 表并提供只读接口；写入方式见 D-01。
- #29 实现老板转移时，调用 #40 提供的 `transferProjectBoss(project, newBoss, by)`，在同一事务内完成：更新登记、epoch+1、暂停 always_allow、写 outbox。
- 不依赖 #29 的部分可以先做：除 AC-AP-38、39 以外的全部 AC。

### 4.2 对审计 outbox 的依赖

- 审计 outbox 是 #40 内部组件，目前代码中没有审批审计 outbox；现有采购审计在事务之后单独写 board（`mvp/src/owner-control.ts:913-920`）。
- 归档功能的恢复、归档审计建议共用这套 outbox（PRD-archive 3.2）。
- outbox、转发器、对账和告警可以最先做，并用测试事件验证 AC-AP-63～65。

### 4.3 可以先做的部分

1. 部署级 approvals.sqlite、迁移与备份框架、老板登记表。
2. 审计 outbox、转发器、对账、告警。
3. principal 解析、幂等记录、统一检查顺序。
4. 招聘两类审批卡的读取与允许、拒绝。
5. 前端页签和列表骨架（可先对接只读接口）。

---

## 5. 工作包拆分

角色：Betty 负责服务端/核心，Coddy 负责前端，OB2、OB3、OB4 负责开发。所有测试只在 Linux 上执行，报告写明平台、Bun 和 SQLite 版本。

| 包 | 内容 | 对应 AC | 建议角色 | 依赖 |
|---|---|---|---|---|
| WP-01 存储与迁移 | approvals.sqlite、board v12、owner-control v1；意图日志与前滚恢复；备份、校验、失败恢复、回滚；迁移记录 | AC-AP-42、58、59、67 | Betty | 无 |
| WP-02 审计 outbox | 来源变化记录、outbox、转发器、退避、60 秒与 30 分钟告警、对账、审计导出 | AC-AP-44、57、63、64、65 | OB2 | WP-01 |
| WP-03 身份与老板登记 | principal 解析、老板登记读取、管理员只读判断、代理资格判断 | AC-AP-07～10、48、82 | OB3 | WP-01 |
| WP-04 审批核心 | 卡片计算、状态机、检查顺序、幂等、串行事务、错误码 | AC-AP-15、40、41、43、49、55、56、58、72、73 | Betty | WP-01、02、03 |
| WP-05 招聘适配 | 两类招聘卡、允许、拒绝、principal 列、`approved_by` 兼容、自动判定接入招聘流程 | AC-AP-11、16、17、24、45、47、66、77 | OB4 | WP-04 |
| WP-06 规则与转交 | 总是允许、本次转交、永久转交、规则列表、撤销、代理退回、代理失效 | AC-AP-18～23、25～31、33～37、52、54、76、80、81 | OB2 | WP-04、05 |
| WP-07 真钱采购 | 整数分与币种、全局预算、legacy 迁移与确认、异常金额、执行前复查 | AC-AP-12、13、20～23、51～53、67、68、74、75、79 | Betty | WP-04、06 |
| WP-08 复核 | 复核案件表、复核结论表、Reviewer 门合并读取、认可名单扩展 | AC-AP-14、32、50、78、81 | OB3 | WP-04、06 |
| WP-09 Agent 协议 | `approval.decide` | AC-AP-69、70、71 | OB4 | WP-04、06 |
| WP-10 网页接口 | 第 2.1 节接口、白名单、可见性过滤、数量接口 | AC-AP-02、04、05、07、08、09、61、62、83 | OB3 | WP-04 |
| WP-11 前端 | 第 3 节组件 | AC-AP-01～06、20、60、62、84 | Coddy | WP-10 的接口契约（可先用固定样例） |
| WP-12 老板转移衔接 | `transferProjectBoss`、暂停与恢复、原老板可见性 | AC-AP-38、39 | OB4 | WP-06；#29 |
| WP-13 测试钩子 | PRD 附录 A.2 第 1～41 项 | 全部 | 各包负责人随包交付，OB2 汇总 | 各包 |

顺序：
1. WP-01 → WP-02、WP-03 并行。
2. WP-04。
3. WP-05、WP-10 并行；WP-11 在接口契约确定后开始。
4. WP-06。
5. WP-07、WP-08、WP-09 并行。
6. WP-12 等 #29。

建议分批发布（沿用 PRD 8.2 的建议，版本号按 Anders 定的规则顺延）：
- 第一批：WP-01～05、WP-10、WP-11 的招聘部分。
- 第二批：WP-06、WP-09。
- 第三批：WP-07、WP-08。
- WP-12 随 #29 或之后发布。

每批都经 OR1 评审、OR2 测试，打 tag 后只发 UAT，由 Anders 验证。

AC-AP-46 是排期约束（#40 排在 #33 这一轮上 UAT 之后），不对应开发包，由 DM-1 在排期时核对。AC-AP-15（非当前审批人不能允许）由 WP-04 实现、WP-10 透出错误码。

---

## 6. 需要 TL0 拍板的问题

| 编号 | 问题 | 推荐 |
|---|---|---|
| D-01 | #29 交付前，项目老板登记如何初始化？组织创建者是宿主 Agent（如 `hw-host`），不能直接用 | 推荐：迁移时由操作者提供「项目 → 人类 member_id」映射文件，写入 `project_bosses`；没有映射的项目不开放审批写操作，只读显示「未登记老板」。不默认把某个 admin 当作老板 |
| D-02 | 跨库原子性怎么保证？ATTACH 在 WAL 主库下不保证崩溃时跨库原子 | 推荐：1.1.1 的意图日志 + 前滚恢复，每个库内部都是单库事务；开发须用 kill -9 在三个写入点分别中断并验证恢复结果。备选：全部改为回滚日志模式后用 ATTACH，不推荐 |
| D-03 | 复核卡的来源记录放在哪里？待复核交付物目前在 exec-host 的 JSON 队列文件中 | 推荐：board.sqlite 新增 `approval_review_cases`，exec-host 进入 REVIEW_PENDING 时写入；复核结论写入 `approval_review_decisions`，Reviewer 门合并读取 |
| D-04 | 部署级 approvals.sqlite 的位置 | 推荐：与 identity.sqlite 同目录，允许配置覆盖；路径写入迁移清单 |
| D-05 | 招聘、复核的退回显示原因是否新增原因码 | 推荐：新增仅用于显示的 `DELEGATE_RETURNED`、`DELEGATE_RULE_REVOKED`、`DELEGATE_INELIGIBLE`，不进入提交拒绝优先级链；如 PRDM-1 认为页面只需中文标注，可不新增码 |
| D-06 | 审计转发器运行在哪个进程 | 推荐：网页服务进程；exec-host 只写 outbox。避免多个转发器竞争，投递仍按 event_id 幂等 |
| D-07 | 采购拒绝未填理由时的固定说明文案（QAP-35 要求实现定义） | 推荐：「老板未填写拒绝理由」 |
| D-08 | 全局预算已用金额是否保存计数 | 推荐：不保存计数，事务内按 `budget_counted_fen` 汇总，避免计数与明细不一致 |
| D-09 | 新审批入口发现采购已过期时，是否提交 expired 状态 | 推荐：提交 expired 并写 system 审计，再返回 DEADLINE_PASSED；旧 CLI 入口行为不变（AC-AP-45） |
| D-10 | 过期采购的落库时机：列表读取时是否写库 | 推荐：读取时只按时间计算显示，不写库；写入只发生在提交或后台扫描时，保证只读接口不产生写入 |

---

## 附：本次只读操作说明

- 新建 detached worktree `/workspace/nb-design40`（728a030）。
- 读取 issue #40、#29 的评论，未评论。
- 只读查看了本机演练和测试数据目录中的 board.sqlite、identity.sqlite；SQLite 只读打开 WAL 库时可能生成 `-shm`/`-wal` 附属文件，没有修改数据。
- 在 `/workspace/nb-design40-probe/` 做了 ATTACH 事务在抛错时回滚的小实验，以及「事务内写 expired 后抛错」会回滚的小实验，只使用该目录下的临时库。

## 7. TL0 裁定（2027-01-02 19:35 北京时间）

D-01～D-10 全部按推荐执行，补充如下：
- D-01：UAT 环境的映射文件由 Mor 在部署时提供，hello-world-uat 映射到 Anders 的人类 member_id。生产环境的映射文件由 TL0 在上线时提供。映射文件在迁移前后都要备份。
- D-02：采用意图日志 + 前滚恢复。验收必须包括：在三个写入点分别用 kill -9 中断，每个点至少验证一次前滚结果正确、没有重复生效；由 OR2 在 Linux 上执行。
- D-05：先新增这 3 个仅用于显示的原因码；如果 PRDM-1 在 r7.2 里认为只需中文标注，以 PRD 为准。
- 另有三条新裁定（19:27），按 r7.2 写进实现：
  1. 采购记录带「模拟/真实」标记。这个标记由系统根据执行适配器推导，发起人不能填写或修改；无法判定的按真实采购处理。模拟采购照常进入待审批、走同样的规则，但不计入 100 元（10000 分）上限。`budget_counted_fen` 只汇总真实采购。
  2. 老板自己发起的申请不会被「总是允许」规则放行，一律返回 SELF_APPROVAL_DENIED，转交管理员或代理处理。
  3. 「本次转交」在代理处理之前，老板可以撤销。普通管理员被指定为代理后，可以在代理范围内审批。
- 发布：按三批发布，每批在 v1.1.x 上只加末位，只发 UAT，Anders 验证后再发生产。AC-AP-38、39 等 #29 完成后再做，不阻塞前两批。
- 设计以 PRD r7.2 为准：r7.2 定稿后，如果和本文档有冲突，由 TL0 修订本文档。

- **更正（19:45）**：统一编号后，本设计对 board.sqlite 的迁移使用 **v13**（#18 WP0 先用 v12）。本文中所有写成「board v12」的地方，一律按 v13 理解。依据：#40 评论 8305798617。

## 8. 对齐 PRD r7.2（TL0，2027-01-02 19:45 北京时间）
- 本设计的依据从 r7.1 升为 r7.2（sha256 79f2200f…de06b6）。r7.2 新增的规则，第 7 节已经全部覆盖。
- 新增的 AC 分到以下工作包：
  - AC-AP-85、86、87 → WP-07（模拟/真实标记由系统推导，无法推导的按真实计算）
  - AC-AP-88、89、90 → WP-06（老板自己发起的申请不会被「总是允许」放行；本次转交可以撤销；改派）
  - AC-AP-91 → WP-03（管理员只有在被指定为代理时才能审批）
