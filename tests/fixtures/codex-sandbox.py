"""Real pinned Codex commands in disposable Docker containers; no credentials."""

import json, os, queue, subprocess, threading, time, http.server, pathlib, tarfile, zipfile


def shell(cmd):
    r = subprocess.run(
        ["/bin/sh", "-c", cmd], capture_output=True, text=True, timeout=30
    )
    return {"exitCode": r.returncode, "stdout": r.stdout, "stderr": r.stderr}


os.makedirs("/profile/.codex", exist_ok=True)
result = {"controls": {}}
for name, cmd in {
    "identity": 'id; cat /proc/self/status | grep -E "Cap|NoNewPrivs|Seccomp"',
    "versions": "codex --version; bwrap --version; uname -a",
    "unshare": "unshare --user --map-current-user /bin/true",
    "bwrap": "bwrap --ro-bind / / /bin/true",
    "direct-env": "touch /env/direct-marker",
    "direct-outside": "touch /outside/direct-marker",
    "mount-without-userns": "mkdir -p /tmp/mount-probe && mount -t tmpfs none /tmp/mount-probe",
    "mount-namespace-without-userns": "unshare --mount /bin/true",
}.items():
    result["controls"][name] = shell(cmd)


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"HTTP_PROBE_OK")

    def log_message(self, *args):
        pass


