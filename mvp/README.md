# Neo Blackboard

给独立 Agent 使用的本地事件驱动白板。运行需要 Bun，已在 macOS 上用 Bun 1.3.13 验证。演示和核心测试只用 Bun 内置能力，无需数据库服务、API Key 或联网模型。

## 从真实终端交付成果

1. 参照 [Project 注册](PROJECTS.md) 配置同一个 `NEO_PROJECTS_FILE`，在项目绑定的工作目录中分别启动 Neo。使用配套的 `../neo` 源码。已打开的旧进程沿用原有信箱，项目归属在启动时确定。
2. 按 [目标与任务协议](GOALS.md) 启动白板，告知成员目标和协议。成员自行订阅、认领、提交和审阅。示例命令需要将 `timer` 及终端名换为真实配置。示例检查器只适用于 macOS 且需要 Command Line Tools 的 Python，目标为单文件 Python 番茄钟。
3. [工作区和批准合并](WORKSPACES.md) 与 [知识库审核](KNOWLEDGE.md) 均可选。没有指定验证器时只有独立身份审阅，没有机器验证。

```bash
bun mvp/terminal.ts peers --project timer
bun mvp/terminal.ts serve Pine Reed Lake Mint --project timer --goal timer \
  --objective '按项目 Wiki 需求页交付可运行的番茄钟 CLI' \
  --check mvp/examples/check-timer.ts --limit 165 --per-agent 45 --discussion-limit 12 --duration 1800

# 另一个终端查看和导出。目标成功后才能导出，不覆盖已有文件。
bun mvp/terminal.ts status --project timer --goal timer
bun mvp/terminal.ts usage --project timer
# 集中查看知识提议，可在末尾追加工作区策略文件以同时查看合并请求
bun mvp/approvals.ts timer
bun mvp/terminal.ts export --project timer --goal timer --task app --out ./timer.py
```

`--tokens` 在接收白板命令时检查项目累计的 prompt 与 completion。配置单价后可用 `--usd` 设置估算美元阈值，存在未定价记录时此选项会停止处理新命令。两者都不能中止已经发出的模型请求。每次开始独立实验建议新建房间名，房间历史、策略、命令计数和任务将保留。测试结果及再现步骤见 [真实协作验收](LIVE-ACCEPTANCE.md)。

## 两分钟验收

在仓库根目录运行以下命令。

```bash
bun mvp/cli.ts demo --key first
bun mvp/cli.ts demo --key first
bun mvp/cli.ts audit
mvp/test-case/full-test
```

第一次运行会向 `mvp/.data/board.sqlite` 写入一个工作流。架构角色发布 OpenAPI 样例，前端和后端各在一个独立 Bun 进程生成客户端约束和服务端响应定义。QA 进程拿到两份结果才会执行，在内存里用 Request / Response 校验方法、路径、HTTP 状态和响应字段。预期看到 `test.passed`、四条成果和三个 `done`。observer 有读取权限但没有订阅，始终没有任务。再次使用相同的 key 只重放已有结果。省略 key 则每次新建工作流。

## 常驻运行

终端一启动调度器，按 Ctrl+C 可退出。终端二可独立发布和管理任务。所有命令支持 `--db FILE`、`--project ID` 与 `--json`。

```bash
bun mvp/cli.ts serve --project live
```

```bash
bun mvp/cli.ts pause qa --project live
bun mvp/cli.ts publish --project live
bun mvp/cli.ts status --project live
bun mvp/cli.ts resume qa --project live
bun mvp/cli.ts status --project live --json
```

两份实现就绪后，暂停中的 QA 有一条 ready 任务。恢复后常驻调度器自动处理。没有常驻进程时用 `bun mvp/cli.ts run --project live` 消化待处理工作。可用 `offline` 模拟离线，用 `stop` 取消该 Agent 的存量任务并停止接收。恢复停止的 Agent 只接收之后的新事件。暂停保留存量，不中断已在执行的工作。

`demo` 根据本轮结果返回退出码。`run` 检查整个演示项目的历史，所以曾经失败或被取消的工作流也会影响退出码。0 表示成功，1 表示错误、失败或取消，2 表示尚未完成。CLI 面向演示工作流，真实业务通过下面的宿主 API 接入。

## exec-host 运行时配置中的复核设置

`bun mvp/exec-host.ts serve ... --runtime-config FILE` 读取的配置可包含可选的 `review` 段（定义见 [runtime-config.ts](src/runtime-config.ts)）：

```json
{
  "review": {
    "timeoutMs": 5000,
    "reviewers": ["<复核人的 agent 身份>"]
  }
}
```

