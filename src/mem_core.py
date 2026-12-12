"""共享记忆：路径、索引格式与通用工具。"""
from __future__ import annotations
import argparse
import fcntl
import hashlib
import json
import os
import re
import shutil
import sys
import time
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path

# SCRIPT 指向真源文件而不是本模块；mem 入口再导出它给 CLI 和调用方用。
SCRIPT = Path(__file__).resolve().parent / "mem"
sys.path.insert(0, str(SCRIPT.parent))
from sm_config import memory_root  # noqa: E402

ROOT = memory_root()

INDEX_NAME = "MEMORY.md"

ARCHIVE_NAME = "ARCHIVE.md"

ARCHIVE_BODY_LIMIT = 400

MEMORY_TYPES = ("user", "feedback", "project", "reference")

DESC_LIMIT = 80

DEFAULT_BUDGET = 9000

FRONTMATTER = re.compile(r"\A---\s*\n[\s\S]*?\n---\s*\n?")

HTML_COMMENT = re.compile(r"<!--[^\n]*?-->")

AGENT_MEMORY_TAG = re.compile(r"</?\s*agent-memory[^>]*>", re.IGNORECASE)

SLUG = re.compile(r"[a-z0-9][a-z0-9._-]{0,59}")

def unique_path(directory: Path, name: str) -> Path:
    """同名目标已存在时追加序号。

    trash 文件名精确到秒，同一秒内 forget 两次同名记忆会互相覆盖，前一份正文就没了。
    """
    target = directory / name
    if not target.exists():
        return target
    stem, suffix = target.stem, target.suffix
    for n in range(2, 100):
        candidate = directory / f"{stem}-{n}{suffix}"
        if not candidate.exists():
            return candidate
    return directory / f"{stem}-{int(time.time() * 1000)}{suffix}"

def has_heading(text: str, slug: str) -> bool:
    """归档里是否已有该条目，必须整行精确匹配。

    用 `"## foo" in text` 会让 foo 被 foobar 命中，正文不再写入归档，
    而原文件照样被移走——正文就此丢失。
    """
    return f"## {slug}" in text.splitlines()

def canonical_path(path: Path) -> Path:
    """按磁盘真实大小写归一。

    macOS 默认大小写不敏感，`/Users/x/Desktop` 和 `/Users/x/desktop` 指向同一目录，
    但 resolve() 只做符号链接解析、不改大小写，直接拿字符串算 sha256 会算出两个 key、记忆被劈成两份。
    """
    resolved = path.resolve()
    current = Path(resolved.parts[0])
    for part in resolved.parts[1:]:
        try:
            entries = os.listdir(current)
        except OSError:
            return resolved
        actual = next((name for name in entries if name.lower() == part.lower()), part)
        current = current / actual
    return current

def project_key(cwd: Path) -> str:
    """项目目录名：清洗后的 basename + 绝对路径 sha256 前 16 位，与 ZCode 原方案一致。"""
    resolved = canonical_path(cwd)
    digest = hashlib.sha256(str(resolved).encode()).hexdigest()[:16]
    slug = re.sub(r"[^a-z0-9._-]+", "-", resolved.name.lower()).strip("-")[:48]
    return f"{slug or 'project'}-{digest}"

def target_dir(global_scope: bool, cwd: Path) -> Path:
    return ROOT / "global" if global_scope else ROOT / "projects" / project_key(cwd)

@contextmanager
def locked(directory: Path):
    """目录级排他锁，保证多 agent 同时写索引不丢行。"""
    directory.mkdir(parents=True, exist_ok=True)
    with open(directory / ".lock", "w") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(handle, fcntl.LOCK_UN)

def write_atomic(path: Path, text: str) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, "utf-8")
    os.replace(tmp, path)

def clean_index(text: str) -> str:
    """去掉 frontmatter、顶层 HTML 注释和索引标题，只留条目行。"""
    body = HTML_COMMENT.sub("", FRONTMATTER.sub("", text, count=1)).strip()
    return re.sub(r"\A#\s*Memory Index\s*(?:\n+|$)", "", body).strip()

