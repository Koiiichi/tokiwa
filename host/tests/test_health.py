"""Test Linux resource metric calculations without host changes."""

import importlib.util
import json
import os
import tempfile
import unittest
from collections import namedtuple
from pathlib import Path
from unittest import mock

spec = importlib.util.spec_from_file_location(
    "health", Path(__file__).resolve().parents[1] / "workbench-health.py"
)
health = importlib.util.module_from_spec(spec)
spec.loader.exec_module(health)


class HealthTests(unittest.TestCase):
    def test_cpu_avoids_double_counting_guest_time(self):
        self.assertEqual(health.cpu_counters("cpu 10 2 3 80 5 0 0 0 7 1\n"), (100, 85))

    def test_available_memory_and_units(self):
        values = health.memory_values("MemTotal: 1048576 kB\nMemAvailable: 524288 kB\n")
        self.assertEqual(health.gib(values["MemTotal"]), "1.0 GiB")
        self.assertEqual(health.gib(values["MemAvailable"]), "0.5 GiB")

    def test_limit_values_read_max_as_unlimited(self):
        self.assertIsNone(health.limit("max\n"))
        self.assertEqual(health.limit("25769803776\n"), 25769803776)

    def test_cpu_quota_in_cores(self):
        self.assertEqual(health.quota_cores("600000 100000\n"), 6.0)
        self.assertIsNone(health.quota_cores("max 100000\n"))

    def test_primary_interface_has_the_default_route(self):
        route = (
            "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\n"
            "docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\n"
            "ens5\t00000000\t0100000A\t0003\t0\t0\t100\t00000000\n"
        )
        self.assertEqual(health.primary_interface(route), "ens5")
        with self.assertRaises(ValueError):
            health.primary_interface(route.splitlines()[0] + "\n")

    def test_interface_counters_are_received_and_sent_bytes(self):
        dev = (
            "Inter-|   Receive |  Transmit\n"
            " face |bytes packets errs drop fifo frame compressed multicast|bytes\n"
            "    lo: 900 9 0 0 0 0 0 0 900 9 0 0 0 0 0 0\n"
            "  ens5: 5000 40 0 0 0 0 0 0 7000 50 0 0 0 0 0 0\n"
        )
        self.assertEqual(health.interface_bytes(dev, "ens5"), (5000, 7000))
        with self.assertRaises(KeyError):
            health.interface_bytes(dev, "eth9")


Usage = namedtuple("Usage", "total used free")


