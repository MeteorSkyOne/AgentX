import json
import subprocess
import urllib.request

from ui import BINARY, api_req, navigate, open_view


def run(s):
    s.seed_bob()
    alice_token = s.alice_token
    base_url = s.base_url
    bob_token_dgm = s.bob_token_dgm
    db_path = s.db_path
    page = s.page
    project_id = s.project_id
    tmp_dir = s.tmp_dir
    # M3 Batch 6: @agentx/plugin-mcp-bridge (Tool catalog, CLI setup commands, policy toggle + HTTP RPC enforcement, remount persistence, org isolation, and compiled single-binary `agentx mcp` stdio bridge)
    open_view(page, "MCP")
    page.get_by_test_id("mcp-bridge-view").wait_for(timeout=5000)
    for tool_name in ["get_post", "search_post", "get_attachment"]:
        page.get_by_test_id(f"mcp-tool-row-{tool_name}").wait_for(timeout=5000)
    page.get_by_test_id("mcp-external-disabled-badge").wait_for(timeout=5000)
    stdio_cmd_text = page.get_by_test_id("mcp-setup-stdio").inner_text()
    assert "agentx mcp" in stdio_cmd_text and project_id in stdio_cmd_text, (
        f"Unexpected MCP setup command: {stdio_cmd_text!r}"
    )
    assert "claude mcp add" in page.get_by_test_id("mcp-setup-claude").inner_text()
    assert "codex mcp add" in page.get_by_test_id("mcp-setup-codex").inner_text()

    # Disable `search_post` via UI -> verify UI status, HTTP RPC tools/list & tools/call enforcement
    page.get_by_test_id("mcp-tool-toggle-search_post").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"mcp-tool-status-search_post\"]')?.textContent?.trim() === 'Disabled'",
        timeout=5000,
    )
    mcp_list_after_disable = api_req(
        base_url,
        f"/api/plugins/mcp-bridge/projects/{project_id}/rpc",
        alice_token,
        method="POST",
        body={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
    )
    listed_names = [t["name"] for t in mcp_list_after_disable["result"]["tools"]]
    assert "get_post" in listed_names and "get_attachment" in listed_names
    assert "search_post" not in listed_names, f"Disabled search_post still listed: {listed_names}"
    denied_call = api_req(
        base_url,
        f"/api/plugins/mcp-bridge/projects/{project_id}/rpc",
        alice_token,
        method="POST",
        body={
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {"name": "search_post", "arguments": {"post_id": "thr_x", "query": "a"}},
        },
    )
    assert denied_call["error"]["code"] == -32602

    # Unmount and remount MCP view -> disabled policy persists in SQLite
    navigate(page, "# alice-secret")
    page.get_by_test_id("mcp-bridge-view").wait_for(state="detached", timeout=5000)
    open_view(page, "MCP")
    page.get_by_test_id("mcp-bridge-view").wait_for(timeout=5000)
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"mcp-tool-status-search_post\"]')?.textContent?.trim() === 'Disabled'",
        timeout=5000,
    )

    # Re-enable `search_post`
    page.get_by_test_id("mcp-tool-toggle-search_post").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"mcp-tool-status-search_post\"]')?.textContent?.trim() === 'Enabled'",
        timeout=5000,
    )

    # R2 P1 #1: Per-Agent MCP Policy toggle on real Kernel -> HTTP 200 + scoped tools/list enforcement
    agent_select = page.get_by_test_id("mcp-agent-select")
    agent_select.wait_for(timeout=5000)
    target_agent_id = page.evaluate(
        """
        () => {
          const sel = document.querySelector('[data-testid="mcp-agent-select"]');
          if (!sel) return "";
          const opt = Array.from(sel.options).find((o) => o.value);
          return opt ? opt.value : "";
        }
        """
    )
    assert target_agent_id, "Expected at least one agent option in mcp-agent-select"
    agent_select.select_option(target_agent_id)
    agent_toggle = page.get_by_test_id("mcp-agent-tool-toggle-search_post")
    agent_toggle.wait_for(timeout=5000)
    agent_toggle.click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"mcp-agent-tool-toggle-search_post\"]')?.textContent || '').includes('blocked')",
        timeout=5000,
    )
    agent_scoped_list = api_req(
        base_url,
        f"/api/plugins/mcp-bridge/projects/{project_id}/rpc?agentId={target_agent_id}",
        alice_token,
        method="POST",
        body={"jsonrpc": "2.0", "id": 31, "method": "tools/list"},
    )
    agent_scoped_names = [t["name"] for t in agent_scoped_list["result"]["tools"]]
    assert "search_post" not in agent_scoped_names, (
        f"Agent-blocked search_post still listed: {agent_scoped_names}"
    )
    # Re-enable for agent
    agent_toggle.click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"mcp-agent-tool-toggle-search_post\"]')?.textContent || '').includes('allowed')",
        timeout=5000,
    )

    # R1 P1 #3: Cross-mount consecutive policy toggle race -> BOTH search_post and get_post stay disabled!
    page.evaluate(
        """
        () => {
          const origFetch = window.fetch.bind(window);
          window.__mcpHoldFirstPatch = true;
          window.__mcpReleasePatch = null;
          window.__mcpPatchDoneCount = 0;
          window.__restoreMcpFetch = () => { window.fetch = origFetch; };
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            const method = (init?.method || (typeof input !== 'string' ? input.method : 'GET') || 'GET').toUpperCase();
            if (method === 'PATCH' && url.includes('/policy/tools')) {
              if (window.__mcpHoldFirstPatch) {
                window.__mcpHoldFirstPatch = false;
                await new Promise((resolve) => { window.__mcpReleasePatch = resolve; });
              }
              const resp = await origFetch(input, init);
              window.__mcpPatchDoneCount += 1;
              return resp;
            }
            return origFetch(input, init);
          };
        }
        """
    )
    page.get_by_test_id("mcp-tool-toggle-search_post").click()
    page.wait_for_function("() => window.__mcpReleasePatch !== null", timeout=5000)
    # Unmount MCP view while first PATCH is in flight, then remount
    navigate(page, "# alice-secret")
    page.get_by_test_id("mcp-bridge-view").wait_for(state="detached", timeout=5000)
    open_view(page, "MCP")
    page.get_by_test_id("mcp-bridge-view").wait_for(timeout=5000)
    page.get_by_test_id("mcp-tool-toggle-get_post").wait_for(timeout=5000)
    # Release first PATCH -> remounted view MUST sync search_post to Disabled automatically!
    page.evaluate("() => window.__mcpReleasePatch()")
    page.wait_for_function("() => window.__mcpPatchDoneCount === 1", timeout=5000)
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"mcp-tool-status-search_post\"]')?.textContent?.trim() === 'Disabled'",
        timeout=5000,
    )
    # Now disable get_post -> BOTH search_post and get_post MUST be disabled!
    page.get_by_test_id("mcp-tool-toggle-get_post").click()
    page.wait_for_function("() => window.__mcpPatchDoneCount === 2", timeout=5000)
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"mcp-tool-status-get_post\"]')?.textContent?.trim() === 'Disabled'",
        timeout=5000,
    )
    page.evaluate("() => window.__restoreMcpFetch()")
    both_disabled_ov = api_req(
        base_url,
        f"/api/plugins/mcp-bridge/projects/{project_id}/overview",
        alice_token,
    )
    assert set(both_disabled_ov["projectPolicy"]["disabledTools"]) == {"get_post", "search_post"}, (
        f"Cross-mount toggle clobbered policy: {both_disabled_ov['projectPolicy']}"
    )
    rpc_both = api_req(
        base_url,
        f"/api/plugins/mcp-bridge/projects/{project_id}/rpc",
        alice_token,
        method="POST",
        body={"jsonrpc": "2.0", "id": 32, "method": "tools/list"},
    )
    rpc_both_names = [t["name"] for t in rpc_both["result"]["tools"]]
    assert "search_post" not in rpc_both_names and "get_post" not in rpc_both_names, (
        f"Cross-mount disabled tools leaked back into tools/list: {rpc_both_names}"
    )
    # Restore both tools for subsequent CLI check
    page.get_by_test_id("mcp-tool-toggle-search_post").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"mcp-tool-status-search_post\"]')?.textContent?.trim() === 'Enabled'",
        timeout=5000,
    )
    page.get_by_test_id("mcp-tool-toggle-get_post").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"mcp-tool-status-get_post\"]')?.textContent?.trim() === 'Enabled'",
        timeout=5000,
    )

    # Cross-org isolation: Bob gets 404 on Alice's MCP overview & RPC
    for foreign_mcp_path, method in [
        (f"/api/plugins/mcp-bridge/projects/{project_id}/overview", "GET"),
        (f"/api/plugins/mcp-bridge/projects/{project_id}/rpc", "POST"),
    ]:
        req_data = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping"}).encode("utf-8") if method == "POST" else None
        req_headers = {"authorization": f"Bearer {bob_token_dgm}"}
        if req_data is not None:
            req_headers["content-type"] = "application/json"
        foreign_req = urllib.request.Request(
            f"{base_url}{foreign_mcp_path}",
            data=req_data,
            headers=req_headers,
            method=method,
        )
        try:
            urllib.request.urlopen(foreign_req)
            raise AssertionError(f"Expected 404 for Bob on {foreign_mcp_path}")
        except urllib.error.HTTPError as http_err:
            assert http_err.code == 404, f"Expected 404 for Bob on MCP, got {http_err.code}"

    # Compiled single-binary `dist/agentx mcp` stdio JSON-RPC 2.0 check
    stdio_input = (
        json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25"}})
        + "\n"
        + json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"})
        + "\n"
        + json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        + "\n"
    )
    mcp_cli_res = subprocess.run(
        [BINARY, "mcp", "--db", db_path, "--data-dir", tmp_dir, "--project", project_id],
        input=stdio_input,
        capture_output=True,
        text=True,
        timeout=15,
        cwd=tmp_dir,
    )
    assert mcp_cli_res.returncode == 0, f"agentx mcp failed: {mcp_cli_res.stderr}"
    mcp_lines = [ln for ln in mcp_cli_res.stdout.splitlines() if ln.strip()]
    assert len(mcp_lines) == 2, f"Expected 2 pure JSON-RPC responses on stdout, got: {mcp_lines!r}"
    cli_msgs = [json.loads(ln) for ln in mcp_lines]
    # A second process must open the live kernel's database and drain both requests on EOF.
    # covers[cli]: packages/kernel/src/db/database.ts
    assert sorted(msg["id"] for msg in cli_msgs) == [1, 2], cli_msgs
    assert cli_msgs[0]["result"]["serverInfo"]["name"] == "agentx"
    cli_tool_names = [t["name"] for t in cli_msgs[1]["result"]["tools"]]
    assert {"get_post", "search_post", "get_attachment"}.issubset(set(cli_tool_names)), (
        f"Missing built-in MCP tools in compiled binary stdio output: {cli_tool_names}"
    )