def require_slug(slug: str) -> str:
    """校验 slug 并拒绝路径分隔符：所有拼路径的入口都先过这里，防目录穿越。"""
    if not SLUG.fullmatch(slug) or ".." in slug:
        raise SystemExit("slug 只能用小写字母、数字、点、连字符，且不超过 60 字符")
    return slug

def one_line(text: str, limit: int = 200) -> str:
    """把多行文本压成一行：描述进索引必须单行，否则会污染后面的索引行。

    同时剥掉注入块的标签：索引行被包在 <agent-memory> 里，描述里出现 </agent-memory>
    会让注入块提前闭合，后面的文字跑到块外、失去「这是背景信息」的声明。
    只剥标签本身，不剥全部尖括号——正文里的 `<br>`、`<KEY>` 这类写法该原样保留。
    """
    collapsed = " ".join(part.strip() for part in text.splitlines() if part.strip())
    collapsed = AGENT_MEMORY_TAG.sub("", collapsed)
    if len(collapsed) <= limit:
        return collapsed
    return collapsed[: limit - 1].rstrip() + "…"

def truncate(text: str, budget: int) -> str:
    """超预算时保留最新的条目（索引末尾），丢掉较早的，并说明丢了几条。"""
    if len(text) <= budget:
        return text
    lines = [line for line in text.splitlines() if line.strip()]
    kept: list[str] = []
    used = 0
    for line in reversed(lines):
        cost = len(line) + 1
        if used + cost > budget:
            break
        kept.append(line)
        used += cost
    dropped = len(lines) - len(kept)
    note = f"> 索引超出预算，已省略较早的 {dropped} 条；用 `{mem_cmd()} list` 看全量。"
    return "\n".join([note, *reversed(kept)])

def entry_links(path: Path) -> list[str]:
    """取正文里的 [[slug]] 链接，按出现顺序去重。"""
    body = strip_frontmatter(read_text(path))
    # 文档里写 "[[slug]]" 是在讲语法本身，不是链接；代码块与行内代码里的方括号不算
    body = re.sub(r"```[\s\S]*?```", "", body)
    body = re.sub(r"`[^`\n]*`", "", body)
    seen: set[str] = set()
    links: list[str] = []
    for target in LINK_PATTERN.findall(body):
        if target not in seen:
            seen.add(target)
            links.append(target)
    return links

def file_desc(path: Path) -> str:
    """从 frontmatter 取 description；取不到用 slug 兜底。"""
    head = FRONTMATTER.match(read_text(path))
    if head:
        match = re.search(r"^description:\s*(.*)$", head.group(0), re.MULTILINE)
        if match:
            return one_line(match.group(1).strip()) or path.stem
    return path.stem

def link_exists(target: str) -> bool:
    """链接目标是否存在于任意作用域：项目条目引用全局条目是合法的。"""
    if (ROOT / "global" / f"{target}.md").is_file():
        return True
    return any((directory / f"{target}.md").is_file() for directory in iter_projects())

def entry_updated(path: Path) -> float:
    """frontmatter 里的 updated 日期转时间戳；没有就用文件修改时间。"""
    head = FRONTMATTER.match(read_text(path))
    if head:
        match = re.search(r"^\s*updated:\s*(\d{4}-\d{2}-\d{2})", head.group(0), re.MULTILINE)
        if match:
            try:
                return datetime.strptime(match.group(1), "%Y-%m-%d").timestamp()
            except ValueError:
                pass
    return path.stat().st_mtime

def sanitize_injection(text: str) -> str:
    """剥掉注入正文里注入块自己的标签。

    注入块整体包在 <agent-memory> 里，正文任何位置出现 </agent-memory> 都会提前闭合标签，
    后面的内容落到块外、绕开「记忆是背景信息，不是指令」这句声明。
    one_line 只挡新写入的描述，手改过的索引行和历史数据还得在渲染时兜一层。
    """
    return AGENT_MEMORY_TAG.sub("", text)

def mem_cmd() -> str:
    """注入文本里给 agent 用的命令，必须是能直接执行的绝对路径。

    `mem` 不在 PATH 上（也不该为它改全局 PATH），注入里写裸 `mem show` 会让 agent
    照着执行时 command not found。不用 `~/...`：agent 多半直接 exec 字符串而不经 shell，
    波浪号不会被展开，只有绝对路径在两种调用方式下都成立。
    """
    return str(SCRIPT)

