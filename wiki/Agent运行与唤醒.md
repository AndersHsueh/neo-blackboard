# Agent运行与唤醒

> 最后更新:2026-12-29

## 摘要

Runtime 负责启动或恢复 Agent。不同状态决定立即运行、排队或等待恢复。独立会话和权限是设计边界。

## 内容

idle 时领取事件并运行；running 时在安全边界处理排队事件；offline 时保存待重放事件。暂停或等待批准时不得绕过限制；失败受重试上限约束。已接入本地 Neo Agent 的 pollInbox 切点和原生会话恢复。机制见 [[白板架构与运行机制]]，在线运行记录见 [[MVP实施与验收]]。

## 关联主题

[[事件驱动白板]]、[[事件路由与投递]]、[[协作流程与数据契约]]、[[可靠性与权限]]、[[MVP实施与验收]]、[[业界协作机制]]

## 来源

- raw/OPC-Event-Driven-Blackboard.md#L154 | quote: Runtime 负责实际启动模型运行，而非仅在 UI 内显示通知。
- raw/OPC-Event-Driven-Blackboard.md#L158 | quote: | idle | 领取 Inbox 中的可处理事件，启动新一轮运行 |
- raw/OPC-Event-Driven-Blackboard.md#L159 | quote: | running | 持久入队，在安全的运行边界批量处理，避免重入或强制中断 |
- raw/OPC-Event-Driven-Blackboard.md#L160 | quote: | offline / suspended | 保留待处理事件，恢复时重放 |
- raw/OPC-Event-Driven-Blackboard.md#L161 | quote: | paused / awaiting approval | 不自动绕过限制；等待合法解除或人工处理 |
- raw/OPC-Event-Driven-Blackboard.md#L162 | quote: | failed | 按重试策略处理，不无限重启 |
- raw/OPC-Event-Driven-Blackboard.md#L164 | quote: 每个 Agent 拥有独立会话、独立权限和上下文。白板事件只是新增输入，不包含另一 Agent 的私有推理；可靠性不应依赖某一模型的对话长度或持续在线。
- raw/OPC-Event-Driven-Blackboard.md#L166 | quote: 可以通过适配器接入现有 OPC Agent、Claude、OpenAI 等 Runtime；在开工时先检查现有的 Agent 生命周期接口，尽量不重写调度器。
