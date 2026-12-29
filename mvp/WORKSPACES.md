# 宿主工作区与集成验收

软件项目可选启用独立 worktree。由宿主管理一个专用的本地集成分支，须已存在且没有终端检出它。集成期间禁止人工切换到该分支。使用支持 `git merge-tree --write-tree` 的 Git。以下示例假设在 mvp 下运行。宿主将策略保存在提交目录以外，仅允许可信人员修改。

```json
{
  "project": "timer",
  "repo": "/work/timer",
  "root": "/work/timer-operations",
  "branch": "integration",
  "suites": { "unit": ["/usr/local/bin/bun", "/trusted/check-timer.ts"] },
  "timeoutMs": 60000,
  "approvalMs": 3600000
}
```

验证器的当前目录是一次性检出的代码版本。命令及参数只取自策略，使用退出码判定结果。仅继承 PATH。宿主脚本应独立保存验收规则，避免直接信任提交者修改过的测试。验证目录不会自动安装依赖。

```sh
bun workspace.ts /trusted/policy.json create Desk1
# 在返回的 path 中工作并提交，使用 snapshot 输出的 sha
bun workspace.ts /trusted/policy.json snapshot Desk1
bun workspace.ts /trusted/policy.json verify unit "$sha"
bun workspace.ts /trusted/policy.json request delivery-1 Desk1 unit "$sha"
bun workspace.ts /trusted/policy.json list
# 核对 agent、sha、base、branch、suite、expires 后，由宿主批准或使用 reject
bun workspace.ts /trusted/policy.json approve delivery-1
bun workspace.ts /trusted/policy.json integrate delivery-1
```

多人并行时各用不同名称，工作区为 detached HEAD。快照以 Git 引用固定已提交的产物。Neo 启动前应将工作区绑定到对应 Project。审批以 root 下的 SQLite 记录为准，幂等键绑定策略、提交和操作者。分支前进时须以新键发起新审批。集成基于已审批的 base 和 sha 生成合并提交，在独立目录重新验证。通过后用 Git 引用事务同时比较并更新目标分支、写入回执。只有 `integrated` 记录的 result 可用作已集成版本。

若进程崩溃，可重跑相同 integrate 命令恢复已提交的回执。若状态仍为 running 且无回执，须人工核实旧进程与 Git 引用，再决定是否重新提请审批。运行记录不会自动重放不确定的动作。此机制仅覆盖本地 Git 集成。不会自动 push、发送消息或支付。宿主权限依赖可信本机用户，worktree 不提供操作系统隔离，验证不可信代码须另配沙箱。

## 集中查看待办

```bash
# 从 mvp 目录运行，使用同一份 NEO_PROJECTS_FILE
bun approvals.ts timer /trusted/policy.json
bun knowledge.ts timer review ID
```

汇总命令读取当前项目的知识提议，以及操作者在命令行明确列出的一个或多个工作区策略。省略策略时只查知识。knowledge 中 pending 等待审核，publishing 需要核对中断的发布。integration 只列当前策略下未到期且尚未决策的合并请求，按每份策略内的到期时间排序。历史、过期和已决策项请用各自的 list 查看。查看列表不会批准任何请求。知识提议需核对原件和 digest，合并需核对基线、提交、测试套件及目标分支。Neo 的工具授权提示仍留在原终端。

项目模式使用 `--workspace` 或汇总列表时，策略中的 project 必须与项目 ID 一致。未启用项目的旧房间继续使用无 project 的策略。每个项目独占一个 root，不要共用审批库。新增或修改 project 会改变策略摘要，旧授权不能沿用，需重新申请。