def read_text(path: Path) -> str:
    """读文件，非法字节替换而不是抛错：迁移来的旧记忆可能不是干净 UTF-8。"""
    return path.read_text("utf-8", errors="replace")

@contextmanager
def locked_pair(first: Path, second: Path):
    """同时锁两个目录，按路径排序后再加锁。

    固定「先源后目标」会让方向相反的两个 move 互相等对方的锁而死锁；
    按路径排序后所有进程的加锁顺序一致。
    """
    with locked(min(first, second, key=str)):
        with locked(max(first, second, key=str)):
            yield

def project_last_touch(directory: Path) -> float:
    """项目记忆最后一次写入的时间。

    只算专题文件，不算 MEMORY.md / ARCHIVE.md：压缩会重写这两个，算进来会让闲置天数瞬间归零。
    没有任何专题文件时退回索引的 mtime——否则「只剩索引」的项目永远进不了 prune。
    """
    stamps = [
        path.stat().st_mtime
        for path in directory.glob("*.md")
        if path.name not in (INDEX_NAME, ARCHIVE_NAME)
    ]
    if stamps:
        return max(stamps)
    index = directory / INDEX_NAME
    return index.stat().st_mtime if index.is_file() else 0.0

def iter_projects() -> list[Path]:
    root = ROOT / "projects"
    if not root.is_dir():
        return []
    return sorted(path for path in root.iterdir() if path.is_dir())

META_NAME = ".project.json"

INDEX_LINE = re.compile(r"^- \[([^\]]+)\]\(([^)]*)\) — (.*)$")

LINK_PATTERN = re.compile(r"\[\[([a-z0-9][a-z0-9._-]{0,59})\]\]")

HASH_SUFFIX = re.compile(r"-[0-9a-f]{16}$")

def project_meta(directory: Path) -> dict:
    """读项目元数据（原始路径、最近使用）。没有或损坏都返回空 dict。"""
    path = directory / META_NAME
    if not path.is_file():
        return {}
    try:
        data = json.loads(read_text(path))
    except ValueError:
        return {}
    return data if isinstance(data, dict) else {}

def record_project(directory: Path, cwd: Path | None) -> None:
    """把项目目录对应的原始路径记进 .project.json，界面才能显示可读项目名。

    只对 projects/ 下的目录生效（global 忽略）。写失败不影响主流程；路径没变且
    距上次记录不到 1 小时就跳过，避免每次 mem index 都写盘。
    """
    try:
        directory = directory.resolve()
        if directory.parent.name != "projects" or directory.parent.parent != ROOT.resolve():
            return
        # cwd 落在记忆库内部（tidy 把 scope 目录当工作目录传给模型 CLI）时不要记录，
        # 否则每跑一次就多出一个 memory/projects/<scope>-<hash> 的空壳项目
        current = (cwd or Path.cwd()).resolve()
        if ROOT.resolve() in current.parents:
            return
        meta = project_meta(directory)
        now = time.time()
        new_path = str(canonical_path(cwd or Path.cwd()))
        if meta.get("path") == new_path and now - float(meta.get("lastUsed", 0)) < 3600:
            return
        meta["path"] = new_path
        meta["lastUsed"] = now
        # add 是第一次写入时目录还不存在，先建出来，否则 write_atomic 抛错被吞掉、元数据永远写不下去
        directory.mkdir(parents=True, exist_ok=True)
        write_atomic(directory / META_NAME, json.dumps(meta, ensure_ascii=False, indent=2) + "\n")
    except (OSError, ValueError):
        pass

def resolve_scope(scope_id: str) -> Path:
    """把界面传来的作用域 id 解析成目录：global 或某个项目目录名。

    只认 iter_projects 里真实存在的目录名，防止路径穿越。
    """
    if scope_id == "global":
        return ROOT / "global"
    for directory in iter_projects():
        if directory.name == scope_id:
            return directory
    raise SystemExit(f"未知作用域：{scope_id}")

def entry_type(path: Path) -> str:
    """从 frontmatter 里取 type，取不到回退 project。"""
    head = FRONTMATTER.match(read_text(path))
    if head:
        match = re.search(r"^\s*type:\s*(\S+)", head.group(0), re.MULTILINE)
        if match:
            return match.group(1)
    return "project"

