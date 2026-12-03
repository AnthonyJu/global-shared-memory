# hooks 参考片段

这里放的是**参考片段**，不是程序读取的文件。真正把钩子写进各端配置的是 `src/install.py`
（`python3 src/install.py --agent all --apply`，默认只预览、会先备份）。这些片段只是让你
一眼看清每端最终长什么样。

| 文件 | 写到哪里 | 说明 |
|---|---|---|
| `claude-settings.json` | `~/.claude/settings.json` 的 `hooks` | 会话开始注入索引，每轮结束（Stop）触发提取 |
| `codex-hooks.json` | `~/.codex/hooks.json` 的 `hooks` | 同上；改完要在 Codex 里执行一次 `/hooks` 重新信任 |
| `zcode-config.json` | `~/.zcode/cli/config.json` 的 `hooks` | 同上；`SessionStart` 用 `--format json` |

DSH 不走这里的钩子文件，它是 `src/dsh-plugin/` 下的原生插件（`agent/pre-step` 注入 +
`agent/turn-stopping` 提取），安装见主 README 的「DSH」一节。

片段里的 `<仓库>` 要换成仓库的绝对路径（或直接跑 `install.py` 让它写真实路径）。
