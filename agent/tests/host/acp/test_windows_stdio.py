"""用真实管道覆盖线程桥接，用替身隔离 Windows 系统调用。"""

from __future__ import annotations

import asyncio
import os
import sys
from types import SimpleNamespace

import pytest

from harness_agent.host.acp import stdio as _stdio
from harness_agent.host.acp import server as _server


@pytest.mark.parametrize(
    ("uri", "expected"),
    [
        ("file:///C:/foo/bar", r"C:\foo\bar"),
        ("file:///d%3A/资料/a%20b.md", r"d:\资料\a b.md"),
        ("file://LOCALHOST/C:/foo/bar", r"C:\foo\bar"),
        ("file://host/share/a%23b.txt", r"\\host\share\a#b.txt"),
        ("file:////host/share/a.txt", r"\\host\share\a.txt"),
        ("file:///relative/to/drive", None),
        ("file://host//share/file", None),
        ("file://host", None),
        ("https://host/share/a.txt", None),
    ],
)
def test_file_uri_yields_a_native_windows_path(monkeypatch, uri, expected):
    monkeypatch.setattr(_server, "sys", SimpleNamespace(platform="win32"), raising=False)
    assert _server._file_uri_path(uri) == expected


def test_protocol_fd_copy_is_binary_and_not_inherited(monkeypatch):
    read_fd, write_fd = os.pipe()
    copied: list[int] = []
    original_dup = os.dup
    binary = getattr(os, "O_BINARY", 0x8000)

    def inheritable_dup(fd):
        duplicate = original_dup(fd)
        # 模拟 Windows 对标准流执行 dup 时保留继承权限。
        os.set_inheritable(duplicate, True)
        copied.append(duplicate)
        return duplicate

    def setmode(fd, mode):
        assert fd == copied[-1]
        assert not os.get_inheritable(fd)
        assert mode == binary
        modes.append(fd)

    modes: list[int] = []
    monkeypatch.setattr(os, "dup", inheritable_dup)
    monkeypatch.setattr(os, "O_BINARY", binary, raising=False)
    monkeypatch.setattr(_stdio, "sys", SimpleNamespace(platform="win32"))
    monkeypatch.setitem(sys.modules, "msvcrt", SimpleNamespace(setmode=setmode))
    try:
        assert _stdio._dup_stream(read_fd, "stdin") == copied[-1]
        assert _stdio._dup_stream(write_fd, "stdout") == copied[-1]
        assert modes == copied
    finally:
        for fd in [read_fd, write_fd, *copied]:
            os.close(fd)


@pytest.fixture
async def threaded_pipe_pairs(monkeypatch):
    from harness_agent.host.acp import _windows_stdio

    if sys.platform != "win32":
        monkeypatch.setattr(_windows_stdio, "_open_current_thread", lambda: None)
    agent_in, peer_out = os.pipe()
    peer_in, agent_out = os.pipe()
    streams = _windows_stdio.open_pipe_streams(_stdio.ProtocolFds(agent_in, agent_out), 64)
    try:
        with os.fdopen(peer_in, "rb", buffering=0) as peer_reader, os.fdopen(
            peer_out, "wb", buffering=0
        ) as peer_writer:
            yield streams, peer_reader, peer_writer
    finally:
        assert streams.finish is not None
        await streams.finish(0.1)


async def test_threaded_streams_preserve_bytes_order_and_eof(threaded_pipe_pairs):
    streams, peer_in, peer_out = threaded_pipe_pairs
    writer = streams.writer
    assert isinstance(writer, asyncio.StreamWriter)
    peer_out.write(b"\x1a" + b"y" * 190)
    assert await asyncio.wait_for(streams.reader.readexactly(191), 2) == b"\x1a" + b"y" * 190
    peer_out.close()
    assert await asyncio.wait_for(streams.reader.read(), 2) == b""

    writer.write(b"first\n")
    writer.write(b"second\n")
    await asyncio.wait_for(writer.drain(), 2)
    writer.close()
    await asyncio.wait_for(writer.wait_closed(), 2)
    assert writer.is_closing()
    assert peer_in.readall() == b"first\nsecond\n"


async def test_broken_pipe_wakes_every_pending_drain(threaded_pipe_pairs):
    streams, peer_in, peer_out = threaded_pipe_pairs
    peer_out.close()
    # 超过匿名管道容量，确认 drain 在真实写完成前保持背压。
    writer = streams.writer
    writer.write(b"x" * (1024 * 1024))
    drains = [asyncio.create_task(writer.drain()) for _ in range(3)]
    try:
        await asyncio.sleep(0)
        assert not any(task.done() for task in drains)
    finally:
        peer_in.close()
    await asyncio.wait_for(streams.lost.wait(), 2)
    failures = await asyncio.wait_for(asyncio.gather(*drains, return_exceptions=True), 2)
    assert all(isinstance(failure, OSError) for failure in failures)
    assert writer.is_closing()
    assert streams.finish is not None
    await streams.finish(0.1)


@pytest.mark.parametrize("sdk_fails", [False, True])
async def test_threaded_eof_finishes_guard_before_stopping_sdk(threaded_pipe_pairs, monkeypatch, sdk_fails):
    from acp import core

    streams, _, peer_out = threaded_pipe_pairs
    frame = b'{"jsonrpc":"2.0","id":1,"method":"initialize"}\n'
    steps = []

    async def begin_shutdown():
        steps.append("begin")

    async def wait_idle(_timeout):
        steps.append("idle")
        return True

    async def run_sdk(_agent, _writer, reader, **_kwargs):
        assert await reader.read() == frame
        steps.append("sdk_eof")
        if sdk_fails:
            raise RuntimeError("SDK shutdown failed")

    async def aclose():
        assert not streams.writer.is_closing()
        steps.append("aclose")

    monkeypatch.setattr(core, "run_agent", run_sdk)
    peer_out.write(frame)
    peer_out.close()
    agent = SimpleNamespace(begin_shutdown=begin_shutdown, wait_idle=wait_idle, aclose=aclose)
    code = await asyncio.wait_for(_stdio.serve_acp_streams(agent, streams, install_signals=False), 2)
    assert steps == ["begin", "idle", "sdk_eof", "aclose"]
    assert streams.writer.is_closing()
    assert code == int(sdk_fails)


@pytest.mark.skipif(sys.platform != "win32", reason="需要 Windows 取消同步管道 I/O")
async def test_windows_close_cancels_blocked_read_and_write(threaded_pipe_pairs):
    streams, peer_in, peer_out = threaded_pipe_pairs
    # 两个对端均保持打开，输入无数据，输出缓冲填满。
    streams.writer.write(b"x" * (1024 * 1024))
    await asyncio.sleep(0.05)
    assert streams.finish is not None
    await asyncio.wait_for(streams.finish(0.01), 2)
    assert streams.reader.at_eof()
    assert streams.writer.is_closing()
    await asyncio.wait_for(streams.writer.wait_closed(), 2)
