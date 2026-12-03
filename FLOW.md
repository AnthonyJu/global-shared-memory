# 共享记忆流程图

## 一、存储结构

```
memory/
├── global/                                  ← 任何项目都注入
│   ├── MEMORY.md                            索引：一行一条
│   └── <slug>.md                            正文：一事一文件
├── projects/<slug>-<sha256(路径)[:16]>/
│   ├── MEMORY.md                            索引
│   ├── <slug>.md                            正文
│   └── ARCHIVE.md                           prune 归档的正文
└── trash/                                   forget / prune 的落点
```

只有 `MEMORY.md` 进上下文；正文永远按需读。

## 二、读：会话启动自动注入

```
┌──────────────┐
│ 新开会话      │  ZCode 桌面 / Claude Code / Codex / DSH
└──────┬───────┘
       │ 触发 SessionStart（或 DSH 的 agent/pre-step）
       ▼
┌──────────────────────────────┐
│ mem index --budget 9000      │
└──────┬───────────────────────┘
       │
       ├──► 读 memory/global/MEMORY.md ─────────┐
       │                                       │
       └──► 读 memory/projects/<当前项目>/MEMORY.md ─┤
                                               │
                                    去 frontmatter、去注释
                                    全局:项目 = 3:7 分预算
                                    超预算 → 保留最新、丢旧的、注明省略条数
                                               │
                                               ▼
                            <agent-memory> 块 → 塞进上下文
```

**关键点**：注入的只是索引行（每条一句话），正文一个字都不进。当前 6236 字节。

## 三、写：mem add

```
模型判断「这条值得记」
       │
       ▼
mem add <slug> --type T --desc "一句话" [--text/--why/--how] [--global]
       │
       ├── flock 加锁（防多 agent 并发覆盖）
       ├── 写 memory/<scope>/<slug>.md（带 frontmatter）
       └── 更新 MEMORY.md：删掉同 slug 旧行 → 追加到末尾
                              （末尾=最新，截断时优先保留）
```

不加 `--global` 写项目级；加了写 global。

## 四、查：mem show / list / search

```
mem show <slug>        → 读某条正文（模型判断相关时用）
mem list               → 打印当前项目索引
mem list --global      → 打印全局索引
mem search <kw>        → 默认搜 global + 当前项目（含 ARCHIVE）
mem search <kw> --all  → 搜所有项目，含归档
mem search <kw> --global → 只搜 global
```

## 五、改：更新已有记忆

```
mem add <同名 slug> --desc "新描述" --text "新正文"
       │
       └── 覆盖 .md 正文 + 索引行移到末尾（等于标记为「最近更新」）
```

也可以用 `mem move <slug> --global` 在项目级和全局之间搬，索引两边同步。

## 六、删：mem forget

```
mem forget <slug>
       │
       ├── 文件移进 trash/（加时间戳前缀，可恢复）
       └── 索引行删除
```

## 七、压缩：mem stats → mem prune

```
mem stats
       │  列出每个项目：条目数 / 索引字节 / 闲置天数
       ▼
mem prune --days 30 --dry-run     ← 先预览
       │
       ├─ 闲置 ≥ 30 天的项目：
       │    ├─ 正文 > 400 字节 → 搬进 ARCHIVE.md，原文件留 200 字摘录
       │    │                    （保留原 mtime，避免闲置天数被清零）
       │    ├─ 索引只留最新 20 条，描述截到 120 字符
       │    └─ 未入索引的孤儿文件 → 正文并入 ARCHIVE.md → 移进 trash
       │
       ├─ global：条目 > 20 或索引 > 3000 字节 → 只留最新 20 条
       │
       └─ --drop：整个项目移进 trash（不作用于 global）
```

归档可逆：`mem search <kw> --all` 能搜到 ARCHIVE 里的内容。

## 八、各端接入位置

| Agent | 配置 | 注入方式 |
|---|---|---|
| Claude Code | `~/.claude/settings.json` → `hooks.SessionStart` | 纯文本 stdout |
| Codex | `~/.codex/hooks.json` → `SessionStart` | 纯文本 stdout；改完需 `/hooks` 信任 |
| ZCode | `~/.zcode/cli/config.json` → `hooks.events.SessionStart` | JSON `hookSpecificOutput.additionalContext` |
| DSH | `~/.dsh/profiles/desktop/cordis.patch.yml` 挂 `dsh-plugin-shared-memory` | `agent/pre-step` 首轮注入一次 |

三端由 `install.py --apply` 写入，DSH 手动两步（profile 被 Electron 独占）。
