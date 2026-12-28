import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from test_portal import client


class PreferenceTest(unittest.TestCase):
    def test_unavailable_without_openclash(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(client, "CLASH_HOOK", Path(folder) / "missing"):
            state = client.preference_status()
            self.assertFalse(state["enabled"])
            self.assertFalse(state["available"])
            self.assertIn("OpenClash", state["message"])

    def test_unrecognized_hook_is_left_untouched(self):
        for script in ("#!/bin/sh\necho hello", "# blcu-portal-ipv6\nexit 0"):
            with self.assertRaises(client.Stop):
                client.preference_script(script, True)

    def test_switch_preserves_custom_script_and_is_idempotent(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            hook = root / "overwrite.sh"
            original = "#!/bin/sh\n# Custom settings\necho test\nexit 0"
            hook.write_text(original)
            hook.chmod(0o750)

            def status():
                return {"available": True, "enabled": client.CLASH_LINE in hook.read_text()}

            with (patch.object(client, "CLASH_HOOK", hook),
                  patch.object(client, "CLASH_LOCK", root / "lock"),
                  patch.object(client, "CLASH_CACHE", root / "cache"),
                  patch.object(client, "clash_option", return_value="0"),
                  patch.object(client, "preference_status", side_effect=status)):
                client.set_preference(True)
                client.set_preference(True)
                self.assertEqual(hook.read_text().count(client.CLASH_LINE), 1)
                client.set_preference(False)
                self.assertEqual(hook.read_text(), original)
                self.assertEqual(hook.stat().st_mode & 0o777, 0o750)

    @unittest.skipUnless(shutil.which("ruby"), "Ruby is optional")
    def test_only_transform_fake_ip_direct(self):
        path = Path(__file__).resolve().parents[1] / "luci/root/usr/libexec/blcu-portal-ipv6.rb"
        source = {"mode": "direct", "dns": {"enhanced-mode": "fake-ip", "ipv6": False},
                  "rules": ["MATCH,other"], "proxies": [{"name": "existing"}]}
        cases = [source, dict(source, mode="rule"), dict(source, mode="global"),
                 dict(source, dns={"enhanced-mode": "redir-host"}),
                 dict(source, proxies=[{"name": "BLCU-IPv6-Prefer"}])]
        code = """require 'json'
load ARGV.first
puts JSON.generate(JSON.parse(STDIN.read).map { |c| BlcuIPv6.apply(c); BlcuIPv6.apply(c); c })
"""
        result = subprocess.run(["ruby", "-e", code, str(path)], input=json.dumps(cases),
                                text=True, capture_output=True, check=True)
        changed, *others = json.loads(result.stdout)
        self.assertEqual(others, cases[1:])
        self.assertEqual(changed["dns"], source["dns"])
        self.assertTrue(changed["ipv6"])
        self.assertEqual(changed["mode"], "rule")
        self.assertEqual(changed["rules"], ["NETWORK,TCP,BLCU-IPv6-Prefer", "MATCH,DIRECT"])
        self.assertEqual(len(changed["proxies"]), 2)
        self.assertEqual(changed["proxies"][1]["ip-version"], "ipv6-prefer")
