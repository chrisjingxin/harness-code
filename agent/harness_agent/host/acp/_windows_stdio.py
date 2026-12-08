"""把 Windows ACP 同步管道接到 asyncio，由各自的线程独占读写 fd。

    fd 0 的协议副本 → 阻塞读取 → 限量喂入 StreamReader → FrameGuard
    SDK / FrameGuard → StreamWriter → 按帧排队 → 阻塞写向 fd 1 的协议副本

线程只做管道 I/O；缓冲状态、断开事件和等待者由事件循环维护。关闭时取消
陷在系统调用里的线程，并由 fd 的所有者关闭 fd，避免跨线程关闭后误用复用的编号。
"""

from __future__ import annotations

import asyncio
import ctypes
import logging
import os
import queue
import threading
from collections.abc import Awaitable, Callable
from contextlib import suppress
from ctypes import wintypes

from .stdio import AcpStreams, ProtocolFds

logger = logging.getLogger(__name__)

_CHUNK_BYTES = 64 * 1024
_CANCEL_TIMEOUT_SECONDS = 1.0


def sync_standard_handles() -> None:
    """同步 Win32 标准句柄表，让 Python subprocess 和原生子进程继承重定向结果。"""
    import msvcrt

    set_handle = ctypes.WinDLL("kernel32", use_last_error=True).SetStdHandle
    set_handle.argtypes = (wintypes.DWORD, wintypes.HANDLE)
    set_handle.restype = wintypes.BOOL
    for fd, standard_handle in enumerate((-10, -11, -12)):
        if not set_handle(standard_handle, msvcrt.get_osfhandle(fd)):
            raise ctypes.WinError(ctypes.get_last_error())


class _ThreadHandle:
    """持有真实线程句柄，供事件循环取消该线程上的同步 I/O。"""

    def __init__(self) -> None:
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        open_thread = kernel.OpenThread
        open_thread.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
        open_thread.restype = wintypes.HANDLE
        self._cancel = kernel.CancelSynchronousIo
        self._cancel.argtypes = (wintypes.HANDLE,)
        self._cancel.restype = wintypes.BOOL
        self._close = kernel.CloseHandle
        self._close.argtypes = (wintypes.HANDLE,)
        self._close.restype = wintypes.BOOL
        # CancelSynchronousIo 要求 THREAD_TERMINATE 访问权限。
        self._handle = open_thread(0x0001, False, threading.get_native_id())
        if not self._handle:
            raise ctypes.WinError(ctypes.get_last_error())

    def cancel_io(self) -> None:
        # 线程可能还没进入阻塞调用，或刚做完一笔 I/O。上层会在退出前再次检查。
        self._cancel(self._handle)

    def close(self) -> None:
        self._close(self._handle)


def _open_current_thread() -> _ThreadHandle:
    return _ThreadHandle()


class _PipeWorker:
    """一个 fd 的所有者；退出后通知事件循环，取消调用与句柄释放互斥。"""

    def __init__(
        self, fd: int, target: Callable[[], None], on_done: Callable[[Exception | None], None]
    ) -> None:
        self.fd = fd
        self.loop = asyncio.get_running_loop()
        self.stopping = threading.Event()
        self.finished = asyncio.Event()
        self._target = target
        self._on_done = on_done
        self._handle_lock = threading.Lock()
        self._handle: _ThreadHandle | None = None

    def start(self, name: str) -> None:
        try:
            threading.Thread(target=self._run, name=name, daemon=True).start()
        except RuntimeError as exc:
            os.close(self.fd)
            self._finish(exc)

    def notify(self, callback: Callable[..., None], *args: object) -> None:
        # 进程异常退出时，事件循环可能先于守护线程被关闭。
        with suppress(RuntimeError):
            self.loop.call_soon_threadsafe(callback, *args)

    def _run(self) -> None:
        error = None
        try:
            handle = _open_current_thread()
            with self._handle_lock:
                self._handle = handle
            self._target()
        except Exception as exc:
            error = exc
        finally:
            with self._handle_lock:
                if self._handle is not None:
                    self._handle.close()
                    self._handle = None
            with suppress(OSError):
                os.close(self.fd)
            self.notify(self._finish, error)

    def _finish(self, error: Exception | None) -> None:
        self._on_done(error)
        self.finished.set()

    async def stop(self) -> None:
        """取消正在阻塞的 I/O；也覆盖关闭请求刚好发生在系统调用之前的情况。"""
        self.stopping.set()
        deadline = self.loop.time() + _CANCEL_TIMEOUT_SECONDS
        while not self.finished.is_set():
            with self._handle_lock:
                if self._handle is not None:
                    self._handle.cancel_io()
            if self.loop.time() >= deadline:
                logger.warning("ACP Windows pipe worker did not stop after cancelling I/O")
                return
            await asyncio.sleep(0.01)


