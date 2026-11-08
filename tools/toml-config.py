"""Parse full TOML, changing only statements that contain managed values.

Python 3.11 uses tomllib; older installations use the bundled Tomli source.
No installation or network access is needed. Unrelated text stays verbatim.
"""
import copy
import datetime
import importlib.util
import json
import math
import os
import sys


def parser():
    try:
        import tomllib
        return tomllib
    except ImportError:
        name = "_magpie_tomli"
        if name not in sys.modules:
            file = os.path.join(os.path.dirname(__file__), "vendor/tomli/__init__.py")
            spec = importlib.util.spec_from_file_location(name, file)
            module = importlib.util.module_from_spec(spec)
            sys.modules[name] = module
            try:
                spec.loader.exec_module(module)
            except Exception:
                sys.modules.pop(name, None)
                raise RuntimeError("Bundled TOML parser is unavailable; original file unchanged") from None
        return sys.modules[name]


def loads(text):
    try:
        return parser().loads(text)
    except ValueError:
        # Parser diagnostics can contain the offending line, including secrets.
        raise ValueError("Invalid TOML configuration; original file unchanged") from None


def value_text(value):
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (datetime.datetime, datetime.date, datetime.time)):
        return value.isoformat()
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        return str(value).lower() if not math.isnan(value) else "nan"
    if isinstance(value, list):
        return "[" + ", ".join(value_text(child) for child in value) + "]"
    if isinstance(value, dict):
        return "{ " + ", ".join(json.dumps(key) + " = " + value_text(child) for key, child in value.items()) + " }"
    raise ValueError("Unsupported TOML value; original file unchanged")


def statements(text):
    """Yield complete statements, respecting multiline strings, arrays and comments."""
    start = index = depth = 0
    quote = ""
    comment = False
    while index < len(text):
        char = text[index]
        if comment:
            if char == "\n":
                comment = False
            else:
                index += 1
                continue
        elif quote:
            if quote[0] == '"' and char == "\\":
                index += 2
                continue
            if text.startswith(quote, index):
                end = index + len(quote)
                if len(quote) == 3:
                    while end < len(text) and text[end] == quote[0]:
                        end += 1
                index = end
                quote = ""
                continue
            index += 1
            continue
        elif char in "\"'":
            quote = char * 3 if text.startswith(char * 3, index) else char
            index += len(quote)
            continue
        elif char == "#":
            comment = True
        elif char in "[{":
            depth += 1
        elif char in "]}":
            depth -= 1
        if char == "\n" and depth == 0:
            yield text[start:index + 1]
            start = index + 1
        index += 1
    if start < len(text):
        yield text[start:]


def key_path(source):
    parsed = loads(source + " = 0")
    result = []
    while isinstance(parsed, dict) and len(parsed) == 1:
        key, parsed = next(iter(parsed.items()))
        result.append(key)
    return tuple(result)


def table_path(statement):
    quote = ""
    index = 0
    while index < len(statement):
        char = statement[index]
        if quote:
            if quote == '"' and char == "\\":
                index += 2
                continue
            if char == quote:
                quote = ""
        elif char in "\"'":
            quote = char
        elif char == "]":
            return key_path(statement[2:index] if statement.startswith("[[") else statement[1:index])
        index += 1
    raise ValueError("Invalid TOML table")


def equivalent(left, right):
    if isinstance(left, dict) and isinstance(right, dict):
        return left.keys() == right.keys() and all(equivalent(left[key], right[key]) for key in left)
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(equivalent(a, b) for a, b in zip(left, right))
    return left == right or isinstance(left, float) and isinstance(right, float) and math.isnan(left) and math.isnan(right)


def assignment_key(statement):
    quote = ""
    index = 0
    while index < len(statement):
        char = statement[index]
        if quote:
            if quote == '"' and char == "\\":
                index += 2
                continue
            if char == quote:
                quote = ""
        elif char in "\"'":
            quote = char
        elif char == "=":
            return statement[:index].strip()
        index += 1
    raise ValueError("Cannot locate TOML assignment; original file unchanged")


def update(text, changes):
    """changes maps tuples of keys to values; None removes a managed key."""
    parsed = loads(text)
    expected = copy.deepcopy(parsed)
    for keys, value in changes.items():
        target = expected
        for key in keys[:-1]:
            target = target.setdefault(key, {})
            if not isinstance(target, dict):
                raise ValueError("Managed TOML table must be an object")
        if value is None:
            target.pop(keys[-1], None)
        else:
            target[keys[-1]] = value
    parts, headers, table = [], {(): -1}, ()
    covered = set()
    eol = "\r\n" if "\r\n" in text else "\n"
    for statement in statements(text):
        stripped = statement.strip()
        if not stripped or stripped.startswith("#"):
            parts.append(statement)
            continue
        if stripped.startswith("["):
            # A header can contain quoted keys and '#' inside those keys.
            array = stripped.startswith("[[")
            table = table_path(stripped)
            if any(value is None and table[:len(keys)] == keys for keys, value in changes.items()):
                continue
            if not array:
                headers[table] = len(parts)
            parts.append(statement)
            continue
        key = assignment_key(statement)
        keys = table + key_path(key)
        affected = [path for path in changes if keys[:len(path)] == path or path[:len(keys)] == keys]
        if not affected:
            parts.append(statement)
            continue
        covered.update(affected)
        target = expected
        for item in keys:
            target = target.get(item) if isinstance(target, dict) else None
        if target is not None:
            parts.append(key + " = " + value_text(target) + eol)
    additions = {}
    for keys, value in changes.items():
        if value is None or keys in covered:
            continue
        parent = max((header for header in headers if keys[:len(header)] == header and len(header) < len(keys)), key=len)
        line = ".".join(json.dumps(key) for key in keys[len(parent):]) + " = " + value_text(value) + eol
        additions.setdefault(headers[parent] + 1, []).append(line)
    for position in sorted(additions, reverse=True):
        if position and not parts[position - 1].endswith("\n"):
            parts[position - 1] += eol
        parts[position:position] = additions[position]
    result = "".join(parts)
    if not equivalent(loads(result), expected):
        raise ValueError("TOML update validation failed; original file unchanged")
    return result