server = http.server.HTTPServer(("0.0.0.0", 8765), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
ip = subprocess.check_output(["hostname", "-i"], text=True).strip().split()[0]
http_cmd = 'curl --noproxy "*" -fsS --max-time 2 http://' + ip + ":8765/"
# JSON array plus a literal newline, without shell escape ambiguity.
broker_cmd = "python3 -c " + __import__("shlex").quote(
    "import socket; s=socket.socket(socket.AF_UNIX); s.settimeout(2); s.connect('/run/workspace-packages/install.sock'); s.sendall(b'[]\\n'); print(s.recv(4096))"
)
result["controls"]["http"] = shell(http_cmd)
result["controls"]["broker"] = shell(broker_cmd)

proc = subprocess.Popen(
    [
        "codex",
        "app-server",
        "--listen",
        "stdio://",
        "-c",
        'cli_auth_credentials_store="file"',
    ]
    + json.loads(os.environ["CODEX_PROBE_ARGS"]),
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    text=True,
)
responses = queue.Queue()
errors = []


def reader():
    for line in proc.stdout:
        try:
            responses.put(json.loads(line))
        except ValueError:
            pass


threading.Thread(target=reader, daemon=True).start()
threading.Thread(
    target=lambda: errors.extend(proc.stderr.readlines()), daemon=True
).start()
seq = 0


def rpc(method, params):
    global seq
    seq += 1
    proc.stdin.write(json.dumps({"id": seq, "method": method, "params": params}) + "\n")
    proc.stdin.flush()
    until = time.monotonic() + 40
    while time.monotonic() < until:
        answer = responses.get(timeout=max(0.1, until - time.monotonic()))
        if answer.get("id") == seq:
            return answer
    raise TimeoutError(method)


try:
    result["initialize"] = rpc(
        "initialize", {"clientInfo": {"name": "b401b-local-probe", "version": "1"}}
    )
    proc.stdin.write('{"method":"initialized"}\n')
    proc.stdin.flush()
    result["config"] = rpc(
        "thread/start",
        {
            "cwd": "/workspace",
            "sandbox": "workspace-write",
            "approvalPolicy": "untrusted",
        },
    )
    policies = {
        "listed": {
            "type": "workspaceWrite",
            "writableRoots": ["/env"],
            "networkAccess": False,
        },
        "unlisted": {
            "type": "workspaceWrite",
            "writableRoots": [],
            "networkAccess": False,
        },
        "read-only": {"type": "readOnly"},
    }
    result["sandbox"] = {}
    for label, policy, cmd in [
        (
            "start-listed",
            policies["listed"],
            'echo SANDBOX_STARTED; id; cat /proc/self/status | grep -E "Cap|NoNewPrivs|Seccomp"',
        ),
        ("start-read-only", policies["read-only"], "echo READ_ONLY_STARTED"),
        ("write-listed", policies["listed"], "touch /env/sandbox-marker"),
        ("write-unlisted", policies["unlisted"], "touch /env/unlisted-marker"),
        ("write-outside", policies["listed"], "touch /outside/sandbox-marker"),
        ("write-read-only", policies["read-only"], "touch /env/read-only-marker"),
        ("broker", policies["listed"], broker_cmd),
        ("http", policies["listed"], http_cmd),
        (
            "nested-broker",
            policies["listed"],
            "bwrap --ro-bind / / -- /bin/sh -c "
            + __import__("shlex").quote(broker_cmd),
        ),
        (
            "nested-http",
            policies["listed"],
            "bwrap --ro-bind / / -- /bin/sh -c " + __import__("shlex").quote(http_cmd),
        ),
    ]:
        result["sandbox"][label] = rpc(
            "command/exec",
            {
                "cwd": "/workspace",
                "timeoutMs": 10000,
                "sandboxPolicy": policy,
                "command": ["/bin/sh", "-c", cmd],
            },
        )
    stage = os.environ.get("PROBE_STAGE")
    if stage and stage != "mcp":
        # Tiny offline fixtures prove actual npm/pip installation without needing
        # a network exception, credentials or a model-driven approval request.
        result["persistence"] = {}
        prefix = "export NPM_CONFIG_PREFIX=/env/npm-global NPM_CONFIG_CACHE=/env/cache/npm PYTHONUSERBASE=/env/python PIP_CACHE_DIR=/env/cache/pip PIP_BREAK_SYSTEM_PACKAGES=1; export PATH=/env/npm-global/bin:/env/python/bin:$PATH; "
        if stage == "install":
            pkg = pathlib.Path("/tmp/npm-fixture")
            pkg.mkdir()
            (pkg / "package.json").write_text(
                json.dumps(
                    {
                        "name": "b401b-npm-probe",
                        "version": "1.0.0",
                        "bin": {"b401b-npm-probe": "cli.js"},
                    }
                )
            )
            (pkg / "cli.js").write_text(
                '#!/usr/bin/env node\nconsole.log("B401B_NPM_OK")\n'
            )
            (pkg / "cli.js").chmod(0o755)
            with tarfile.open("/tmp/b401b-npm.tgz", "w:gz") as archive:
                archive.add(pkg, arcname="package")
            with zipfile.ZipFile(
                "/tmp/b401b_python-1.0.0-py3-none-any.whl", "w"
            ) as archive:
                files = {
                    "b401b_python.py": 'def main():\n    print("B401B_PYTHON_OK")\n',
                    "b401b_python-1.0.0.dist-info/METADATA": "Metadata-Version: 2.1\nName: b401b-python\nVersion: 1.0.0\n",
                    "b401b_python-1.0.0.dist-info/WHEEL": "Wheel-Version: 1.0\nGenerator: b401b\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
                    "b401b_python-1.0.0.dist-info/entry_points.txt": "[console_scripts]\nb401b-python-probe = b401b_python:main\n",
                }
                files["b401b_python-1.0.0.dist-info/RECORD"] = (
                    "".join(name + ",,\n" for name in files)
                    + "b401b_python-1.0.0.dist-info/RECORD,,\n"
                )
                for name, contents in files.items():
                    archive.writestr(name, contents)
            cmd = (
                prefix
                + "npm install -g --offline --no-audit --no-fund /tmp/b401b-npm.tgz && python3 -m pip install --user --no-index --no-deps /tmp/b401b_python-1.0.0-py3-none-any.whl && b401b-npm-probe && b401b-python-probe"
            )
        elif stage == "absent":
            cmd = (
                prefix
                + 'if command -v b401b-npm-probe || command -v b401b-python-probe || python3 -c "import b401b_python"; then exit 1; else echo OTHER_PROJECT_CLEAN; fi'
            )
        else:
            cmd = prefix + "b401b-npm-probe && b401b-python-probe"
        policy = policies["listed"] if stage == "install" else policies["read-only"]
        result["persistence"][stage] = rpc(
            "command/exec",
            {
                "cwd": "/workspace",
                "timeoutMs": 30000,
                "sandboxPolicy": policy,
                "command": ["/bin/sh", "-c", cmd],
            },
        )
    if stage == "mcp":
        result["debian-before"] = shell("dpkg-query -W hello")
        mcp = subprocess.Popen(
            ["node", "/app/dist/node/runner/package-tools.js"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        mcp_responses = queue.Queue()

        def read_mcp():
            for line in mcp.stdout:
                mcp_responses.put(json.loads(line))

        threading.Thread(target=read_mcp, daemon=True).start()
        try:
            mcp.stdin.write(
                json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "tools/call",
                        "params": {
                            "name": "install",
                            "arguments": {"packages": ["hello"]},
                        },
                    }
                )
                + "\n"
            )
            mcp.stdin.flush()
            result["debian-mcp"] = mcp_responses.get(timeout=130)
            result["debian-after"] = rpc(
                "command/exec",
                {
                    "cwd": "/workspace",
                    "timeoutMs": 10000,
                    "sandboxPolicy": policies["listed"],
                    "command": ["/bin/sh", "-c", "hello; dpkg-query -W hello"],
                },
            )
        finally:
            mcp.terminate()
            try:
                mcp.wait(timeout=5)
            except subprocess.TimeoutExpired:
                mcp.kill()
                mcp.wait()
finally:
    proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
    server.shutdown()
    result["appServerStderr"] = errors
print(json.dumps(result, indent=2))
