# Versatile

Versatile 是一款面向长篇创作的小说工作台，提供专注正文写作、设定集（Story Bible）管理、假设（What-If）分支改写、选择性场景合并与快照回滚，以及本地 DOCX、EPUB、Markdown、PDF 和 RTF 成稿编译。

## 立即开始

打开 Versatile 后，你可以直接新建作品、导入已有书稿（`.txt`、`.md`、`.docx`、`.epub`、`.html`），或打开内置示例故事体验全部基础功能。手写正文、创建与对比分支、快照回滚以及导出成稿无需提前登录。

- **结构化写作与设定集**：在专注编辑器中按卷、章、场景写作，记录字数目标与连续写作天数，维护人物、地点、情节线、时间线与关系图谱。
- **假设分支（What-If）与选择性合并**：从任意场景分叉出平行分支，完整隔离分支正文与设定知识；改写并逐场对比后，可只勾选需要采纳的场景合并回主稿，并在合并前自动保留快照，随时一键回滚。
- **本地成稿编译**：按叙事顺序直接编译导出为 Markdown、Word（`.docx`）、EPUB 3（`.epub`）、PDF 或 RTF。

## 连接你的 Nimi PC

当你主动发起 AI 写作、假设分支规划/改写、一致性审校、语义检索，或点击同步书库到 Nimi PC 时，Versatile 会按需呼出 Nimi Center，引导你登录并连接已授权的 Nimi PC Runtime。

- **模型槽位由 Nimi Center 统一管理**：可在 Nimi Center 为 **正文写作**（`writing`）、**规划与结构**（`planning`）、**审校与一致性**（`review`），以及可选的 **语义检索**（`embedding`）和 **选项概率评估**（`decision`）选择模型。
- **应用不保管供应商密钥**：模型路由、凭据与本地运行约束均由你的 Nimi PC Runtime 统一管理。

## 数据存储与隐私

- **连接前（本地访客草稿）**：你的本地草稿保存在独立隔离的浏览器数据库（`versatile-guest`）中，不会自动上传或同步到 Nimi PC。
- **连接后（Nimi PC 托管书库）**：Versatile 会切换到账号隔离的工作库，并将正式作品持久化到 Nimi Runtime 托管分区（结构索引与元数据清单写入 `scope.client.storage`，章节正文、知识摘要与快照写入 `scope.client.assets`，通过 `expectedSha256` 条件替换原子发布版本清单）。
- **显式导入提示**：若登录前本地访客库中已有未同步作品，连接 Nimi PC 后会明确询问是否导入到当前 Nimi 书库，绝不静默合并。
- **退出与撤权清理**：退出登录、切换账号或权限被撤销时，会清理本地私密工作库与内存状态。

## 已知限制

- Versatile 在 Nimi 上以单人本地模式运行，不包含上游独立的 .NET 多人协作后端。
- 桌面受管载体（`managed-web`）与 Hosted Web（`web`）在 Runtime 中拥有独立注册分区；如需在两端之间转移书稿，请使用项目备份导出/导入功能。
- 可选的向量检索与选项概率评估取决于 Nimi PC Runtime 中对应模型槽位的配置与能力支持，未配置时会显式降级，不会伪造结果。

## 帮助与上游信息

- 上游开源仓库：https://github.com/yosrikhiari/Versatile
- Nimi 平台与支持：https://nimi.ai
