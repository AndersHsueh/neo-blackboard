# #32 服务端联调说明（给 Coddy）

接口以 [/workspace/nb-web-post/design.md](/workspace/nb-web-post/design.md) §4 为准，补充说明见 [api-contract-32.md](/workspace/nb-web-post/api-contract-32.md)。

这是 Linux 本机的联调环境。Web 和 OIDC 测试替身都只监听 `127.0.0.1`。OIDC 替身使用 ES384，签名密钥每次启动时临时生成。不会连接真实 Logto。

## 启动

```bash
cd /workspace/nb-i32-server/blackboard-web
bun run build

cd /workspace/nb-i32-server
# 只在首次准备联调环境时生成。之后重启继续复用同一个密钥。
# 密钥文件放在仓库之外，权限为 600。
mkdir -p /tmp/nb32-integration
if [ ! -e /tmp/nb32-integration/web-post-hmac.key ]; then
  (umask 077 && openssl rand -hex 32 > /tmp/nb32-integration/web-post-hmac.key)
fi
export BLACKBOARD_WEB_POST_HMAC_KEY="$(cat /tmp/nb32-integration/web-post-hmac.key)"

BLACKBOARD_DATA=/tmp/nb32-integration/data \
BLACKBOARD_WEB_POSTS=on \
BLACKBOARD_WEB_POST_HMAC_KEY="${BLACKBOARD_WEB_POST_HMAC_KEY}" \
bun /workspace/nb-web-post/integration-32.ts
```

启动后终端会打印访问地址、各项目 id、数据库路径和各账号的 memberId。项目 id 由数据库绝对路径和项目名计算，数据目录不同，id 就不同。

- Web：`http://127.0.0.1:4332`
- 选择登录账号：`http://127.0.0.1:4333/`。点击账号会走完本地 OIDC 登录并跳回 Web。
- 换账号：先在 Web 退出登录，或清除 127.0.0.1 的 Cookie，再从 4333 选择另一个账号。
- 停止：在启动终端按 Ctrl+C。

前端在自己的 worktree 联调时，设置 `NB32_WORKTREE=/workspace/nb-i32-ui` 会让整个服务改用该 worktree；该 worktree 必须已合入服务端改动。也可以只把 `NB32_DIST_DIR` 指向自己构建好的前端目录。

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `BLACKBOARD_DATA` | `/tmp/nb32-integration/data` | 种子数据库目录。不存在时首次启动自动创建；再次启动保留已有数据 |
| `BLACKBOARD_IDENTITY_DB` | `$BLACKBOARD_DATA/identity.sqlite` | 身份库 |
| `NB32_PORT` | `4332` | Web 端口，固定绑定 127.0.0.1 |
| `NB32_OIDC_PORT` | `4333` | OIDC 测试替身端口，固定绑定 127.0.0.1 |
| `NB32_WORKTREE` | `/workspace/nb-i32-server` | 加载服务端代码的 worktree |
| `NB32_DIST_DIR` | `$NB32_WORKTREE/blackboard-web/dist` | 前端构建产物 |
| `NB32_OBSERVER` | 未设置 | 设为 `1` 时以 observer 只读模式启动，不打开身份库 |
| `BLACKBOARD_WEB_POST_HMAC_KEY` | 无；发帖必填 | HMAC-SHA256 fingerprint 的服务端密钥。格式为 64 位十六进制字符（32 字节），用 `openssl rand -hex 32` 生成一次，保存在仓库外权限为 600 的文件中，重启时复用。联调脚本不会自动生成或替代它。缺失或格式错误时，两个新发帖接口对已授权用户返回 503 `BOARD_UNAVAILABLE`，已有帖子仍可读 |
| `NB32_AGENT_TOKEN_FILE` | `$BLACKBOARD_DATA/../agent-token` | 辅助脚本保存测试 agent 令牌的文件，仅供本地联调 |
| `NB32_GATEWAY_PORT` | `4334` | 辅助脚本启动的 client gateway 端口，固定绑定 127.0.0.1 |
| `BLACKBOARD_WEB_POSTS` | 未设置，等同 `on` | 未设置等同 on；设置了且不是精确的 on，一律关闭。关闭时已有帖子仍可读 |

