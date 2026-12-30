"""Offline Codex metadata discovery for local and SSH targets, including archives."""
import contextlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys
import uuid

UUID_RE = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")


def resolve_home(path):
    try:
        return Path(path).expanduser().resolve()
    except OSError as error:
        if getattr(error, "winerror", None) != 448:
            raise
        raise RuntimeError("Windows 拒绝访问不受信任的目录联接，请将 CODEX_HOME 指向真实目录。") from error


def link(path):
    info = path.lstat()
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, "st_file_attributes", 0) & 0x400)


def history_files(home, identifier=None):
    count = 0
    for name in ("sessions", "archived_sessions"):
        root = home / name
        try:
            linked = link(root)
        except FileNotFoundError:
            continue
        if linked:
            raise RuntimeError("会话目录包含符号链接或重解析点，停止检查。")
        for directory, folders, files in os.walk(str(root), followlinks=False):
            folders[:] = [name for name in folders if not link(Path(directory) / name)]
            for name in files:
                count += 1
                if count > 200000:
                    raise RuntimeError("会话目录超过自动发现上限，请使用数据库中的会话 UUID。")
                if name.endswith((identifier or "") + ".jsonl"):
                    yield Path(directory) / name


def index_rows(home):
    latest = {}
    path = home / "session_index.jsonl"
    try:
        if link(path):
            raise RuntimeError("会话索引不能是符号链接或重解析点。")
        with path.open(encoding="utf-8-sig") as stream:
            for line in stream:
                try:
                    row = json.loads(line)
                    identifier, name = row.get("id"), row.get("thread_name")
                    if isinstance(identifier, str) and UUID_RE.fullmatch(identifier) and isinstance(name, str):
                        latest[identifier] = {"id": identifier, "name": name[:128], "at": str(row.get("updated_at") or "")}
                except (ValueError, AttributeError):
                    continue
    except FileNotFoundError:
        pass
    return latest


def database_rows(home):
    rows = {}
    databases = sorted(home.glob("state_*.sqlite"), key=lambda item: item.stat().st_mtime_ns, reverse=True)
    usable = False
    for database in databases:
        if link(database):
            raise RuntimeError("会话数据库不能是符号链接或重解析点。")
        try:
            with contextlib.closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=3)) as connection:
                connection.execute("PRAGMA query_only=ON")
                columns = {row[1] for row in connection.execute("PRAGMA table_info(threads)")}
                if not {"id", "rollout_path"} <= columns:
                    continue
                fields = [field for field in ["id", "rollout_path", "title", "updated_at", "archived"] if field in columns]
                for values in connection.execute("SELECT " + ",".join(fields) + " FROM threads"):
                    row = dict(zip(fields, values))
                    if isinstance(row.get("id"), str) and UUID_RE.fullmatch(row["id"]):
                        rows.setdefault(row["id"], row)
                usable = True
        except sqlite3.Error:
            # The newest database owns active rollout paths. Falling back to an
            # older database could silently repair an obsolete transcript.
            raise RuntimeError("无法读取当前会话数据库，停止检查；请稍后重试。") from None
        if usable:
            break
    if databases and not usable:
        raise RuntimeError("无法识别当前会话数据库结构，停止检查。")
    return rows


def names(home):
    rows = index_rows(home)
    for identifier, row in database_rows(home).items():
        rows.setdefault(identifier, {"id": identifier, "name": str(row.get("title") or identifier)[:128],
                                     "at": str(row.get("updated_at") or "")})
    return rows


def resolve(home, supplied):
    if isinstance(supplied, str) and UUID_RE.fullmatch(supplied.lower()):
        return str(uuid.UUID(supplied))
    matches = [identifier for identifier, row in names(home).items() if row["name"] == supplied]
    if len(matches) != 1:
        raise RuntimeError("无法唯一定位会话名称；请选择列表中的 UUID。")
    return matches[0]


def locate(home, identifier):
    row = database_rows(home).get(identifier, {})
    if row.get("rollout_path"):
        path = Path(row["rollout_path"]).expanduser()
        return path if path.is_absolute() else home / path
    candidates = list(history_files(home, identifier))
    if len(candidates) != 1:
        raise RuntimeError("无法唯一定位当前会话文件；请在 Codex 中打开该会话后关闭客户端，再重新检查。")
    return candidates[0]


def archived(home, identifier, source):
    return bool(database_rows(home).get(identifier, {}).get("archived")) or home / "archived_sessions" in source.parents


def sessions(home):
    rows, database = names(home), database_rows(home)
    result = []
    for identifier, row in rows.items():
        metadata = database.get(identifier, {})
        result.append(dict(row, archived=bool(metadata.get("archived")) or "archived_sessions" in Path(metadata.get("rollout_path") or "").parts))
    return sorted(result, key=lambda row: row["at"], reverse=True)[:50]


if __name__ == "__main__":
    import argparse
    if sys.version_info < (3, 7):
        sys.exit("Python 3.7 or newer is required")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--codex-home", type=Path, required=True)
    home = resolve_home(parser.parse_args().codex_home)
    print(json.dumps({"sessions": sessions(home)}, ensure_ascii=False))
