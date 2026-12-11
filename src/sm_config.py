"""统一的配置加载：路径和各端 headless 命令都从这里读，代码里不写死任何绝对路径。

查找顺序（先命中先用）：
1. 环境变量 SHARED_MEMORY_CONFIG 指向的 JSON 文件
2. ~/.config/global-shared-memory/config.json
3. 源码目录（本文件同级）的 config.json

字段都可以省略，省略时用下面的默认值：
  memoryRoot  记忆数据根目录；默认 <仓库根>/memory
  toolDir     源码目录（mem / extract 所在，即本文件目录）；DSH 插件靠它定位 mem / extract
  agents      {"claude": "...", "codex": "...", "zcode": "..."}，各端 headless 命令

环境变量 AGENT_MEMORY_ROOT / SHARED_MEMORY_HOME 仍可覆盖 memoryRoot / toolDir，
测试和临时沙箱都靠它。
"""

from __future__ import annotations

import json
import os
from pathlib import Path

# 本文件所在目录就是工具目录
TOOL_DIR = Path(__file__).resolve().parent


def _config_paths():
    """按优先级列出候选配置文件路径。"""
    explicit = os.environ.get("SHARED_MEMORY_CONFIG")
    if explicit:
        yield Path(explicit).expanduser()
    yield Path.home() / ".config" / "global-shared-memory" / "config.json"
    yield TOOL_DIR / "config.json"


def load_config() -> dict:
    """读第一个存在的配置文件；读不到或格式坏都返回空 dict，绝不抛。"""
    for path in _config_paths():
        try:
            if path.is_file():
                data = json.loads(path.read_text("utf-8"))
                return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            continue
    return {}


def memory_root() -> Path:
    """记忆数据根目录：env > 配置 > 默认（<工具目录>/../../memory）。"""
    configured = os.environ.get("AGENT_MEMORY_ROOT") or load_config().get("memoryRoot")
    if configured:
        return Path(configured).expanduser()
    return TOOL_DIR.parent / "memory"


def tool_dir() -> Path:
    """工具所在目录：env > 配置 > 本文件所在目录。"""
    configured = os.environ.get("SHARED_MEMORY_HOME") or load_config().get("toolDir")
    return Path(configured).expanduser() if configured else TOOL_DIR


def agent_command(agent: str) -> str:
    """取某端的 headless 命令；没配置就返回空串（调用方据此跳过）。

    claude 默认就是 PATH 上的 claude；codex / zcode 是各家 App 内的可执行文件，
    路径因机器而异，必须在配置里写，不进代码。
    """
    if agent == "claude":
        default = "claude"
    else:
        default = ""
    return (load_config().get("agents") or {}).get(agent) or default


# 自动提取的节流默认值。写进配置文件的 extract 段即可覆盖，不用改代码。
EXTRACT_DEFAULTS = {
    "minInterval": 1800,      # 距上次提取至少多少秒（时间到了且内容够厚才提取）
    "minMessages": 20,        # 新增对话达到多少条就提取，不等时间
    "minChars": 4000,         # 新增对话达到多少字符就提取，不等条数
    "thinChars": 600,         # 新增内容少于这个数视为「太薄」，两种触发都不算
    "maxPerSession": 8,       # 单会话最多提取几次
}


def extract_settings() -> dict:
    """读自动提取的节流设置：配置 extract 段覆盖默认值，非法值回落默认。"""
    configured = load_config().get("extract")
    settings = dict(EXTRACT_DEFAULTS)
    if isinstance(configured, dict):
        for key in settings:
            value = configured.get(key)
            if isinstance(value, int) and value >= 0:
                settings[key] = value
    return settings
