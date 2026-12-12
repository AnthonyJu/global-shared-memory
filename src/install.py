#!/usr/bin/env python3
"""把记忆索引注入写进 Claude Code / Codex / ZCode 的配置：默认 dry-run，--apply 才写，改前备份。

DSH 的 desktop profile 由 Electron 独占，脚本只打印它要的两步（装自写插件 + 挂载）。
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import time
from pathlib import Path

HOME = Path.home()
HERE = Path(__file__).resolve().parent
MEM = HERE / "mem"
DSH_PLUGIN = HERE / "dsh-plugin"
# 三端也走分层注入：常驻（pinned + user）+ 项目最近 12 条 + 按需 search。
# SessionStart 拿不到用户第一句话，检索层用不上，但比原来 9000 字全量截断更聚焦。
COMMAND = f"{MEM} context --budget 4500"
COMMAND_JSON = f"{COMMAND} --format json"
EXTRACT = HERE / "extract"
MATCHER = "startup|resume|clear|compact|fork"
# 会话结束的提取命令。stop_hook_active 是 Claude 的防递归标记，别在这里再触发一轮。
EXTRACT_CLAUDE = f"{EXTRACT} --agent claude"
EXTRACT_CODEX = f"{EXTRACT} --agent codex"
EXTRACT_ZCODE = f"{EXTRACT} --agent zcode"


def load(path: Path) -> dict:
    if not path.is_file():
        return {}
    return json.loads(path.read_text("utf-8"))


def save(path: Path, data: dict, apply: bool) -> None:
    text = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
    if not apply:
        print(f"[dry-run] 将写入 {path}")
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_file():
        backup = path.with_name(path.name + ".bak-mem-" + time.strftime("%Y%m%d-%H%M%S"))
        shutil.copy2(path, backup)
        print(f"备份：{backup}")
        prune_backups(path)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(text, "utf-8")
    os.replace(tmp, path)
    print(f"写入：{path}")


def prune_backups(path: Path, keep: int = 3) -> None:
    """只留最近 keep 份备份：每次 --apply 都会生成一份，不轮转会一直堆。"""
    backups = sorted(path.parent.glob(path.name + ".bak-mem-*"))
    for stale in backups[:-keep]:
        stale.unlink(missing_ok=True)
        print(f"清理旧备份：{stale.name}")


def upsert(groups: list, timeout: int | None, command: str = COMMAND) -> list:
    """替换掉已有的 mem 条目，保留同组里的其它 hook。

    只摘掉 mem 自己的 hook，不动同组其它命令；组被摘空才丢弃整组。
    """
    kept = []
    for group in groups:
        hooks = [
            hook
            for hook in group.get("hooks", [])
            if "mem index" not in hook.get("command", "")
            and "mem context" not in hook.get("command", "")
        ]
        if hooks:
            kept.append({**group, "hooks": hooks})
    hook = {"type": "command", "command": command}
    if timeout is not None:
        hook["timeout"] = timeout
    return kept + [{"matcher": MATCHER, "hooks": [hook]}]


def upsert_stop(groups: list, command: str, timeout: int | None) -> list:
    """写入 Stop 类 hook：替换自己的条目，保留同组其它 hook。

    Stop hook 没有 matcher（不分工具），所以组结构跟 SessionStart 不同，
    单独写一个函数而不是复用 upsert，避免把 matcher 塞进不该有的位置。
    """
    kept = []
    for group in groups:
        hooks = [
            hook
            for hook in group.get("hooks", [])
            if str(EXTRACT) not in hook.get("command", "")
        ]
        if hooks:
            kept.append({**group, "hooks": hooks})
    hook = {"type": "command", "command": command}
    if timeout is not None:
        hook["timeout"] = timeout
    return kept + [{"hooks": [hook]}]


def install_claude(apply: bool) -> None:
    path = HOME / ".claude" / "settings.json"
    data = load(path)
    hooks = data.setdefault("hooks", {})
    hooks["SessionStart"] = upsert(hooks.get("SessionStart", []), timeout=10)
    # Stop 在每轮回复结束时触发；超时给 180 秒，模型分析本身可能慢
    hooks["Stop"] = upsert_stop(hooks.get("Stop", []), command=EXTRACT_CLAUDE, timeout=180)
    save(path, data, apply)


def install_codex(apply: bool) -> None:
    path = HOME / ".codex" / "hooks.json"
    data = load(path)
    hooks = data.setdefault("hooks", {})
    hooks["SessionStart"] = upsert(hooks.get("SessionStart", []), timeout=None)
    # 事件名是 PascalCase 的 Stop，跟 Claude 一致；session_end 只是二进制里的内部事件名，
    # 写进 hooks.json 不会被触发（实测 SessionStart 会跑、session_end 静默跳过）。
    hooks.pop("session_end", None)
    hooks["Stop"] = upsert_stop(hooks.get("Stop", []), command=EXTRACT_CODEX, timeout=180)
    save(path, data, apply)
    print("提醒：Codex 需要在会话里执行一次 /hooks 重新信任，否则不生效。")


def install_zcode(apply: bool) -> None:
    path = HOME / ".zcode" / "cli" / "config.json"
    data = load(path)
    hooks = data.setdefault("hooks", {})
    hooks["enabled"] = True
    events = hooks.setdefault("events", {})
    events["SessionStart"] = upsert(events.get("SessionStart", []), timeout=10, command=COMMAND_JSON)
    # ZCode 没有 SessionEnd，只有 Stop（每轮回复结束）
    events["Stop"] = upsert_stop(events.get("Stop", []), command=EXTRACT_ZCODE, timeout=180)
    save(path, data, apply)


def print_dsh() -> None:
    print("DSH 的 desktop profile 由 Electron 独占，需手动三步：")
    print("  1) 装自写插件（官方 hooks 桥接是实验性包，已弃用）：")
    print(f"     cd ~/.dsh/profiles/desktop")
    print(f"     $NODE $PNPM add file:{DSH_PLUGIN}")
    print("     其中 NODE=~/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node")
    print("          PNPM=~/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/pnpm/bin/pnpm.cjs")
    print("  2) 把包名加进 ~/.dsh/profiles/desktop/package.json 的 dsh.profile.bundles：")
    print('     "bundles": [ ..., "dsh-plugin-shared-memory" ]')
    print("     插件自带 cordis.patch.yml，由 bundle 层自动叠加；不要手改 profile 的 patch 文件")
    print("  3) 重启 DSH；离线自检：node " + str(DSH_PLUGIN / "verify.mjs"))


def main() -> None:
    parser = argparse.ArgumentParser(description="接入共享记忆的 SessionStart hook")
    parser.add_argument("--agent", choices=["claude", "codex", "zcode", "dsh", "all"], default="all")
    parser.add_argument("--apply", action="store_true", help="真正写入，默认只预览")
    args = parser.parse_args()

    targets = ["claude", "codex", "zcode", "dsh"] if args.agent == "all" else [args.agent]
    for target in targets:
        if target == "claude":
            install_claude(args.apply)
        elif target == "codex":
            install_codex(args.apply)
        elif target == "zcode":
            install_zcode(args.apply)
        else:
            print_dsh()


if __name__ == "__main__":
    main()