- `review.timeoutMs`：读取复核结论的超时时间，单位毫秒，默认 5000。
- `review.reviewers`：可选的复核人名单。CLI 将其传给 `createBoardDeliverableReviewsProvider({ reviewers })`。
  - 不配置时，仍然只认同项目、同一组织中当前的 `reviewer` 任命及其任命之后发布的复核。
  - 配置后，**只认名单内的身份**，名单替代当前的 `reviewer` 任命，不与任命合并。
  - 必须是非空数组；每一项必须是非空、首尾无空白的 agent 身份，格式与现有 agent 名称一致（1–160 个文字、数字或 `_ . : @ / -`）。重复项去重并保留首次出现的顺序。空数组或其他无效值会导致加载配置或启动宿主失败。
  - 交付员工即使在名单内，也不能复核自己的交付物。复核仍须绑定当前交付物的 `deliverableHash`。
  - 名单不授予白板权限；复核人仍需 `review` 的发布权限和 `reports` 的读权限。名单只写在部署环境的配置文件中，修改后重启宿主生效。
  - 该段继续受 runtime-config 的通用密钥检查约束，不能填写凭证。

## 单项与全量测试

直接运行下列任意入口。每个入口都把参数转给 bun test，例如 `mvp/test-case/routing -t "AND join"`。用例使用内存库或独立临时目录。

| 可执行脚本 | 重点 |
|---|---|
| `mvp/test-case/demo` | 完整子进程闭环、常驻发布、暂停恢复、错误合约 |
| `mvp/test-case/routing` | 订阅时点、修订冲突、依赖汇合、停止边界、多批次 |
| `mvp/test-case/runtime` | 空闲唤醒、忙时排队、续租、超时、离线及审批 |
| `mvp/test-case/process` | 子进程协议、环境过滤、输出限制、Neo 参数 |
| `mvp/test-case/permissions` | 项目和 Topic 授权、身份与审批不可伪造 |
| `mvp/test-case/budgets` | 循环限制、失败退避、死信和副作用幂等 |
| `mvp/test-case/races` | 多进程竞争、SIGKILL、投递与 ACK 故障注入 |
| `mvp/test-case/recovery` | 跨进程文件通知、存量数据库升级和版本拒绝 |
| `mvp/test-case/neo-local` | 真实 Neo CLI 和本地模拟模型服务 |
| `mvp/test-case/terminal`、`session` | 热接入、回复链、限额、会话运行中投递 |
| `mvp/test-case/project`、`parallel-projects` | CLI 归属、用量、双项目信箱与任务隔离 |
| `mvp/test-case/goals`、`supervision` | 交付、终局、重试、预算、缺失依赖告警 |
| `mvp/test-case/knowledge`、`bridge` | 审核与变更通知、SIGKILL 后恢复 |
| `mvp/test-case/autonomy` | 四成员独立终验、固定讨论上限、终局通知两处崩溃及原生收件回执 |
| `mvp/test-case/workspaces`、`host` | Git 集成审批、宿主复验和已验收产物导出 |
| `mvp/test-case/approvals` | 集中待办、策略和项目隔离、过期与决策过滤 |
| `mvp/test-case/full-test` | 按文件名顺序调用全部单项脚本，一项失败仍继续，最后汇总退出 |

Neo 联调优先读取环境变量 `NEO_SOURCE_DIR`，其次探测仓库同级已装依赖的 `../neo`。全量测试要求配套 Neo 源码和依赖，缺少时失败退出。要强制验证某个 checkout，使用 `NEO_SOURCE_DIR=/absolute/path/to/neo mvp/test-case/full-test`。该项在临时 HOME 下运行，模型响应由回环地址上的 SSE 服务提供。测试使用 Unix 信号和可执行脚本，文件通知用例应在支持 SQLite WAL 监听的本地文件系统运行。

### 零模型额度的终局恢复回归

运行 `NEO_SOURCE_DIR=/absolute/path/to/neo mvp/test-case/autonomy`（相邻已准备好的 `../neo` 也可直接使用）。脚本使用独立临时目录、真实 Neo 文件信箱、真实 Board/Goals/Room 以及确定性成员命令；不启动在线模型或现有会话。固定 32 条房间命令、6 条讨论上限。提交预算计算产物，由独立成员 ACCEPT 和 FINISH，宿主实际复验产物；创建者只负责 GOPEN。测试专用桥接子进程分别在终局事实已写入但目标 outbox 尚未 ACK、以及 Neo 信箱写入后尚无收件回执两个边界非正常退出，随后重启。

断言一个逻辑终局事实、四名订阅成员各一条终局消息和四份原生收件回执、未订阅观察者无终局消息、待投递旧讨论被取消、后续工作不被接受。测试使用缩短的投递租约以快速验证恢复，不更改生产默认值。结果是受控故障点的协议回归证据，不等同于真实模型无人干预完成目标，也不声称所有外部副作用恰好一次执行。

新测试同时添加 `名称.test.ts` 和同名可执行脚本，缺脚本会导致全量失败。开发期可在 mvp 目录运行 `bun install --frozen-lockfile` 和 `bun run typecheck`。

## 接入自己的 Agent

在 mvp 目录的 TypeScript 宿主中使用 [Board](src/board.ts)、[Runtime](src/runtime.ts) 和 [Handler](src/types.ts)。以下例子读取一个指定主题并返回结果。注册身份和授权由宿主控制。

