"""One read-only sample on the Docker host. Never echo logs or Docker errors."""
import re
import subprocess
import sys
import time
from datetime import datetime

# Two missed 60 s reconciliations plus 30 s margin.
SECOND = 1_000_000_000
STALE_NS = 150 * SECOND


def docker(*args):
    return subprocess.check_output(
        ["docker", *args], timeout=5, stderr=subprocess.DEVNULL, text=True
    ).strip()


def timestamp(value):
    match = re.fullmatch(r"([0-9T:-]{19})(?:\.([0-9]{1,9}))?Z", value)
    if not match:
        raise ValueError
    seconds = datetime.fromisoformat(match[1] + "+00:00").timestamp()
    return int(seconds) * SECOND + int((match[2] or "").ljust(9, "0"))


def sample(container):
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", container):
        raise ValueError
    fmt = '{{.Id}} {{index .Config.Labels "com.docker.compose.service"}} {{.State.Status}} {{.State.StartedAt}}'
    inspect = ("inspect", "--type", "container", "--format", fmt, container)
    before = docker(*inspect)
    cid, service, status, started = before.split()
    if service != "worker" or not re.fullmatch("[0-9a-f]{64}", cid):
        raise ValueError
    if status in ("exited", "dead", "paused", "created", "restarting"):
        return "STOPPED"
    if status != "running":
        raise ValueError

    # Docker filters at nanosecond precision. Read stdout only, bounded by tail.
    lines = docker("logs", "--timestamps", "--since", started, "--tail", "256", cid)
    if docker(*inspect) != before:
        raise ValueError
    now = time.time_ns()
    start = timestamp(started)
    if start > now:
        raise ValueError
    for line in reversed(lines.splitlines()):
        stamp, _, message = line.partition(" ")
        if message != "LENTARO_PUBLICATION_RECONCILED":
            continue
        last = timestamp(stamp)
        if last > now:
            raise ValueError
        if last >= start:
            return "STALE" if now - last >= STALE_NS else "OK"
    return "STARTING" if now - start < STALE_NS else "MISSING"


if __name__ == "__main__":
    try:
        target, = sys.argv[1:]
        result = sample(target)
    except (OSError, ValueError, subprocess.SubprocessError):
        result = "UNKNOWN"
    print("WORKER_" + result)
    sys.exit(0 if result == "OK" else 2 if result == "UNKNOWN" else 1)
