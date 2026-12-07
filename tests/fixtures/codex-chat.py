"""Exercise the real Workspace adapter and Codex against a scripted Responses
endpoint. Only inference is simulated; tools, sandbox and approvals are real.
No account credentials or external inference are used.
"""

import http.server, json, os, pathlib, queue, re, signal, subprocess, threading, time

step = 0
commands = json.loads(os.environ["CHAT_PROBE_COMMANDS"])


class Model(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        tools = [t.get("name") for t in body.get("tools", [])]
        global step
        if step < len(commands):
            namespace = None
            if isinstance(commands[step], dict):
                for tool in body["tools"]:
                    if (
                        tool.get("type") == "namespace"
                        and re.fullmatch(r"mcp__workspace_packages_[0-9a-f]+", tool["name"])
                        and any(child["name"] == "install" for child in tool["tools"])
                    ):
                        namespace = tool["name"]
                        break
                if namespace is None:
                    self.send_error(400, "Codex did not advertise the package installer")
                    return
                name = "install"
                args = commands[step]
            elif "exec_command" in tools:
                name = "exec_command"
                args = {
                    "cmd": commands[step],
                    "yield_time_ms": 10000,
                    "max_output_tokens": 2000,
                }
            elif "shell" in tools:
                name = "shell"
                args = {
                    "command": ["/bin/sh", "-c", commands[step]],
                    "timeout_ms": 10000,
                }
            else:
                raise RuntimeError("No shell tool: " + repr(tools))
            item = {
                "id": f"fc_{step}",
                "type": "function_call",
                "call_id": f"call_{step}",
                "name": name,
                "arguments": json.dumps(args),
            }
            if namespace is not None:
                item["namespace"] = namespace
        else:
            item = {
                "id": "msg_done",
                "type": "message",
                "role": "assistant",
                "status": "completed",
                "content": [
                    {
                        "type": "output_text",
                        "text": "Fixture finished.",
                        "annotations": [],
                    }
                ],
            }
        events = [
            {
                "type": "response.created",
                "response": {
                    "id": f"resp_{step}",
                    "object": "response",
                    "status": "in_progress",
                    "output": [],
                },
            },
            {"type": "response.output_item.added", "output_index": 0, "item": item},
            {"type": "response.output_item.done", "output_index": 0, "item": item},
            {
                "type": "response.completed",
                "response": {
                    "id": f"resp_{step}",
                    "object": "response",
                    "status": "completed",
                    "output": [item],
                    "usage": {
                        "input_tokens": 10,
                        "output_tokens": 10,
                        "total_tokens": 20,
                    },
                },
            },
        ]
        step += 1
        payload = "".join(
            "event: " + e["type"] + "\ndata: " + json.dumps(e) + "\n\n" for e in events
        ).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Model)
threading.Thread(target=server.serve_forever, daemon=True).start()
home = pathlib.Path("/profile/.codex")
home.mkdir(parents=True, exist_ok=True)
(home / "config.toml").write_text(
    f"""
model_provider = "fixture"
model = "fixture-model"
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:{server.server_port}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
"""
)


def conversation(input):
    proc = subprocess.Popen(
        ["node", "/app/dist/node/runner/main.js"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    events, errors = [], []
    incoming = queue.Queue()

    def read_events():
        for line in proc.stdout:
            try:
                incoming.put(json.loads(line))
            except ValueError:
                pass

    threading.Thread(target=read_events, daemon=True).start()
    threading.Thread(
        target=lambda: errors.extend(proc.stderr.readlines()), daemon=True
    ).start()

    def send(command):
        proc.stdin.write(json.dumps(command) + "\n")
        proc.stdin.flush()

    try:
        send({"type": "start", "input": input})
        deadline = time.monotonic() + (180 if os.environ.get("PROBE_STAGE") == "mcp" else 80)
        while time.monotonic() < deadline:
            e = incoming.get(timeout=max(0.1, deadline - time.monotonic()))
            events.append(e)
            if e["type"] == "approval":
                send(
                    {
                        "type": "approve",
                        "id": e["id"],
                        "allow": "denied-marker" not in json.dumps(e),
                    }
                )
            if e["type"] in ["completed", "failed"]:
                break
        else:
            raise TimeoutError("real Codex chat")
    finally:
        os.killpg(proc.pid, signal.SIGTERM)
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
    return {"events": events, "stderr": errors}


input = {
    "provider": "codex",
    "model": "fixture-model",
    "mode": os.environ.get("CHAT_PROBE_MODE", "default"),
    "autonomous": False,
    "prompt": "Execute the fixture commands and report results.",
    "attachments": [],
}
try:
    result = conversation(input)
    if os.environ.get("PROBE_STAGE") == "install":
        session = next(e["id"] for e in result["events"] if e["type"] == "session")
        step = 0
        commands = [
            "test ! -w /env && b401b-npm-probe && b401b-python-probe && echo RESUME_READONLY_OK"
        ]
        result["resumed"] = conversation(
            {**input, "sessionId": session, "mode": "plan"}
        )
        result["resumeSession"] = session
finally:
    server.shutdown()
print(json.dumps(result))