OIDC 测试替身的 issuer 是 `http://127.0.0.1:<NB32_OIDC_PORT>/oidc`，client id 是 `nb-web-client`，回调地址是 `http://127.0.0.1:<NB32_PORT>/auth/callback`。OIDC 配置由启动脚本直接注入，不读取真实的 `LOGTO_*` 配置。

现有会话和 CSRF 令牌是每个会话单独生成的随机值，没有可复用的全局会话密钥，因此新增了这个环境变量。更换密钥后，旧的幂等键重放会返回 409 `IDEMPOTENCY_CONFLICT`，更换前保存的帖子也不再参与 60 秒重复检测。此前版本使用普通 SHA-256 保存的帖子同样如此；这些帖子仍可读取。若之前的联调数据需要继续测试幂等，建议使用新的数据目录。

需要删除上面的本地密钥文件时，停止服务后把它移到回收站。

上面的 `${BLACKBOARD_WEB_POST_HMAC_KEY}` 表示从本地密钥文件读取的环境变量，不要把实际值写进文档。服务端要求该值为 64 位十六进制字符；生成命令是 `openssl rand -hex 32`。未设置、为空或格式错误时，已授权用户访问 `GET /api/posts/context` 和 `POST /api/posts` 都会得到 503 `BOARD_UNAVAILABLE`。

## 种子项目

| 项目 | 数据库 | 权限和内容 |
|---|---|---|
| `alpha` | `$BLACKBOARD_DATA/board.sqlite` | v11。agent：`worker-1`、`worker-2`、`paused-1`（paused，可 @）、`stopped-1`（stopped，不可 @）、`blind-1`（不能读 room，不可 @）；外部 agent：`steve`（可 @）、`restricted-ext`（不可 @）；另有一个系统成员 |
| `beta` | `$BLACKBOARD_DATA/board.sqlite` | v11，与 alpha 同一个库。agent：`worker-beta` |
| `gamma` | `$BLACKBOARD_DATA/other/board.sqlite` | v11，独立数据库。只有管理员可访问。agent：`worker-gamma` |
| `legacy` | `$BLACKBOARD_DATA/old/board.sqlite` | v4，只读。用于检查 `SCHEMA_UPGRADE_REQUIRED` |

## 样例账号

不需要密码。邮箱都是虚构的 `<账号>@example.com`。

| OIDC sub | 显示名 | 权限 |
|---|---|---|
| `sub-admin` | Admin | 管理员，所有项目 |
| `sub-admin2` | SecondAdmin | 管理员，所有项目。用于显示无 @ 审批的默认接收者 |
| `sub-alice` | Alice | alpha、beta、legacy |
| `sub-bob` | Bob | alpha，按项目 id 授权 |
| `sub-carol` | Carol | alpha，按项目名授权 |
| `sub-outsider` | Outsider | 已登录，无项目授权 |
| `sub-disabled` | Disabled | 已停用，登录会被拒绝 |

### 获取本地测试账号

1. 按上面的命令启动联调服务。首次启动时，脚本自动调用 `blackboard-web/posts-fixture.ts` 的 `seedBoards` 和 `seedIdentity`，创建上表中的账号及项目授权。不需要另外注册，这些账号没有密码。
2. 在另一个终端列出账号，只读取账号和权限字段：

```bash
cd /workspace/nb-i32-server
bun -e 'const {Database}=require("bun:sqlite"); const dir=process.env.BLACKBOARD_DATA||"/tmp/nb32-integration/data"; const db=new Database(process.env.BLACKBOARD_IDENTITY_DB||dir+"/identity.sqlite",{readonly:true}); console.table(db.query("select logto_sub,display_name,role,status,member_id from human_members order by logto_sub").all()); db.close();'
```

3. 浏览器打开 `http://127.0.0.1:4333/`，点击要使用的账号。也可以直接打开 `http://127.0.0.1:4333/choose?user=sub-alice`，把 `sub-alice` 换成其他 `logto_sub`。本地 OIDC 替身完成登录后会跳回 Web。
4. 登录后在 Web 页面执行 `await (await fetch("/api/me")).json()`，确认当前账号。发帖时从同一个响应取 `csrfToken`。不要把 Cookie、会话或 CSRF 值写进文档或日志。
5. 如需一套全新的账号和数据，停止自己的服务，将 `BLACKBOARD_DATA` 设为一个新的空目录再启动。

