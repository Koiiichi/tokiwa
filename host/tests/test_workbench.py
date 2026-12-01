"""Keep provider configuration inside the independent private workbench home."""
import json
from pathlib import Path
import unittest
import subprocess

ROOT = Path(__file__).resolve().parents[1]
HOME = '/srv/development/private/homes/workbench'

class WorkbenchPaths(unittest.TestCase):
    def test_configuration_is_independent(self):
        unit = (ROOT / 'units/cloud-workbench.service').read_text()
        self.assertIn('Environment=CLAUDE_CONFIG_DIR=' + HOME + '/.claude', unit)
        self.assertIn('Environment=CODEX_HOME=' + HOME + '/.codex', unit)
        self.assertNotIn('acceptance-', unit)
        self.assertNotIn('/homes/acceptance/', unit)

    def test_writes_have_declared_existing_roots(self):
        unit = (ROOT / 'units/cloud-workbench.service').read_text()
        writes = next(line.split('=', 1)[1].split() for line in unit.splitlines() if line.startswith('ReadWritePaths='))
        self.assertEqual(set(writes), {'/srv/development/state/workspaces/workbench', HOME, '/srv/development/private/peermesh'})
        install = (ROOT / 'install.sh').read_text()
        self.assertIn('home=' + HOME + '\n', install)
        for folder in ('"$home"', '"$home/.claude"', '"$home/.codex"'):
            self.assertIn('agent-workspace agent-workspace 700 ' + folder, install)

    def test_provider_homes_are_not_source_mounts(self):
        installer = (ROOT / 'install.sh').read_text()
        for line in installer.splitlines():
            if line.startswith('setfacl'):
                self.assertNotIn('/private/', line)

