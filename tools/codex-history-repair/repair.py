#!/usr/bin/env python3
"""Repair old Codex item IDs, reasoning ciphertext and empty reasoning together."""

import argparse
import collections
import contextlib
from datetime import datetime, timezone
try:
    import fcntl
except ImportError:  # Preparation can be tested on Windows; live repairs run on Linux.
    fcntl = None
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import stat
import subprocess
import sys
import time
import uuid

from codex_rpc import CodexRpc
import backups
import discovery


TOOL_TYPES = {
    "function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output"
}
RESOURCE_ID_TYPES = {
    "message", "reasoning", "function_call", "function_call_output",
    "custom_tool_call", "custom_tool_call_output", "compaction",
}
# Responses IDs are opaque: some upstreams use non-hex suffixes.
# Only the optional id on a known history item is eligible, never nested tool data.
# Short local identifiers stay intact rather than being assumed to be server IDs.
RESOURCE_ITEM_ID = re.compile(r"^(?:msg|rs|fc|ctc|cmp)_[A-Za-z0-9_-]{40,}$")


def digest(data):
    return hashlib.sha256(data).hexdigest()


def emit(value):
    print(json.dumps(value, ensure_ascii=False), flush=True)


def private_write(path, data):
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "wb") as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())


def dictionaries(value):
    if isinstance(value, dict):
        yield value
        for child in value.values():
            yield from dictionaries(child)
    elif isinstance(value, list):
        for child in value:
            yield from dictionaries(child)


def peer_key(item):
    metadata = item.get("internal_chat_message_metadata_passthrough") or {}
    return item.get("author"), item.get("recipient"), metadata.get("turn_id")


def has_plaintext_peer_payload(item):
    """A peer MESSAGE may finish without a separate FINAL_ANSWER after interruption."""
    if item.get("type") != "agent_message" or not item.get("author") or not item.get("recipient"):
        return False
    for part in item.get("content", []):
        if not isinstance(part, dict) or part.get("type") not in {"input_text", "text"}:
            continue
        text = part.get("text")
        if not isinstance(text, str):
            continue
        text = text.replace("\r\n", "\n").strip()
        header, separator, payload = text.partition("\nPayload:\n")
        lines = header.splitlines()
        if not separator or not payload.strip() or lines[0] not in {
                "Message Type: MESSAGE", "Message Type: FINAL_ANSWER"}:
            continue
        if any(not line.startswith(("Task name: ", "Sender: ")) for line in lines[1:]):
            continue
        if any(line.startswith("Sender: ") and line[len("Sender: "):] != item["author"] for line in lines[1:]):
            continue
        return True
    return False


def plaintext_peer_finals(records):
    keys = set()
    for item in dictionaries(records):
        if item.get("type") != "agent_message":
            continue
        content = item.get("content", [])
        if any(part.get("type") == "encrypted_content" for part in content):
            continue
        text = "\n".join(part.get("text", "") for part in content)
        if "Message Type: FINAL_ANSWER\n" in text and "Payload:\n" in text:
            if text.split("Payload:\n", 1)[1].strip():
                keys.add(peer_key(item))
    return keys


def sanitize(value, counts, peer_finals):
    if isinstance(value, list):
        return [sanitize(child, counts, peer_finals) for child in value]
    if not isinstance(value, dict):
        return value
    result = dict(value)
    if result.get("encrypted_content"):
        if result.get("type") == "compaction":
            if set(result) - {"type", "id", "encrypted_content"}:
                raise RuntimeError("加密压缩检查点的结构发生变化，停止自动修复。")
            counts["encrypted_compaction_records_preserved"] += 1
            return result
        if result.get("type") != "reasoning":
            raise RuntimeError("发现未知加密记录，停止自动修复。")
        result["encrypted_content"] = None
        counts["reasoning_ciphertexts_cleared"] += 1
    content = result.get("content")
    if isinstance(content, list):
        keep = [i for i, part in enumerate(content) if not (
            isinstance(part, dict) and part.get("type") == "encrypted_content"
        )]
        if len(keep) != len(content):
            if result.get("type") != "agent_message" or not (
                    has_plaintext_peer_payload(result) or peer_key(result) in peer_finals):
                raise RuntimeError("加密消息既无完整明文正文，也无对应明文最终结论，停止修复以保留原内容。")
            result["content"] = [content[i] for i in keep]
            counts["encrypted_peer_parts_removed"] += len(content) - len(keep)
            metadata = result.get("internal_chat_message_metadata_passthrough")
            if isinstance(metadata, dict) and isinstance(metadata.get("content_item_metadata"), list):
                parts = metadata["content_item_metadata"]
                if len(parts) != len(content):
                    raise RuntimeError("加密消息与其元数据长度不匹配，停止修复。")
                result["internal_chat_message_metadata_passthrough"] = {
                    **metadata, "content_item_metadata": [parts[i] for i in keep]
                }
    return {key: sanitize(child, counts, peer_finals) for key, child in result.items()}


