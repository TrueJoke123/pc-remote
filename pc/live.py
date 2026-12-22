# -*- coding: utf-8 -*-
"""
Быстрый канал «Мой ПК» для мыши и окон (Supabase Realtime, задержка около 0,1 с).

Канал открывается только по подписанной команде «live» из почтового ящика и закрывается сам,
когда телефон замолчал. Порты на компьютере по-прежнему не открываются.

Каждое сообщение зашифровано и подписано; у каждого сеанса свой случайный номер,
а сообщения внутри него идут по возрастающей, поэтому записать и повторить их нельзя.
Формат должен совпадать с live.js.
"""

import base64
import hashlib
import hmac
import json
import logging
import math
import os
import queue
import secrets
import socket
import ssl
import struct
import threading
import time
import urllib.parse

import camera
import push
import stats
import temps
import winctl

log = logging.getLogger("pc-remote")

SESSION_IDLE = 60      # телефон молчит столько секунд — сеанс закрыт
HELD_IDLE = 4          # кнопка мыши зажата, а телефон пропал — отпустить
HEARTBEAT = 25
MAX_SESSIONS = 4
MAX_EVENTS = 60
CURSOR_STEP = 0.12     # как часто сообщать телефону, где курсор


# --------------------------------------------------------------------------- шифр

def _hmac(key, data):
    return hmac.new(key, data, hashlib.sha256).digest()


