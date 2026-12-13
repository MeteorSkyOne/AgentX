# Example Python Out-of-Process Plugin (`example-python-hello`)

Demonstrates writing a cross-language AgentX v2 plugin in pure Python 3 (zero external dependencies) using the bidirectional NDJSON JSON-RPC 2.0 stdio bridge (`mode: "out-of-process"`).

## Capabilities Demonstrated

- **Handshake**: `plugin/initialize` (`protocolVersion: "2.0"`)
- **Slash Command**: `/pyhello [message]` — calls back into the host KV store via `host/storage.kv.get` & `host/storage.kv.set`
- **MCP Tools**: `py_echo` (with live `notifications/cancelled` handling) and `py_kv_counter`
- **Hook**: `message.beforeSend` (`[py-block]` aborts, `[py-upper] ...` transforms)
- **Event Subscription**: `message.created` (`event/notify`)
- **HTTP Routes**: `GET /status` & `POST /echo` (authenticated) and `GET /health` (`public: true` requiring `http:public_webhook`)
- **Lifecycle**: `plugin/quiesce`, `plugin/drain`, `plugin/shutdown`

## Installing Locally

Copy this directory into `$AGENTX_DATA_DIR/plugins/example-python-hello` and start AgentX (`agentx start` or `agentx mcp`).
