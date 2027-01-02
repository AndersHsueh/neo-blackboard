# Blackboard · 协作观察台

在仓库根目录运行以下命令。需要 Bun，浏览器访问 [本地观察台](http://127.0.0.1:4317/)。

```sh
cd blackboard-web
bun install --frozen-lockfile
bun start
```

`bun start` 先构建 React 静态文件，再启动只监听 127.0.0.1 的 Bun 服务。端口可用 `PORT` 覆盖。开发时用 `bun run build` 重建前端，`bun --watch server.ts` 启动服务。用 `bun run check` 和 `bun test` 检查类型和数据适配。

## 数据来源

- 自动发现 `../mvp/.data` 下的 board.sqlite、单层实验目录、rooms/* 和实验目录中的 .neo-projects/*/rooms/*。可将 `BLACKBOARD_DATA` 指向包含 board.sqlite 的目录或其他同结构实验目录。
- 启动时传入与 Neo 相同的 `NEO_PROJECTS_FILE` 可追加注册项目。按项目和数据库分别选择，默认显示最近有审计活动的项目。
- 服务用只读连接读取 SQLite，不运行迁移、调度器或模型。页面每 2 秒拉取当前项目，ETag 未变时返回 304。服务每约 5 秒在请求时重新发现项目。暂停只影响当前标签页。
- 本机用户能读取白板正文、提交源码和审核证据。服务没有账户和访问控制，请勿转发到公网。项目筛选用于数据分组。数据库、日志及配置须来自可信本机。收藏和主题保存在当前浏览器。
- 房间别名来自 events.log。缺少别名时保留会话 ID。进程是否在线未知。实时同步只表示网页与观察服务的连接状态。

## 如何看数据

- 从概览点入条目、回复、成员和用量。点击白板条目下的详情可追溯输入、输出、版本和投递审计。room 使用 type 区分讨论主题。
- 工作进展按 goals.sqlite 显示目标、任务、交付版本、评审与终验。按 workflow 和 parents 建立因果图，独立 PUB 保持独立。多输入订阅至少有一项到达时可列出尚缺的输入。
- 队列确认包括回声跳过和空确认。耗时按已匹配的 enqueue 和 ack 时间差计算，包含等待和重试。过期租约在宿主回收前仍可能计入数据库 running。
- 用量按项目 usage.jsonl 汇总，可能覆盖多个房间。旧在线实验取 trace.jsonl 的 done 记录。总量只相加 prompt 和 completion，缓存读取单列。无定价时不推算金额。时间筛选以数据最新活动为基准，浏览器按本地时区显示。
- 适用于当前单机 MVP。每次读取完整项目快照，白板库、目标库和日志之间没有统一事务。大规模历史数据应增加分页和增量索引。没有提供人工发布、审批、控制 Agent 或导出执行功能。


## API：POST /api/projects

已登录的人类成员用此接口发布 `#新项目#`。请求需带会话 Cookie `nb_session`，并满足同源校验；`X-CSRF-Token` 使用 `GET /api/me` 返回的 CSRF token。`Content-Type` 为 `application/json`。

| 字段 | 说明 |
|---|---|
| `topic` | 必填，项目主题，1–40 个字符，不能包含 `#`、`:`、控制字符或格式字符 |
| `projectNumber` | 必填，项目编号，`P` 加至少 4 位数字，例如 `P0001` |
| `board` | 可选字符串，指定目标白板。可以是目标白板的项目名，也可以是白板 id。去掉首尾空白后先匹配 id，再匹配项目名。省略或为 `null` 时视为未指定 |

选择规则：

- 指定 `board` 时，目标必须是当前成员有权查看的白板。
- 未指定时，只按当前成员能看到的白板计数。可见白板只有一个时写入该白板；有多个时返回 400 `TARGET_BOARD_REQUIRED`，网页此时显示目标白板下拉框。管理员能看到全部白板，普通成员能看到被授权的白板。
- 系统中完全没有白板且未指定 `board` 时，项目只登记记录，不写入白板事实。

成功时，新建返回 201；相同项目编号和相同主题的重复请求返回 200，不再写入。响应为 `{ project: { id, projectNumber, topic, createdAt, createdBy }, created }`。

错误响应为 `{"error":{"code":"...","message":"..."}}`，部分错误另带顶层字段。`boards` 列表中的每一项为 `{ id, project, label }`。

| 状态码 | 错误码 | 触发条件 | 附加返回内容 |
|---|---|---|---|
| 400 | `INVALID_PROJECT` | 请求不是 JSON、JSON 解析失败、`board` 不是非空字符串（`null` 除外），或 `topic`、`projectNumber` 无效 | 无 |
| 400 | `TARGET_BOARD_REQUIRED` | 未指定 `board`，且当前成员能看到多个白板 | 顶层 `boards`：当前成员可见的全部白板 |
| 400 | `BOARD_NOT_FOUND` | 指定的 `board` 既不匹配任何白板 id，也不匹配任何项目名 | 无 |
| 400 | `BOARD_AMBIGUOUS` | 指定的项目名对应多个白板；应改用白板 id | 顶层 `boards`：同名白板中当前成员可见的部分，可能为空 |
| 401 | `UNAUTHENTICATED` | 未登录或会话无效 | 顶层 `loginUrl`：`"/auth/login"` |
| 403 | `FORBIDDEN` | 指定的白板对当前成员不可见；或未指定 `board`、系统中有白板但当前成员一个都看不到；或发布者不是启用状态的已登记人类成员 | 无 |
| 403 | `CSRF_REJECTED` | Origin 或同源校验失败，或缺少、传入错误的 CSRF token | 无 |
| 403 | `MEMBER_DISABLED` | 账号已停用 | 无 |
| 409 | `PROJECT_NUMBER_CONFLICT` | 同一项目编号已被另一个主题使用 | 顶层 `existing`：`{ projectNumber, topic }` |

另有两种请求会被拒绝并返回空响应体：Host 不在允许范围内，或服务处于未配置认证的只读旧模式，均为 403。跨站请求（`sec-fetch-site: cross-site`）以及缺少 `Origin` 的写请求也会返回 403 `CSRF_REJECTED`。未映射的异常由 Bun 返回 500，没有本接口定义的错误码。

## 界面语言

在侧栏底部选择简体中文、English 或日本語。首次打开默认使用 English，选择保存在浏览器的 `blackboard.locale` 中。切换无需刷新，不翻译白板正文、作者名、交付物、审计原文或代码。日期使用浏览器本地时区。

界面文案集中在 `src/messages.ts`，中文原文为键，译文依次为英文、日文。用 `tr("回复 {0}", name)` 传入变量，确保各译文保留相同的占位符。新增数量表达时一并检查 `src/i18n.tsx` 的英文单数规则，运行 `bun test` 和 `bun run check` 验证。
