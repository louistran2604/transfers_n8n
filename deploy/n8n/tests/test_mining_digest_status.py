import runpy
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch


status = runpy.run_path(str(Path(__file__).resolve().parents[1] / "mining-digest-status.py"))
digest_status = status["digest_status"]


class MiningDigestStatusTests(unittest.TestCase):
    def test_idle_does_not_query_collector(self):
        execute = Mock(return_value="f")
        with patch.dict(digest_status.__globals__, docker_exec=execute):
            self.assertEqual(digest_status(), ("idle", ""))
        execute.assert_called_once()
        self.assertEqual(execute.call_args.args[0], "transfers-postgres")

    def test_wait_resumed_collection_and_downstream_processing_hold_mining(self):
        execute = Mock(side_effect=[
            "t", '{"collection":"waiting_for_x","retry_at":"2026-12-17T00:27:00Z"}',
            "t", '{"collection":"collecting"}',
            "t", '{"collection":"idle"}',
            "t", subprocess.TimeoutExpired("docker exec", 5),
            "f",
        ])
        with patch.dict(digest_status.__globals__, docker_exec=execute):
            self.assertEqual(digest_status(), ("waiting_for_x", "2026-12-17T00:27:00Z"))
            self.assertEqual(digest_status(), ("collecting", ""))
            self.assertEqual(digest_status(), ("processing", ""))
            self.assertEqual(digest_status(), ("processing", ""))
            self.assertEqual(digest_status(), ("idle", ""))

    def test_record_can_be_read_without_privileges_and_expires(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "status"
            status["publish_status"](path, "waiting_for_x", now=1200)
            self.assertEqual(path.read_text(), "waiting_for_x 1240\n")
            self.assertEqual(path.stat().st_mode & 0o777, 0o644)
            status["publish_status"](path, "collecting", now=1210)
            self.assertEqual(list(path.parent.iterdir()), [path])
            self.assertEqual(path.read_text(), "collecting 1250\n")


if __name__ == "__main__":
    unittest.main()