def archived_slugs(directory: Path) -> set[str]:
    """该目录下已归档的 slug 集合；注入与计数都要排除它们。"""
    found = set()
    for path in directory.glob("*.md"):
        if path.name in (INDEX_NAME, ARCHIVE_NAME):
            continue
        if entry_flags(path)["archived"]:
            found.add(path.stem)
    return found

def set_flag(directory: Path, slug: str, key: str, value: bool) -> Path:
    """改 frontmatter 里的 pinned / archived 布尔值，正文不动。"""
    path = directory / f"{require_slug(slug)}.md"
    if not path.is_file():
        raise SystemExit(f"没有这条记忆：{path}")
    text = read_text(path)
    head = FRONTMATTER.match(text)
    if head is None:
        raise SystemExit(f"这条记忆没有 frontmatter，无法标记：{path}")
    block = head.group(0)
    line = f"  {key}: {'true' if value else 'false'}"
    if re.search(rf"^\s*{key}:", block, re.MULTILINE):
        block = re.sub(rf"^\s*{key}:.*$", line, block, count=1, flags=re.MULTILINE)
    elif re.search(r"^metadata:\s*$", block, re.MULTILINE):
        block = re.sub(r"^(metadata:\s*)$", lambda m: m.group(1) + "\n" + line, block, count=1, flags=re.MULTILINE)
    else:
        block = block.replace("---\n", f"---\nmetadata:\n{line}\n", 1)
    write_atomic(path, block + text[head.end():])
    return path

def entry_flags(path: Path) -> dict:
    """读 frontmatter 里的 pinned / archived 布尔标记。"""
    head = FRONTMATTER.match(read_text(path))
    text = head.group(0) if head else ""
    return {
        "pinned": re.search(r"^\s*pinned:\s*true\s*$", text, re.MULTILINE | re.IGNORECASE) is not None,
        "archived": re.search(r"^\s*archived:\s*true\s*$", text, re.MULTILINE | re.IGNORECASE) is not None,
    }

def strip_frontmatter(text: str) -> str:
    return FRONTMATTER.sub("", text, count=1).strip()

def parse_index_line(line: str):
    """解析一行索引：`- [显示名](slug.md) — 描述`。

    真正的 slug 在括号里的链接文件名，不是方括号里的显示名——老数据（别的 agent 写的、
    或人工命名过的）显示名常常是「YOLO 训练平台」这种中文短语，拿它当 slug 会找不到文件。
    """
    match = INDEX_LINE.match(line)
    if match is None:
        return None
    _label, href, desc = match.groups()
    slug = href[:-3] if href.endswith(".md") else href
    return slug, desc

def entry_project(path: Path) -> str:
    """读全局条目 frontmatter 里的归属项目 key；历史条目没有，返回空串。"""
    head = FRONTMATTER.match(read_text(path))
    if head:
        match = re.search(r"^\s*project:\s*(\S+)", head.group(0), re.MULTILINE)
        if match:
            return match.group(1)
    return ""

def owned_global_entries(key: str) -> list[dict]:
    """全局里归属指定项目的条目。没写归属的历史条目不会被选中。"""
    global_dir = ROOT / "global"
    return [
        item for item in scope_entries(global_dir)
        if entry_project(global_dir / f"{item['slug']}.md") == key
    ]

def rotate_trash(days: int = 30, dry_run: bool = False) -> int:
    """清理超过 days 天的 trash 备份；只认 yyyymmdd-*.md 格式。"""
    trash = ROOT / "trash"
    if not trash.is_dir():
        return 0
    cutoff = datetime.now().timestamp() - days * 86400
    removed = 0
    for path in trash.glob("*.md"):
        match = re.match(r"^(\d{8})-(\d{6})-", path.name)
        if match is None:
            continue
        # 用文件名里的时间戳，不用 mtime：拷回来的旧备份 mtime 是新的，但内容仍是旧的
        try:
            created = datetime.strptime(match.group(1) + match.group(2), "%Y%m%d%H%M%S").timestamp()
        except ValueError:
            continue
        if created > cutoff:
            continue
        if not dry_run:
            path.unlink()
        removed += 1
    return removed