def prepare(data, thread_id):
    lines = data.splitlines(keepends=True)
    records = [json.loads(line) for line in lines]
    identities = [record["payload"].get("id") for record in records if record.get("type") == "session_meta"]
    if identities != [thread_id]:
        raise RuntimeError("会话文件身份不匹配，停止修复。")
    finals = plaintext_peer_finals(records)
    counts = collections.Counter()
    output = []
    for line, original in zip(lines, records):
        cleaned = sanitize(original, counts, finals)
        original_text = [item["text"] for item in dictionaries(original) if isinstance(item.get("text"), str)]
        cleaned_text = [item["text"] for item in dictionaries(cleaned) if isinstance(item.get("text"), str)]
        if original_text != cleaned_text:
            raise RuntimeError("可读文本发生变化，停止修复。")
        payload = original.get("payload", {})
        if original.get("type") == "response_item" and payload.get("type") in TOOL_TYPES:
            if original != cleaned:
                raise RuntimeError("工具记录发生变化，停止修复。")
            counts["tool_records_preserved"] += 1
        if original.get("type") == "compacted":
            for field in ["message", "replacement_history", "retained_context"]:
                if payload.get(field) != cleaned["payload"].get(field):
                    raise RuntimeError("压缩后的主要上下文发生变化，停止修复。")
            counts["compaction_checkpoints_preserved"] += 1
        if original == cleaned:
            output.append(line)
        else:
            counts["changed_records"] += 1
            output.append((json.dumps(cleaned, ensure_ascii=False, separators=(",", ":")) + "\n").encode())
    candidate = b"".join(output)
    for line in candidate.splitlines():
        parsed = json.loads(line)
        if any(item.get("encrypted_content") and item.get("type") != "compaction"
               for item in dictionaries(parsed)):
            raise RuntimeError("候选记录仍含未知密文，停止修复。")
    if len(candidate.splitlines()) != len(records):
        raise RuntimeError("会话记录数量发生变化，停止修复。")
    latest_turn = next((record["payload"].get("turn_id") for record in reversed(records)
                        if record.get("type") == "event_msg"
                        and record["payload"].get("type") in {"task_complete", "turn_aborted"}), None)
    return candidate, dict(counts), latest_turn


def prepare_resource_ids(data, thread_id):
    """Remove old IDs and empty reasoning lookups, preserving content and ciphertext."""
    lines = data.splitlines(keepends=True)
    records = [json.loads(line) for line in lines]
    identities = [record["payload"].get("id") for record in records
                  if record.get("type") == "session_meta"]
    if identities != [thread_id]:
        raise RuntimeError("会话文件身份不匹配，停止修复。")
    counts = collections.Counter()
    checkpoint_index = max((i for i, record in enumerate(records)
                            if record.get("type") == "compacted"), default=-1)

    def clean_item(item, drop_empty=False):
        if not isinstance(item, dict):
            return item
        empty_reasoning = (
            item.get("type") == "reasoning" and not item.get("summary")
            and not item.get("content") and not item.get("encrypted_content")
            and not (set(item) - {
                "type", "id", "summary", "content", "encrypted_content",
                "internal_chat_message_metadata_passthrough",
            })
        )
        if drop_empty and empty_reasoning:
            counts["empty_reasoning_placeholders_removed"] += 1
            return None
        identifier = item.get("id")
        if (item.get("type") in RESOURCE_ID_TYPES and isinstance(identifier, str)
                and RESOURCE_ITEM_ID.fullmatch(identifier)):
            counts["server_item_ids_cleared"] += 1
            counts["ids_cleared_from_" + item["type"]] += 1
            return {**item, "id": None}
        return item

    output = []
    for index, (line, original) in enumerate(zip(lines, records)):
        cleaned = original
        if original.get("type") == "response_item":
            payload = clean_item(original["payload"], drop_empty=index > checkpoint_index)
            if payload is None:
                counts["empty_reasoning_records_removed"] += 1
                continue
            cleaned = {**original, "payload": payload}
        elif original.get("type") == "compacted":
            payload = dict(original["payload"])
            for field in ["replacement_history", "guardian_history"]:
                if isinstance(payload.get(field), list):
                    items = [clean_item(item, drop_empty=index == checkpoint_index)
                             for item in payload[field]]
                    keep = [i for i, item in enumerate(items) if item is not None]
                    if field == "replacement_history" and len(keep) != len(items):
                        metadata = payload.get("replacement_history_metadata")
                        if metadata is not None:
                            if not isinstance(metadata, list) or len(metadata) != len(items):
                                raise RuntimeError("主要上下文与元数据长度不匹配，停止修复。")
                            payload["replacement_history_metadata"] = [metadata[i] for i in keep]
                    payload[field] = [items[i] for i in keep]
            cleaned = {**original, "payload": payload}
            for field in ["message", "retained_context"]:
                if original["payload"].get(field) != payload.get(field):
                    raise RuntimeError("压缩后的主要上下文发生变化，停止修复。")
            counts["compaction_checkpoints_preserved"] += 1
        original_text = [item["text"] for item in dictionaries(original)
                         if isinstance(item.get("text"), str)]
        cleaned_text = [item["text"] for item in dictionaries(cleaned)
                        if isinstance(item.get("text"), str)]
        if original_text != cleaned_text:
            raise RuntimeError("可读文本发生变化，停止修复。")
        for key in ["encrypted_content", "call_id"]:
            if [item[key] for item in dictionaries(original)
                if key in item and (key != "encrypted_content" or item[key])] != [
                item[key] for item in dictionaries(cleaned)
                if key in item and (key != "encrypted_content" or item[key])
            ]:
                raise RuntimeError("密文或工具调用关系发生变化，停止修复。")
        if [{key: value for key, value in item.items() if key != "id"}
            for item in dictionaries(original) if item.get("type") == "compaction"] != [
            {key: value for key, value in item.items() if key != "id"}
            for item in dictionaries(cleaned) if item.get("type") == "compaction"
        ]:
            raise RuntimeError("加密压缩检查点发生变化，停止修复。")
        if original == cleaned:
            output.append(line)
        else:
            counts["changed_records"] += 1
            output.append((json.dumps(cleaned, ensure_ascii=False, separators=(",", ":")) + "\n").encode())
    candidate = b"".join(output)
    if len(candidate.splitlines()) != len(records) - counts["empty_reasoning_records_removed"]:
        raise RuntimeError("会话记录数量发生变化，停止修复。")
    candidate_records = [json.loads(line) for line in candidate.splitlines()]
    for key in ["text", "call_id", "encrypted_content"]:
        before = [item[key] for item in dictionaries(records)
                  if key in item and (key != "encrypted_content" or item[key])]
        after = [item[key] for item in dictionaries(candidate_records)
                 if key in item and (key != "encrypted_content" or item[key])]
        if before != after:
            raise RuntimeError("可读文本、调用关系或压缩密文发生变化，停止修复。")
    counts["encrypted_compaction_records_preserved"] = sum(
        1 for item in dictionaries(records)
        if item.get("type") == "compaction" and item.get("encrypted_content")
    )
    latest_turn = next((record["payload"].get("turn_id") for record in reversed(records)
                        if record.get("type") == "event_msg"
                        and record["payload"].get("type") in {"task_complete", "turn_aborted"}), None)
    return candidate, dict(counts), latest_turn


