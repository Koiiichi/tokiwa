"""Read host and workspace metrics without changing services or workloads."""

import json
import math
import os
import shutil
import subprocess
import time
from pathlib import Path

PROC = Path("/proc")
DISKS = [
    ("Root disk", "/"),
    ("State disk", "/srv/development/state"),
    ("Cache disk", "/srv/development/cache"),
]
# Disks that a host can add later. Each one shows only while it is mounted,
# so a host without it shows no error row.
OPTIONAL_DISKS = [("Overflow disk", "/srv/development/overflow")]
# The host publishes this file when it tracks backup and disk levels. Without it, no row shows.
STORAGE_STATUS = "/var/lib/agent-platform-public/storage-status.json"
SCRATCH_STALE_HOURS = 36
LEVEL_WORDS = {"ok": "OK", "watch": "Watch", "warn": "Warning", "critical": "Critical"}
STORAGE_STATUS_MAX = 1024 * 1024
# The launcher starts the command of every connection with this prefix (`helper` in bin/tokiwa).
CONNECTION = [b"sudo", b"-n", b"runuser", b"-u", b"agent-workspace"]


def cpu_counters(text):
    values = [int(value) for value in text.splitlines()[0].split()[1:9]]
    return sum(values), values[3] + values[4]


def memory_values(text):
    return {
        line.split(":")[0]: int(line.split()[1]) * 1024 for line in text.splitlines()
    }


def pairs(text):
    return dict(line.split(None, 1) for line in text.splitlines())


def gib(value):
    return f"{int(value) / 1024**3:.1f} GiB"


def limit(text):
    """Return a cgroup limit as an integer, or None when the file says max."""
    value = text.strip()
    return None if value == "max" else int(value)


def cpu_max(path):
    """Return the group's cpu.max. systemd enables the cpu controller only for a group that sets a CPU quota or
    weight; without the controller the file is absent and the group has no quota."""
    try:
        return (path / "cpu.max").read_text()
    except FileNotFoundError:
        return "max 100000"


def quota_cores(text):
    quota, period = text.split()
    return None if quota == "max" else int(quota) / int(period)


def primary_interface(route):
    """Name the interface that carries the IPv4 default route."""
    for line in route.splitlines()[1:]:
        fields = line.split()
        if len(fields) > 1 and fields[1] == "00000000":
            return fields[0]
    raise ValueError("No default route.")


def interface_bytes(dev, name):
    for line in dev.splitlines()[2:]:
        label, _, counters = line.partition(":")
        if label.strip() == name:
            values = counters.split()
            return int(values[0]), int(values[8])
    raise KeyError(name)


def network_counters():
    name = primary_interface((PROC / "net/route").read_text())
    counters = interface_bytes((PROC / "net/dev").read_text(), name)
    return name, counters, time.monotonic()


def memory_in_use(path):
    """Return the bytes that the cgroup uses, without its idle page cache.

    memory.current also counts file cache that the kernel frees as soon as a program needs
    memory, so a group near its limit can have most of that limit free. Without memory.stat,
    all charged memory counts.
    """
    current = int((path / "memory.current").read_text())
    try:
        idle = int(pairs((path / "memory.stat").read_text())["inactive_file"])
    except (OSError, KeyError, ValueError):
        return current
    return max(current - idle, 0)


def workbench_limits(path, cores):
    return {
        "unit": "cloud-workbench.service",
        "cpu_used_cores": cores,
        "cpu_quota_cores": quota_cores(cpu_max(path)),
        "memory_bytes": memory_in_use(path),
        "memory_max_bytes": limit((path / "memory.max").read_text()),
        "tasks": int((path / "pids.current").read_text()),
        "tasks_max": limit((path / "pids.max").read_text()),
        # Without a quota or a limit, the host is the ceiling of the workbench.
        "host_cores": os.cpu_count(),
        "host_memory_bytes": memory_values((PROC / "meminfo").read_text())["MemTotal"],
    }


def stuck_connections():
    """List the connection sudo processes that init adopted after their connection ended.

    A live connection's sudo has the session shell as its parent. One that lost it does no work,
    and it can spin at full CPU for days. Each entry has its PID, CPU seconds and age in seconds.
    """
    ticks = os.sysconf("SC_CLK_TCK")
    uptime = float((PROC / "uptime").read_text().split()[0])
    found = []
    for folder in sorted(PROC.iterdir(), key=lambda path: path.name):
        if not folder.name.isdigit():
            continue
        try:
            stat = (folder / "stat").read_text()
            command = (folder / "cmdline").read_bytes().split(b"\0")
        except OSError:
            # The process ended during the scan.
            continue
        # The command name is in parentheses and can hold spaces; the fields follow the last one.
        name = stat[stat.index("(") + 1 : stat.rindex(")")]
        fields = stat[stat.rindex(")") + 2 :].split()
        if name != "sudo" or fields[1] != "1" or command[:5] != CONNECTION:
            continue
        found.append(
            {
                "pid": int(folder.name),
                "cpu_seconds": (int(fields[11]) + int(fields[12])) / ticks,
                "age_seconds": uptime - int(fields[19]) / ticks,
            }
        )
    return sorted(found, key=lambda process: process["pid"])