自动化测试通过 `blackboard-web/posts-fixture.ts` 的 `postFixture()` 创建同样的账号，运行 `cd /workspace/nb-i32-server/blackboard-web && bun test ./posts.test.ts` 即可。

### 生成测试用 agent 令牌

种子数据中的 `steve` 和 `restricted-ext` 只有成员记录，没有预置令牌。联调服务启动后，在另一个终端执行下面的命令，在独立项目 `gamma` 中初始化测试组织并签发本地测试令牌。令牌只保存到仓库外权限为 600 的文件，不打印到终端。

```bash
cd /workspace/nb-i32-server
export BLACKBOARD_DATA=/tmp/nb32-integration/data
export NB32_AGENT_TOKEN_FILE=/tmp/nb32-integration/agent-token
bun /workspace/nb-i32-server/blackboard-web/integration-32-agent.ts issue
```

脚本会创建 `integration-agent` 外部成员、生成一次性邀请并兑换为 agent 令牌。令牌有有效期；过期后把旧文件移到回收站，再执行同一条命令即可重新签发。

用这个令牌验证两个网页发帖接口都返回 403：

```bash
export NB32_AGENT_TOKEN="$(cat "$NB32_AGENT_TOKEN_FILE")"
curl -s -o /dev/null -w '%{http_code}\n' \
  -H "Authorization: Bearer ${NB32_AGENT_TOKEN}" \
  'http://127.0.0.1:4332/api/posts/context?id=0000000000000000'
curl -s -o /dev/null -w '%{http_code}\n' \
  -X POST -H "Authorization: Bearer ${NB32_AGENT_TOKEN}" \
  -H 'Content-Type: application/json' \
  --data '{}' http://127.0.0.1:4332/api/posts
```

验证原有的外部 Agent 接口仍然可用：另开终端，设置相同的 `BLACKBOARD_DATA`，运行 `cd /workspace/nb-i32-server && bun /workspace/nb-i32-server/blackboard-web/integration-32-agent.ts gateway`。该网关只监听 `127.0.0.1:4334`，可用 `NB32_GATEWAY_PORT` 改端口。然后发送：

```bash
curl -s -o /dev/null -w '%{http_code}\n' \
  -X POST -H "Authorization: Bearer ${NB32_AGENT_TOKEN}" \
  -H 'Content-Type: application/json' \
  --data '{"v":1,"id":"1","op":"login"}' \
  http://127.0.0.1:4334/v1/client
unset NB32_AGENT_TOKEN
```

预期网关返回 200。使用其他 worktree 或数据目录时，启动服务、签发令牌和启动网关要设置相同的 `NB32_WORKTREE` 和 `BLACKBOARD_DATA`。

## 调用示例

在浏览器控制台中，先登录 Alice：

```js
const me = await (await fetch("/api/me")).json();
const board = await (await fetch("/api/board")).json();
const projectId = board.sources.find(s => s.project === "alpha").id;
const context = await (await fetch("/api/posts/context?id=" + projectId)).json();

await fetch("/api/posts", {
  method: "POST",
  credentials: "same-origin",
  headers: {
    "Content-Type": "application/json",
    "X-CSRF-Token": me.csrfToken,
    "Idempotency-Key": crypto.randomUUID(),
  },
  body: JSON.stringify({
    projectId,
    kind: "task",
    content: "@worker-1 请检查测试结果",
    mentions: ["worker-1"],
  }),
}).then(r => r.json());
```

审批请求还要带 `confirmation: { confirmed: true, recipients: [...] }`。

启动脚本每 3 秒模拟 host 派发一次，只生成 jobs，不运行 agent 或模型。可查看：

```bash
bun -e 'const {Database}=require("bun:sqlite"); const db=new Database("/tmp/nb32-integration/data/board.sqlite",{readonly:true}); console.table(db.query("select agent,dedup,inputs,state from jobs").all()); db.close();'
```

需要重置时，停止服务，然后换一个新的 `BLACKBOARD_DATA` 目录启动，或先把旧目录移到回收站。
