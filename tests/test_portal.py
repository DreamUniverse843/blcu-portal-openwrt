import importlib.machinery
import importlib.util
import ipaddress
from io import StringIO
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

loader = importlib.machinery.SourceFileLoader(
    "client", str(Path(__file__).resolve().parents[1] / "files/blcu-portal")
)
spec = importlib.util.spec_from_loader("client", loader)
client = importlib.util.module_from_spec(spec)
loader.exec_module(client)


class PortalTest(unittest.TestCase):
    def setUp(self):
        self.wan = {
            "name": "wwan", "device": "phy1-sta0", "mac": "02:00:00:00:00:01",
            "addresses": {4: ["192.0.2.20"], 6: ["2001:db8::20"]},
        }

    def reply(self, body, endpoints):
        wire = "blcuPortal(" + json.dumps(body) + ");\n" + endpoints
        return subprocess.CompletedProcess([], 0, wire.encode())

    def test_ipv4_status_and_override(self):
        value = self.reply({"result": 1, "v4ip": "192.0.2.20",
                            "stime": "2026-11-24 01:00:00"}, "192.0.2.20 192.0.2.3 443")
        with patch.object(client.subprocess, "run", return_value=value) as curl:
            status = client.check_status(self.wan, ipaddress.ip_address("192.0.2.3"))
        self.assertTrue(status["online"])
        self.assertEqual(status["endpoint"]["port"], 443)
        self.assertIn("login.blcu.edu.cn:443:192.0.2.3", curl.call_args.args[0])

    def test_ipv6_override_and_source(self):
        value = self.reply({"result": 1, "v6ip": "2001:db8:0:0::20"},
                           "2001:db8::20 2001:db8::3 443")
        with patch.object(client.subprocess, "run", return_value=value) as curl:
            status = client.check_status(self.wan, ipaddress.ip_address("2001:db8::3"))
        self.assertTrue(status["online"])
        self.assertIn("login.blcu.edu.cn:443:[2001:db8::3]", curl.call_args.args[0])
        self.assertIn("-6", curl.call_args.args[0])

    def test_does_not_accept_other_terminal(self):
        value = self.reply({"result": 1, "v4ip": "192.0.2.21"}, "192.0.2.20 192.0.2.3 443")
        with patch.object(client.subprocess, "run", return_value=value):
            with self.assertRaises(client.Retry):
                client.check_status(self.wan, None)

    def test_last_login_survives_offline_status(self):
        with tempfile.TemporaryDirectory() as folder:
            log = Path(folder) / "last-login.json"
            with patch.object(client, "LAST_LOGIN", log):
                client.observe_login(self.wan, None, {"portal_login_time": "2026-11-24 01:00:00"})
                self.assertEqual(client.observe_login(
                    self.wan, None, {"portal_login_time": ""}), "2026-11-24 01:00:00")
                self.assertEqual(client.saved_login("wan", None), "")

    def test_account_summary_keeps_only_requested_fields(self):
        peer = {"source": "192.0.2.20"}
        state = {"account": "student", "online": True, "endpoint": peer}
        with tempfile.TemporaryDirectory() as folder:
            credentials = Path(folder) / "credentials.json"
            credentials.write_text('{"account":"student"}')
            with (patch.object(client, "SECRETS", credentials),
                  patch.object(client, "read_interface", return_value=self.wan),
                  patch.object(client, "check_status", return_value=state),
                  patch.object(client, "request") as request):
                request.side_effect = lambda _, ip, url, *args, **kwargs: (
                    {"code": 1, "data": [{"login_mac": "private"}]}
                    if url.endswith("loadOnlineDevice") else
                    {"code": 1, "remain_flow": 0, "curr_group": "Plan", "user_name": "private"},
                    peer,
                )
                self.assertEqual(client.account_summary("wwan", None),
                                 {"online_devices": 1, "remain_flow": 0, "curr_group": "Plan"})
                state["account"] = "someone-else"
                request.reset_mock()
                self.assertIn("message", client.account_summary("wwan", None))
                request.assert_not_called()

    def test_watch_requires_consecutive_offline_responses(self):
        state = {"online": False}
        with (patch.object(client, "read_interface", return_value=self.wan),
              patch.object(client, "check_status",
                           side_effect=[state.copy(), client.Retry("timeout"), state.copy(), state.copy(), KeyboardInterrupt]),
              patch.object(client, "attempt_login", return_value=False) as login,
              patch.object(client, "authentication_event"),
              patch.object(client.time, "sleep")):
            with self.assertRaises(KeyboardInterrupt):
                client.run("watch", "wwan", None, 30, 2)
        login.assert_called_once()

    def test_dual_stack_distinguishes_families_and_keeps_online_path(self):
        ipv4 = ipaddress.ip_address("192.0.2.3")
        ipv6 = ipaddress.ip_address("2001:db8::3")
        self.assertEqual(client.connection_paths(self.wan, ipv4, "dual", ipv6), [(4, ipv4), (6, ipv6)])
        state = {"online": True, "endpoint": {"source": "192.0.2.20"},
                 "portal_login_time": ""}
        def probe(_wan, version, _target):
            return (state.copy(), None) if version == 4 else (None, "无 IPv6 响应")
        with (patch.object(client, "read_interface", return_value=self.wan),
              patch.object(client, "read_path", side_effect=probe),
              patch.object(client, "saved_login", return_value="")):
            result = client.snapshot("wwan", ipv4, "dual", ipv6)
        self.assertEqual(result["state"], "partial")
        self.assertEqual([row["state"] for row in result["paths"]], ["online", "unknown"])

    def test_auth_log_is_bounded_and_does_not_use_server_text(self):
        with tempfile.TemporaryDirectory() as folder:
            with patch.object(client, "EVENT_LOG", Path(folder) / "events.json"):
                for number in range(103):
                    client.authentication_event("wwan", "state", str(number), 4)
                events = client.read_events()
        self.assertEqual((len(events), events[0]["reason"], events[-1]["reason"]), (100, "3", "102"))
        self.assertEqual(client.rejection_reason({"msg": "user example password xxx"}),
                         "校园网账号或密码未通过验证")

    def test_update_checks_release_without_installing(self):
        source = "https://github.com/example/project/releases"
        self.assertEqual(client.release_source(source),
                         "https://github.com/example/project/releases/latest")
        with self.assertRaises(ValueError):
            client.release_source("http://example.com/releases")
        response = subprocess.CompletedProcess([], 0, b"https://github.com/example/project/releases/tag/v1.0.0")
        with tempfile.TemporaryDirectory() as folder:
            with (patch.object(client, "UPDATE_STATE", Path(folder) / "update.json"),
                  patch.object(client.subprocess, "run", return_value=response) as run):
                checked = client.check_update(source)
        self.assertTrue(checked["available"])
        self.assertEqual(checked["latest"], "1.0.0")
        self.assertEqual(run.call_args.args[0][0], "curl")
        run.assert_called_once()

    def test_custom_json_release_source(self):
        response = subprocess.CompletedProcess([], 0, b'{"tag_name":"1.0.0","draft":false}')
        with patch.object(client.subprocess, "run", return_value=response):
            self.assertEqual(client.fetch_release("https://mirror.example/latest.json")["tag_name"], "1.0.0")

    def test_pool_keeps_one_account_per_uplink_and_never_returns_passwords(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            primary = root / "credentials.json"
            primary.write_text('{"account":"primary","password":"main-secret"}')
            with (patch.object(client, "POOL", root / "accounts.json"),
                  patch.object(client, "POOL_STATUS", root / "state.json"),
                  patch.object(client, "SECRETS", primary),
                  patch.object(client.subprocess, "run", return_value=subprocess.CompletedProcess(
                      [], 0, b"network.interface.wwan2"))):
                with self.assertRaises(client.Stop):
                    client.edit_pool("wwan", {"interface": "wwan", "account": "x", "password": "test"})
                client.edit_pool("wwan", {"interface": "wwan2", "account": "roommate",
                                          "password": "example", "enabled": "1"})
                client.edit_pool("wwan", {"interface": "wwan2", "account": "roommate",
                                          "password": "", "enabled": "0"})
                self.assertEqual(client.read_mapping(client.POOL)["wwan2"]["password"], "example")
                self.assertEqual(client.pool_rows()[0]["status"]["state"], "disabled")
                self.assertNotIn("password", client.pool_rows()[0])
                with self.assertRaises(client.Stop):
                    client.edit_pool("wwan", {"interface": "wwan3", "account": "roommate",
                                              "password": "different", "enabled": "1"})
                client.edit_pool("wwan", {"interface": "wwan2"}, remove=True)
                self.assertEqual(client.pool_rows(), [])

    def test_same_account_on_separate_uplinks(self):
        links = {
            "wan4": {**self.wan, "device": "eth4", "mac": "02:00:00:00:00:04"},
            "wan6": {**self.wan, "device": "eth6", "mac": "02:00:00:00:00:06"},
        }
        with (tempfile.TemporaryDirectory() as folder,
              patch.object(client, "POOL", Path(folder) / "accounts.json"),
              patch.object(client, "read_interface", side_effect=links.__getitem__),
              patch.object(client.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, b"interface")),
              patch.dict(client.os.environ, {"BLCU_CHECK_DUPLICATES": "0"})):
            for name in links:
                client.edit_pool(None, {"interface": name, "account": "student",
                                        "password": "example", "enabled": "1"})
            entries = client.read_mapping(client.POOL)
            self.assertEqual(set(client.pool_probe(None, entries)[0]), set(links))
            client.os.environ["BLCU_CHECK_DUPLICATES"] = "1"
            self.assertEqual(len(client.pool_probe(None, entries)[0]), 1)
            client.os.environ["BLCU_CHECK_DUPLICATES"] = "0"
            links["wan6"]["mac"] = links["wan4"]["mac"]
            self.assertEqual(len(client.pool_probe(None, entries)[0]), 1)

    def test_pool_prefers_live_interface_over_stale_online_status(self):
        entries = {"wwan6": {"enabled": True}, "wwan4": {"enabled": True, "server_ip": "192.0.2.3"}}
        current = {"wwan6": {"state": "online"}, "wwan4": {"state": "unknown"}}
        with (patch.object(client, "read_mapping", side_effect=[entries, current]),
              patch.object(client, "read_interface", side_effect=[client.Retry("down"), self.wan]),
              patch.object(client, "snapshot", return_value={"interface": "wwan4"}) as snapshot):
            result = client.configured_status("wwan", None, "dual", None, True)
        self.assertEqual(result["interface"], "wwan4")
        snapshot.assert_called_once_with("wwan4", ipaddress.ip_address("192.0.2.3"), "auto", None)

    def test_pool_server_override_roundtrip(self):
        default = (ipaddress.ip_address("192.0.2.3"), "dual", ipaddress.ip_address("2001:db8::3"))
        binding = {"interface": "wwan6", "account": "student", "password": "test",
                   "enabled": "1", "server_ip": "2001:db8::4", "nas_ip": "192.0.2.9"}
        with (tempfile.TemporaryDirectory() as folder,
              patch.object(client, "POOL", Path(folder) / "accounts.json"),
              patch.object(client.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, b"interface"))):
            client.edit_pool(None, binding)
            update = {"interface": "wwan6", "enabled": "1"}
            client.edit_pool(None, update)
            entry = client.pool_rows()[0]
            self.assertEqual(entry["server_ip"], "2001:db8::4")
            self.assertEqual(entry["nas_ip"], "192.0.2.9")
            with self.assertRaises(client.Stop):
                client.edit_pool(None, dict(update, nas_ip="invalid"))
            self.assertEqual(client.pool_connection(entry, *default),
                             (ipaddress.ip_address("2001:db8::4"), "auto", None))
            with self.assertRaises(client.Stop):
                client.edit_pool(None, dict(update, server_ip="bad-address"))
            self.assertEqual(client.pool_rows()[0], entry)
            client.edit_pool(None, dict(update, server_ip=""))
            self.assertEqual(client.pool_connection(client.pool_rows()[0], *default), default)
            self.assertEqual(client.read_mapping(client.POOL)["wwan6"]["password"], "test")

    def test_pool_rejects_virtual_or_duplicate_devices(self):
        physical = {**self.wan, "name": "wwan2", "device": "phy2-sta0", "mac": "02:00:00:00:00:02"}
        duplicate = {**physical, "name": "wwan3"}
        virtual = {**physical, "name": "wwan4", "device": "macvlan0", "kind": "macvlan"}
        links = {"wwan": self.wan, "wwan2": physical, "wwan3": duplicate, "wwan4": virtual}
        other = {name: {"enabled": True, "account": name} for name in links if name != "wwan"}
        with (patch.object(client, "read_interface", side_effect=links.__getitem__),
              patch.object(client, "read_mapping", return_value={"account": "primary"})):
            candidates, rejected = client.pool_probe("wwan", other)
        self.assertEqual(list(candidates), ["wwan2"])
        self.assertIn("实际设备或 MAC", rejected["wwan3"]["message"])
        self.assertIn("实际网络设备", rejected["wwan4"]["message"])

    def test_pool_never_submits_for_another_online_account(self):
        entry = {"enabled": True, "account": "roommate", "password": "example"}
        wan = {**self.wan, "name": "wwan2"}
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            with (patch.object(client, "POOL", root / "accounts.json"),
                  patch.object(client, "POOL_STATUS", root / "state.json"),
                  patch.object(client, "EVENT_LOG", root / "events.json"),
                  patch.object(client, "pool_probe", return_value=({"wwan2": wan}, {})),
                  patch.object(client, "check_connection", return_value=(
                      [{"online": True, "account": "someone-else"}], {})),
                  patch.object(client, "attempt_login") as login):
                client.write_private_json(client.POOL, {"wwan2": entry})
                client.pool_cycle("wwan", None, "auto", None, 1, {})
                self.assertEqual(client.pool_rows()[0]["status"]["state"], "failed")
                login.assert_not_called()

    def test_pool_logs_transitions_once_and_keeps_latest_first(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            entry = {"enabled": True, "account": "private", "password": "secret"}
            online = {"online": True, "account": "private"}
            with (patch.object(client, "POOL", root / "accounts.json"),
                  patch.object(client, "POOL_STATUS", root / "state.json"),
                  patch.object(client, "EVENT_LOG", root / "log.json"),
                  patch.object(client, "pool_probe", return_value=({"wwan": self.wan}, {})),
                  patch.object(client, "observe_login"),
                  patch.object(client, "check_connection", side_effect=[
                      ([online], {}), ([online], {}), client.Retry("timeout"), ([online], {})])):
                client.write_private_json(client.POOL, {"wwan": entry})
                prev = {}
                for _ in range(4):
                    prev = client.pool_cycle(None, None, "auto", None, 2, prev)
                with patch("builtins.print") as output:
                    client.serve_rpc("rpc-logs", "wwan", None, "auto", None, "", True, "pool")
                data = output.call_args.args[0]
                self.assertNotIn("secret", data)
                self.assertNotIn("private", data)
                events = json.loads(data)["entries"]
                self.assertEqual([row["event"] for row in events], ["state", "check_failed", "state"])
                self.assertEqual(events[1]["reason"], "timeout")
                self.assertEqual(events[0]["reason"], "检测到已认证")

    def test_pool_confirmation_checks_the_authenticated_account(self):
        with (patch.object(client.time, "sleep"),
              patch.object(client, "check_status", return_value={
                  "online": True, "account": "other-account"
              }),
              patch.object(client, "observe_login") as observe):
            with self.assertRaises(client.Stop):
                client.confirm_login(self.wan, None, expected_account="roommate")
            observe.assert_not_called()

    def test_pool_mode_can_reuse_the_existing_uplink_and_account(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            old = root / "credentials.json"
            old.write_text('{"account":"student","password":"secret"}')
            with (patch.object(client, "POOL", root / "accounts.json"),
                  patch.object(client, "POOL_STATUS", root / "pool-status.json"),
                  patch.object(client, "SECRETS", old),
                  patch.object(client.sys, "stdin", StringIO(
                      '{"interface":"wwan","account":":main-credentials","enabled":"1"}')),
                  patch.object(client.subprocess, "run", return_value=subprocess.CompletedProcess(
                      [], 0, b"network.interface.wwan")),
                  patch("builtins.print")):
                client.serve_rpc("rpc-pool-save", "wwan", None, "auto", None, "", True, "pool")
                self.assertEqual(client.selected_pool_member()[0], "wwan")
                self.assertEqual(client.pool_rows()[0]["account"], "student")

    def test_ipv6_upstream_shows_dhcpv6_child_but_excludes_other_networks(self):
        wire = {"interface": [
            {"interface": "wwan", "up": True, "l3_device": "phy1-sta0"},
            {"interface": "wwan_6", "up": True, "proto": "dhcpv6", "l3_device": "phy1-sta0",
             "ipv6-address": [{"address": "2001:db8::20", "mask": 128}],
             "ipv6-prefix": [{"address": "2001:db8:1234::", "mask": 48, "valid": 3600}],
             "route": [{"target": "::", "mask": 0}], "dns-server": ["2001:db8::53", "192.0.2.53"]},
            {"interface": "lan", "up": True, "l3_device": "br-lan"}
        ]}
        with patch.object(client.subprocess, "run", return_value=subprocess.CompletedProcess(
                [], 0, json.dumps(wire).encode())):
            uplinks = client.ipv6_upstreams("wwan", False)["upstreams"]
        self.assertEqual([entry["interface"] for entry in uplinks], ["wwan", "wwan_6"])
        self.assertTrue(uplinks[1]["default_route"])
        self.assertEqual(uplinks[1]["prefixes"][0]["prefix"], "2001:db8:1234::/48")
        self.assertEqual(uplinks[1]["dns"], ["2001:db8::53"])

    def test_ipv6_nas_uses_source_as_userip(self):
        source = "2001:db8::20"
        entry = {"account": "student", "password": "private", "nas_ip": "192.0.2.9"}
        session = {"endpoint": {"source": source}, "portal_mac": None}
        config = {"login_method": 1, "check_online_method": 0, "account_prefix": 0,
                  "password_cut": 0, "en_md5": 0}
        with (patch.object(client, "request", side_effect=[
                ({"data": config}, session["endpoint"]), ({"result": 1}, {})]) as request,
              patch("builtins.print")):
            client.login(self.wan, None, session, credentials=entry)
        fields = request.call_args.args[4]
        self.assertEqual(fields["wlan_ac_ip"], entry["nas_ip"])
        self.assertEqual(fields["wlan_user_ip"], source)
        self.assertEqual(fields["wlan_user_ipv6"], "")
        self.assertEqual(client.portal_addresses(self.wan, source, ""), ("192.0.2.20", source))
        self.assertEqual(client.portal_addresses(self.wan, "192.0.2.20", ""), ("192.0.2.20", ""))

    def test_history_is_per_interface_and_accepts_legacy_file(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "last-login.json"
            path.write_text('{"interface":"wwan","time":"old","server_ip":""}')
            with patch.object(client, "LAST_LOGIN", path):
                self.assertEqual(client.saved_login("wwan", None), "old")
                for name in ("wwan4", "wwan6"):
                    client.observe_login({"name": name}, None, {"portal_login_time": "time-" + name})
                for name in ("wwan4", "wwan6"):
                    self.assertEqual(client.saved_login(name, None), "time-" + name)

    def rpc(self, mode, name, entries):
        with (patch.object(client.sys, "stdin", StringIO(json.dumps({"interface": name}))),
              patch.object(client, "read_mapping", return_value=entries),
              patch("builtins.print") as output):
            client.serve_rpc("rpc-" + mode, "wwan4", None, "dual", None, "", True, "pool")
            return json.loads(output.call_args.args[0])

    def test_rpc_queries_selected_pool_interface_and_account(self):
        entry = {"enabled": True, "account": "student", "server_ip": "2001:db8::5"}
        entries = {"wwan4": dict(entry, server_ip="192.0.2.1"), "wwan6": entry}
        target = ("wwan6", ipaddress.ip_address(entry["server_ip"]), "auto", None)
        with (patch.object(client, "snapshot", return_value={"state": "offline"}) as status,
              patch.object(client, "account_summary", return_value={}) as summary):
            self.assertEqual(self.rpc("status", "wwan6", entries)["state"], "offline")
            status.assert_called_once_with(*target, expected="student")
            self.rpc("account", "wwan6", entries)
            summary.assert_called_once_with(*target, credentials=entry)

    def test_rpc_actions_require_enabled_target_and_use_its_server(self):
        entry = {"enabled": True, "account": "student", "password": "private", "server_ip": "2001:db8::5"}
        entries = {"wwan4": dict(entry, enabled=False), "wwan6": entry}
        with (patch.object(client, "pool_probe", return_value=({"wwan6": self.wan}, {})),
              patch.object(client, "is_paused", return_value=False),
              patch.object(client, "clear_pause") as clear,
              patch.object(client.subprocess, "Popen") as spawn):
            for op in ("login", "logout", "resume"):
                for name in ("", "lan", "wwan4", "../wwan6"):
                    self.assertFalse(self.rpc(op, name, entries)["ok"])
            spawn.assert_not_called()
            clear.assert_not_called()
            for op in ("login", "logout"):
                self.assertTrue(self.rpc(op, "wwan6", entries)["ok"])
                command = spawn.call_args.args[0]
                self.assertEqual(command[2:5], [op, "--interface", "wwan6"])
                self.assertIn("--pool-member", command)
                self.assertIn(entry["server_ip"], command)
                self.assertNotIn("private", command)
            self.assertTrue(self.rpc("resume", "wwan6", entries)["ok"])
            clear.assert_called_once_with("wwan6")

    def test_manual_login_uses_bound_credentials_and_local_mac(self):
        entry = {"account": "student", "password": "private"}
        session = {"online": False, "portal_mac": "00:00:00:00:00:00"}
        with (patch.object(client, "read_interface", return_value=self.wan),
              patch.object(client, "check_connection", return_value=([session], {})),
              patch.object(client, "authentication_event"), patch("builtins.print"),
              patch.object(client, "is_paused", return_value=False),
              patch.object(client, "attempt_login", return_value=True) as attempt):
            client.run("login", "wwan", None, 60, 2, credentials=entry)
            attempt.assert_called_once_with(self.wan, None, dict(session, portal_mac=None),
                                            "auto", credentials=entry)

    def test_mismatch_and_errors_are_isolated_by_interface(self):
        state = {"online": True, "account": "different", "endpoint": {"source": "192.0.2.20"}}
        events = [{"interface": name, "event": "failed", "reason": name} for name in ("wwan", "wwan6")]
        with (patch.object(client, "read_interface", return_value=self.wan),
              patch.object(client, "read_events", return_value=events),
              patch.object(client, "check_connection", return_value=([state], {}))):
            result = client.snapshot("wwan", None, expected="student")
            self.assertEqual(result["state"], "mismatch")
            self.assertFalse(result["ok"])
            state["online"] = False
            self.assertEqual(client.snapshot("wwan", None)["last_error"], "wwan")
        self.assertEqual(client.rejection_reason({"msg": "Portal协议认证出现异常！"}), "Portal 协议认证出现异常")

    def test_logout_targets_only_the_verified_session_and_pauses_reconnect(self):
        online = {"online": True, "account": "student", "server_ip": None, "portal_mac": None,
                  "endpoint": {"source": "192.0.2.20"}}
        offline = {**online, "online": False}
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            with (patch.object(client, "AUTH_LOCK", root / "lock"),
                  patch.object(client, "PAUSED", root / "paused"),
                  patch.object(client, "read_interface", return_value=self.wan),
                  patch.object(client, "check_connection", side_effect=[([online], {}), ([offline], {})]),
                  patch.object(client, "check_status", return_value=online),
                  patch.object(client, "request", side_effect=[
                      ({"data": {"login_method": 1, "ac_logout": 1}}, {"source": "192.0.2.20"}),
                      ({"result": 1}, {})]) as request,
                  patch.object(client, "authentication_event") as event):
                client.logout_current("wwan", None, "auto", None, expected="student")
                self.assertTrue(client.is_paused("wwan"))
                self.assertTrue(request.call_args.args[2].endswith("/logout"))
                self.assertEqual(request.call_args.args[4]["wlan_user_ip"], "192.0.2.20")
                self.assertEqual(request.call_args.args[4]["ac_logout"], "1")
                self.assertEqual(event.call_args.args[1], "logout")
                client.clear_pause("wwan")
                self.assertFalse(client.is_paused("wwan"))


if __name__ == "__main__":
    unittest.main()
