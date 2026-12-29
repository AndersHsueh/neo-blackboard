# Project 共享知识审核

共享库由运维人员在 `NEO_PROJECTS_FILE` 指向的 JSON 中显式配置。库根下保留两个同级目录。用户将原始资料放入 `raw/`，主题页存放在 `wiki/`。未配置的项目继续使用白板。各项目使用各自的库、运行状态和信箱。

```json
{
  "projects": [{
    "id": "xhs",
    "directories": ["/work/xhs-sales", "/work/xhs-delivery"],
    "knowledge": { "provider": "karpathy-wiki", "root": "/knowledge/xhs" }
  }]
}
```

## 从原始资料到知识更新

1. 用户准备 `/knowledge/xhs/raw/需求.txt` 和 `/knowledge/xhs/wiki/`。原始资料不会被写回，也不会自动触发摄取。
2. 在绑定的目录中启动 Neo，使用 `project_knowledge` 的 `search` 或 `read` 查阅 Markdown。只加载任务需要的资料。若希望获知更新，通过 `send_message` 向当前项目的白板发送 `SUB knowledge.updated`。
3. Agent 使用 `propose` 提交正文及原始资料定位。下方示例假设第 2、3 行确实包含两条需求。提议按项目写到 `.neo-projects/xhs/proposals/`，对其他 Agent 的公共查询暂不可见。

```json
{
  "action": "propose",
  "page": "交付标准",
  "text": "交付内容包含投放计划及复盘报告。",
  "source": "raw/需求.txt#L2-L3"
}
```

4. 宿主从 mvp 目录运行以下命令。用 list 输出的 UUID 替换 ID，用 review 返回的 digest 替换 DIGEST。审核者应核对提议、来源原文、当前主题页及冲突。程序检查定位和摘要一致性，语义正确性由审核者判定。

```sh
export NEO_PROJECTS_FILE=/trusted/projects.json
bun knowledge.ts xhs list
bun knowledge.ts xhs review ID
bun knowledge.ts xhs approve ID DIGEST
# 拒绝时改用 bun knowledge.ts xhs reject ID DIGEST
```

5. 宿主批准时重新核对提议、库位置和整份原始资料。发生变化时需重新审核。通过后追加主题内容及逐行引文，更新 INDEX 和 log，最后保存决策与通知记录。运行中的终端白板轮询本项目变更，以提议 ID 去重发布 `knowledge.updated`。事件只携带页名和提议 ID。新加入的成员直接查询知识库。

## 范围与恢复

- 接受 UTF-8 普通文本原件，单份不超过 16 MiB。定位采用从 1 开始的行号，范围含首尾，最多 50 行、合计 12000 个 UTF-16 码元。Office 或 PDF 请先准备可溯源的文本副本。此入口不提供表格聚合或自动原件转码。
- 主题页使用单文件名，正文最多 12000 个 UTF-16 码元。单个 Markdown 文件不超过 2 MiB。更新采用追加方式，冲突修订与全库整理仍需按具体知识库的维护规则处理。此入口不维护 karpathy-wiki 独立插件的 manifest。
- SQLite 按项目串行处理写入。每个文件单独原子替换，多个 Markdown 文件和 SQLite 不在同一个原子事务内。中途故障可能使部分文件先可见。list 显示 publishing 时，排查路径、原件变更及权限，再以相同 ID 和 DIGEST 重跑 approve。页面标记防止重复追加。相同决策可以重放，不能变更已完成的审核结果。
- 仅适用于可信本机协作。宿主负责保护注册表、原件、运行状态和审批命令，避免其他进程同时直接编辑受管文件。路径校验和项目路由不替代操作系统访问控制。
