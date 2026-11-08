"""Local Codex daemon JSON-RPC over its managed Unix WebSocket."""

import base64
import hashlib
import json
import os
from pathlib import Path
import socket
import struct
import time


class RpcError(RuntimeError):
    pass


class CodexRpc:
    def __init__(self, codex_home, timeout=15):
        self.socket = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.socket.settimeout(timeout)
        self.timeout = timeout
        self.buffer = b""
        self.request_id = 0
        try:
            self.socket.connect(str(Path(codex_home) / "app-server-control/app-server-control.sock"))
            key = base64.b64encode(os.urandom(16)).decode()
            self.socket.sendall((
                "GET / HTTP/1.1\r\nHost: localhost\r\n"
                "Upgrade: websocket\r\nConnection: Upgrade\r\n"
                f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
            ).encode())
            while b"\r\n\r\n" not in self.buffer:
                self.buffer += self._receive()
                if len(self.buffer) > 65536:
                    raise RuntimeError("Local WebSocket handshake is too large")
            headers, self.buffer = self.buffer.split(b"\r\n\r\n", 1)
            expected = base64.b64encode(hashlib.sha1(
                (key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()
            ).digest())
            if not headers.startswith(b"HTTP/1.1 101") or expected not in headers:
                raise RuntimeError("Local WebSocket handshake failed")
            self.call("initialize", {
                "clientInfo": {"name": "codex_history_repair", "version": "1.0"},
                "capabilities": {"experimentalApi": True},
            })
            self._send_json({"method": "initialized", "params": {}})
        except BaseException:
            self.close()
            raise

    def _receive(self):
        data = self.socket.recv(65536)
        if not data:
            raise ConnectionError("Local Codex connection closed")
        return data

    def _read(self, size):
        while len(self.buffer) < size:
            self.buffer += self._receive()
        value, self.buffer = self.buffer[:size], self.buffer[size:]
        return value

    def _send_frame(self, data, opcode=1):
        length = len(data)
        header = bytes([0x80 | opcode])
        if length < 126:
            header += bytes([0x80 | length])
        elif length < 65536:
            header += bytes([0x80 | 126]) + struct.pack("!H", length)
        else:
            header += bytes([0x80 | 127]) + struct.pack("!Q", length)
        mask = os.urandom(4)
        self.socket.sendall(header + mask + bytes(
            value ^ mask[i % 4] for i, value in enumerate(data)
        ))

    def _send_json(self, value):
        self._send_frame(json.dumps(value).encode())

    def _read_json(self):
        message = bytearray()
        while True:
            first, second = self._read(2)
            length = second & 127
            if length == 126:
                length = struct.unpack("!H", self._read(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", self._read(8))[0]
            mask = self._read(4) if second & 128 else None
            data = self._read(length)
            if mask:
                data = bytes(value ^ mask[i % 4] for i, value in enumerate(data))
            opcode = first & 15
            if opcode == 8:
                raise ConnectionError("Local Codex closed the WebSocket")
            if opcode == 9:
                self._send_frame(data, 10)
                continue
            if opcode == 10:
                continue
            if opcode not in {0, 1, 2}:
                raise RuntimeError("Unexpected WebSocket frame")
            message.extend(data)
            if first & 0x80:
                return json.loads(message)

    def call(self, method, params):
        self.request_id += 1
        identifier = self.request_id
        self._send_json({"id": identifier, "method": method, "params": params})
        deadline = time.monotonic() + self.timeout
        try:
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("Local Codex request timed out")
                self.socket.settimeout(remaining)
                response = self._read_json()
                if response.get("id") != identifier or "method" in response:
                    continue
                if "error" in response:
                    raise RpcError(json.dumps(response["error"], ensure_ascii=False))
                return response.get("result", {})
        finally:
            self.socket.settimeout(self.timeout)

    def close(self):
        self.socket.close()

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()