def storage_status_rows():
    """Return the Backup, Private disk and Scratch rows from the host's storage status file.

    The file is optional. A missing, unreadable, oversized or malformed file gives no rows and no
    error. A value that the file lacks, or that is not a finite number, shows as a dash.
    """
    path = os.environ.get("TOKIWA_STORAGE_STATUS") or STORAGE_STATUS
    try:
        with open(path, "rb") as handle:
            data = handle.read(STORAGE_STATUS_MAX + 1)
        if len(data) > STORAGE_STATUS_MAX:
            return []
        status = json.loads(data)
        if not isinstance(status, dict):
            return []

        def section(value):
            return value if isinstance(value, dict) else {}

        def number(value, fmt):
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                return "-"
            try:
                if not math.isfinite(float(value)):
                    return "-"
                return fmt(value)
            except (OverflowError, ValueError):
                return "-"

        def percent(value):
            return number(value, lambda v: f"{100 * v:.1f}%")

        # The level is the last word of each row: the app colours a row by it.
        def level(value):
            if not isinstance(value, str) or not value:
                return "-"
            return LEVEL_WORDS.get(value, value.capitalize())

        def count(value):
            return number(value, lambda v: f"{v:,.0f}")

        backup = section(status.get("backup"))
        private = section(section(status.get("disks")).get("private"))
        rows = [
            [
                "Backup",
                f"{count(backup.get('entries'))} / {count(backup.get('entries_limit'))} files"
                f" \u00b7 age {number(backup.get('age_s'), lambda v: f'{v / 60:.0f}')} min"
                f" \u00b7 {count(backup.get('consecutive_failures'))} failures"
                f" \u00b7 {level(backup.get('level'))}",
            ],
            [
                "Private disk",
                f"{percent(private.get('used_fraction'))} used"
                f" \u00b7 {percent(private.get('inodes_used_fraction'))} inodes used"
                f" \u00b7 {level(private.get('level'))}",
            ],
        ]
        if isinstance(status.get("scratch"), dict):
            scratch = status["scratch"]
            row = (
                f"{number(scratch.get('bytes'), lambda v: f'{v / 1024**3:.1f} GiB')}"
                f" in {count(scratch.get('folders'))} folders"
            )
            # The host measures scratch once a day; a figure older than a day and a half did not refresh.
            age = number(scratch.get("surveyed_at"), lambda v: (time.time() - v) / 3600)
            if isinstance(age, float) and age > SCRATCH_STALE_HOURS:
                row += f" \u00b7 surveyed {age:.0f} h ago"
            rows.append(["Scratch", f"{row} \u00b7 {level(scratch.get('level'))}"])
        return rows
    except Exception:
        # Health output must always come out.
        return []


