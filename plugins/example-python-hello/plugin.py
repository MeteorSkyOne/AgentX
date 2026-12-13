#!/usr/bin/env python3
"""Official AgentX v2 out-of-process JSON-RPC 2.0 example plugin (pure Python 3 stdlib)."""

from __future__ import annotations

import json
import os
import sys
import threading
from typing import Any


class AgentXBridgeClient:
    def __init__(self) -> None:
        self._write_lock = threading.Lock()
        self._state_lock = threading.Lock()
        self._next_host_id = 1
        self._pending_host: dict[str, tuple[threading.Event, dict[str, Any]]] = {}
        self._cancel_events: dict[Any, threading.Event] = {}
        self._shutdown = threading.Event()
        self.observed_messages = 0
        self.draining = False

    def send(self, payload: dict[str, Any]) -> None:
        line = json.dumps(payload, separators=(",", ":")) + "\n"
        with self._write_lock:
            try:
                sys.stdout.write(line)
                sys.stdout.flush()
            except BrokenPipeError:
                self._shutdown.set()

    def call_host(self, method: str, params: dict[str, Any] | None = None, timeout: float = 10.0) -> Any:
        with self._state_lock:
            req_id = f"py-{self._next_host_id}"
            self._next_host_id += 1
            ev = threading.Event()
            box: dict[str, Any] = {}
            self._pending_host[req_id] = (ev, box)

        msg: dict[str, Any] = {"jsonrpc": "2.0", "id": req_id, "method": method}
        if params is not None:
            msg["params"] = params
        self.send(msg)

        if not ev.wait(timeout):
            with self._state_lock:
                self._pending_host.pop(req_id, None)
            raise RuntimeError(f"Host RPC '{method}' timed out")

        if "error" in box:
            err = box["error"]
            raise RuntimeError(f"Host RPC error ({err.get('code')}): {err.get('message')}")
        return box.get("result")

    def increment_kv_counter(self, scope_key: str, key: str) -> int:
        res = self.call_host("host/storage.kv.get", {"scopeKey": scope_key, "key": key})
        current = int(res["value"]) if res and res.get("found") and isinstance(res.get("value"), (int, float)) else 0
        nxt = current + 1
        self.call_host("host/storage.kv.set", {"scopeKey": scope_key, "key": key, "value": nxt})
        return nxt

    def handle_request(self, req_id: Any, method: str, params: dict[str, Any]) -> None:
        cancel_ev = threading.Event()
        with self._state_lock:
            self._cancel_events[req_id] = cancel_ev
        try:
            result = self._dispatch(method, params, cancel_ev)
            if not cancel_ev.is_set():
                self.send({"jsonrpc": "2.0", "id": req_id, "result": result})
        except Exception as exc:
            if not cancel_ev.is_set():
                self.send(
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": {"code": -32000, "message": str(exc)},
                    }
                )
        finally:
            with self._state_lock:
                self._cancel_events.pop(req_id, None)

    def _dispatch(self, method: str, params: dict[str, Any], cancel_ev: threading.Event) -> Any:
        if method == "plugin/initialize":
            return {
                "protocolVersion": "2.0",
                "commands": [
                    {
                        "name": "pyhello",
                        "description": "Greet from the Python out-of-process plugin and increment KV counter",
                        "usage": "/pyhello [message]",
                        "supportsTargets": False,
                    }
                ],
                "mcpTools": [
                    {
                        "name": "py_echo",
                        "title": "Python Echo",
                        "description": "Echo input text from the Python out-of-process plugin (supports delayMs cancellation)",
                        "inputJsonSchema": {
                            "type": "object",
                            "properties": {
                                "text": {"type": "string"},
                                "delayMs": {"type": "number"},
                            },
                            "required": ["text"],
                        },
                        "annotations": {"readOnlyHint": True},
                    },
                    {
                        "name": "py_kv_counter",
                        "title": "Python KV Counter",
                        "description": "Increment a persistent plugin KV counter via bidirectional host RPC",
                        "inputJsonSchema": {
                            "type": "object",
                            "properties": {
                                "key": {"type": "string"},
                                "scopeKey": {"type": "string"},
                            },
                        },
                    },
                ],
                "hooks": [
                    {
                        "name": "message.beforeSend",
                        "priority": 50,
                        "timeoutMs": 2000,
                        "onError": "fail_closed",
                    }
                ],
                "events": ["message.created"],
                "httpRoutes": [
                    {"method": "GET", "path": "/status", "public": False},
                    {"method": "POST", "path": "/echo", "public": False},
                    {"method": "GET", "path": "/health", "public": True},
                ],
            }

        if method == "plugin/drain":
            self.draining = True
            return {"drained": True}

        if method == "command/execute":
            ctx = params.get("context") or {}
            org_id = str(ctx.get("orgId") or "global")
            raw_args = str(ctx.get("rawArgs") or "").strip() or "world"
            count = self.increment_kv_counter(f"org:{org_id}", "hello_count")
            return {
                "body": f"Hello from Python (pid={os.getpid()}, count={count}): {raw_args}",
                "metadata": {"plugin": "example-python-hello", "count": count, "pid": os.getpid()},
            }

        if method == "mcp/callTool":
            tool_name = params.get("name")
            args = params.get("arguments") or {}
            if tool_name == "py_echo":
                delay_ms = float(args.get("delayMs") or 0)
                if delay_ms > 0:
                    if cancel_ev.wait(delay_ms / 1000.0):
                        raise RuntimeError("Cancelled during delayMs")
                text = str(args.get("text") or "")
                return {
                    "content": [
                        {
                            "type": "text",
                            "text": f"py_echo:{text}",
                        }
                    ]
                }
            if tool_name == "py_kv_counter":
                scope_key = str(args.get("scopeKey") or "global")
                key = str(args.get("key") or "default")
                count = self.increment_kv_counter(scope_key, key)
                return {
                    "content": [
                        {
                            "type": "text",
                            "text": json.dumps({"key": key, "count": count, "pid": os.getpid()}),
                        }
                    ]
                }
            raise RuntimeError(f"Unknown tool: {tool_name}")

        if method == "hook/invoke":
            hook_name = params.get("name")
            payload = params.get("payload") or {}
            if hook_name == "message.beforeSend" and isinstance(payload, dict):
                body = str(payload.get("body") or "")
                if "[py-block]" in body:
                    return {"action": "abort", "reason": "Blocked by Python plugin hook"}
                if body.startswith("[py-upper] "):
                    updated = dict(payload)
                    updated["body"] = body[len("[py-upper] ") :].upper()
                    return {"action": "continue", "payload": updated}
            return {"action": "continue"}

        if method == "http/handle":
            route = params.get("route")
            headers = params.get("headers") or {}
            auth = params.get("auth")
            if route == "/health":
                return {
                    "status": 200,
                    "headers": {"x-plugin-lang": "python"},
                    "body": {"status": "healthy", "pid": os.getpid()},
                }
            if route == "/status":
                return {
                    "status": 200,
                    "headers": {"x-plugin-lang": "python"},
                    "body": {
                        "ok": True,
                        "plugin": "example-python-hello",
                        "pid": os.getpid(),
                        "observedMessages": self.observed_messages,
                        "userId": auth.get("userId") if isinstance(auth, dict) else None,
                        "hasAuthorizationHeader": "authorization" in headers,
                        "hasCookieHeader": "cookie" in headers,
                    },
                }
            if route == "/echo":
                return {
                    "status": 200,
                    "body": {
                        "echo": params.get("body"),
                        "query": params.get("query") or {},
                        "userId": auth.get("userId") if isinstance(auth, dict) else None,
                    },
                }
            return {"status": 404, "body": {"error": "route_not_found"}}

        raise RuntimeError(f"Method not found: {method}")

    def handle_notification(self, method: str, params: dict[str, Any]) -> None:
        if method == "event/notify":
            if params.get("name") == "message.created":
                self.observed_messages += 1
        elif method == "notifications/cancelled":
            req_id = params.get("requestId")
            with self._state_lock:
                ev = self._cancel_events.get(req_id)
            if ev is not None:
                ev.set()
        elif method == "plugin/quiesce":
            self.draining = True
        elif method == "plugin/shutdown":
            self._shutdown.set()

    def run(self) -> None:
        for raw_line in sys.stdin:
            if self._shutdown.is_set():
                break
            trimmed = raw_line.strip()
            if not trimmed:
                continue
            try:
                msg = json.loads(trimmed)
            except Exception:
                continue
            if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0":
                continue

            has_method = isinstance(msg.get("method"), str) and bool(msg.get("method"))
            has_id = "id" in msg and msg["id"] is not None

            if has_method and has_id:
                params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
                t = threading.Thread(
                    target=self.handle_request,
                    args=(msg["id"], msg["method"], params),
                    daemon=True,
                )
                t.start()
            elif has_method and not has_id:
                params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
                self.handle_notification(msg["method"], params)
            elif not has_method and has_id:
                req_id = str(msg["id"])
                with self._state_lock:
                    pending = self._pending_host.pop(req_id, None)
                if pending is not None:
                    ev, box = pending
                    if "error" in msg:
                        box["error"] = msg["error"]
                    else:
                        box["result"] = msg.get("result")
                    ev.set()

        self._shutdown.set()


if __name__ == "__main__":
    AgentXBridgeClient().run()