def history_line(line, original, cleaned, preserve_layout=False):
    if original == cleaned:
        return line
    encoded = json.dumps(cleaned, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if not preserve_layout:
        return encoded + b"\n"
    newline = b"\r\n" if line.endswith(b"\r\n") else b"\n" if line.endswith(b"\n") else b""
    padding = len(line) - len(newline) - len(encoded)
    if padding < 0:
        raise RuntimeError("修复后的分页记录比原记录更长，无法保留字节偏移；未写入历史。")
    return encoded + b" " * padding + newline


def prepare_combined(data, thread_id, preserve_layout=False, lineage=False):
    """Change only known history item fields, never descend into tool payloads."""
    lines = data.splitlines(keepends=True)
    records = [json.loads(line) for line in lines]
    identities = [record["payload"].get("id") for record in records
                  if record.get("type") == "session_meta"]
    if not identities or any(identity != thread_id for identity in identities) or (not lineage and len(identities) != 1):
        raise RuntimeError("会话文件身份不匹配，停止修复。")
    checkpoint_index = max((i for i, record in enumerate(records)
                            if record.get("type") == "compacted"), default=-1)

    def history_items(rows):
        for record in rows:
            if record.get("type") == "response_item":
                yield record["payload"]
            elif record.get("type") == "compacted":
                for field in ["replacement_history", "guardian_history"]:
                    items = record["payload"].get(field)
                    if isinstance(items, list):
                        yield from items

    finals = set()
    for item in history_items(records):
        if not isinstance(item, dict) or item.get("type") != "agent_message":
            continue
        content = item.get("content", [])
        if not isinstance(content, list) or any(not isinstance(part, dict) for part in content):
            raise RuntimeError("代理消息结构发生变化，停止自动修复。")
        if any(part.get("type") == "encrypted_content" for part in content):
            continue
        text = "\n".join(part.get("text", "") for part in content)
        if "Message Type: FINAL_ANSWER\n" in text and "Payload:\n" in text and text.split("Payload:\n", 1)[1].strip():
            finals.add(peer_key(item))

    counts = collections.Counter()

    def clean_item(item, drop_empty):
        if not isinstance(item, dict):
            raise RuntimeError("历史项结构发生变化，停止自动修复。")
        result = dict(item)
        kind = item.get("type")
        if kind == "item_reference":
            raise RuntimeError("历史包含仅有 ID 的 item_reference，无法确认其完整内容；停止自动修复，避免丢失上下文。请提供完整错误和检查报告。")
        identifier = result.get("id")
        if kind in RESOURCE_ID_TYPES and isinstance(identifier, str) and RESOURCE_ITEM_ID.fullmatch(identifier):
            result["id"] = None
            counts["server_item_ids_cleared"] += 1
            counts["ids_cleared_from_" + kind] += 1
        if item.get("encrypted_content"):
            if kind == "compaction":
                if set(item) - {"type", "id", "encrypted_content"}:
                    raise RuntimeError("加密压缩检查点的结构发生变化，停止自动修复。")
                counts["encrypted_compaction_records_preserved"] += 1
            elif kind == "reasoning" and isinstance(item["encrypted_content"], str):
                result["encrypted_content"] = None
                counts["reasoning_ciphertexts_cleared"] += 1
            else:
                raise RuntimeError("发现未知加密记录，停止自动修复。")
        content = result.get("content")
        if isinstance(content, list) and any(isinstance(part, dict) and part.get("type") == "encrypted_content" for part in content):
            if kind != "agent_message":
                raise RuntimeError("发现未知加密消息类型，停止自动修复。")
            if not (has_plaintext_peer_payload(item) or peer_key(item) in finals):
                # Do not discard an opaque message, or block independent resource-ID repairs.
                counts["encrypted_peer_parts_preserved"] += sum(part.get("type") == "encrypted_content" for part in content)
            else:
                keep = [i for i, part in enumerate(content) if part.get("type") != "encrypted_content"]
                result["content"] = [content[i] for i in keep]
                counts["encrypted_peer_parts_removed"] += len(content) - len(keep)
                metadata = item.get("internal_chat_message_metadata_passthrough")
                if isinstance(metadata, dict) and metadata.get("content_item_metadata") is not None:
                    parts = metadata["content_item_metadata"]
                    if not isinstance(parts, list) or len(parts) != len(content):
                        raise RuntimeError("加密消息与其元数据长度不匹配，停止修复。")
                    result["internal_chat_message_metadata_passthrough"] = {
                        **metadata, "content_item_metadata": [parts[i] for i in keep],
                    }
        allowed = {"id"}
        if kind == "reasoning":
            allowed.add("encrypted_content")
        if kind == "agent_message":
            allowed.update(["content", "internal_chat_message_metadata_passthrough"])
        if {k: v for k, v in item.items() if k not in allowed} != {k: v for k, v in result.items() if k not in allowed}:
            raise RuntimeError("历史项的内容发生变化，停止修复。")
        if kind in TOOL_TYPES:
            counts["tool_records_preserved"] += 1
        empty = (kind == "reasoning" and not result.get("summary") and not result.get("content")
                 and not result.get("encrypted_content") and not (set(result) - {
                     "type", "id", "summary", "content", "encrypted_content",
                     "internal_chat_message_metadata_passthrough",
                 }))
        if drop_empty and empty:
            counts["empty_reasoning_placeholders_removed"] += 1
            return None
        return result

    output = []
    for index, (line, original) in enumerate(zip(lines, records)):
        cleaned = original
        if original.get("type") == "response_item":
            payload = clean_item(original["payload"], index > checkpoint_index)
            if payload is None:
                if not preserve_layout:
                    counts["empty_reasoning_records_removed"] += 1
                    continue
                # A valid no-op consumes the same ordinal. Blank/deleted lines would leave
                # an unprojectable gap, even if padded to retain the original byte span.
                cleaned = {**original, "type": "event_msg", "payload": {"type": "token_count"}}
                counts["empty_reasoning_records_neutralized"] += 1
            else:
                cleaned = {**original, "payload": payload}
        elif original.get("type") == "compacted":
            payload = dict(original["payload"])
            for field in ["replacement_history", "guardian_history"]:
                if isinstance(payload.get(field), list):
                    items = [clean_item(item, index == checkpoint_index) for item in payload[field]]
                    keep = [i for i, item in enumerate(items) if item is not None]
                    metadata_key = field + "_metadata"
                    metadata = payload.get(metadata_key)
                    if metadata is not None:
                        if not isinstance(metadata, list) or len(metadata) != len(items):
                            raise RuntimeError("主要上下文与元数据长度不匹配，停止修复。")
                        payload[metadata_key] = [metadata[i] for i in keep]
                    payload[field] = [items[i] for i in keep]
            cleaned = {**original, "payload": payload}
            counts["compaction_checkpoints_preserved"] += 1
        if original == cleaned:
            output.append(line)
        else:
            counts["changed_records"] += 1
            output.append(history_line(line, original, cleaned, preserve_layout))
    candidate = b"".join(output)
    after = [json.loads(line) for line in candidate.splitlines()]
    if len(after) != len(records) - counts["empty_reasoning_records_removed"]:
        raise RuntimeError("会话记录数量发生变化，停止修复。")
    for key in ["text", "call_id"]:
        if [item[key] for item in dictionaries(records) if key in item] != [item[key] for item in dictionaries(after) if key in item]:
            raise RuntimeError("可读文本或工具调用关系发生变化，停止修复。")
    for kind in TOOL_TYPES | {"compaction"}:
        before_items = [{k: v for k, v in item.items() if k != "id"}
                        for item in history_items(records) if item.get("type") == kind]
        after_items = [{k: v for k, v in item.items() if k != "id"}
                       for item in history_items(after) if item.get("type") == kind]
        if before_items != after_items:
            raise RuntimeError("工具记录或加密压缩检查点发生变化，停止修复。")
    latest_turn = next((record["payload"].get("turn_id") for record in reversed(records)
                        if record.get("type") == "event_msg"
                        and record["payload"].get("type") in {"task_complete", "turn_aborted"}), None)
    return candidate, dict(counts), latest_turn


def history_path_label(home, path):
    home = Path(home).absolute()
    for root in [home]:
        try:
            return str(Path(path).relative_to(root))
        except ValueError:
            continue
    try:
        return str(Path(path).relative_to(home.resolve()))
    except (OSError, ValueError):
        return str(path)


def scoped_history_path(home, value):
    """Reject links below CODEX_HOME; the home directory itself may be a link."""
    home_alias = Path(home).expanduser().absolute()
    real_home = discovery.resolve_home(home_alias)
    path = Path(value).expanduser()
    if not path.is_absolute():
        path = home_alias / path
    path = Path(os.path.abspath(str(path)))
    roots = [real_home / "sessions", real_home / "archived_sessions"]
    if path.suffix != ".jsonl":
        raise RuntimeError("仅支持所选 CODEX_HOME 的 sessions / archived_sessions 中的 JSONL 会话。")
    # A database can store either spelling of a linked home. Infer an alternate
    # root only outside the selected home, never from a link nested beneath it.
    root = next((candidate for candidate in [home_alias, real_home]
                 if candidate in path.parents), None)
    if root is None:
        root = next((candidate.parent for candidate in reversed(path.parents)
                     if candidate.name in {"sessions", "archived_sessions"}
                     and discovery.resolve_home(candidate.parent) == real_home), None)
    if root is None or path.relative_to(root).parts[0] not in {"sessions", "archived_sessions"}:
        raise RuntimeError("仅支持所选 CODEX_HOME 的 sessions / archived_sessions 中的 JSONL 会话。")
    # Check parents first: even lstat(file) would traverse a linked parent.
    component = root
    for name in path.relative_to(root).parts:
        component = component / name
        if discovery.link(component):
            raise RuntimeError("会话路径包含符号链接或重解析点，停止修复。")
    try:
        resolved = path.resolve(strict=True)
    except (OSError, RuntimeError):
        raise RuntimeError("会话记录不是普通文件，停止修复。")
    if not any(root in resolved.parents for root in roots) or resolved.suffix != ".jsonl" or not resolved.is_file():
        raise RuntimeError("会话记录不是普通文件，停止修复。")
    return resolved


class HistoryPlan:
    """A bounded lineage snapshot; changes retain every physical record's byte span."""
    def __init__(self, home, source, thread_id, prepare_history=prepare_combined):
        self.home, self.thread_id = discovery.resolve_home(home), thread_id
        self.segments = []
        self.lock_ids = {thread_id}
        path, cutoff, seen = scoped_history_path(self.home, source), None, set()
        while True:
            if len(self.segments) >= 64 or path in seen:
                raise RuntimeError("分页历史继承链循环或超过 64 段，停止修复。")
            seen.add(path)
            before = backups.metadata(path.stat())
            if sum(len(segment["original"]) for segment in self.segments) + before[3] > 512 * 1024 * 1024:
                raise RuntimeError("会话继承链超过 512 MiB，停止自动修复。")
            raw = path.read_bytes()
            if backups.metadata(path.stat()) != before:
                raise RuntimeError("会话在读取时发生变化，请重新检查。")
            lines = raw.splitlines(keepends=True)
            if not lines:
                raise RuntimeError("会话分段为空，停止修复。")
            first = json.loads(lines[0])
            meta = first.get("payload") or {}
            if first.get("type") != "session_meta" or meta.get("id") != thread_id:
                raise RuntimeError("继承段属于其他会话或身份不匹配，停止自动修复。")
            base = meta.get("history_base")
            paginated = meta.get("history_mode") == "paginated" or base is not None or "ordinal" in first
            if paginated and prepare_history is not prepare_combined:
                raise RuntimeError("分页历史仅支持合并修复，以保留序号和字节偏移。")
            if base is not None:
                if (not isinstance(base, dict) or set(base) != {"thread_id", "end_ordinal_exclusive", "end_byte_offset"}
                        or any(type(base[key]) is not int or base[key] <= 0 for key in ["end_ordinal_exclusive", "end_byte_offset"])):
                    raise RuntimeError("history_base 分页边界结构无效，停止修复。")
                try:
                    base_id = str(uuid.UUID(base["thread_id"]))
                except (ValueError, TypeError, AttributeError):
                    raise RuntimeError("history_base 来源标识无效，停止修复。")
                if base_id != base["thread_id"]:
                    raise RuntimeError("history_base 来源标识无效，停止修复。")
            end = len(raw) if cutoff is None else cutoff["end_byte_offset"]
            if end > len(raw) or end <= 0 or (paginated and raw[end - 1:end] != b"\n"):
                raise RuntimeError("history_base 字节边界越界或不在完整记录结尾，停止修复。")
            prefix = raw[:end]
            if paginated:
                ordinals = [json.loads(line).get("ordinal") for line in prefix.splitlines()]
                start = base["end_ordinal_exclusive"] if base is not None else 0
                if (not ordinals or ordinals[0] != start or any(type(n) is not int or n < 0 for n in ordinals)
                        or any(a >= b for a, b in zip(ordinals, ordinals[1:]))):
                    raise RuntimeError("分页历史序号缺失、重复或倒序，停止修复。")
                if cutoff is not None and ordinals[-1] + 1 != cutoff["end_ordinal_exclusive"]:
                    raise RuntimeError("history_base 序号和字节边界不匹配，停止修复。")
            self.segments.append({"path": path, "original": raw, "end": end, "paginated": paginated})
            physical = re.search(r"([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$", path.name)
            if physical:
                self.lock_ids.add(physical[1])
            if base is None:
                break
            self.lock_ids.add(base_id)
            # Codex continuation filenames end in their physical history ID. Do not
            # select a newer file merely because it contains the logical thread UUID.
            matches = list(discovery.history_files(self.home, base_id))
            if len(matches) != 1:
                raise RuntimeError("无法唯一定位 history_base 来源分段，停止修复。")
            path, cutoff = scoped_history_path(self.home, matches[0]), base
        self.segments.reverse()
        self.preserve_layout = any(segment["paginated"] for segment in self.segments)
        if sum(len(segment["original"]) for segment in self.segments) > 512 * 1024 * 1024:
            raise RuntimeError("会话继承链超过 512 MiB，停止自动修复。")
        effective = b"".join(segment["original"][:segment["end"]] for segment in self.segments)
        if self.preserve_layout:
            candidate, self.counts, self.latest_turn = prepare_combined(
                effective, thread_id, preserve_layout=True, lineage=True)
            offset = 0
            for segment in self.segments:
                end = offset + segment["end"]
                segment["candidate"] = candidate[offset:end] + segment["original"][segment["end"]:]
                offset = end
            if len(candidate) != len(effective):
                raise RuntimeError("分页候选历史的字节长度发生变化，停止修复。")
        else:
            candidate, self.counts, self.latest_turn = prepare_history(effective, thread_id)
            self.segments[0]["candidate"] = candidate
        self.source = self.segments[-1]["path"]
        self.original = self.segments[-1]["original"]
        self.candidate = self.segments[-1]["candidate"]

    @property
    def changed(self):
        return any(segment["original"] != segment["candidate"] for segment in self.segments)

    def fingerprint(self, key):
        if len(self.segments) == 1:
            return digest(self.segments[0][key])
        return digest(json.dumps([[history_path_label(self.home, segment["path"]), digest(segment[key]), segment["end"]]
                                  for segment in self.segments], separators=(",", ":")).encode())

    def report_fields(self):
        if not self.preserve_layout:
            return {}
        return {"history_segments": len(self.segments), "history_byte_offsets_preserved": True,
                "history_files": [{"path": history_path_label(self.home, segment["path"]),
                                   "source_sha256": digest(segment["original"]),
                                   "candidate_sha256": digest(segment["candidate"]),
                                   "inherited_bytes": segment["end"],
                                   "backup_original": "original-rollout.jsonl" if i == len(self.segments) - 1 else "original-segment-%04d.jsonl" % i,
                                   "backup_candidate": "sanitized-rollout.jsonl" if i == len(self.segments) - 1 else "sanitized-segment-%04d.jsonl" % i}
                                  for i, segment in enumerate(self.segments)]}

    def require_unchanged(self):
        for segment in self.segments:
            if scoped_history_path(self.home, segment["path"]) != segment["path"] or segment["path"].read_bytes() != segment["original"]:
                raise RuntimeError("会话继承链在检查后发生变化，未继续写入；请重新检查。")


def resolve_thread(codex_home, supplied):
    return discovery.resolve(codex_home, supplied)


def loaded_ids(rpc):
    cursor = None
    while True:
        page = rpc.call("thread/loaded/list", {"cursor": cursor})
        yield from page["data"]
        cursor = page.get("nextCursor")
        if not cursor:
            return


def require_idle(rpc):
    for identifier in loaded_ids(rpc):
        thread = rpc.call("thread/read", {"threadId": identifier, "includeTurns": False})["thread"]
        if thread["status"]["type"] not in {"idle", "systemError"}:
            raise RuntimeError(f"会话 {identifier} 正在执行或等待操作；请先暂停或等待完成。")
        terminals = rpc.call("thread/backgroundTerminals/list", {"threadId": identifier})
        if terminals.get("data") or terminals.get("nextCursor"):
            raise RuntimeError(f"会话 {identifier} 存在后台终端；请先处理完再修复。")


def daemon_binary(codex_home):
    metadata = json.loads((codex_home / "app-server-daemon/daemon.pid").read_text())
    process = Path("/proc") / str(int(metadata["pid"]))
    command = (process / "cmdline").read_bytes().split(b"\0")
    if b"app-server" not in command or b"--managed-daemon" not in command:
        raise RuntimeError("当前服务不是已知的 Codex managed daemon，停止自动修复。")
    executable = (process / "exe").resolve(strict=True)
    if not executable.is_file():
        raise RuntimeError("无法定位当前 Codex 后台服务版本。")
    return executable


def backup_data(codex_home, source, original, candidate, report, locked=False, history=None):
    root = backups.ensure_root(codex_home)
    if not locked:
        with backups.cleanup_lock(root):
            return backup_data(codex_home, source, original, candidate, report, locked=True, history=history)
    segments = history.segments if history is not None else [{"original": original, "candidate": candidate}]
    required = sum(len(item["original"]) + len(item["candidate"]) for item in segments)
    required += max(len(item["candidate"]) for item in segments) + 1024 * 1024
    files = [path for pattern in ["session_index.jsonl", "state_*.sqlite*", "thread_history_*.sqlite*"] for path in codex_home.glob(pattern)]
    for path in files:
        if discovery.link(path) or not path.is_file():
            raise RuntimeError("备份来源不是普通文件，停止修复。")
        required += path.stat().st_size * 2
    if shutil.disk_usage(str(codex_home)).free < required:
        raise RuntimeError("磁盘可用空间不足以完成备份和原子替换，未写入历史或替换原备份。")
    previous = backups.enforce_single_locked(codex_home, report["thread_id"])
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ")
    destination = root / (stamp + "-" + report["thread_id"])
    pending = root / (".pending-" + destination.name)
    pending.mkdir(mode=0o700)
    promoted = False
    try:
        private_write(pending / "original-rollout.jsonl", original)
        private_write(pending / "sanitized-rollout.jsonl", candidate)
        if history is not None:
            history.require_unchanged()
            for i, segment in enumerate(history.segments[:-1]):
                private_write(pending / ("original-segment-%04d.jsonl" % i), segment["original"])
                private_write(pending / ("sanitized-segment-%04d.jsonl" % i), segment["candidate"])
        index = codex_home / "session_index.jsonl"
        if index.exists():
            private_write(pending / index.name, index.read_bytes())
        for pattern in ["state_*.sqlite", "thread_history_*.sqlite"]:
            for database in sorted(codex_home.glob(pattern)):
                target = pending / database.name
                private_write(target, b"")
                with contextlib.closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=5)) as reader:
                    with contextlib.closing(sqlite3.connect(str(target))) as writer:
                        deadline = time.monotonic() + 30
                        def progress(status, remaining, total):
                            if time.monotonic() > deadline:
                                raise RuntimeError("数据库备份超时，保留原会话与原备份。")
                        reader.backup(writer, pages=256, progress=progress)
                # Windows _commit requires a writable descriptor, even after SQLite closes.
                with target.open("r+b") as stream:
                    os.fsync(stream.fileno())
                emit({"备份完成": database.name})
        report.update(source=str(source), backup_directory=str(destination), backup_complete=True)
        save_report(pending, report)
        backups.sync_directory(pending)
        os.rename(pending, destination)
        promoted = True
        backups.sync_directory(root)
        rotated = backups.enforce_single_locked(codex_home, report["thread_id"], preserve=destination.name)
        report["backup_retention"] = {
            "keepPerSession": 1, "remainingForSession": 1,
            "deletedCount": previous["deletedCount"] + rotated["deletedCount"],
            "deletedBytes": previous["deletedBytes"] + rotated["deletedBytes"],
        }
        save_report(destination, report)
    except BaseException:
        if not promoted:
            report.pop("backup_directory", None)
            report.pop("backup_complete", None)
            backups.discard_pending(root, pending)
        raise
    return destination


