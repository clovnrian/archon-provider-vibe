#!/usr/bin/env python3
"""A deterministic Vibe CLI fixture using v3.2.5's completed-entry and export shapes."""
import argparse
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

SESSION = "2ebf1576-6b09-4ace-8623-4f41c7b056ee"

version = os.environ.get("TEST_VIBE_VERSION", "3.2.5")
if sys.argv[1:] == ["--version"]:
    print("vibe " + version)
    sys.exit()

parser = argparse.ArgumentParser()
parser.add_argument("--prompt-file", type=Path, required=True)
parser.add_argument("--system-prompt-file", type=Path)
parser.add_argument("--output", choices=["streaming"], required=True)
parser.add_argument("--output-dir", type=Path, required=True)
parser.add_argument("--workdir", type=Path, required=True)
parser.add_argument("--resume")
parser.add_argument("--model")
opts = parser.parse_args()
assert opts.workdir.resolve() == Path.cwd().resolve()
assert opts.output_dir.stat().st_mode & 0o777 == 0o700
assert opts.prompt_file.stat().st_mode & 0o777 == 0o600
if opts.system_prompt_file:
    assert opts.system_prompt_file.stat().st_mode & 0o777 == 0o600

prompt = opts.prompt_file.read_text()
case = os.environ.get("TEST_VIBE_CASE", "success")
Path(os.environ["TEST_VIBE_RECORD"]).write_text(json.dumps({
    "pid": os.getpid(),
    "cwd": os.getcwd(),
    "dir": str(opts.output_dir),
    "prompt": prompt,
    "system": opts.system_prompt_file.read_text() if opts.system_prompt_file else None,
    "resume": opts.resume,
    "model": opts.model,
    "injected": os.environ.get("INJECTED_VALUE"),
}))


def entry(**fields):
    print(json.dumps({"generationStatus": "completed", **fields}, ensure_ascii=False), flush=True)


def effect(id, name, status, **fields):
    entry(id=id, type="effect", title=name, detail={"toolName": name, "input": {}},
          state={"status": status, **fields})


if case in ("cancel", "stubborn"):
    marker = Path(os.environ["TEST_VIBE_RECORD"] + ".stopped")
    heartbeat = Path(os.environ["TEST_VIBE_RECORD"] + ".child")
    child = subprocess.Popen([sys.executable, "-c", """
from pathlib import Path
import sys
import time

heartbeat = Path(sys.argv[1])
while True:
    heartbeat.write_text(str(time.monotonic_ns()))
    time.sleep(0.03)
""", str(heartbeat)])
    while not heartbeat.exists():
        time.sleep(0.01)
    def stop(_signal, _frame):
        marker.touch()
        # The leader exits while a child still holds the stdout pipe open.
        sys.exit(3)
    signal.signal(signal.SIGTERM, stop if case == "cancel" else signal.SIG_IGN)
    entry(type="message", role="assistant", content=[{"type": "text", "text": str(child.pid)}])
    time.sleep(120)
    sys.exit(1)

if case in ("success", "failure", "broken_export"):
    # Split inside the multibyte character, then emit a second entry in the same write.
    reply = json.dumps({
        "type": "message", "generationStatus": "completed", "role": "assistant",
        "content": [{"type": "text", "text": "héllo"}],
    }, ensure_ascii=False).encode()
    split = reply.index(b"\xc3") + 1
    os.write(1, reply[:split])
    time.sleep(0.03)
    os.write(1, reply[split:] + b'\n{"type":"message","generationStatus":"completed","role":"user","content":[]}\n')

if case == "success":
    effect("done", "file_system.read_file", "completed", outputText="contents")
    effect("denied", "file_system.bash", "failed", error={"code": "tool_denied", "message": "Denied"})
    effect("interrupted", "file_system.bash", "cancelled", reason="Stopped")

outcome = "finished"
exit_code = 0
error = None
session = SESSION
if case == "missing":
    outcome, exit_code, session = "usage_error", 1, None
    error = {"code": None, "message": "PRIVATE resume diagnostic"}
elif case == "failure":
    print("PRIVATE stderr", file=sys.stderr)
    outcome, exit_code = "infrastructure_failure", 2
    error = {"code": "rate_limit", "message": "PRIVATE model error"}
elif case == "broken_export":
    sys.exit(2)

(opts.output_dir / "export.json").write_text(json.dumps({
    "schema_version": int(os.environ.get("TEST_VIBE_EXPORT_SCHEMA", "1")),
    "vibe_version": os.environ.get("TEST_VIBE_EXPORT_VERSION", version), "session_id": session,
    "outcome": outcome, "exit_code": exit_code, "stop_reason": None, "error": error,
    "usage": {"input_tokens": 12, "output_tokens": 3, "cached_input_tokens": 2, "total_tokens": 15},
    "cost_usd": 0.0007, "steps": 2, "config": {"secret": "PRIVATE config"},
}))
sys.exit(exit_code)
