#!/usr/bin/python3
"""Loopback DNS policy for dnsmasq. No listener on the LAN."""
import asyncio as aio
import ipaddress
import json
from pathlib import Path
import secrets
import signal
import socket
import string
import struct
import subprocess

PORT = 15463
HOST = '127.0.0.1'
ERRORS = (OSError, ValueError, IndexError, struct.error, aio.IncompleteReadError, aio.TimeoutError)


def name_end(data, offset, compressed=False):
    start = offset
    while data[offset]:
        size = data[offset]
        if compressed and size >= 192:
            return offset + 2
        if size > 63 or offset - start > 254:
            raise ValueError()
        offset += size + 1
    return offset + 1


def question(data):
    if data[4:6] != b'\x00\x01':
        raise ValueError()
    pos = name_end(data, 12)
    kind, cls = struct.unpack_from('!HH', data, pos)
    return pos, kind, cls


def has_v6(data):
    if data[3] & 15 or data[2] & 2:
        return False
    pos = question(data)[0] + 4
    for _ in range(int.from_bytes(data[6:8], 'big')):
        pos = name_end(data, pos, True)
        kind, cls, ttl, size = struct.unpack_from('!HHIH', data, pos)
        pos += 10
        if kind == 28 and cls == 1 and size == 16 and ipaddress.IPv6Address(data[pos:pos+16]).is_global:
            return True
        pos += size
    return False


def empty(q, code=0):
    end = question(q)[0] + 4
    return q[:2] + bytes([128 | (q[2] & 1), 128 | code]) + q[4:6] + bytes(6) + q[12:end]


async def read_tcp(reader):
    size = int.from_bytes(await reader.readexactly(2), 'big')
    return await reader.readexactly(size)


async def exchange(q, addr, tcp=False):
    wire = secrets.token_bytes(2) + q[2:]
    if tcp:
        reader, writer = await aio.open_connection(*addr)
        try:
            writer.write(len(wire).to_bytes(2, 'big') + wire)
            data = await read_tcp(reader)
        finally:
            writer.close()
    else:
        loop = aio.get_running_loop()
        with socket.socket(socket.AF_INET6 if ':' in addr[0] else socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.setblocking(False)
            sock.connect(addr)
            await loop.sock_sendall(sock, wire)
            data = await loop.sock_recv(sock, 65535)
    end = question(q)[0] + 4
    if data[:2] != wire[:2] or not data[2] & 128 or data[12:end].lower() != q[12:end].lower():
        raise ValueError()
    if not tcp and data[2] & 2:
        return await exchange(q, addr, True)
    return q[:2] + data[2:]


async def resolve(q, servers, fallback):
    pos, kind, cls = question(q)
    if cls == 1 and kind in (1, 28, 64, 65, 255):
        # Never return IPv4 hints in HTTPS/SVCB or ANY for a dual-stack name.
        probe = q[:pos] + b'\x00\x1c' + q[pos+2:]
        for server in servers:
            try:
                reply = await aio.wait_for(exchange(probe, (server, 53)), 1.2)
                if has_v6(reply):
                    return reply if kind == 28 else empty(q)
                if reply[3] & 15 in (0, 3):
                    break
            except ERRORS:
                continue
    return await aio.wait_for(exchange(q, fallback), 2)


def settings():
    def run(*args):
        return subprocess.check_output(args, text=True, timeout=3).strip()
    uplink = run('uci', 'get', 'blcu-portal.nat66.upstream')
    state = json.loads(run('ifstatus', uplink))
    servers = [s for s in state.get('dns-server', []) if ipaddress.ip_address(s).version == 6]
    configs = list(Path('/var/etc').glob('dnsmasq.conf.*'))
    if len(configs) != 1 or not servers:
        raise ValueError('Requires one dnsmasq instance and upstream IPv6 DNS')
    lines = configs[0].read_text().splitlines()
    folder, = [x.split('=', 1)[1].split(',')[0] for x in lines if x.startswith('conf-dir=')]
    default = [x[7:] for x in lines if x.startswith('server=') and '/' not in x]
    host, _, port = (default[0] if default else servers[0]).partition('#')
    addr = (str(ipaddress.ip_address(host)), int(port or 53))
    if addr[0] == HOST and addr[1] in (53, PORT):
        raise ValueError('Recursive DNS upstream')
    return Path(folder) / 'blcu-v6.conf', servers[:2], addr


class Policy(aio.DatagramProtocol):
    def __init__(self, servers, fallback):
        self.servers, self.fallback = servers, fallback
        self.tasks = set()

    def datagram_received(self, data, addr):
        if len(self.tasks) < 64:
            task = aio.create_task(self.send(data, addr))
            self.tasks.add(task)
            task.add_done_callback(self.tasks.discard)

    async def send(self, q, addr):
        try:
            response = await resolve(q, self.servers, self.fallback)
        except ERRORS:
            try:
                response = empty(q, 2)
            except ERRORS:
                return
        self.transport.sendto(response, addr)

    async def tcp(self, reader, writer):
        try:
            q = await aio.wait_for(read_tcp(reader), 3)
            response = await resolve(q, self.servers, self.fallback)
            writer.write(len(response).to_bytes(2, 'big') + response)
            await writer.drain()
        except ERRORS:
            pass
        finally:
            writer.close()


def reload_dns():
    subprocess.run(['/etc/init.d/dnsmasq', 'restart'], timeout=25, check=True)


async def main():
    loop = aio.get_running_loop()
    stop = aio.Event()
    loop.add_signal_handler(signal.SIGTERM, stop.set)
    loop.add_signal_handler(signal.SIGINT, stop.set)
    while not stop.is_set():
        try:
            path, servers, fallback = settings()
            break
        except (ValueError, OSError, subprocess.SubprocessError):
            await aio.sleep(5)
    else:
        return
    policy = Policy(servers, fallback)
    policy.transport, _ = await loop.create_datagram_endpoint(lambda: policy, local_addr=(HOST, PORT))
    async with await aio.start_server(policy.tcp, HOST, PORT):
        # A bare /#/ would race dnsmasq's existing default server. Longer local zones win.
        config = ''.join(f'server=/*{c}/{HOST}#{PORT}\n' for c in string.ascii_lowercase + string.digits)
        tmp = path.with_name('.blcu-v6.tmp')
        tmp.write_text(config)
        tmp.replace(path)
        try:
            await loop.run_in_executor(None, reload_dns)
            while not stop.is_set():
                try:
                    await aio.wait_for(stop.wait(), 60)
                except aio.TimeoutError:
                    try:
                        _, policy.servers, policy.fallback = await loop.run_in_executor(None, settings)
                    except (ValueError, OSError, subprocess.SubprocessError):
                        policy.servers = []
        finally:
            if path.exists() and path.read_text() == config:
                path.unlink()
                await loop.run_in_executor(None, reload_dns)


if __name__ == '__main__':
    aio.run(main())