def duration(seconds):
    for size, unit_name in [(86400, "day"), (3600, "hour"), (60, "minute")]:
        if seconds >= size:
            count = int(seconds // size)
            return f"{count} {unit_name}" + ("" if count == 1 else "s")
    return "under a minute"


def unit(name):
    output = subprocess.check_output(
        ["systemctl", "show", name, "-p", "ControlGroup", "-p", "ActiveState"],
        text=True,
        timeout=5,
    )
    fields = dict(line.split("=", 1) for line in output.splitlines())
    relative = fields.get("ControlGroup", "").lstrip("/")
    if not relative:
        return fields.get("ActiveState", "unknown"), None
    root = Path("/sys/fs/cgroup")
    path = (root / relative).resolve()
    if root not in path.parents:
        raise ValueError("The resource group path is invalid.")
    return fields.get("ActiveState", "unknown"), path


def collect():
    rows, errors = [], []
    metrics = {}
    # Older readers ignore this field. A missing part carries its error, never a zero.
    usage = {
        "uptime_seconds": None,
        "workbench": {"error": "no control group"},
        "storage": [],
        "network": None,
    }
    before, groups, network = None, {}, None
    try:
        before = cpu_counters((PROC / "stat").read_text())
    except (OSError, ValueError, IndexError) as exc:
        errors.append("Host CPU: " + type(exc).__name__)
    try:
        network = network_counters()
    except (OSError, ValueError, KeyError, IndexError) as exc:
        usage["network"] = {"error": type(exc).__name__}
    for label, name in [
        ("Workbench", "cloud-workbench.service"),
        ("Containers", "user@2200.service"),
    ]:
        try:
            state, path = unit(name)
            rows.append(
                [
                    "Container manager"
                    if label == "Containers"
                    else label + " service",
                    state,
                ]
            )
            if path:
                groups[label] = (
                    path,
                    int(pairs((path / "cpu.stat").read_text())["usage_usec"]),
                    time.monotonic(),
                )
        except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
            rows.append([label + " service", "Unavailable"])
            errors.append(label + ": " + type(exc).__name__)
            if label == "Workbench":
                usage["workbench"] = {"error": type(exc).__name__}
    time.sleep(1)
    host = []
    try:
        after = cpu_counters((PROC / "stat").read_text())
        if before is not None:
            total, idle = after[0] - before[0], after[1] - before[1]
            if total <= 0:
                raise ValueError("The CPU sample did not advance.")
            host.append(
                [
                    "Host CPU",
                    f"{100 * (total - idle) / total:.1f}% busy / {os.cpu_count()} CPUs",
                ]
            )
            metrics["cpu_percent"] = 100 * (total - idle) / total
        mem = memory_values((PROC / "meminfo").read_text())
        metrics["ram_percent"] = 100 * (1 - mem["MemAvailable"] / mem["MemTotal"])
        host.append(
            [
                "Host RAM available",
                gib(mem["MemAvailable"]) + " / " + gib(mem["MemTotal"]),
            ]
        )
        host.append(
            [
                "Host load (1/5/15m)",
                " / ".join((PROC / "loadavg").read_text().split()[:3]),
            ]
        )
    except (OSError, ValueError, KeyError, IndexError) as exc:
        errors.append("Host sample: " + type(exc).__name__)
    try:
        usage["uptime_seconds"] = float((PROC / "uptime").read_text().split()[0])
    except (OSError, ValueError, IndexError) as exc:
        errors.append("Uptime: " + type(exc).__name__)
    try:
        usage["stuck_connections"] = stuck_connections()
        for process in usage["stuck_connections"]:
            share = 100 * process["cpu_seconds"] / max(process["age_seconds"], 1)
            rows.append(
                [
                    "Stuck connection",
                    f"PID {process['pid']} · {duration(process['age_seconds'])}"
                    f" · {share:.0f}% of a core",
                ]
            )
    except (OSError, ValueError, IndexError) as exc:
        usage["stuck_connections"] = {"error": type(exc).__name__}
    if network:
        try:
            name, (rx, tx), started = network
            now = network_counters()
            if now[0] != name:
                raise ValueError("The default route changed.")
            elapsed = now[2] - started
            usage["network"] = {
                "interface": name,
                "rx_bytes": now[1][0],
                "tx_bytes": now[1][1],
                "rx_bytes_per_second": (now[1][0] - rx) / elapsed,
                "tx_bytes_per_second": (now[1][1] - tx) / elapsed,
            }
        except (OSError, ValueError, KeyError, IndexError, ZeroDivisionError) as exc:
            usage["network"] = {"error": type(exc).__name__}
    disks = {}
    mounted = [disk for disk in OPTIONAL_DISKS if os.path.ismount(disk[1])]
    for label, directory in DISKS + mounted:
        try:
            disk = shutil.disk_usage(directory)
            host.append([label, gib(disk.free) + " free / " + gib(disk.total)])
            disks[label] = {
                "label": label,
                "path": directory,
                "total_bytes": disk.total,
                "used_bytes": disk.used,
                "free_bytes": disk.free,
            }
        except OSError as exc:
            host.append([label, "Unavailable"])
            disks[label] = {
                "label": label,
                "path": directory,
                "error": type(exc).__name__,
            }
    host.extend(storage_status_rows())
    order = ["State disk", "Cache disk", *(label for label, _ in mounted), "Root disk"]
    usage["storage"] = [disks[key] for key in order]
    for label, (path, initial, started) in groups.items():
        try:
            current = pairs((path / "cpu.stat").read_text())
            elapsed = time.monotonic() - started
            cores = (int(current["usage_usec"]) - initial) / 1e6 / elapsed
            if label == "Workbench":
                try:
                    usage["workbench"] = workbench_limits(path, cores)
                except (OSError, ValueError) as exc:
                    usage["workbench"] = {"error": type(exc).__name__}
            quota, period = cpu_max(path).split()
            cap = "unlimited" if quota == "max" else f"{int(quota) / int(period):g}"
            rows.append([label + " CPU", f"{cores:.2f} / {cap} cores"])
            # Each reading runs in its own iteration, so that an unreadable task count keeps the RAM row.
            for title, used, maximum, fmt in [
                ("RAM", lambda: memory_in_use(path), "memory.max", gib),
                ("tasks", lambda: int((path / "pids.current").read_text()), "pids.max", str),
            ]:
                maximum = (path / maximum).read_text().strip()
                cap = "unlimited" if maximum == "max" else fmt(int(maximum))
                rows.append([label + " " + title, fmt(used()) + " / " + cap])
            rows.append(
                [
                    label + " swap cap",
                    (path / "memory.swap.max").read_text().strip() + " bytes",
                ]
            )
        except (OSError, ValueError, KeyError) as exc:
            errors.append(label + " limits: " + type(exc).__name__)
            if label == "Workbench" and "unit" not in usage["workbench"]:
                usage["workbench"] = {"error": type(exc).__name__}
    return {
        "sampled_at": time.time(),
        "rows": host + rows,
        "errors": errors,
        "metrics": metrics,
        "host": usage,
    }


if __name__ == "__main__":
    print(json.dumps(collect()))
