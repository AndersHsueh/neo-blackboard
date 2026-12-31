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

## 分层知识与离岗交接（#11，Schema v10）

白板显式迁移到 schema `v10` 后（`bun mvp/migrate.ts upgrade <dbPath>`；默认打开仍为 `v4` 且零写入），知识按三层隔离：

1. **个人记忆**：归属稳定员工 ID，存放在现有私有会话快照目录（`0700`）和 `checkpoints` 表，不经共享审核、不进入共享库、不写入交接清单。员工所有岗位被撤销后，`memory_seals` 自动封存其个人记忆（不删除快照文件，便于审计）；同一员工 ID 后续重新入职时默认不恢复旧快照，需宿主显式解封（记 `memory.unseal` 审计）。
2. **岗位知识**：归属岗位（`role`），随岗位流转。正文按版本不可变存放在 `.neo-projects/<id>/knowledge-scopes/role/<role>/<page>.<digest>.md`，**不放入项目 `wiki/`**。仅该岗位当前在岗且未暂停的任职者和宿主可读；一人多岗时按所有在岗未暂停岗位的并集读取。**注意：交互式 Neo 的 `project_knowledge` 工具只读项目 `wiki/`，读不到岗位知识。**
3. **项目制度**：归属项目，存放在项目 `wiki/`（并在 `knowledge-scopes/project/` 保存不可变版本快照），项目内在岗成员按授权读取。跨项目材料一律不参与召回；不做组织层。

### 写入审核、版本冲突与过期

- 写入继续走 `propose -> review -> approve/reject` 流程，由宿主在 `approve` 时确认或指定 `scope`（`role` 范围必须写明岗位）。
- 批准岗位知识时，宿主按提议中的 `session` 反查员工并校验其在该岗位持有有效且未暂停的任命；宿主自身提议不受此限。项目制度提议不受岗位任命限制。
- 权威索引保存在白板 v10 的 `knowledge_bindings` 表。同一主题的版本生效与否由 `supersedes` 链判定，不按批准时间；较旧的提议后批准时不能覆盖已批准的新版本，历史版本保留用于追溯决策依据。
- 批准时可指定 `expires_at`；到期后不再参与召回，但仍可通过 `traceKnowledge` 追溯。
- 离岗交接清单写入 `member_handovers`，岗位知识只记录版本号与提议 ID，不复制正文，也不含前任个人记忆。

### 召回预算上限

宿主按需召回受以下硬上限约束（定义在 `mvp/src/handover.ts`）：

- `RECALL_MAX_BYTES = 16384`（单次召回最多 16 KiB UTF-8 字节）
- `RECALL_MAX_ITEMS = 20`（单次召回最多 20 条）
- `RECALL_ITEM_MAX_BYTES = 4096`（单条最多 4 KiB，超出时截断并附 `page@vN` 与提议 ID 引用）

### 版本文件完整性与威胁模型

- 版本文件正文只包含提议时就确定的内容；版本号、supersedes、approved_at、approved_by、expires_at 只保存在 knowledge_bindings，追溯和召回都从数据库读取这些批准信息。
- `knowledge_bindings.file_sha256` 防范只能修改文件的人，以及数据库回退后残留在磁盘上的旧版本文件。批准时若目标版本文件已存在，只有它与本次应写入的内容逐字节一致才会复用；不一致则拒绝批准并记录审计 `knowledge.integrity_failed`，不覆盖也不删除现有文件。召回时只读取一次文件，用同一次读出的字节计算哈希并返回正文。
- 同时拥有数据库和文件写权限的人不在防护范围内。目录权限为 `0700`，信任边界是宿主账号。
- 最新版本的完整性校验失败时，这一页的召回结果为空，不会回退到旧版本，这是有意的设计。
