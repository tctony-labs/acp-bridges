"""Run the official TUI on a private PTY without opening a conversation."""
import fcntl
import os
from pathlib import Path
import pty
import select
import signal
import struct
import subprocess
import sys
import termios
import time


root = Path(sys.argv[1])
leader = root / 'cursor-acp.sock'
daemon = root / 'cursor-acp.sock.daemon'
active = root / 'remote-control.json'
paused = root / 'remote-control-paused.json'
tunnel = root / 'remote-control-tunnel.lock'
owner = root / 'cursor-acp-remote.pid'


class RemoteError(Exception):
    pass


def open_lock(path, create=False):
    flags = os.O_RDWR | os.O_CREAT if create else os.O_RDONLY
    return os.fdopen(os.open(path, flags | os.O_NOFOLLOW, 0o600), 'r+b' if create else 'rb')


def locked(file):
    try:
        fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return False
    except BlockingIOError:
        return True


def held(path):
    try:
        with open_lock(path) as file:
            return locked(file)
    except FileNotFoundError:
        return False


def managed_pid():
    # Only the live supervisor holds this lock. Never signal a PID read from disk.
    try:
        with open_lock(owner) as file:
            if locked(file):
                value = file.read(16).strip()
                return int(value) if value.isdigit() else None
    except FileNotFoundError:
        pass
    return None


def owns_tunnel(pid):
    if sys.platform == 'linux':
        for fd in Path('/proc', str(pid), 'fd').glob('*'):
            try:
                if fd.samefile(tunnel):
                    return True
            except FileNotFoundError:
                pass
        return False
    return subprocess.run(
        ['/usr/sbin/lsof', '-nP', '-a', '-p', str(pid), '-t', str(tunnel)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3
    ).returncode == 0


def status():
    pid = managed_pid()
    if held(tunnel):
        if pid and owns_tunnel(pid):
            return f'running (managed, pid {pid})'
        return 'running (external)'
    if paused.exists():
        return 'paused'
    if not active.exists():
        return 'not enrolled'
    return f'starting (pid {pid})' if pid else 'stopped'


def device_name():
    path = root / 'remote-control-name'
    try:
        if path.is_file() and not path.is_symlink():
            name = path.read_text(encoding='utf-8').strip()
            if name.isprintable():
                return name
    except (OSError, UnicodeError):
        pass


def set_paused(pause):
    # Grok 2.0.25 moves the original registration between these two names.
    # Never parse, duplicate or replace a registration.
    source, dest = (active, paused) if pause else (paused, active)
    with open_lock(root / 'remote-control.lock', True) as guard:
        if locked(guard):
            raise RemoteError('Grok is updating Remote Control. Retry shortly')
        if not source.exists():
            return
        if source.is_symlink() or not source.is_file() or os.path.lexists(dest):
            raise RemoteError('Check Remote Control registration in /remote')
        source.rename(dest)


def supervise(record):
    # A separate session owns the PTY. Closing ACP stdin must not hang up Grok.
    os.setsid()
    with open(os.devnull, 'r+b') as null:
        for fd in range(3):
            os.dup2(null.fileno(), fd)
    pid, master = pty.fork()
    if pid == 0:
        os.environ['TERM'] = 'xterm-256color'
        os.execlp('cursor-agent', 'cursor-agent', '--leader', '--leader-socket',
                  str(leader), '--fullscreen')
    try:
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', 38, 128, 0, 0))
        record.write(str(pid).encode())
        record.flush()
        while os.fstat(record.fileno()).st_nlink and active.exists() and daemon.is_socket():
            if not select.select([master], [], [], 0.25)[0]:
                continue
            data = os.read(master, 65536)
            if not data:
                break
            # Only answer cursor position probes. Never log terminal output or approve prompts.
            if b'\x1b[6n' in data:
                os.write(master, b'\x1b[1;1R')
    finally:
        os.close(master)
        if not os.waitpid(pid, os.WNOHANG)[0]:
            os.kill(pid, signal.SIGTERM)
            os.waitpid(pid, 0)
        if os.fstat(record.fileno()).st_nlink:
            owner.unlink(missing_ok=True)


def stop():
    try:
        with open_lock(owner) as file:
            owner.unlink()
            for _ in range(80):
                if not locked(file):
                    return
                time.sleep(0.1)
            raise RemoteError('Timed out waiting for the remote client to exit')
    except FileNotFoundError:
        pass


def launch(guard):
    with open_lock(owner, True) as record:
        if not locked(record):
            record.truncate(0)
            if os.fork() == 0:
                guard.close()
                try:
                    supervise(record)
                finally:
                    os._exit(0)
    for _ in range(150):
        if held(tunnel):
            state = status()
            if state == 'running (external)':
                stop()
            return state
        if not held(owner):
            break
        time.sleep(0.1)
    stop()
    raise RemoteError('Grok did not acquire the tunnel. Check login and /remote in the TUI')


def manage(action):
    if action == 'status':
        name = device_name()
        return status() + (f' - {name}' if name else '')
    with open_lock(root / 'cursor-acp-remote.lock', True) as guard:
        fcntl.flock(guard, fcntl.LOCK_EX)
        if action == 'detach':
            stop()
            return
        state = status()
        if state == 'running (external)':
            if action in ('stop', 'restart'):
                raise RemoteError('Tunnel owned by an external Grok window. Use /remote there')
            return state
        if action == 'stop':
            set_paused(True)
            stop()
            return status()
        if action == 'auto' and (paused.exists() or not active.exists()):
            return state
        if action == 'restart':
            stop()
        elif state.startswith('running'):
            return state
        if action != 'auto' and paused.exists():
            set_paused(False)
        if not active.is_file() or active.is_symlink():
            raise RemoteError('Open /remote in the TUI to enroll this computer first')
        if not daemon.is_socket():
            raise RemoteError('Shared agent-host unavailable')
        return launch(guard)


try:
    os.umask(0o077)
    result = manage(sys.argv[2])
    if result:
        print(result)
except RemoteError as error:
    print('remote-error:', error, file=sys.stderr)
    sys.exit(1)
except Exception:
    print('Could not manage Remote Control', file=sys.stderr)
    sys.exit(1)
