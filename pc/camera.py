# -*- coding: utf-8 -*-
"""
Камера и микрофон для «Мой ПК».

Агент открывает на компьютере небольшое заметное окно Edge «Идёт трансляция». Оно берёт камеру и микрофон
и передаёт их телефону напрямую (WebRTC, шифруется). Здесь — только запуск окна и передача служебных сообщений.
Страница доступна лишь внутри компьютера (127.0.0.1) и только по случайному адресу.
"""

import json
import logging
import os
import queue
import secrets
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

log = logging.getLogger("pc-remote")

RES = getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(__file__)))
MAX_BODY = 100_000
PAGE_LOST = 12         # окно не отзывается столько секунд — его закрыли


class Job:
    """Группа процессов Windows: закрываем её — закрывается весь браузер.
    Если агент упадёт, Windows закроет группу сама, и камера не останется включённой."""

    def __init__(self, proc):
        import ctypes
        from ctypes import wintypes

        class LIMITS(ctypes.Structure):
            _fields_ = [("t1", ctypes.c_int64), ("t2", ctypes.c_int64), ("flags", wintypes.DWORD),
                        ("min_ws", ctypes.c_size_t), ("max_ws", ctypes.c_size_t), ("procs", wintypes.DWORD),
                        ("affinity", ctypes.c_size_t), ("prio", wintypes.DWORD), ("sched", wintypes.DWORD),
                        ("io", ctypes.c_uint64 * 6), ("mem", ctypes.c_size_t * 4)]

        self.k32 = k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.CreateJobObjectW.restype = wintypes.HANDLE
        k32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        k32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        k32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        k32.CloseHandle.argtypes = [wintypes.HANDLE]
        self.handle = k32.CreateJobObjectW(None, None)
        limits = LIMITS(flags=0x2000)  # KILL_ON_JOB_CLOSE
        if not self.handle or \
                not k32.SetInformationJobObject(self.handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)) or \
                not k32.AssignProcessToJobObject(self.handle, int(proc._handle)):
            proc.kill()
            self.close()
            raise RuntimeError("Windows не дала запустить окно камеры")

    def close(self):
        if self.handle:
            self.k32.CloseHandle(self.handle)
            self.handle = None


def find_browser():
    for base in ("ProgramFiles(x86)", "ProgramFiles", "LocalAppData"):
        for tail in (r"Microsoft\Edge\Application\msedge.exe", r"Google\Chrome\Application\chrome.exe"):
            path = os.path.join(os.environ.get(base, ""), tail)
            if os.path.isfile(path):
                return path
    return None


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        pass                              # окно закрыли посреди запроса — это обычное дело


class Camera:
    def __init__(self, emit, dry=False):
        self.emit = emit                  # куда отдавать сообщения для телефона
        self.dry = dry
        self.lock = threading.RLock()
        self.owner = None                 # сеанс телефона, который включил камеру
        self.server = self.job = None
        self.inbox = queue.Queue()
        self.seen = 0.0

    def active(self):
        return self.owner is not None

    def start(self, sid, cam, mic, call_id):
        with self.lock:
            self.owner = sid
            log.info("Трансляция: камера %s, микрофон %s", "вкл" if cam else "выкл", "вкл" if mic else "выкл")
            if self.dry:
                return self.emit(sid, {"cam": {"t": "offer", "id": call_id, "sdp": "проба"}})
            if self.server is None:
                self._open()
            self.inbox.put({"t": "start", "cam": bool(cam), "mic": bool(mic), "id": call_id})

    def tell(self, sid, msg):
        if sid == self.owner:
            self.inbox.put(msg)

    def stop(self, sid=None, note=None):
        """Выключить всё. sid — только если трансляцию начал этот сеанс."""
        with self.lock:
            if self.owner is None or (sid is not None and sid != self.owner):
                return
            owner, self.owner = self.owner, None
            server, self.server = self.server, None
            job, self.job = self.job, None
            if job:
                job.close()
            if server:
                threading.Thread(target=self._close, args=(server,), daemon=True).start()
            log.info("Трансляция остановлена")
        if note:
            self.emit(owner, {"cam": {"t": "end", "msg": note}})

    @staticmethod
    def _close(server):
        server.shutdown()
        server.server_close()

    def _open(self):
        browser = find_browser()
        if not browser:
            self.owner = None
            raise RuntimeError("на компьютере нет Edge или Chrome")
        token = secrets.token_urlsafe(24)
        self.inbox = queue.Queue()
        self.seen = time.monotonic() + 15  # запас на запуск браузера
        server = Server(("127.0.0.1", 0), self._handler(token, self.inbox))
        self.server = server
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.job = Job(subprocess.Popen([
            browser, "--app=http://127.0.0.1:%d/%s/" % (server.server_port, token),
            # отдельный профиль: в нём открывается только эта страница, поэтому камера разрешена сразу
            "--user-data-dir=" + os.path.join(tempfile.gettempdir(), "mypc-camera"),
            "--auto-accept-camera-and-microphone-capture", "--no-first-run", "--no-default-browser-check",
            "--window-size=380,360", "--window-position=40,40",
            "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
            "--disable-backgrounding-occluded-windows", "--disable-sync", "--disable-extensions"]))
        threading.Thread(target=self._watch, args=(server,), daemon=True).start()

    def _watch(self, server):
        while self.server is server:
            if time.monotonic() - self.seen > PAGE_LOST:
                self.stop(note="Трансляцию остановили на компьютере")
                return
            time.sleep(1)

    def _handler(self, token, inbox):
        camera = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def answer(self, data, kind="application/json"):
                self.send_response(200)
                self.send_header("Content-Type", kind)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(data)

            def allowed(self):
                if self.path.startswith("/" + token + "/"):
                    camera.seen = time.monotonic()
                    return True
                self.close_connection = True
                self.send_error(404)
                return False

            def do_GET(self):
                if not self.allowed():
                    return
                if self.path.endswith("/poll"):
                    out = []
                    try:
                        out.append(inbox.get(timeout=5))
                        while True:
                            out.append(inbox.get_nowait())
                    except queue.Empty:
                        pass
                    return self.answer(json.dumps(out).encode())
                with open(os.path.join(RES, "camera.html"), "rb") as f:
                    self.answer(f.read(), "text/html; charset=utf-8")

            def do_POST(self):
                size = int(self.headers.get("Content-Length") or 0)
                if not self.allowed():
                    return
                if size > MAX_BODY:
                    self.close_connection = True
                    return self.send_error(413)
                msg = json.loads(self.rfile.read(size))
                self.answer(b"{}")
                if msg.get("t") == "bye":
                    camera.stop(note="Трансляцию остановили на компьютере")
                elif camera.owner and msg.get("t") in ("offer", "err", "jpg"):
                    camera.emit(camera.owner, {"cam": msg})

        return Handler
