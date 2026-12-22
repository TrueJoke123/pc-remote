#!/usr/bin/env python3
"""Маленький поддельный Supabase для проверки без интернета.
Повторяет три функции почтового ящика: relay_post, relay_get, relay_last."""
import base64
import hashlib
import json
import re
import socket
import struct
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

KEY = "test_publishable_key_123456"
LOCK = threading.Lock()
STATE = {}  # ящик -> (запись, когда)
ROWS = []  # dict(id, topic, body, t)
TOPIC = re.compile(r"^pcr_[0-9a-f]{40}$")


COUNT = {}
CLIENTS = {}  # соединение -> канал


def ws_send(sock, obj):
    data = json.dumps(obj).encode()
    n = len(data)
    sock.sendall(b"\x81" + (bytes([n]) if n < 126 else b"\x7e" + struct.pack(">H", n)) + data)


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self):
        """Realtime: пересылает broadcast всем остальным в том же канале."""
        accept = base64.b64encode(hashlib.sha1(
            (self.headers["Sec-WebSocket-Key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
        self.send_response(101)
        self.send_header("Upgrade", "websocket")
        self.send_header("Connection", "Upgrade")
        self.send_header("Sec-WebSocket-Accept", accept)
        self.end_headers()
        self.close_connection = True
        me = self.connection
        try:
            while True:
                head = self.rfile.read(2)
                if len(head) < 2 or head[0] & 15 == 8:
                    break
                n = head[1] & 127
                if n == 126:
                    n = struct.unpack(">H", self.rfile.read(2))[0]
                mask = self.rfile.read(4)
                m = json.loads(bytes(b ^ mask[i & 3] for i, b in enumerate(self.rfile.read(n))))
                with LOCK:
                    if m["event"] == "phx_join":
                        CLIENTS[me] = m["topic"]
                        ws_send(me, {"topic": m["topic"], "event": "phx_reply", "ref": m["ref"],
                                     "payload": {"status": "ok", "response": {}}})
                    elif m["event"] == "heartbeat":
                        ws_send(me, {"topic": "phoenix", "event": "phx_reply", "ref": m["ref"],
                                     "payload": {"status": "ok", "response": {}}})
                    elif m["event"] == "broadcast":
                        for c, topic in list(CLIENTS.items()):
                            if c is not me and topic == m["topic"]:
                                ws_send(c, {"topic": topic, "event": "broadcast", "payload": m["payload"], "ref": None})
        except OSError:
            pass
        finally:
            CLIENTS.pop(me, None)

    def log_message(self, *a):
        pass

    def answer(self, code, data):
        out = json.dumps(data).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def do_POST(self):
        if self.headers.get("apikey") != KEY:
            return self.answer(401, {"message": "Invalid API key"})
        name = self.path.rsplit("/", 1)[-1]
        args = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
        now = time.time()
        with LOCK:
            COUNT[name] = COUNT.get(name, 0) + 1
            if name == "count":  # только для проверок: сколько было запросов
                return self.answer(200, COUNT)
            if name == "drop":   # только для проверок: оборвать быстрый канал у всех
                for c in list(CLIENTS):
                    c.shutdown(socket.SHUT_RDWR)
                return self.answer(200, None)
            if name == "broadcast":
                for m in args["messages"]:
                    for c, topic in list(CLIENTS.items()):
                        if topic == "realtime:" + m["topic"]:
                            ws_send(c, {"topic": topic, "event": "broadcast", "ref": None,
                                        "payload": {"event": m["event"], "payload": m["payload"], "type": "broadcast"}})
                return self.answer(202, None)
            if name == "relay_post":
                topic, body = args.get("p_topic", ""), args.get("p_body", "")
                if not TOPIC.match(topic) or len(body) > 4096:
                    return self.answer(400, {"message": "bad"})
                if sum(1 for r in ROWS if r["topic"] == topic and now - r["t"] < 60) >= 60:
                    return self.answer(400, {"message": "rate limit"})
                rid = len(ROWS) + 1
                ROWS.append({"id": rid, "topic": topic, "body": body, "t": now})
                return self.answer(200, rid)
            if name == "relay_get":
                after = args.get("p_after") or 0
                rows = [{"id": r["id"], "body": r["body"], "t": int(r["t"])} for r in ROWS
                        if r["topic"] == args.get("p_topic") and r["id"] > after and now - r["t"] < 600]
                return self.answer(200, rows[:50])
            if name == "relay_state_set":
                STATE[args["p_topic"]] = (args["p_body"], now)
                return self.answer(200, None)
            if name == "relay_state_get":
                body, t = STATE.get(args.get("p_topic"), (None, 0))
                return self.answer(200, [{"body": body, "age": int(now - t)}] if body else [])
            if name == "relay_last":
                return self.answer(200, len(ROWS))
        self.answer(404, {"message": "no such function"})


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