class RootlessServicePath(unittest.TestCase):
    def test_official_launcher_can_find_system_administration_tools(self):
        unit = (ROOT / 'units/docker.service').read_text()
        path = next(line.split('=', 2)[2] for line in unit.splitlines() if line.startswith('Environment=PATH='))
        result = subprocess.run(['/bin/sh', '-c', 'command -v sysctl'], env={'PATH': path}, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(result.stdout.strip().startswith(('/usr/sbin/', '/sbin/')))

class WorkbenchLauncher(unittest.TestCase):
    def test_login_routes_cannot_touch_acceptance_homes(self):
        source = (ROOT.parent / 'bin/tokiwa').read_text()
        self.assertNotIn('acceptance auth', source)
        self.assertNotIn('auth-team)', source)
        self.assertIn('claude auth login', source)
        self.assertIn('codex login', source)

class WorkbenchService(unittest.TestCase):
    def test_a_memory_kill_ends_one_process_not_the_service(self):
        unit = (ROOT / 'units/cloud-workbench.service').read_text()
        self.assertIn('OOMPolicy=continue\n', unit)

class NativeEngineContract(unittest.TestCase):
    def test_long_lived_child_can_notify_without_automatic_retry(self):
        unit = (ROOT / 'units/docker.service').read_text()
        self.assertIn('NotifyAccess=all\n', unit)
        self.assertIn('Restart=no\n', unit)
        self.assertIn('Type=notify\n', unit)
        self.assertIn('ExecStartPost=/usr/bin/setfacl', unit)

    def test_native_slice_preserves_rootless_manager_limits(self):
        manager = (ROOT / 'units/user-manager.conf').read_text()
        self.assertIn('Slice=user-2200.slice\n', manager)
        self.assertIn('Delegate=cpu cpuset io memory pids\n', manager)
        self.assertIn('MemoryMax=50%\n', manager)
        self.assertNotIn('CPUQuota', manager)
        self.assertNotIn('TasksMax', manager)
        self.assertIn('Requires=user-2200.slice\n', manager)
        self.assertIn('nftables.service user-2200.slice\n', manager)
        discovery = (ROOT / 'units/user-2200.slice').read_text()
        self.assertNotIn('[Slice]', discovery)
        self.assertIn('StopWhenUnneeded=yes\n', discovery)
        self.assertNotIn('ExecStart', discovery)
        self.assertIn('user-2200.slice', (ROOT / 'install.sh').read_text())


class SocketVisibility(unittest.TestCase):
    def test_only_rootless_socket_is_exposed_with_home_protection(self):
        source = (ROOT / 'units/cloud-workbench.service').read_text()
        docker = (ROOT / 'units/cloud-workbench-docker.conf').read_text()
        self.assertIn('ProtectHome=yes\n', source)
        # The base unit has no Docker; the drop-in of --with-docker adds only the read-only socket.
        self.assertNotIn('docker.sock:', source)
        # The bind holds the socket's folder, so a new socket file after an engine restart stays visible.
        self.assertIn('BindReadOnlyPaths=/run/user/2200/docker-api:/run/cloud-workbench/docker-api\n', docker)
        # At boot the socket appears after the user manager starts: the service waits for it.
        self.assertIn('After=user@2200.service cloud-workbench-docker-wait.service\n', docker)
        wait = (ROOT / 'units/cloud-workbench-docker-wait.service').read_text()
        self.assertIn('[ -S /run/user/2200/docker-api/docker.sock ]', wait)
        self.assertIn('InaccessiblePaths=-/run/docker.sock -/var/run/docker.sock', source)
        self.assertNotIn('BindPaths=', source)
        self.assertIn('Environment=DOCKER_HOST=unix:///run/cloud-workbench/docker-api/docker.sock\n', docker)
        self.assertIn('export DOCKER_HOST=unix:///run/cloud-workbench/docker-api/docker.sock\n', (ROOT / 'compose/lib.sh').read_text())
        engine = (ROOT / 'units/docker.service').read_text()
        self.assertIn('ExecStartPre=/usr/bin/install -d -m 0700 %t/docker-api\n', engine)
        self.assertIn('ExecStartPost=/usr/bin/setfacl -m u:2100:rw %t/docker-api/docker.sock\n', engine)
        self.assertEqual(json.loads((ROOT / 'daemon.json').read_text())['hosts'], ['unix:///run/user/2200/docker-api/docker.sock'])


class ResourceLimits(unittest.TestCase):
    def test_containers_leave_tasks_for_the_engine(self):
        # The engine's default parent for containers is user.slice of its user manager.
        self.assertNotIn('cgroup-parent', json.loads((ROOT / 'daemon.json').read_text()))
        containers = (ROOT / 'units/user-containers.conf').read_text()
        self.assertIn('[Slice]\nTasksMax=14%\n', containers)
        install = (ROOT / 'install.sh').read_text()
        self.assertIn('units/user-containers.conf "$user/user.slice.d/tokiwa.conf"', install)
        self.assertNotIn('TasksMax', (ROOT / 'units/docker.service').read_text())

    def test_trusted_units_keep_the_systemd_defaults(self):
        for unit in ('agent.slice', 'agent-sessions.slice', 'cloud-workbench.service', 'user-2200.slice'):
            text = (ROOT / 'units' / unit).read_text()
            for key in ('MemoryMax', 'MemoryHigh', 'CPUQuota', 'CPUWeight', 'TasksMax', 'size='):
                self.assertNotIn(key, text, unit)
        for old in ('containers.slice', 'agent-containers.slice', 'user-slice-limits.conf'):
            self.assertFalse((ROOT / 'units' / old).exists(), old)

if __name__ == '__main__':
    unittest.main()


class WorkbenchTmuxOptions(unittest.TestCase):
    def test_start_sets_mouse_and_clipboard_options_before_the_first_session(self):
        """The server starts with -f /dev/null; the start script sets the options that viewers need."""
        import shutil, tempfile, time
        tmux = shutil.which('tmux')
        if not tmux:
            self.skipTest('tmux is not installed')
        with tempfile.TemporaryDirectory(dir='/tmp') as folder:
            socket = folder + '/s'
            source = (ROOT / 'start-workbench.sh').read_text()
            source = source.replace('/run/cloud-workbench/tmux.sock', socket).replace('/usr/bin/tmux', tmux)
            source = source.replace('/srv/development/state/workspaces/workbench', folder)
            source = source.replace('/opt/agent-platform/rootless/tokiwa-bashrc', str(ROOT / 'tokiwa-bashrc'))
            script = Path(folder) / 'start.sh'
            script.write_text(source)
            subprocess.run([tmux, '-S', socket, '-f', '/dev/null', 'new-session', '-d', '-s', 'seed'], check=True)
            try:
                subprocess.run(['bash', str(script)], check=True, timeout=20)
                show = lambda *args: subprocess.run([tmux, '-S', socket, 'show', *args], capture_output=True, text=True).stdout.strip()
                self.assertEqual(show('-gv', 'mouse'), 'on')
                self.assertEqual(show('-sv', 'set-clipboard'), 'on')
                self.assertEqual(show('-gv', 'allow-passthrough'), 'on')
                self.assertEqual(show('-gwv', 'window-size'), 'latest')
                # Search reads the scrollback, so each pane keeps more of it.
                self.assertEqual(show('-gv', 'history-limit'), '50000')
                browser = subprocess.run([tmux, '-S', socket, 'show-environment', '-g', 'BROWSER'], capture_output=True, text=True).stdout.strip()
                self.assertEqual(browser, 'BROWSER=/opt/agent-platform/rootless/tokiwa-open')
                sessions = subprocess.run([tmux, '-S', socket, 'list-sessions', '-F', '#{session_name}'], capture_output=True, text=True).stdout.split()
                self.assertIn('workbench', sessions)
                for _ in range(100):
                    screen = subprocess.run([tmux, '-S', socket, 'capture-pane', '-p', '-t', '=workbench:'], capture_output=True, text=True).stdout
                    if 'tokiwa:' in screen:
                        break
                    time.sleep(.05)
                self.assertIn('tokiwa:', screen)
            finally:
                subprocess.run([tmux, '-S', socket, 'kill-server'], check=False)
