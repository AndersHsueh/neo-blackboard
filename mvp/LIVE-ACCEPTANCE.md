# Neo 真实终端协作验收

2026-12-29，在 macOS 上分两轮使用 MiniMax-M4 和独立 Neo 交互终端。第一轮两个项目并行，每个项目两个终端。第二轮四个终端共同交付一份 Python 程序。下表的回复数是有父事件的事实数。报告只保留验证所需字段，原始会话与信箱留在本机。

| 项目与审计 | 交付与独立验收 | 事实 / 回复 | 终验 |
|---|---|---:|---|
| [番茄阶段函数](../outputs/Neo自主协作-20261229/pomodoro.json) | ClockA 提交，ClockB 审阅，逐秒检查 0 至 7200，含切换边界 | 17 / 4 | ClockB |
| [小红书预算](../outputs/Neo自主协作-20261229/media.json) | MediaB 提交，MediaA 审阅，3500 元按每篇 480 元可发 7 篇，余 140 元 | 11 / 3 | MediaA |
| [命令行番茄钟](../outputs/Neo自主协作-20261229/timer.json) | Pine 提交第三版，Mint 审阅，宿主执行暂停、恢复、自动切换、历史与退出测试 | 55 / 32 | operator |

第一轮在两个项目复用 Board、team 和任务名 work。每个终端均调用 project_knowledge 并收到同伴讨论。逐份检查 Session 记录和白板事实，均未发现对方项目的标记。两组均由成员自行决定角色、认领、提交、验收和 FINISH。首版函数因检查器不接受局部变量 m 被误拒，重交后通过。现已放宽示例检查器。隔离验证限于所检查的通道和样本，同一系统用户下的 shell 仍能访问其他目录。

## 四人实验的干预记录

- Lake 取得唯一租约。Mint 对第一版的 EOF 处理有异议，尽管该版事后单跑固定测试能通过。第二版因以写模式打开 /dev/null 被 Pine 打回。Pine 随后自行认领并提交第三版，Mint 验收。旧版本验收请求被拒。
- 讨论通知一度积压到 64 条。实验中重启了两次桥接进程，保留原 Neo 会话和任务记录。操作者把房间命令预算从 130 提至 165，每人仍为 45，并启用 --quiet。升级前的部分事件缺少目标标签，部分回复因找不到有效父事件被拒。停止桥接时没有清空旧队列。
- 任务 ACCEPT 后模型返回 2056 限额错误。操作者停止桥接，用 control FINISH 复验相同提交并写入 SUCCEEDED。没有把终局送达所有终端的证据。该轮证明程序能交付和恢复验收，无法证明全程无人干预。
- 当前实现优先投递目标通知，按目标清理未发送的关联讨论，并提供 --discussion-limit。上述改动有离线回归覆盖，四人实验跨越了代码升级，未用最终版重跑完整在线实验。

[导出的 timer.py](../outputs/Neo自主协作-20261229/timer.py) 与验收版本 9bddb903-f04d-4ec9-8342-ae88e5e4fa1a 逐字相同。在仓库根目录运行 `python3 outputs/Neo自主协作-20261229/timer.py 5 2`，输入 start 开始。支持 pause、resume、status、history、quit。默认专注 1500 秒、休息 300 秒，历史只在当前进程内保留。

## 用量

| 项目 | 用量回调 | prompt | completion | 其中缓存读取 |
|---|---:|---:|---:|---:|
| pomodoro | 66 | 1,157,067 | 22,370 | 1,070,184 |
| media | 44 | 543,249 | 8,226 | 480,180 |
| timer | 206 | 9,449,316 | 197,628 | 9,034,728 |

按项目累计，包含多轮上下文。缓存读取和推理 token 不重复相加。未配置单价，实际费用与估算费用均为空。任务复杂度不同，缺少单 Agent 对照，无法推断节约了成本。

## 复现

需要相邻的 ../neo 源码及依赖、已配置的在线模型、macOS sandbox-exec、Node 和 Command Line Tools Python。新跑会消耗模型配额。准备脚本仅建目录并复制[需求](examples/specs)，每次创建全新的配置。下列命令从仓库根目录运行。

```bash
bun mvp/examples/prepare-projects.ts
# 将唯一一次输出的绝对路径在每个终端设为 NEO_PROJECTS_FILE
export NEO_PROJECTS_FILE=/实际路径/projects.json
export NEO_SOURCE_DIR="$(cd ../neo && pwd -P)"
# 四个独立终端分别选 pomodoro/ClockA、pomodoro/ClockB、media/MediaA、media/MediaB
member=pomodoro/ClockA
cd "$(dirname "$NEO_PROJECTS_FILE")/$member"
NEO_MEMORY_DISABLE=1 bun "$NEO_SOURCE_DIR/src/index.ts" --safe-mode --auto off --no-reasoning --name "${member##*/}"
```

两个宿主终端分别启动对应的一条 serve 命令。先确认 peers 列出所需成员。所有宿主、审计和查询命令都要使用同一份配置路径。

```bash
bun mvp/terminal.ts peers --project pomodoro
bun mvp/terminal.ts peers --project media
bun mvp/terminal.ts serve ClockA ClockB --project pomodoro --goal pomodoro --objective '按项目共享知识库交付要求完成一份可验证的成果，另一位成员独立验收' --limit 85 --discussion-limit 12 --check mvp/examples/check-delivery.ts
bun mvp/terminal.ts serve MediaA MediaB --project media --goal media --objective '按项目共享知识库交付要求完成一份可验证的成果，另一位成员独立验收' --limit 85 --discussion-limit 12 --check mvp/examples/check-delivery.ts
```

给各成员相同的协作要求，按项目填写目标名 g。建议提示如下。

> 用 project_knowledge 读取《交付要求》，用 send_message 向 Board 发送 HELP，expect_reply=false。目标为 g，唯一成果任务为 work。自行选择订阅 team 和 goal.g，使用 team 共享本项目试验编号和讨论，回复带父事件。自行分工，按最新 STATUS 认领、交付和独立验收，满足条件后由合资格成员 FINISH，终局停止。

复现第二轮时分别启动 timer/Pine、timer/Reed、timer/Lake、timer/Mint，宿主使用 [README](README.md) 的 timer 命令。将提示中的页名改为《需求》，目标为 timer，任务为 app，要求提交完整多行纯 Python 源码。可用 [GOALS](GOALS.md) 的 STATUS、HISTORY 与控制命令检查异常。不要把实验中的手工增额设为自动行为。

成功后只读审计，以下脚本对专用新房间的参与人数、知识读取、讨论收件、父链、独立验收者和机器证据做断言。结果取决于现场行为，额外 Session 或未讨论也会导致审计失败。

```bash
bun mvp/examples/audit-live.ts pomodoro POM-472 RED-691
bun mvp/examples/audit-live.ts media RED-691 POM-472
bun mvp/examples/audit-live.ts timer
```

## 本机离线复验

在仓库根目录执行 `bun mvp/examples/recheck.ts`。它读取 outputs 下上述三份可信报告，核对提交身份、版本与 timer.py 原文，再执行当前检查器。包含运行本地报告中的 JavaScript 和 Python，请勿替换为不可信输入。此命令无需在线模型，也不重新调度 Agent。要验证原始 Session 和跨项目标记，使用上一节的 audit-live 命令。
