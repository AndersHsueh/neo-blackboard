# Project 注册、知识库与用量

启动时设置 `NEO_PROJECTS_FILE` 指向操作者维护的 JSON。使用配套的 Neo 源码，已启动的旧进程不会自动换项目。未设置该变量时保留原来的 CLI 和 Room 路径。设置后，未绑定目录、重复绑定、配置错误和跨项目恢复都会报错。

## 从两个工作目录启动

以下以仓库根目录为起点。示例路径、模型名和价格均为占位值，需替换为自己的配置。每个终端都需要导出相同的环境变量。

```bash
export NEO_SOURCE_DIR="$(cd ../neo && pwd -P)"
export NEO_PROJECTS_FILE="$HOME/.neo/projects.json"
```

```json
{
  "projects": [
    {
      "id": "pomodoro",
      "name": "番茄时钟",
      "directories": ["/work/timer", "/work/timer-trees"]
    },
    {
      "id": "xhs",
      "name": "小红书媒体分发",
      "directories": ["/work/xhs-sales", "/work/xhs-finance"],
      "knowledge": {
        "provider": "karpathy-wiki",
        "root": "/knowledge/xhs"
      },
      "pricingUSDPerMillion": [
        {"provider": "local", "model": "stub", "input": 2, "output": 5}
      ]
    }
  ]
}
```

```bash
# 两个独立终端分别启动
bun "$NEO_SOURCE_DIR/src/index.ts" -C /work/xhs-sales --name Desk1
bun "$NEO_SOURCE_DIR/src/index.ts" -C /work/xhs-finance --name Desk2

# 在白板仓库检查归属并启动房间
bun mvp/terminal.ts peers --project xhs
bun mvp/terminal.ts serve Desk1 Desk2 --project xhs
```

也可在已绑定目录中直接启动 Neo。工作目录必须为绝对路径，启动时按真实路径和最长祖先匹配，符号链接不会产生第二个归属。项目 ID 使用字母或数字开头，最多 64 位，可包含下划线和连字符。目录可以迁移，保持注册表所在目录和项目 ID 不变即可复用项目状态。移动已记录的会话工作目录会阻止恢复旧会话，需先检查原路径和项目归属。使用独立 Git worktree 时，把 worktree 的共同上级目录也绑定到同一项目。

项目状态位于注册表同级的 `.neo-projects/<id>/`。该目录保存原生信箱、会话、Team、用户记忆、日志、用量和房间状态。每个注册表目录只维护一份注册表，避免不同注册表复用同一 ID 对应的状态。CLI 会覆盖已设置的信箱、会话和用户记忆目录。通过 `/cd` 或 `/add-dir` 跨项目切换会被拒绝。项目内原有的 `.neo/wiki` 仍按工作目录管理。

启用注册表后，`-C` 使用目标目录的 settings.json，缺省时继续查安装目录和用户配置，跳过原启动工作目录的配置。显式环境变量仍按 Neo 的原有规则覆盖。交互 `/resume` 和启动 `--resume` 都会检查会话文件、原工作目录与额外目录归属。自动注入的 Git 祖先和嵌套指令文件受项目边界限制。自动记忆目录不得用符号链接重定向到其他位置，也不能直接指向共享知识库。

## 共享知识库

`knowledge` 可省略。配置时确保 `root` 下有同级的 `wiki/` 与 `raw/`。禁止配置相同或互相嵌套的跨项目知识库。资料不可用时查询会报错，白板仍可协作。

Agent 使用 `project_knowledge` 工具。以下每行是一组调用参数。

```jsonl
{"action":"search","query":"采购 成本"}
{"action":"read","page":"媒体采购","offset":0}
{"action":"source","source":"raw/采购规则.md#L12-L14"}
{"action":"propose","page":"媒体采购","text":"采购成本按合同税后金额统计。","source":"raw/采购规则.md#L12-L14"}
```

- 搜索按词 AND 匹配，留空列出最多 30 个主题页。读取仅支持 `wiki/` 顶层普通 Markdown 文件，每页最多 2 MiB，一次读取 12000 个 UTF-16 码元。小上下文模型可能被 Neo 自动裁剪工具清单，需确保可见工具包含该工具。
- 提议先写入 `proposals/<uuid>.json`，不会直接改变公共知识。来源需要 16 MiB 以内的 UTF-8 文本与行号，每次最多 50 行，示例中的行号包含首尾。二进制 Excel 和 Word 文件须先生成可核对的文本材料。精确财务计算仍须核对原始表格。
- 操作者查看原文和提议后，使用本次审阅的摘要值批准或拒绝。原件或提议发生变化时应重新审阅。

```bash
bun mvp/knowledge.ts xhs list
bun mvp/knowledge.ts xhs review "$ID"
bun mvp/knowledge.ts xhs approve "$ID" "$DIGEST"
# 也可改用 reject
```

## 用量与边界

```bash
bun mvp/terminal.ts usage --project xhs
bun mvp/terminal.ts usage "$SESSION" --project xhs
```

`usage.jsonl` 逐条记录 Neo Agent 用量回调，按项目和会话汇总。子代理记录归入启动它的会话。只覆盖有用量回报且经过该回调的请求，不保证覆盖探测、分类器和外部工具。没有用量回报的请求不能由此推算。多房间同一项目共用项目级累计值，重启不会重置。

`pricingUSDPerMillion` 可选，按供应商和模型精确匹配。每次请求按照当时配置保存估算，计算式为 `(prompt × input + completion × output) / 1000000`。不重复加 reasoning 和缓存计数，不区分缓存价格、折扣或阶梯定价。未配置价格的调用计入 `unpricedCalls`。没有记录或存在未定价记录时 `estimatedUSD` 为 null。实际账单 `costUSD` 始终未知。

这里采用单机可信环境。项目边界约束 Neo CLI 自动发现、信箱、会话和知识工具，普通文件编辑工具也会拦截对共享资料的直接写入。任意 shell、同用户进程和第三方工具仍拥有操作系统赋予的访问权限。请将注册表、状态及验收器放到受信任的位置，对不可信任务使用单独的系统用户或沙箱。

## 回归

`mvp/test-case/project` 包含目录归属、知识查询与提议、分会话费用和真实 Neo CLI 配合本地模型替身的测试。`mvp/test-case/knowledge` 检查审批与发布。两组均由 `mvp/test-case/full-test` 调用。
