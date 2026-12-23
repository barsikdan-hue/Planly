import io
import runpy
import subprocess
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

probe = Path(__file__).resolve().parents[1] / "scripts" / "publication-worker-probe.py"
cid = "a" * 64
started = "2026-12-22T09:00:00.000000000Z"
running = f"{cid} testproject worker running {started}"
beat = " LENTARO_PUBLICATION_RECONCILED"


class WorkerProbe(unittest.TestCase):
    def check(self, expected, code, logs="", state=running, after=None, seconds=200, pins=("testproject", cid)):
        responses = iter([state, logs, after or state])

        def docker(args, **kwargs):
            self.assertIn(args[1], ("inspect", "logs"))
            if args[1] == "inspect":
                self.assertIn("com.docker.compose.project", args[-2])
            elif state != running and "running" not in state:
                self.fail("unexpected log read")
            value = next(responses)
            if isinstance(value, Exception):
                raise value
            return value

        out = io.StringIO()
        with patch("sys.argv", [str(probe), "example-worker-1", *pins]), \
                patch("subprocess.check_output", docker), \
                patch("time.time_ns", return_value=(1797930000 + seconds) * 10**9), \
                redirect_stdout(out), self.assertRaises(SystemExit) as result:
            runpy.run_path(str(probe), run_name="__main__")
        self.assertEqual((result.exception.code, out.getvalue()), (code, f"WORKER_{expected}\n"))

    def test_identity_fail_closed(self):
        for state in (running.replace("testproject", "elsewhere"), running.replace(cid, "b" * 64), running.replace("worker", "web"), running.replace("testproject", "")):
            with self.subTest(state=state):
                self.check("UNKNOWN", 2, state=state)
        for pins in ((), ("", cid), ("testproject", cid[:12])):
            with self.subTest(pins=pins):
                self.check("UNKNOWN", 2, pins=pins)

    def test_stopped_even_with_empty_queue(self):
        self.check("STOPPED", 1, state=running.replace("running", "exited"))

    def test_missing_and_stale(self):
        self.check("MISSING", 1, "Planly publication worker started")
        self.check("STALE", 1, "2026-12-22T09:00:20Z" + beat)

    def test_restart_requires_current_success(self):
        prior = "2026-12-22T08:59:59Z" + beat
        self.check("STARTING", 1, prior, seconds=10)
        restart = running.replace(".000000000", ".900000000")
        self.check("STARTING", 1, "2026-12-22T09:00:00.899999999Z" + beat,
                   state=restart, seconds=5)
        self.check("OK", 0, prior + "\n2026-12-22T09:01:01Z" + beat, seconds=65)
        self.check("UNKNOWN", 2, after=running.replace("09:00", "09:02"))

    def test_errors_are_sanitized(self):
        self.check("UNKNOWN", 2, subprocess.CalledProcessError(1, "private"))
        self.check("UNKNOWN", 2, "invalid" + beat)
        self.check("UNKNOWN", 2, "2026-12-22T09:02:30.badZ" + beat)
        self.check("UNKNOWN", 2, "2026-12-22T10:00:00Z" + beat)


if __name__ == "__main__":
    unittest.main()
