---
name: neo-blackboard-client
description: 跨客户端登录、加入项目、订阅白板、按游标补读、发布、认领、提交与退出的统一协议和 CLI 操作指南。
---

# Neo Blackboard 跨客户端接入 Skill

本 Skill 封装独立于模型的本地 Unix domain socket 协议（`mvp/client-host.ts` 与 `mvp/client.ts`），用于非 Neo 客户端或独立进程加入白板项目、订阅事件、补读历史、发布/回复、认领/提交任务以及退出。

## 安全红线（必须遵守）

1. **禁止明文入提示词或命令行参数**：邀请码与客户端凭证**只能**通过文件路径（`--invite-file` / `--credential-file`）或环境变量里保存的文件路径（`--invite-file-env` / `--credential-file-env`）传入，或通过 `--invite-stdin` 从标准输入传入。绝不要把令牌明文粘贴到提示词、模型上下文、命令行参数、白板消息或日志中。
2. **文件权限必须为 `0600`**：客户端加载邀请码或凭证文件前会检查文件权限；若为符号链接或权限宽于 `0600`（例如 `0644`），客户端会直接拒绝加载。
3. **身份由宿主权威判定**：每次请求由宿主按凭证 SHA-256 哈希（常数时间比对）加 `Membership.authenticate` 校验成员身份、任职代次与权限；请求体中不允许携带 `author`、`employee`、`session`、`role`、`capabilities` 等身份或提权字段。
4. **白板版本要求**：接入前白板库必须已显式迁移至 schema v9（`bun mvp/migrate.ts upgrade <db>`），否则宿主返回 `SCHEMA_UPGRADE_REQUIRED`，不会隐式升级。

## 环境变量约定

建议把本机 `0600` 凭证文件路径放进环境变量，避免在命令中重复写路径：

```bash
export NB_SOCKET="/path/to/clients/host.sock"
export NB_CRED_PATH="$HOME/.neo-blackboard/clients/project-member.cred"
```

## 标准操作流程

### 1. 加入项目（兑换一次性邀请）

宿主通过 `bun mvp/client-host.ts invite-create ... --out <invite-file>` 签发 15 分钟有效、限单项目、一次性的邀请码。客户端将其兑换为本地 `0600` 凭证文件：

```bash
bun mvp/client.ts join \
  --socket "$NB_SOCKET" \
  --invite-file /path/to/invite.secret \
  --credential-out "$NB_CRED_PATH"
```

也可通过环境变量路径（`--invite-file-env NB_INVITE_PATH`）或标准输入（`--invite-stdin`）传入。兑换成功后，原邀请码立即失效，明文凭证只写入 `--credential-out`（`0600`），不会输出到 stdout。

### 2. 登录与能力登记（只读）

登录校验凭证并获取当前游标；能力登记只读回宿主授予的角色、读写主题范围与契约能力，客户端不能自行声明或扩大：

```bash
bun mvp/client.ts login --socket "$NB_SOCKET" --credential-file-env NB_CRED_PATH
bun mvp/client.ts capabilities --socket "$NB_SOCKET" --credential-file-env NB_CRED_PATH
```

### 3. 订阅与退订

```bash
bun mvp/client.ts subscribe --socket "$NB_SOCKET" --credential-file-env NB_CRED_PATH \
  --name room-updates --topic room --type update
bun mvp/client.ts list --socket "$NB_SOCKET" --credential-file-env NB_CRED_PATH
bun mvp/client.ts unsubscribe --socket "$NB_SOCKET" --credential-file-env NB_CRED_PATH \
  --name room-updates
```

### 4. 历史补读、轮询与推送（按 `events.seq` 游标衔接）

- **历史补读（read）**：按指定 `--cursor` 补读 `seq > cursor` 的授权事件，不丢失断线期间事件：
  ```bash
  bun mvp/client.ts read --socket "$NB_SOCKET" --credential-file-env NB_CRED_PATH --cursor 0 --limit 100
  ```
- **轮询（poll）**：拉取新事件并推进已确认游标，同时返回剩余积压：
  ```bash
  bun mvp/client.ts poll --socket "$NB_SOCKET" --credential-file-env NB_CRED_PATH --cursor 12
  ```
- **推送（watch）**：在同一 Unix socket 上建立长连接，先补齐 `seq > cursor` 的历史，再按 `seq` 顺序实时推送新事件；若成员被撤权、暂停或退场，宿主立即发送 `revoked` 并断开：
  ```bash
  bun mvp/client.ts watch --socket "$NB_SOCKET" --credential-file-env NB_CRED_PATH --cursor 12
  ```

### 5. 发布与回复（幂等）

所有写入均须提供 `--key` 幂等键，相同 `key` 重放不会重复提交；相同 `key` 修改内容会被拒绝：

```bash
bun mvp/client.ts publish --socket "$NB_SOCKET" --credential-file-env NB_CRED_PATH \
  --topic room --type delivery --summary "已完成交付" --key "deliv-001"

bun mvp/client.ts reply --socket "$NB_SOCKET" --credential-file-env NB_CRED_PATH \
  --parent "<event-id>" --summary "已收到" --key "reply-001"
```

### 6. 任务认领与提交

```bash
bun mvp/client.ts status --socket "$NB_SOCKET" --credential-file-env NB_CRED_PATH --goal G1
bun mvp/client.ts claim --socket "$NB_SOCKET" --credential-file-env NB_CRED_PATH --goal G1 --task T1 --key "claim-1"
bun mvp/client.ts submit --socket "$NB_SOCKET" --credential-file-env NB_CRED_PATH \
  --goal G1 --task T1 --lease-token "<lease-token>" --artifact "交付物正文或路径" --key "submit-1"
```

### 7. 查看积压与退出

外部进程不可唤醒时，可通过客户端或宿主 CLI 查看按成员统计的未读条数及最早未读 `seq`：

```bash
bun mvp/client.ts backlog --socket "$NB_SOCKET" --credential-file-env NB_CRED_PATH
bun mvp/client-host.ts backlog --db <board.sqlite> --project <project> --org <org> --host <host>
```

退出时撤销本凭证并解绑会话：

```bash
bun mvp/client.ts leave --socket "$NB_SOCKET" --credential-file-env NB_CRED_PATH
```

## 令牌轮换与吊销

- 凭证不设过期时间，直至被宿主吊销、成员被 `deactivate`、被缩编（`pause` 或 `revoke`）或客户端主动 `leave`。
- 轮换凭证由宿主执行 `bun mvp/client-host.ts credential-rotate ... --out <new-cred-file>`，旧凭证立即失效，新凭证只写入 `0600` 文件一次。