class _PipeInput(asyncio.ReadTransport):
    """每次只交付一块字节；StreamReader 超过缓冲阈值时暂停下一次读。"""

    def __init__(self, fd: int, limit: int) -> None:
        super().__init__()
        self.reader = asyncio.StreamReader(limit=limit)
        self.reader.set_transport(self)
        self.worker = _PipeWorker(fd, self._read, self._read_done)
        self._ready = threading.Event()
        self._ready.set()
        self._paused = False

    def pause_reading(self) -> None:
        self._paused = True

    def resume_reading(self) -> None:
        self._paused = False
        self._ready.set()

    def close(self) -> None:
        self.worker.stopping.set()
        self._ready.set()

    def is_closing(self) -> bool:
        return self.worker.stopping.is_set() or self.worker.finished.is_set()

    def _read(self) -> None:
        while True:
            self._ready.wait()
            self._ready.clear()
            if self.worker.stopping.is_set():
                return
            data = os.read(self.worker.fd, _CHUNK_BYTES)
            if not data:
                return
            self.worker.notify(self._feed, data)

    def _feed(self, data: bytes) -> None:
        if self.worker.stopping.is_set():
            return
        self.reader.feed_data(data)
        if not self._paused:
            self._ready.set()

    def _read_done(self, error: Exception | None) -> None:
        if error is not None and not self.worker.stopping.is_set():
            logger.debug("ACP Windows stdin closed with an error", exc_info=error)
        self.reader.feed_eof()


class _PipeOutput(asyncio.WriteTransport, asyncio.BaseProtocol):
    """按序写帧；每个 drain 等待进入队列的帧真正落到管道。"""

    def __init__(self, fd: int, lost: asyncio.Event) -> None:
        super().__init__()
        self.worker = _PipeWorker(fd, self._write, self._write_done)
        self._lost = lost
        self._queue: queue.SimpleQueue[bytes | None] = queue.SimpleQueue()
        self._progress = asyncio.Event()
        self._submitted = 0
        self._completed = 0
        self._closing = False
        self._error: Exception | None = None

    def write(self, data: bytes) -> None:
        if self._error is not None:
            raise self._error
        if self._closing:
            raise ConnectionResetError("ACP stdout is closing")
        self._submitted += 1
        self._queue.put(bytes(data))

    async def _drain_helper(self) -> None:
        """StreamWriter 的背压入口；每次进度变化唤醒所有调用方重新检查。"""
        target = self._submitted
        while self._completed < target and self._error is None:
            await self._progress.wait()
        if self._error is not None:
            raise self._error

    def _get_close_waiter(self, _writer: asyncio.StreamWriter) -> Awaitable[bool]:
        return self.worker.finished.wait()

    def is_closing(self) -> bool:
        return self._closing

    def can_write_eof(self) -> bool:
        return False

    def close(self) -> None:
        if not self._closing:
            self._closing = True
            self._queue.put(None)

    def abort(self) -> None:
        self.close()
        self.worker.stopping.set()
        self._write_done(ConnectionResetError("ACP stdout drain timed out"))

    def _write(self) -> None:
        while not self.worker.stopping.is_set():
            data = self._queue.get()
            if data is None:
                return
            remaining = memoryview(data)
            while remaining and not self.worker.stopping.is_set():
                written = os.write(self.worker.fd, remaining[:_CHUNK_BYTES])
                if written == 0:
                    raise BrokenPipeError("ACP stdout did not accept data")
                remaining = remaining[written:]
            if not remaining:
                self.worker.notify(self._record_write)

    def _record_write(self) -> None:
        self._completed += 1
        previous, self._progress = self._progress, asyncio.Event()
        previous.set()

    def _write_done(self, error: Exception | None) -> None:
        if error is not None and self._error is None:
            self._closing = True
            self._error = error
            self._lost.set()
            self._progress.set()


def open_pipe_streams(fds: ProtocolFds, limit: int) -> AcpStreams:
    """接管两个协议 fd，提供 SDK 类型检查所需的真实 asyncio 流。"""
    lost = asyncio.Event()
    pipe_in = _PipeInput(fds.reader, limit)
    pipe_out = _PipeOutput(fds.writer, lost)
    # StreamWriter 的背压和关闭等待都由同一个管道适配器维护。
    writer = asyncio.StreamWriter(pipe_out, pipe_out, None, pipe_out.worker.loop)
    pipe_in.worker.start("harness-acp-stdin")
    pipe_out.worker.start("harness-acp-stdout")

    async def finish(timeout: float) -> None:
        pipe_in.close()
        stop_input = asyncio.create_task(pipe_in.worker.stop())
        writer.close()
        try:
            await asyncio.wait_for(writer.wait_closed(), timeout=timeout)
        except TimeoutError:
            pipe_out.abort()
        finally:
            await asyncio.gather(stop_input, pipe_out.worker.stop())

    return AcpStreams(pipe_in.reader, writer, lost, finish)