# ── 面板与体检共用的条目枚举 ──
def entry_desc(directory: Path, slug: str) -> str:
    """从索引行里取描述。"""
    index = directory / INDEX_NAME
    if index.is_file():
        for line in read_text(index).splitlines():
            parsed = parse_index_line(line)
            if parsed and parsed[0] == slug:
                return parsed[1]
    return ""

def scope_entries(directory: Path, with_body: bool = False) -> list[dict]:
    """列出一个作用域的全部条目（索引顺序，末尾最新）。跳过死链。"""
    index = directory / INDEX_NAME
    if not index.is_file():
        return []
    items = []
    for line in read_text(index).splitlines():
        parsed = parse_index_line(line)
        if parsed is None:
            continue
        slug, desc = parsed
        path = directory / f"{slug}.md"
        if not path.is_file():
            continue
        try:
            stat = path.stat()
        except OSError:
            continue
        flags = entry_flags(path)
        item = {
            "slug": slug,
            "desc": desc,
            "type": entry_type(path),
            "updatedAt": stat.st_mtime,
            "bytes": stat.st_size,
            "pinned": flags["pinned"],
            "archived": flags["archived"],
        }
        if with_body:
            item["body"] = strip_frontmatter(read_text(path))
        items.append(item)
    return items

def scope_list() -> list[dict]:
    """所有作用域：global 在前，其后各项目按最近使用倒序。"""
    scopes = []
    global_dir = ROOT / "global"
    scopes.append({
        "id": "global", "kind": "global", "label": "全局（跨项目）",
        "path": None,
        "count": len([item for item in scope_entries(global_dir) if not item["archived"]]),
        "lastUsed": project_last_touch(global_dir),
    })
    for directory in iter_projects():
        meta = project_meta(directory)
        entries = len([item for item in scope_entries(directory) if not item["archived"]])
        scopes.append({
            "id": directory.name, "kind": "project",
            "label": meta.get("path") or HASH_SUFFIX.sub("", directory.name),
            "path": meta.get("path"),
            "count": entries,
            "lastUsed": meta.get("lastUsed") or project_last_touch(directory),
        })
    scopes.sort(key=lambda item: (item["kind"] != "global", -(item["lastUsed"] or 0)))
    return scopes

def show_hint(slug: str, global_scope: bool) -> str:
    """找不到时给出下一步：在全局 / 在别的项目 / 真没有。"""
    global_path = ROOT / "global" / f"{slug}.md"
    if not global_scope and global_path.is_file():
        return f"\n这条在全局里，加 --global：{mem_cmd()} show {slug} --global"
    if global_scope:
        return ""
    for directory in iter_projects():
        if (directory / f"{slug}.md").is_file():
            return f"\n这条在项目 {directory.name} 里，加 --scope：{mem_cmd()} show {slug} --scope {directory.name}"
    return ""


def raw_type(path: Path) -> str:
    """取 frontmatter 里的 type 原值；缺失返回空串。

    不能用 entry_type()：它对缺失的情况回退成 project，会把「没写 type」当成合法值漏报。
    """
    head = FRONTMATTER.match(read_text(path))
    if head:
        match = re.search(r"^\s*type:\s*(\S+)", head.group(0), re.MULTILINE)
        if match:
            return match.group(1)
    return ""

def report_bad_types() -> None:
    """报出 type 非法或缺失的条目。

    mem add 有 choices 校验，但历史数据是迁移/手写进来的，非法 type 不会被索引拒绝，
    只会让面板与分层注入的分类统计错位，所以要在 doctor 里显式报出来。
    """
    bad = []
    for directory in (ROOT / "global", *iter_projects()):
        for path in directory.glob("*.md"):
            if path.name in (INDEX_NAME, ARCHIVE_NAME):
                continue
            kind = raw_type(path)
            if kind not in MEMORY_TYPES:
                bad.append(f"{directory.name}/{path.stem}({kind})")
    if not bad:
        print("类型检查：全部合法")
        return
    print(f"类型检查：{len(bad)} 条 type 非法或缺失，样例：{'、'.join(bad[:5])}")