def _b64(data):
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def _unb64(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def derive_live_keys(secret_b64):
    secret = _unb64(secret_b64)
    return {
        "enc": _hmac(secret, b"pcr-live-enc-v1"),
        "mac": _hmac(secret, b"pcr-live-mac-v1"),
        "topic": "pcr_" + _hmac(secret, b"pcr-topic-live-v1").hex()[:40],
    }


def _xor(key, nonce, data):
    """Потоковый шифр: гамма из HMAC-SHA256 по счётчику."""
    out = bytearray()
    for i in range(0, len(data), 32):
        block = _hmac(key, nonce + struct.pack(">I", i // 32))
        out += bytes(a ^ b for a, b in zip(data[i:i + 32], block))
    return bytes(out)


def seal(keys, payload):
    nonce = secrets.token_bytes(16)
    data = _xor(keys["enc"], nonce, json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
    return {"n": _b64(nonce), "c": _b64(data), "s": _hmac(keys["mac"], nonce + data).hex()}


def unseal(keys, box):
    try:
        nonce, data, sign = _unb64(box["n"]), _unb64(box["c"]), box["s"]
        if len(nonce) != 16 or not hmac.compare_digest(_hmac(keys["mac"], nonce + data).hex(), sign):
            return None
        payload = json.loads(_xor(keys["enc"], nonce, data).decode("utf-8"))
        return payload if isinstance(payload, dict) else None
    except Exception:
        return None


# --------------------------------------------------------------------------- WebSocket

class WebSocket:
    """Небольшой клиент WebSocket, чтобы не ставить сторонние библиотеки."""

    MAX = 1 << 20

    def __init__(self, url, timeout=10):
        u = urllib.parse.urlsplit(url)
        secure = u.scheme == "wss"
        self.sock = socket.create_connection((u.hostname, u.port or (443 if secure else 80)), timeout)
        try:
            self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            if secure:
                self.sock = ssl.create_default_context().wrap_socket(self.sock, server_hostname=u.hostname)
            key = base64.b64encode(os.urandom(16)).decode()
            self.sock.sendall(("GET %s?%s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                               "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n"
                               % (u.path, u.query, u.netloc, key)).encode())
            self.buf = b""
            while b"\r\n\r\n" not in self.buf:
                self._fill()
            head, self.buf = self.buf.split(b"\r\n\r\n", 1)
            accept = base64.b64encode(hashlib.sha1(
                (key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest())
            if b" 101 " not in head.split(b"\r\n")[0] + b" " or accept not in head:
                raise ConnectionError("сервер не открыл быстрый канал")
        except Exception:
            self.sock.close()
            raise
        self.parts = b""

    def _fill(self):
        chunk = self.sock.recv(65536)
        if not chunk:
            raise ConnectionError("быстрый канал закрыт")
        self.buf += chunk
        if len(self.buf) > self.MAX:
            raise ConnectionError("слишком большое сообщение")

    def _frame(self, op, data):
        n = len(data)
        head = bytes([0x80 | op])
        if n < 126:
            head += bytes([0x80 | n])
        elif n < 65536:
            head += bytes([0x80 | 126]) + struct.pack(">H", n)
        else:
            head += bytes([0x80 | 127]) + struct.pack(">Q", n)
        mask = os.urandom(4)
        self.sock.settimeout(10)
        self.sock.sendall(head + mask + bytes(b ^ mask[i & 3] for i, b in enumerate(data)))

    def send(self, text):
        self._frame(1, text.encode("utf-8"))

    def _parse(self):
        """Достать из буфера один целый кадр или None, если он ещё не весь пришёл."""
        b = self.buf
        if len(b) < 2:
            return None
        n, pos = b[1] & 127, 2
        if n == 126:
            if len(b) < 4:
                return None
            n, pos = struct.unpack(">H", b[2:4])[0], 4
        elif n == 127:
            if len(b) < 10:
                return None
            n, pos = struct.unpack(">Q", b[2:10])[0], 10
        if n > self.MAX:
            raise ConnectionError("слишком большое сообщение")
        if len(b) < pos + n:
            return None
        self.buf = b[pos + n:]
        return b[0] & 0x80, b[0] & 15, b[pos:pos + n]

    def recv(self, timeout):
        """Следующее текстовое сообщение или None, если за timeout ничего не пришло."""
        until = time.monotonic() + timeout
        while True:
            frame = self._parse()
            if frame is None:
                left = until - time.monotonic()
                if left <= 0:
                    return None
                self.sock.settimeout(left)
                try:
                    self._fill()
                except (socket.timeout, ssl.SSLWantReadError):
                    return None
                continue
            fin, op, data = frame
            if op == 8:
                raise ConnectionError("быстрый канал закрыт сервером")
            if op == 9:
                self._frame(10, data)
            elif op in (0, 1, 2):
                self.parts += data
                if len(self.parts) > self.MAX:
                    raise ConnectionError("слишком большое сообщение")
                if fin:
                    text, self.parts = self.parts.decode("utf-8", "replace"), b""
                    return text

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


# --------------------------------------------------------------------------- звонок

class Bell:
    """Телефон после каждой команды «звонит» сюда, и почтовый ящик не нужно проверять каждую секунду.
    Звонок ничего не значит сам по себе: команду всё равно читаем из ящика и проверяем подпись."""

    def __init__(self, cfg, topic):
        base = cfg["server"].rstrip("/")
        self.url = "ws" + base[4:] + "/realtime/v1/websocket?" + urllib.parse.urlencode(
            {"apikey": cfg["key"], "vsn": "1.0.0"})
        self.topic = "realtime:" + topic
        self.rung = threading.Event()
        self.ready = False               # канал открыт, звонки должны доходить
        threading.Thread(target=self._run, daemon=True).start()

    def wait(self, timeout):
        """Подождать звонка. True, если позвонили (или связь только что изменилась)."""
        got = self.rung.wait(timeout)
        self.rung.clear()
        return got

    def _run(self):
        pause = 2
        while True:
            ws = None
            try:
                ws = WebSocket(self.url)
                self._serve(ws)
            except Exception as e:
                if self.ready:
                    log.info("Звонок отключился (%s), пока проверяю ящик чаще", e)
                    pause = 2
                self.ready = False
                self.rung.set()
            finally:
                if ws:
                    ws.close()
            time.sleep(pause)
            pause = min(pause * 2, 60)

    def _serve(self, ws):
        ws.send(json.dumps({"topic": self.topic, "event": "phx_join", "ref": "1", "join_ref": "1", "payload": {
            "config": {"broadcast": {"ack": False, "self": False}, "presence": {"key": ""},
                       "postgres_changes": [], "private": False}}}))
        asked = heard = time.monotonic()
        while True:
            text = ws.recv(5)
            now = time.monotonic()
            if text is not None:
                heard = now
                m = json.loads(text)
                event, payload = m.get("event"), m.get("payload") or {}
                if event == "phx_reply" and m.get("ref") == "1":
                    if payload.get("status") != "ok":
                        raise ConnectionError("сервер отказал")
                    if not self.ready:
                        log.info("Звонок подключён, ящик проверяю реже")
                    self.ready = True
                    self.rung.set()      # вдруг команда пришла, пока подключались
                elif event in ("phx_error", "phx_close") and m.get("topic") == self.topic:
                    raise ConnectionError("канал закрыт сервером")
                elif event == "broadcast" and payload.get("event") == "k":
                    self.rung.set()
            if heard < asked and now - asked > 10 or not self.ready and now - asked > 10:
                raise ConnectionError("сервер не отвечает")
            if now - asked > HEARTBEAT:
                ws.send(json.dumps({"topic": "phoenix", "event": "heartbeat", "payload": {}, "ref": "2"}))
                asked = now


# --------------------------------------------------------------------------- сеансы

def _num(v, limit):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        raise ValueError("не число")
    return max(-limit, min(limit, v))


class Live:
    def __init__(self, cfg, dry=False, log_path=""):
        self.keys = derive_live_keys(cfg["secret"])
        base = cfg["server"].rstrip("/")
        self.url = "ws" + base[4:] + "/realtime/v1/websocket?" + urllib.parse.urlencode(
            {"apikey": cfg["key"], "vsn": "1.0.0"})  # http→ws, https→wss
        self.topic = "realtime:" + self.keys["topic"]
        self.dry = dry
        self.mouse = winctl.Mouse(dry)
        self.outbox = queue.Queue()      # сообщения от окна камеры, отправляет их только поток канала
        self.camera = camera.Camera(lambda sid, msg: self.outbox.put((sid, msg)), dry)
        self.status = stats.Status(lambda sid, msg: self.outbox.put((sid, msg)), log_path, dry)
        folder = os.path.dirname(log_path)
        self.push = self.status.push = push.Push(folder, cfg["secret"], cfg.get("pc_name", ""), dry)
        self.temps = self.status.temps = temps.Watch(folder, self.push.notify, dry)
        self.follow = None               # сеанс, которому нужно место курсора (экран увеличен)
        self.cursor = (0.0, None)        # когда и какое место отправили
        self.screen_allowed = "screen" in cfg.get("allow", [])
        self.camera_allowed = "camera" in cfg.get("allow", [])
        self.lock = threading.Lock()
        self.sessions = {}               # номер сеанса -> {"q": последний номер, "t": когда слышали, "out": свой номер}
        self.joined = threading.Event()
        self.thread = None
        self.ref = 1

    def open(self):
        """Новый сеанс для телефона. Вернёт его номер или None, если канал не открылся."""
        sid = secrets.token_hex(16)
        with self.lock:
            while len(self.sessions) >= MAX_SESSIONS:
                del self.sessions[min(self.sessions, key=lambda s: self.sessions[s]["t"])]
            self.sessions[sid] = {"q": 0, "t": time.monotonic(), "out": 0}
            if self.thread is None:
                self.thread = threading.Thread(target=self._run, daemon=True)
                self.thread.start()
        if self.joined.wait(10):
            return sid
        with self.lock:
            self.sessions.pop(sid, None)
        return None

    def _alive(self):
        """Убрать замолчавшие сеансы. Если никого не осталось — поток завершается."""
        now = time.monotonic()
        with self.lock:
            if self.thread is not threading.current_thread():
                return False  # этот поток уже сменил другой
            for sid, s in list(self.sessions.items()):
                if now - s["t"] > SESSION_IDLE:
                    del self.sessions[sid]
            quiet = min((now - s["t"] for s in self.sessions.values()), default=1e9)
            alive = bool(self.sessions)
            camera_lost = self.camera.owner not in self.sessions
            if not alive:
                self.thread = None
                self.joined.clear()
        if camera_lost:
            self.camera.stop()
        if quiet > HELD_IDLE:
            self.mouse.release_all()
        return alive

    def _run(self):
        while self._alive():
            ws = None
            try:
                ws = WebSocket(self.url)
                self._serve(ws)
            except Exception as e:
                log.warning("Быстрый канал: %s", e)
                time.sleep(1)
            finally:
                if self.thread is threading.current_thread():
                    self.joined.clear()
                if ws:
                    ws.close()
        log.info("Быстрый канал закрыт")

    def _push(self, ws, topic, event, payload, join=True):
        self.ref += 1
        msg = {"topic": topic, "event": event, "payload": payload, "ref": str(self.ref)}
        if join:
            msg["join_ref"] = "1"
        ws.send(json.dumps(msg))

    def _serve(self, ws):
        ws.send(json.dumps({"topic": self.topic, "event": "phx_join", "ref": "1", "join_ref": "1", "payload": {
            "config": {"broadcast": {"ack": False, "self": False}, "presence": {"key": ""},
                       "postgres_changes": [], "private": False}}}))
        beat = started = heard = time.monotonic()
        while self._alive():
            while not self.outbox.empty():
                sid, answer = self.outbox.get()
                if sid in self.sessions:
                    self._reply(ws, sid, answer)
            self._cursor(ws)
            text = ws.recv(0.05 if self.camera.active() else 0.5)
            now = time.monotonic()
            if now - beat > HEARTBEAT:
                self._push(ws, "phoenix", "heartbeat", {}, join=False)
                beat = now
            if text is None:
                if not self.joined.is_set() and now - started > 10:
                    raise ConnectionError("нет ответа сервера")
                if now - heard > HEARTBEAT * 2 + 10:
                    raise ConnectionError("связь пропала")
                continue
            heard = now
            try:
                m = json.loads(text)
                event, payload = m.get("event"), m.get("payload") or {}
            except (ValueError, AttributeError):
                continue
            if event == "phx_reply" and m.get("ref") == "1":
                if payload.get("status") != "ok":
                    raise ConnectionError("сервер отказал в канале")
                self.joined.set()
                log.info("Быстрый канал открыт")
            elif event in ("phx_error", "phx_close") and m.get("topic") == self.topic:
                raise ConnectionError("канал закрыт сервером")
            elif event == "broadcast" and payload.get("event") == "p":
                self._message(ws, payload.get("payload"))

    def _cursor(self, ws):
        """Экран на телефоне увеличен: он показывает место вокруг курсора."""
        now = time.monotonic()
        if self.follow is None or self.follow != self.camera.owner or now - self.cursor[0] < CURSOR_STEP:
            return
        pos = self.mouse.position()
        if pos and pos != self.cursor[1]:
            self._reply(ws, self.follow, {"p": pos})
        self.cursor = (now, pos or self.cursor[1])

    # ---- сообщения телефона

    def _message(self, ws, box):
        p = unseal(self.keys, box)
        if p is None or p.get("v") != 1 or p.get("d") != "phone":
            return
        q, events = p.get("q"), p.get("e")
        with self.lock:
            s = self.sessions.get(p.get("sid"))
            if s is None or not isinstance(q, int) or q <= s["q"] or not isinstance(events, list):
                return
            s["q"], s["t"] = q, time.monotonic()
        for ev in events[:MAX_EVENTS]:
            try:
                answer = self._event(ev, p["sid"])
            except Exception as e:
                log.warning("Быстрый канал, событие пропущено: %s", e)
                continue
            if answer:
                self._reply(ws, p["sid"], answer)

    def _reply(self, ws, sid, answer):
        s = self.sessions.get(sid)
        if s is None:
            return
        s["out"] += 1
        box = seal(self.keys, dict(answer, v=1, d="pc", sid=sid, q=s["out"]))
        self._push(ws, self.topic, "broadcast", {"type": "broadcast", "event": "c", "payload": box})

    def _event(self, ev, sid):
        kind, args = ev[0], ev[1:]
        if self.dry and kind != "k":
            log.info("[проба] %s", json.dumps(ev))
        if kind == "m":                       # сдвиг курсора
            self.mouse.move(_num(args[0], 4000), _num(args[1], 4000))
        elif kind == "s":                     # прокрутка
            self.mouse.scroll(_num(args[0], 4000), _num(args[1], 4000))
        elif kind == "c" and args[0] in ("l", "r"):
            self.mouse.click(args[0])
        elif kind == "b" and args[0] in ("l", "r"):
            self.mouse.button(args[0], bool(args[1]))
        elif kind == "k":                     # «я ещё здесь»
            return {"k": 1}
        elif kind == "w":                     # список окон
            return {"w": winctl.list_windows(self.dry)}
        elif kind == "i":                     # нагрузка и журналы
            self.status.ask(sid, *args[:2])
        elif kind == "z":                     # не давать уснуть
            ok, msg = self.status.awake.set(args[0], args[1] if len(args) > 1 else None)
            return {"ok": ok, "msg": msg, "aw": self.status.awake.state()}
        elif kind == "n":                     # уведомления на этот телефон
            ok, msg = self.push.add(*args[1:4]) if args[0] == "on" else self.push.remove(args[1])
            return {"ok": ok, "msg": msg, "push": self.push.state()}
        elif kind == "a":                     # действие с окном
            ok, msg = winctl.window_action(args[0], args[1], self.dry)
            log.info("Окно, %s → %s (%s)", args[1], "ок" if ok else "нет", msg)
            return {"ok": ok, "msg": msg}
        elif kind == "v":                     # камера, микрофон
            if not (args[0] or args[1]):
                self.camera.stop(sid)
            elif not self.camera_allowed:
                return {"cam": {"t": "err", "msg": "Камера запрещена в config.json"}}
            else:
                try:
                    self.camera.start(sid, args[0], args[1], _num(args[2], 1e15))
                except Exception as e:
                    self.camera.stop(sid)
                    return {"cam": {"t": "err", "msg": "Не удалось включить: %s" % e}}
        elif kind == "d":                     # показать экран
            if not self.screen_allowed:
                return {"cam": {"t": "err", "msg": "Экран запрещён в config.json"}}
            try:
                self.camera.start(sid, 0, 0, _num(args[0], 1e15), screen=True)
            except Exception as e:
                self.camera.stop(sid)
                return {"cam": {"t": "err", "msg": "Не удалось показать экран: %s" % e}}
        elif kind == "p":                     # следить за курсором
            self.follow = sid if args[0] else None
            self.cursor = (0.0, None)
        elif kind == "t":                     # текст с телефона; в журнал он не попадает
            if not winctl.type_text(args[0], self.dry):
                return {"ok": False, "msg": "Windows не приняла текст: экран заблокирован или открыто окно с правами администратора"}
        elif kind == "y" and args[0] in winctl.KEYS:
            winctl.press_key(args[0], self.dry)
        elif kind == "va" and isinstance(args[1], str):
            self.camera.tell(sid, {"t": "answer", "id": args[0], "sdp": args[1][:20000]})
        elif kind == "vr":                    # прямая связь не прошла
            self.camera.tell(sid, {"t": "relay", "id": args[0]})
        elif kind == "x":                     # телефон свернули или закрыли
            with self.lock:
                self.sessions.pop(sid, None)
            self.mouse.release_all()
            self.camera.stop(sid)
        return None