def save_report(destination, report):
    path = destination / "report.json"
    temporary = destination / ("report-" + uuid.uuid4().hex + ".tmp")
    try:
        private_write(temporary, (json.dumps(report, ensure_ascii=False, indent=2) + "\n").encode())
        os.replace(temporary, path)
        backups.sync_directory(destination)
    finally:
        if temporary.exists():
            temporary.unlink()


def run_daemon(binary, action, codex_home):
    environment = dict(os.environ, CODEX_HOME=str(codex_home))
    result = subprocess.run([str(binary), "app-server", "daemon", action],
                            env=environment, capture_output=True, timeout=30)
    if result.returncode:
        raise RuntimeError(f"Codex daemon {action} 失败（exit {result.returncode}）。")
    emit({"后台服务": action})


def apply_repair(codex_home, thread_id, source, original, candidate, report, destination, history=None):
    if fcntl is None:
        raise RuntimeError("写入修复仅支持 Linux Codex managed daemon。")
    with CodexRpc(codex_home) as rpc:
        require_idle(rpc)
        metadata = rpc.call("thread/read", {"threadId": thread_id, "includeTurns": False})["thread"]
        if Path(metadata["path"]).resolve() != source:
            raise RuntimeError("会话已切换到新记录文件；请重新运行检查。")
    binary = daemon_binary(codex_home)
    config = codex_home / "config.toml"
    config_before = config.read_bytes() if config.exists() else None
    if report.get("configuration_sha256") and digest(config_before or b"") != report["configuration_sha256"]:
        raise RuntimeError("中转配置在检查后发生变化，停止写入，请重新检查。")
    restart_needed = False
    temporary = None
    try:
        restart_needed = True
        run_daemon(binary, "stop", codex_home)
        with contextlib.ExitStack() as stack:
            for identifier in sorted(history.lock_ids if history is not None else {thread_id}):
                lock_path = codex_home / "thread-writer-locks" / (identifier + ".lock")
                descriptor = os.open(lock_path, os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
                lock = stack.enter_context(os.fdopen(descriptor, "r+b"))
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if history is not None:
                history.require_unchanged()
            elif digest(source.read_bytes()) != digest(original):
                raise RuntimeError("会话在备份后发生变化，已停止写入；请重新检查。")
            if (config.read_bytes() if config.exists() else None) != config_before:
                raise RuntimeError("中转配置在检查后发生变化，已停止写入；请重新检查。")
            segments = history.segments if history is not None else [{"path": source, "original": original, "candidate": candidate}]
            changed = [segment for segment in segments if segment["original"] != segment["candidate"]]
            applied_files = []
            for segment in changed:
                target = segment["path"]
                if target.read_bytes() != segment["original"]:
                    raise RuntimeError("会话分段在备份后发生变化，已停止后续写入；请重新检查。")
                temporary = target.with_name(target.name + ".repair-" + uuid.uuid4().hex)
                private_write(temporary, segment["candidate"])
                os.chmod(temporary, stat.S_IMODE(target.stat().st_mode))
                os.replace(temporary, target)
                temporary = None
                applied_files.append(history_path_label(codex_home, target))
                report.update(applied=True, applied_files=applied_files, partial_apply=len(applied_files) != len(changed))
                # Persist partial progress before operations that can fail after replacement.
                save_report(destination, report)
                descriptor = os.open(target.parent, os.O_DIRECTORY)
                try:
                    os.fsync(descriptor)
                finally:
                    os.close(descriptor)
            report["configuration_unchanged"] = (config.read_bytes() if config.exists() else None) == config_before
            save_report(destination, report)
    finally:
        try:
            if temporary is not None and temporary.exists():
                temporary.unlink()
        finally:
            if restart_needed:
                run_daemon(binary, "start", codex_home)
    if report.get("archived"):
        report["reload_required"] = True
        save_report(destination, report)
        return
    with CodexRpc(codex_home, timeout=30) as rpc:
        resumed = rpc.call("thread/resume", {"threadId": thread_id, "excludeTurns": True})["thread"]
        if resumed["id"] != thread_id:
            raise RuntimeError("恢复后的会话 ID 不匹配。")
        report["resumed_thread_id"] = resumed["id"]
        report["resumed_status"] = resumed["status"]
        save_report(destination, report)


def verify(codex_home, thread_id, expected_turn):
    with CodexRpc(codex_home, timeout=55) as rpc:
        require_idle(rpc)
        page = rpc.call("thread/turns/list", {
            "threadId": thread_id, "limit": 1, "sortDirection": "desc",
        })
        turns = page.get("data", [])
        if not turns or turns[0].get("status") not in {"completed", "failed", "interrupted"}:
            raise RuntimeError("无法确认最后已结束轮次，未发送验证请求。")
        expected_turn = turns[0].get("id")
        if not expected_turn:
            raise RuntimeError("无法确认最后一轮 ID，未发送验证请求。")
        result = rpc.call("thread/sample", {
            "threadId": thread_id, "expectedTurnId": expected_turn, "effort": "low",
            "prompt": "Connection-repair diagnostic only. Reply exactly OK. Do not continue the project task. Do not call tools.",
        })
        if (result.get("text") or "").strip() != "OK":
            raise RuntimeError("验证请求未返回预期的 OK；需要人工检查。")
        return result


def main():
    if sys.version_info < (3, 7):
        raise RuntimeError("Python 3.7 or newer is required on the server.")
    parser = argparse.ArgumentParser(description="合并修复旧 ID、推理密文与空推理项，保留原会话；默认只检查。")
    parser.add_argument("thread", help="会话名称或 UUID，例如 sample-session")
    parser.add_argument("--codex-home", type=Path,
                        default=Path(os.environ.get("CODEX_HOME", str(Path.home() / ".codex"))))
    parser.add_argument("--apply", action="store_true", help="备份并替换旧备份后修复，每会话最多一份；会短暂重载后台")
    parser.add_argument("--verify", action="store_true", help="修复后通过原会话发起一次真实 API 验证请求（按历史上下文计费）")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--combined", action="store_true", help="合并处理三类兼容问题（默认）")
    modes.add_argument("--reasoning-ciphertexts", action="store_true", help="旧版独立推理密文模式")
    modes.add_argument("--resource-ids", action="store_true",
                        help="用于 Azure different resource 错误：清除旧 ID 与无内容的推理占位项，完整保留密文")
    parser.add_argument("--expected-sha256", help="仅在当前记录与面板检查时相同的情况下修复")
    parser.add_argument("--expected-config-sha256")
    parser.add_argument("--expected-home-sha256")
    arguments = parser.parse_args()
    if arguments.verify and not arguments.apply:
        parser.error("--verify 需要与 --apply 一起使用")
    codex_home_argument = arguments.codex_home.expanduser().absolute()
    codex_home = discovery.resolve_home(codex_home_argument)
    home_hash = digest(str(codex_home).encode("utf-8"))
    config = codex_home / "config.toml"
    config_hash = digest(config.read_bytes() if config.exists() else b"")
    if (arguments.expected_home_sha256 and arguments.expected_home_sha256 != home_hash or
            arguments.expected_config_sha256 and arguments.expected_config_sha256 != config_hash):
        raise RuntimeError("会话目录或中转配置在检查后发生变化，未备份或写入；请重新检查。")
    thread_id = resolve_thread(codex_home, arguments.thread)
    with CodexRpc(codex_home) as rpc:
        metadata = rpc.call("thread/read", {"threadId": thread_id, "includeTurns": False})["thread"]
    if metadata["id"] != thread_id or not metadata.get("path"):
        raise RuntimeError("无法定位原会话记录。")
    source = scoped_history_path(codex_home_argument, metadata["path"])
    is_archived = discovery.archived(codex_home, thread_id, source)
    if is_archived and arguments.verify:
        raise RuntimeError("归档会话支持检查与修复；API 验证需要先在 Codex 中恢复会话。")
    prepare_history = prepare_resource_ids if arguments.resource_ids else prepare if arguments.reasoning_ciphertexts else prepare_combined
    history = HistoryPlan(codex_home, source, thread_id, prepare_history)
    original, candidate, counts, latest_turn = history.original, history.candidate, history.counts, history.latest_turn
    if arguments.expected_sha256 and history.fingerprint("original") != arguments.expected_sha256:
        raise RuntimeError("会话在检查后发生变化，未备份或写入；请重新检查。")
    report = {
        "thread_id": thread_id, "name": metadata.get("name"), "counts": counts,
        "source_sha256": history.fingerprint("original"), "candidate_sha256": history.fingerprint("candidate"),
        "all_readable_text_preserved": True, "applied": False,
        "mode": "resource_item_ids" if arguments.resource_ids else "reasoning_ciphertexts" if arguments.reasoning_ciphertexts else "combined",
        "all_ciphertexts_preserved": bool(arguments.resource_ids),
        "compaction_ciphertexts_preserved": True, "tool_records_preserved": True,
        "verification": "not_requested",
        "configuration_sha256": config_hash, "codex_home_sha256": home_hash,
        "archived": is_archived,
        **history.report_fields(),
    }
    emit(report)
    if not history.changed:
        if arguments.apply and backups.backup_root(codex_home).exists():
            with CodexRpc(codex_home) as rpc:
                require_idle(rpc)
            with backups.cleanup_lock(backups.backup_root(codex_home)):
                cleaned = backups.enforce_single_locked(codex_home, thread_id)
                report["backup_retention"] = {**cleaned, "keepPerSession": 1}
            emit(report)
        emit({"结果": "没有需要修复的已知历史项；不会写入历史、重载服务或调用模型。"})
        return
    if not arguments.apply:
        emit({"结果": "仅完成检查。出现对应历史兼容错误时，可使用 --apply 一次修复。"})
        return
    with CodexRpc(codex_home) as rpc:
        require_idle(rpc)
    with backups.cleanup_lock(backups.ensure_root(codex_home)):
        try:
            history.require_unchanged()
            options = {"history": history} if history.preserve_layout else {}
            destination = backup_data(codex_home, source, original, candidate, report, locked=True, **options)
            emit({"备份目录": str(destination)})
            apply_repair(codex_home, thread_id, source, original, candidate, report, destination, **options)
            if arguments.verify:
                report["verification"] = "pending"
                save_report(destination, report)
                emit({"验证": "正在通过原会话和当前中转发送一次 API 请求。"})
                report["validation"] = verify(codex_home, thread_id, latest_turn)
                report["verification"] = "passed"
                save_report(destination, report)
            emit(report)
            emit({"结果": "原会话已修复并重新加载。", "会话ID": thread_id, "报告": str(destination / "report.json")})
        except BaseException as error:
            if report["verification"] == "pending":
                report["verification"] = "failed"
            report["error"] = str(error)
            try:
                if report.get("backup_directory"):
                    save_report(Path(report["backup_directory"]), report)
            finally:
                emit(report)
            raise


if __name__ == "__main__":
    try:
        main()
    except (Exception, KeyboardInterrupt) as error:
        print("停止：" + str(error), file=sys.stderr)
        sys.exit(1)
