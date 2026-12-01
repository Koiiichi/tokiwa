# Health

The Health view shows the state of the cloud host as plain text: the instance, an estimate of its spend, the limits of the workbench service, storage and network.
It does not change the host, its workloads or its service limits. The spend figures are an estimate at list prices, not billing data.

`h` opens the view and `w` returns to the sessions. When a terminal had the keyboard before Health opened, `w` returns to that terminal.

## Sections

| Section | Rows | Source |
| --- | --- | --- |
| Workstation | `Instance:` (the instance ID, type and region, and its state when it is not running), `Uptime:`, an amber `Stuck connection:` row for each [stuck connection](host.md#stuck-connections) (its PID, age and CPU share), `Authorization:` (days left) and the end time | `tokiwa spend`, `tokiwa health`, `health.json` |
| Spend (estimate) | `Spent so far:` and, with a budget, a bar of it against the budget, `Forecast:`, `Month to date:` (or `Since <day>:` with `prior_spend_until`), and a note on what the estimate counts | `tokiwa spend`, `health.json` |
| Workbench limits | `CPU` of the CPU quota, `Memory` of the memory limit, `Tasks` of the task limit, each as a bar. Without a quota or a limit, CPU and memory show their share of the host, the workbench's ceiling | `tokiwa health`: the cgroup of `cloud-workbench.service` |
| Storage | One bar for each disk that the host reports, used of total: the state, cache and root disks, and the overflow disk (`/srv/development/overflow`) only while it is mounted. When the host publishes a storage status file, also a `Backup:` row (level, files of the limit, age, failures), a `Private disk:` row (space and inodes used, level) and, once the host has measured scratch, a `Scratch:` row (level, size, folder count, and the survey age when it is older than 36 hours); a missing value shows `-` | `tokiwa health` |
| Network · INTERFACE | `Received:` and `Sent:`: the rate now and the total since boot | `tokiwa health`: the interface of the default IPv4 route |

The last line gives the time of the sample and its age, for example `Sampled 14:02:31 · 12s ago`. It adds the state when the state is not `live`. When the sample is older than 65 seconds or the last read failed, the line says `last known`, and the section titles and values say it too: `Workbench limits · last known`, `Storage · last known`, `Network · ens5 · last known`, a `Stuck connection:` row that ends with `· last known`, an `Uptime:` value that ends with `· at HH:MM` (with the date when the sample is from another day), and `Spend (estimate · last known)` with an `Instance:` value that ends with `· last known`. The values keep their quieter colour. The [problem band](interface.md#problem-band) under the header names a failure of the whole link; a failure of the Health read alone shows as one line at the top of Health.

The spend reading is current for 30 minutes after a successful read. After that, or after a failed read, its values stay and the title says `last known`.

A value that no read has given says `not read` while a failure speaks for the whole link (the sign-in is gone, the network is down, the host is stopped or the launcher is too old for the app). A launcher that lacks only the spend command is no such failure: the Spend section says why once, and its rows say `unavailable`. Without such a failure, missing data shows as `not available` with the reason, never as zero:

| Reason | Cause |
| --- | --- |
| `no health reading yet` | No sample has arrived. |
| `host health script is older` | The sample has no `host` field. |
| `no AWS reading yet` | `tokiwa spend` has not answered. |
| `configuration is invalid` | `health.json` has an error. The Spend section shows the error line. |
| `the launcher has no spend command; install the updated launcher` | The launcher rejected `spend`. |

`Memory` counts the memory that programs use, without the idle file cache that the kernel frees first (`memory.current` minus `inactive_file` of `memory.stat`). The raw cgroup figure stays near the limit on a busy host, because the kernel fills free memory with cache. A bar and its figure turn amber at 80 % and soft orange at 95 %. The `Forecast:` row turns amber at 95 % of the budget and soft orange above the budget. The `Authorization:` row turns amber at 7 days left or fewer and soft orange below 1 day. A CPU or memory figure without a quota or a limit shows its share of the host's CPUs or memory. A figure with no ceiling at all, from an older host, shows the amount alone and no bar.

The host side of `tokiwa health` is [`workbench-health.py`](../host/workbench-health.py). See [Host](host.md).
The script reads the optional storage status file from `TOKIWA_STORAGE_STATUS`, default `/var/lib/agent-platform-public/storage-status.json`. Without a readable JSON object there, it adds no row and no error.

## Sampling

Sampling starts when the app starts and stops when the app closes. It runs in every view, not only while Health is in view.

| Rule | Value |
| --- | --- |
| Request | `tokiwa health`, through the launcher. One request runs at a time. |
| Interval | 30 seconds after the previous request ends. |
| Request time limit | 90 seconds. The launcher process then stops, and the read counts as failed. |
| History bound | The last 120 samples and the last 120 read events, in memory. |
| Attempts | No limit. A failed read does not stop sampling. |
| Spend reading | `tokiwa spend` after the first sample, then after a sample when the last spend read started 15 minutes ago or more. A failed spend read keeps the last reading. Spend counts as current for 30 minutes after a good read; only a good spend read renews it. |
| Redraw | Every second while Health is in view, so the age stays current. |

The app rejects a sample that is not valid. A rejected sample counts as a failed read.

| Check | Error |
| --- | --- |
| The JSON has `sampled_at`, `metrics.cpu_percent` and `metrics.ram_percent` from 0 to 100, `rows` and `errors` | `The health response is invalid.` and similar |
| `sampled_at` is at most 5 seconds ahead of the Mac clock and at most 120 seconds behind it | `The backend sample timestamp is stale.` |
| `sampled_at` is later than the previous sample | `The sample timestamp did not advance.` |

A Health read also sets the link state in the header; see [Interface](interface.md#header).

## States

| State | Condition | Last line |
| --- | --- | --- |
| `live` | The last sample is at most 65 seconds old, and the last read reported no error. | `Sampled HH:MM:SS · Ns ago` |
| `last known` | The last sample is more than 65 seconds old, or the last read failed. The values stay on screen. | `… · last known`, in amber; the section titles say `last known` |
| `partial` | At least one sample exists, and the host reported errors in its last sample. | `… · partial` |
| `error` | The reads failed, and no sample exists. | `Waiting for the first health reading`; the problem band or the line at the top of Health names the cause |
| `recorded` | The reading comes from `--snapshot FILE`. | `… · recorded` |

Before the first read ends, the last line says `Waiting for the first health reading`. `recorded` takes precedence over the other states, and `last known` takes precedence over `partial`, so that an old value never looks current.

## Spend estimate

The estimate uses the list prices in `health.json` and the inventory that `tokiwa spend` reads: the instance type, its state and last start, its attached volumes and its public addresses. It counts from the start of the count: `prior_spend_until` when `health.json` sets it, else the start of the UTC month.

| Figure | Calculation |
| --- | --- |
| Compute | Hours since the later of the start of the count and the last start of the instance, times `prices.instance_hour` of its type. Hours before the last start are not counted. |
| Storage | The size of each volume times `prices.volume_gb_month` of its type, spread over 730 hours a month, from the start of the count. |
| Public IPv4 | The distinct public addresses of the instance and its Elastic IP addresses, times `prices.public_ipv4_hour`, from the start of the count. |
| `Month to date:` | Compute plus storage plus public IPv4. With `prior_spend_until`, the label is `Since <day>:`, for example `Since Nov 1:`. With `prior_spend_usd`, the row adds it, for example `· plus $31.34 before Nov 1, entered in health.json`. |
| `Spent so far:` | `prior_spend_usd` plus the counted spend. With `budget_usd`, a bar shows it as a share of the budget. |
| `Forecast:` | Spent so far plus the cost from now to `authorization_end` (or to the end of the month without it), with the host running and the same volumes and addresses. It shows the date, its share of `budget_usd` and the condition `if the host keeps running`. |

The estimate counts nothing else. It does not count data transfer, snapshots, S3 storage (for example the workstation backups), provisioned IOPS or throughput, or tax. The note under `Month to date:` names what is counted and what is not. Spend before the start of the count counts only through `prior_spend_usd`. Without `prior_spend_until`, the start of the count moves to the new month on the first of each month (UTC), and the spend of the month before leaves the estimate unless `prior_spend_usd` grows by it.

When the spend read itself fails for its own reason, the Spend section shows the reason once, as `Spend read failed: REASON` under its title, and `Instance:`, `Spent so far:`, `Forecast:` and `Month to date:` say `unavailable`.

The estimate is `not available` with the reason in these cases:

| Reason | Cause |
| --- | --- |
| `no price for TYPE in health.json` | No instance price for the instance type. |
| `no price for TYPE volumes in health.json` | No volume price for a volume type. |
| `the host is STATE; its running hours this month are unknown` | The instance is not running. |
| `prior_spend_until is after now` | `prior_spend_until` is a time in the future. |

## Recorded reading

`app/run --snapshot FILE` shows one recorded reading in place of live samples:

```sh
app/run --snapshot /absolute/path/to/reading.json
```

Give an absolute path, because `app/run` changes to its own folder first. FILE holds one JSON object in the form that `tokiwa health` prints. The app checks its form but not its age. The view shows that one sample with the state `recorded`. The app does not start the sampler, so it does not read `tokiwa spend`, and the Spend section shows `no AWS reading yet`. The session list still reads the host. A file that is missing or not valid stops the app at start with an error.

## health.json

`~/.config/tokiwa/health.json` holds the budget, the authorization end and the prices of one host. The app reads it once at start. Each key is optional. A missing file gives the defaults. A price map adds its entries to the default map.

A file that cannot be read, is not JSON, or has an unknown key or a wrong value gives the defaults and one error line in the Spend section, for example `~/.config/tokiwa/health.json: budget_usd must be a positive number`. The estimate and the `Authorization:` row then show `not available (configuration is invalid)`.

| Key | Default | Meaning |
| --- | --- | --- |
| `budget_usd` | None | Positive number. With it, a bar shows spend so far as a share of it, and the `Forecast:` row gives the forecast as a share of it. Without it, Spend shows amounts only. |
| `authorization_end` | None | ISO 8601 time with an offset (`Z` or `±HH:MM`). The forecast runs to this time, and the Host section shows the days left and the end time in that offset. Without it, the forecast runs to the end of the month (UTC) and Host shows no end row. |
| `prior_spend_usd` | `0` | Zero or more. Spend before the start of the count that counts against the budget. It is part of `Spent so far:` and of the forecast. |
| `prior_spend_until` | None | ISO 8601 time with an offset (`Z` or `±HH:MM`), for example `2026-11-01T00:00:00Z`. The rows name its day in that offset. `prior_spend_usd` covers spend before this time, and the estimate counts from it, also after the month ends. Without it, the count starts at the start of the UTC month. |
| `prices.instance_hour` | `{}` | USD per hour for each instance type. Spend shows `no price for <type> in health.json` until the map holds the type of the instance. |
| `prices.volume_gb_month` | `{ "gp3": 0.08 }` | USD per GiB-month for each EBS volume type. A month is 730 hours. |
| `prices.public_ipv4_hour` | `0.005` | USD per hour for each public IPv4 address. |

`authorization_end` is separate from `end` in the host settings; see [Configuration](configuration.md#host-settings).

## Related

- [Interface](interface.md)
- [Configuration](configuration.md)
- [Host](host.md)