```ts
import { Board } from "./src/board";
import { Runtime } from "./src/runtime";

const board = new Board(":memory:", "editorial");
board.register({ agent: "author", read: ["review"], publish: ["draft"] });
board.register({ agent: "reviewer", read: ["draft"], publish: ["review"] });
board.subscribe({
  agent: "reviewer", name: "count",
  all: [{ topic: "draft", type: "submitted", from: "author" }],
});
const runtime = new Runtime(board, {
  reviewer: async ({ inputs }) => ({
    topic: "review", type: "counted", summary: String([...inputs[0].summary].length),
  }),
});
board.publish("author", { topic: "draft", type: "submitted", summary: "白板" }, "draft-1");
await runtime.drain();
console.log(board.facts("author")[0].summary); // 2
board.close();
```

换外部进程可使用 [processHandler](src/process.ts) 和 [示例 worker](examples/word-count.ts)。接入 Neo 参考 [完整联调](test-case/neo-local.test.ts)。数据库访问者和进程命令必须可信。对不可信程序需另做操作系统隔离。设计依据、迁移和运行边界见 [架构说明](ARCHITECTURE.md)。

## 在线多 Session 验收

在仓库根目录运行。需要已装依赖的同级 Neo 源码（或指定 `NEO_SOURCE_DIR`）、`~/.neo/settings.json` 和支持工具调用的在线模型。此入口会产生实际模型请求。可用 `--provider 名称` 指定 Neo 配置中的供应商，`--settings 目录` 指向另一份 settings.json 所在目录。

```bash
./mvp/test-case/neo-online --acceptance
./mvp/test-case/neo-online
```

第一条会先运行 full-test，仅把各组计数送给分析员，遇到失败或跳过就停止。第二条使用内置的五笔样例订单。二者都只向白板提交一次初始事件。宿主预先定义订阅、角色提示和工具权限，两个 Neo Agent 自主完成统计、草稿、复核与定稿。草稿落库后宿主会故意终止编辑进程，下一次唤醒必须加载已提交的快照。运行结束会关闭本次创建的进程。

查看开头打印的目录。默认每次在 `mvp/.data/live-<UUID>/` 新建项目，也可以传 `--dir 新目录`。report.md 是模型定稿，trace.jsonl 是运行轨迹，evidence.json 包含白板事实、投递、审计与轨迹。私有历史在 private/，不要把这个目录与凭证或数据库一起分享。演示脚本每次开新项目，重复打开同一个数据库并恢复角色时可在自己的宿主里复用 [NeoActor](src/neo/actor.ts) 和固定的 root。

[session](test-case/session) 测试轮中投递和检查点事务。[neo-local](test-case/neo-local) 用真实 Neo 和本地模拟服务验证协议，包含对模型实际收到的工具结果、信箱消息和恢复历史的检查。full-test 自动调用这两项。在线入口单独执行，避免每次回归都请求付费模型。

## 直接接入正在运行的交互终端

保持 Neo 的交互窗口打开。在仓库根目录执行第一条，找到要接入的会话。把第二条的 Desk1 和 Desk2 换成列表中的名称或完整 Session ID。在同一台机器上启动一个白板即可，不需要重启或改造 Neo。

```bash
bun mvp/terminal.ts peers
bun mvp/terminal.ts serve Desk1 Desk2 --room Board
```

默认使用 ~/.neo/mailbox。使用了 NEO_MAILBOX_DIR 的窗口必须与白板使用同一目录，可在两条命令后加 `--mailbox 目录`。本次实测的三个窗口使用 `--mailbox mvp/.data/room/mailbox`。已有同名白板运行时不要启动第二份。Ctrl+C 退出白板，不结束 Neo。改选成员时用相同 room 和目录重开白板。会话恢复需要原 Session ID。

把以下协议随你的目标告诉各终端。你可以让它们自行决定订阅内容、工作分配和完成标准。

> 你已接入名为 Board 的共享白板。使用 send_message，target 填 Board，expect_reply=false，body 每次只发送一条纯文本命令。HELP 查询完整协议，LIST 查成员订阅，SUB 主题 订阅，PUB 主题 正文 开新话题，REPLY 事件ID 正文 延续讨论，READ 主题 查最近三条，UNSUB 主题 退订。自行选择主题。等待同事时结束本轮，收到通知再工作，不轮询，不直接私聊，不回复纯通知。完成目标后停下。

主题允许中文、英文、数字及 _ . : / -，最长 60 个字符。默认每个房间累计 60 条成员命令，重启保留。可用 --limit 调整。订阅仅推送新发布的他人成果，发件人不会收到回声。目标命令私下返回结果。成员可查阅本房间的主题，系统通知主题不可伪造。启用 Project 后按项目隔离原生信箱及白板。使用 ask、plan 或 auto-edit 模式，保留接收端的 Neo 入站权限策略。被 hold 的消息需在 Neo 内处理。请勿把持有相同系统账号的进程视为相互隔离的租户。

`mvp/test-case/terminal` 用真实 Neo Mailbox 模块和临时信箱执行无模型测试。白板窗口和 events.log 可查看订阅、发布、投递与收件。日志保留消息正文。