class CollectTests(unittest.TestCase):
    """Run collect() against a fake /proc and cgroup tree."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.proc = root / "proc"
        (self.proc / "net").mkdir(parents=True)
        (self.proc / "stat").write_text("cpu 10 0 10 80 0 0 0 0 0 0\n")
        (self.proc / "meminfo").write_text(
            "MemTotal: 1048576 kB\nMemAvailable: 524288 kB\n"
        )
        (self.proc / "loadavg").write_text("0.10 0.20 0.30 1/100 42\n")
        (self.proc / "uptime").write_text("273600.25 900000.00\n")
        (self.proc / "net/route").write_text(
            "Iface\tDestination\tGateway\nens5\t00000000\t0100000A\n"
        )
        (self.proc / "net/dev").write_text(
            "h1\nh2\n  ens5: 1000 0 0 0 0 0 0 0 2000 0 0 0 0 0 0 0\n"
        )
        self.group = root / "workbench"
        self.group.mkdir()
        for name, value in {
            "cpu.stat": "usage_usec 1000000\n",
            "cpu.max": "600000 100000\n",
            # 10 GiB charged, of which 4 GiB is idle page cache that the kernel frees first.
            "memory.current": str(10 * 1024**3),
            "memory.stat": "anon 5368709120\nfile 5368709120\ninactive_file 4294967296\n",
            "memory.max": str(24 * 1024**3),
            "memory.swap.max": "0",
            "pids.current": "212",
            "pids.max": "4096",
        }.items():
            (self.group / name).write_text(value)

    def tearDown(self):
        self.temp.cleanup()

    def collect(self, mounted=()):
        slept = []

        def advance(seconds):
            # The CPU, cgroup and network counters advance during the sample window.
            slept.append(seconds)
            (self.proc / "stat").write_text("cpu 35 0 35 130 0 0 0 0 0 0\n")
            (self.group / "cpu.stat").write_text("usage_usec 2500000\n")
            (self.proc / "net/dev").write_text(
                "h1\nh2\n  ens5: 3000 0 0 0 0 0 0 0 2500 0 0 0 0 0 0 0\n"
            )

        with (
            mock.patch.object(health, "PROC", self.proc),
            # The machine that runs the tests can have an optional disk mounted.
            mock.patch.object(health.os.path, "ismount", lambda path: path in mounted),
            mock.patch.object(health, "unit", lambda name: ("active", self.group)),
            mock.patch.object(health.time, "sleep", advance),
            mock.patch.object(
                health.time, "monotonic", lambda: 101.0 if slept else 100.0
            ),
            mock.patch.object(
                health.shutil,
                "disk_usage",
                lambda path: Usage(100 * 1024**3, 40 * 1024**3, 55 * 1024**3),
            ),
        ):
            return health.collect()

    def test_a_mounted_optional_disk_adds_a_row_and_a_bar(self):
        sample = self.collect(mounted={"/srv/development/overflow"})
        self.assertEqual(
            [disk["label"] for disk in sample["host"]["storage"]],
            ["State disk", "Cache disk", "Overflow disk", "Root disk"],
        )
        self.assertEqual(sample["host"]["storage"][2]["path"], "/srv/development/overflow")
        self.assertEqual(dict(sample["rows"])["Overflow disk"], "55.0 GiB free / 100.0 GiB")

    def test_an_optional_disk_that_is_not_mounted_shows_nothing(self):
        sample = self.collect()
        self.assertNotIn("Overflow disk", dict(sample["rows"]))
        self.assertNotIn("Overflow disk", [d["label"] for d in sample["host"]["storage"]])

    def test_existing_fields_remain_for_older_readers(self):
        sample = self.collect()
        self.assertEqual(
            set(sample) - {"host"}, {"sampled_at", "rows", "errors", "metrics"}
        )
        self.assertEqual(sample["metrics"]["cpu_percent"], 50.0)
        rows = dict(sample["rows"])
        self.assertEqual(rows["Root disk"], "55.0 GiB free / 100.0 GiB")
        self.assertEqual(rows["Workbench RAM"], "6.0 GiB / 24.0 GiB")
        self.assertEqual(sample["errors"], [])

    def test_host_reports_live_workbench_limits(self):
        workbench = self.collect()["host"]["workbench"]
        self.assertEqual(workbench["unit"], "cloud-workbench.service")
        self.assertEqual(workbench["cpu_quota_cores"], 6.0)
        self.assertAlmostEqual(workbench["cpu_used_cores"], 1.5)
        self.assertEqual(workbench["memory_bytes"], 6 * 1024**3)
        self.assertEqual(workbench["memory_max_bytes"], 24 * 1024**3)
        self.assertEqual((workbench["tasks"], workbench["tasks_max"]), (212, 4096))

    def test_ram_leaves_out_idle_page_cache(self):
        sample = self.collect()
        self.assertEqual(dict(sample["rows"])["Workbench RAM"], "6.0 GiB / 24.0 GiB")
        self.assertEqual(sample["host"]["workbench"]["memory_bytes"], 6 * 1024**3)

    def test_ram_without_memory_stat_counts_all_charged_memory(self):
        (self.group / "memory.stat").unlink()
        sample = self.collect()
        self.assertEqual(dict(sample["rows"])["Workbench RAM"], "10.0 GiB / 24.0 GiB")
        self.assertEqual(sample["host"]["workbench"]["memory_bytes"], 10 * 1024**3)
        self.assertEqual(sample["errors"], [])

    def test_ram_is_never_negative(self):
        (self.group / "memory.stat").write_text(f"inactive_file {20 * 1024**3}\n")
        sample = self.collect()
        self.assertEqual(dict(sample["rows"])["Workbench RAM"], "0.0 GiB / 24.0 GiB")

    def test_an_unreadable_task_count_keeps_the_ram_row(self):
        (self.group / "pids.current").unlink()
        rows = dict(self.collect()["rows"])
        self.assertEqual(rows["Workbench RAM"], "6.0 GiB / 24.0 GiB")
        self.assertNotIn("Workbench tasks", rows)

    def test_unlimited_workbench_limits_are_null(self):
        (self.group / "cpu.max").write_text("max 100000\n")
        (self.group / "memory.max").write_text("max\n")
        (self.group / "pids.max").write_text("max\n")
        workbench = self.collect()["host"]["workbench"]
        self.assertIsNone(workbench["cpu_quota_cores"])
        self.assertIsNone(workbench["memory_max_bytes"])
        self.assertIsNone(workbench["tasks_max"])
        # The host is then the ceiling: its CPUs and its memory.
        self.assertEqual(workbench["host_cores"], os.cpu_count())
        self.assertEqual(workbench["host_memory_bytes"], 1048576 * 1024)

    def test_a_group_without_the_cpu_controller_has_no_quota(self):
        # systemd leaves the cpu controller off for a group with no CPU quota or weight, so cpu.max is absent.
        (self.group / "cpu.max").unlink()
        sample = self.collect()
        self.assertIsNone(sample["host"]["workbench"]["cpu_quota_cores"])
        self.assertTrue(dict(sample["rows"])["Workbench CPU"].endswith("/ unlimited cores"))

    def test_host_reports_uptime_storage_and_network(self):
        host = self.collect()["host"]
        self.assertEqual(host["uptime_seconds"], 273600.25)
        self.assertEqual(
            [disk["label"] for disk in host["storage"]],
            ["State disk", "Cache disk", "Root disk"],
        )
        self.assertEqual(
            host["storage"][0],
            {
                "label": "State disk",
                "path": "/srv/development/state",
                "total_bytes": 100 * 1024**3,
                "used_bytes": 40 * 1024**3,
                "free_bytes": 55 * 1024**3,
            },
        )
        self.assertEqual(
            host["network"],
            {
                "interface": "ens5",
                "rx_bytes": 3000,
                "tx_bytes": 2500,
                "rx_bytes_per_second": 2000.0,
                "tx_bytes_per_second": 500.0,
            },
        )

    def status_rows(self, content, name="storage-status.json"):
        path = Path(self.temp.name) / name
        if content is not None:
            path.write_text(content)
        with mock.patch.dict(health.os.environ, {"TOKIWA_STORAGE_STATUS": str(path)}):
            return self.collect()

    def test_storage_status_adds_a_backup_and_a_private_disk_row(self):
        status = {
            "epoch": 1,
            "backup": {
                "age_s": 600,
                "consecutive_failures": 2,
                "entries": 83174,
                "entries_limit": 100000,
                "bytes": 1,
                "bytes_limit": 2,
                "level": "warn",
                "contributors": [],
            },
            "disks": {
                "private": {
                    "used_fraction": 0.425,
                    "inodes_used_fraction": 0.1,
                    "level": "ok",
                }
            },
        }
        sample = self.status_rows(json.dumps(status))
        rows = dict(sample["rows"])
        self.assertEqual(
            rows["Backup"], "83,174 / 100,000 files \u00b7 age 10 min \u00b7 2 failures \u00b7 Warning"
        )
        self.assertEqual(
            rows["Private disk"], "42.5% used \u00b7 10.0% inodes used \u00b7 OK"
        )
        self.assertEqual(sample["errors"], [])

    def test_storage_status_adds_a_scratch_row(self):
        gib = 1024**3
        cases = [
            ({"bytes": int(21.3 * gib), "folders": 14, "level": "ok"}, "21.3 GiB in 14 folders \u00b7 OK"),
            ({"bytes": 0, "folders": 0, "level": "watch"}, "0.0 GiB in 0 folders \u00b7 Watch"),
            ({"bytes": "many", "folders": 14, "level": "warn"}, "- in 14 folders \u00b7 Warning"),
        ]
        for scratch, row in cases:
            with self.subTest(scratch=scratch):
                self.tearDown()
                self.setUp()
                rows = dict(self.status_rows(json.dumps({"backup": {}, "disks": {}, "scratch": scratch}))["rows"])
                self.assertEqual(rows["Scratch"], row)

    def test_an_old_scratch_survey_shows_its_age(self):
        now = health.time.time()
        old = {"bytes": 1024**3, "folders": 2, "level": "ok", "surveyed_at": now - 40 * 3600}
        rows = dict(self.status_rows(json.dumps({"backup": {}, "disks": {}, "scratch": old}))["rows"])
        self.assertEqual(rows["Scratch"], "1.0 GiB in 2 folders \u00b7 surveyed 40 h ago \u00b7 OK")
        self.tearDown()
        self.setUp()
        fresh = dict(old, surveyed_at=now - 3600)
        rows = dict(self.status_rows(json.dumps({"backup": {}, "disks": {}, "scratch": fresh}))["rows"])
        self.assertEqual(rows["Scratch"], "1.0 GiB in 2 folders \u00b7 OK")

    def test_a_status_without_scratch_has_no_scratch_row(self):
        rows = dict(self.status_rows(json.dumps({"backup": {}, "disks": {}}))["rows"])
        self.assertNotIn("Scratch", rows)
        self.assertIn("Backup", rows)

    def test_missing_status_values_show_a_dash(self):
        sample = self.status_rows(json.dumps({"backup": {"level": None}, "disks": {}}))
        rows = dict(sample["rows"])
        self.assertEqual(
            rows["Backup"], "- / - files \u00b7 age - min \u00b7 - failures \u00b7 -"
        )
        self.assertEqual(
            rows["Private disk"], "- used \u00b7 - inodes used \u00b7 -"
        )

    def test_hostile_status_files_do_not_crash_health(self):
        huge = '{"backup": {"entries": 1' + "0" * 400 + ', "age_s": NaN, "entries_limit": Infinity}}'
        for content in [huge, "x" * (1024 * 1024 + 1)]:
            self.tearDown()
            self.setUp()
            sample = self.status_rows(content)
            self.assertEqual(sample["errors"], [])
            self.assertIn("Root disk", dict(sample["rows"]))
        self.tearDown()
        self.setUp()
        backup = dict(self.status_rows(huge)["rows"])
        self.assertEqual(backup.get("Backup"), "- / - files \u00b7 age - min \u00b7 - failures \u00b7 -")
        self.tearDown()
        self.setUp()
        folder = Path(self.temp.name) / "status-dir"
        folder.mkdir()
        sample = self.status_rows(None, name="status-dir")
        self.assertNotIn("Backup", dict(sample["rows"]))
        self.assertEqual(sample["errors"], [])

    def test_without_a_usable_status_file_the_rows_are_unchanged(self):
        baseline = [row[0] for row in self.status_rows(None)["rows"]]
        self.assertNotIn("Backup", baseline)
        self.assertNotIn("Private disk", baseline)
        for content in ["not json", "[1, 2]", "null", "7"]:
            # Restore the fake counters that the previous run advanced.
            self.tearDown()
            self.setUp()
            sample = self.status_rows(content)
            self.assertEqual([row[0] for row in sample["rows"]], baseline)
            self.assertEqual(sample["errors"], [])

    def test_a_stuck_connection_is_a_tokiwa_sudo_that_lost_its_parent(self):
        """Only an adopted `sudo -n runuser -u agent-workspace` counts; a live one keeps its parent."""
        helper = ["sudo", "-n", "runuser", "-u", "agent-workspace", "--", "env"]

        def process(pid, comm, ppid, cmdline, utime=0, stime=0, start=0):
            folder = self.proc / str(pid)
            folder.mkdir()
            rest = ["S", str(ppid)] + ["0"] * 9 + [str(utime), str(stime)] + ["0"] * 6 + [str(start)]
            (folder / "stat").write_text(f"{pid} ({comm}) " + " ".join(rest) + "\n")
            (folder / "cmdline").write_text("\0".join(cmdline) + "\0")

        # Uptime is 273600.25 s; at 100 ticks a second the stuck one started 86400.25 s before.
        process(4242, "sudo", 1, helper, utime=8_000_000, stime=640_000, start=18_720_000)
        process(4300, "sudo", 4299, helper, start=27_000_000)
        process(4400, "sudo", 1, ["sudo", "-n", "/bin/bash", "-l"], start=27_000_000)
        process(4500, "python3", 1, ["python3", "x"], start=27_000_000)
        (self.proc / "4600").mkdir()  # A process that ended during the scan.
        with mock.patch.object(health.os, "sysconf", lambda name: 100):
            sample = self.collect()
        self.assertEqual(
            sample["host"]["stuck_connections"],
            [{"pid": 4242, "cpu_seconds": 86400.0, "age_seconds": 86400.25}],
        )
        self.assertEqual(
            dict(sample["rows"])["Stuck connection"],
            "PID 4242 · 1 day · 100% of a core",
        )

    def test_no_stuck_connection_gives_an_empty_list_and_no_row(self):
        sample = self.collect()
        self.assertEqual(sample["host"]["stuck_connections"], [])
        self.assertNotIn("Stuck connection", dict(sample["rows"]))

    def test_unreadable_parts_report_an_error_instead_of_zero(self):
        (self.proc / "uptime").unlink()
        (self.proc / "net/route").unlink()
        (self.group / "memory.current").unlink()
        sample = self.collect()
        host = sample["host"]
        self.assertEqual(host["uptime_seconds"], None)
        self.assertEqual(host["network"], {"error": "FileNotFoundError"})
        self.assertEqual(host["workbench"], {"error": "FileNotFoundError"})
        self.assertIn("Uptime: FileNotFoundError", sample["errors"])


if __name__ == "__main__":
    unittest.main()
