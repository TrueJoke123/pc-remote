"""push.py — уведомления на телефон (Web Push, RFC 8291 и 8292).

Доставляют Google, Apple или Mozilla, но текст они не видят: он зашифрован ключом телефона.
Вся криптография — встроенная в Windows (bcrypt.dll), без сторонних библиотек.
Ключ отправителя и адреса телефонов лежат в push.json рядом с config.json.
"""

import base64
import ctypes
import hashlib
import hmac
import json
import logging
import os
import secrets
import struct
import threading
import time
import urllib.error
import urllib.request
from urllib.parse import urlsplit

log = logging.getLogger("pc-remote")

SITE = "https://truejoke123.github.io/pc-remote/"
HOSTS = ("fcm.googleapis.com", "web.push.apple.com", ".push.apple.com", ".push.services.mozilla.com", ".notify.windows.com")
MAX_PHONES = 5
RETRY = (0, 5, 20, 60, 180, 300)      # паузы между попытками, если нет интернета


def b64(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def unb64(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def _mac(key, data):
    return hmac.new(key, data, hashlib.sha256).digest()


# ------------------------------------------------------------------ шифрование силами Windows

class _GcmInfo(ctypes.Structure):
    _fields_ = [("cbSize", ctypes.c_ulong), ("version", ctypes.c_ulong), ("nonce", ctypes.c_char_p), ("cbNonce", ctypes.c_ulong),
                ("aad", ctypes.c_void_p), ("cbAad", ctypes.c_ulong), ("tag", ctypes.c_void_p), ("cbTag", ctypes.c_ulong),
                ("mac", ctypes.c_void_p), ("cbMac", ctypes.c_ulong), ("cbAAD", ctypes.c_ulong),
                ("cbData", ctypes.c_ulonglong), ("flags", ctypes.c_ulong)]


def _call(name, *args):
    code = getattr(ctypes.WinDLL("bcrypt"), name)(*args)
    if code:
        raise OSError("%s: 0x%08X" % (name, code & 0xFFFFFFFF))


class _Alg:
    def __init__(self, name):
        self.h, self.keys = ctypes.c_void_p(), []
        _call("BCryptOpenAlgorithmProvider", ctypes.byref(self.h), name, None, 0)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        dll = ctypes.WinDLL("bcrypt")
        for k in self.keys:
            dll.BCryptDestroyKey(k)
        dll.BCryptCloseAlgorithmProvider(self.h, 0)

    def load(self, kind, blob):
        k = ctypes.c_void_p()
        _call("BCryptImportKeyPair", self.h, None, kind, ctypes.byref(k), blob, len(blob), 0)
        self.keys.append(k)
        return k


def new_key():
    """Новая пара P-256: X, Y и секретное число, всего 96 байт."""
    with _Alg("ECDH_P256") as a:
        k = ctypes.c_void_p()
        _call("BCryptGenerateKeyPair", a.h, ctypes.byref(k), 256, 0)
        a.keys.append(k)
        _call("BCryptFinalizeKeyPair", k, 0)
        buf, n = ctypes.create_string_buffer(104), ctypes.c_ulong()
        _call("BCryptExportKey", k, None, "ECCPRIVATEBLOB", buf, 104, ctypes.byref(n), 0)
        return buf.raw[8:104]


def public(key):
    return b"\x04" + key[:64]


def _sign(key, data):
    with _Alg("ECDSA_P256") as a:
        k = a.load("ECCPRIVATEBLOB", struct.pack("<II", 0x32534345, 32) + key)
        out, n = ctypes.create_string_buffer(64), ctypes.c_ulong()
        _call("BCryptSignHash", k, None, hashlib.sha256(data).digest(), 32, out, 64, ctypes.byref(n), 0)
        return out.raw


def _shared(key, peer):
    with _Alg("ECDH_P256") as a:
        mine = a.load("ECCPRIVATEBLOB", struct.pack("<II", 0x324B4345, 32) + key)
        other = a.load("ECCPUBLICBLOB", struct.pack("<II", 0x314B4345, 32) + peer[1:])
        s = ctypes.c_void_p()
        _call("BCryptSecretAgreement", mine, other, ctypes.byref(s), 0)
        try:
            out, n = ctypes.create_string_buffer(32), ctypes.c_ulong()
            _call("BCryptDeriveKey", s, "TRUNCATE", None, out, 32, ctypes.byref(n), 0)
            return out.raw[::-1]           # Windows отдаёт число задом наперёд
        finally:
            ctypes.WinDLL("bcrypt").BCryptDestroySecret(s)


def _gcm(key, nonce, data):
    with _Alg("AES") as a:
        mode = ctypes.create_unicode_buffer("ChainingModeGCM")
        _call("BCryptSetProperty", a.h, "ChainingMode", mode, ctypes.sizeof(mode), 0)
        k = ctypes.c_void_p()
        _call("BCryptGenerateSymmetricKey", a.h, ctypes.byref(k), None, 0, key, len(key), 0)
        a.keys.append(k)
        tag, out, n = ctypes.create_string_buffer(16), ctypes.create_string_buffer(len(data)), ctypes.c_ulong()
        info = _GcmInfo(cbSize=ctypes.sizeof(_GcmInfo), version=1, nonce=nonce, cbNonce=len(nonce),
                        tag=ctypes.addressof(tag), cbTag=16)
        _call("BCryptEncrypt", k, data, len(data), ctypes.byref(info), None, 0, out, len(data), ctypes.byref(n), 0)
        return out.raw + tag.raw


def encrypt(peer, auth, text):
    key, salt = new_key(), secrets.token_bytes(16)
    ikm = _mac(_mac(auth, _shared(key, peer)), b"WebPush: info\0" + peer + public(key) + b"\x01")
    prk = _mac(salt, ikm)
    cek = _mac(prk, b"Content-Encoding: aes128gcm\0\x01")[:16]
    nonce = _mac(prk, b"Content-Encoding: nonce\0\x01")[:12]
    return salt + struct.pack(">IB", 4096, 65) + public(key) + _gcm(cek, nonce, text + b"\x02")


def deliver(key, sub, message):
    """Отправить одному телефону. Ошибки сети и сервера — исключениями urllib."""
    url = urlsplit(sub["e"])
    head = b64(b'{"typ":"JWT","alg":"ES256"}') + "." + b64(json.dumps(
        {"aud": "%s://%s" % (url.scheme, url.netloc), "exp": int(time.time()) + 12 * 3600, "sub": SITE}).encode())
    token = head + "." + b64(_sign(key, head.encode()))
    body = encrypt(unb64(sub["p"]), unb64(sub["a"]), json.dumps(message, ensure_ascii=False).encode())
    req = urllib.request.Request(sub["e"], body, {
        "Authorization": "vapid t=%s, k=%s" % (token, b64(public(key))), "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream", "TTL": "3600", "Urgency": "high"})
    with urllib.request.urlopen(req, timeout=15) as r:
        return r.status


# ------------------------------------------------------------------ телефоны

class Push:
    def __init__(self, folder, secret, name="", dry=False):
        self.path = None if dry or not folder else os.path.join(folder, "push.json")
        self.owner = hashlib.sha256(b"push:" + secret.encode()).hexdigest()[:16]
        self.name, self.dry = name, dry
        self.lock = threading.Lock()
        self.key, self.subs = b"", []
        try:
            if self.path:
                with open(self.path, encoding="utf-8") as f:
                    d = json.load(f)
                if d["owner"] == self.owner:       # после смены секрета старые телефоны уведомлений не получают
                    self.key, self.subs = unb64(d["key"]), d["subs"]
        except FileNotFoundError:
            pass
        except (OSError, ValueError, KeyError, TypeError) as e:
            log.warning("Список телефонов для уведомлений не прочитан: %s", e)

    def state(self):
        """Для телефона: открытый ключ и отпечатки подписанных телефонов."""
        with self.lock:
            if not self.key:
                self.key = new_key()
                self._save()
            return {"key": b64(public(self.key)), "ids": [self._id(s["e"]) for s in self.subs]}

    @staticmethod
    def _id(endpoint):
        return hashlib.sha256(endpoint.encode()).hexdigest()[:16]

    def add(self, endpoint, p, a):
        url = urlsplit(endpoint) if isinstance(endpoint, str) and len(endpoint) < 1500 else None
        host = (url and url.hostname) or ""
        if not url or url.scheme != "https" or url.port or not any(host == h or h[0] == "." and host.endswith(h) for h in HOSTS):
            return False, "Этот браузер не подходит для уведомлений"
        if len(unb64(p)) != 65 or unb64(p)[0] != 4 or len(unb64(a)) != 16:
            return False, "Телефон прислал неверный ключ"
        self.state()
        with self.lock:
            self.subs = [s for s in self.subs if s["e"] != endpoint][-(MAX_PHONES - 1):] + [{"e": endpoint, "p": p, "a": a}]
            self._save()
        log.info("Уведомления на телефон включены")
        self.notify("Уведомления включены", "Сюда придёт предупреждение, если компьютер перегреется.", "test")
        return True, "Готово. Сейчас придёт пробное уведомление"

    def remove(self, endpoint):
        with self.lock:
            self.subs = [s for s in self.subs if s["e"] != endpoint]
            self._save()
        log.info("Уведомления на телефон выключены")
        return True, "Уведомления выключены"

    def _save(self):
        if not self.path:
            return
        with open(self.path + ".tmp", "w", encoding="utf-8") as f:
            json.dump({"owner": self.owner, "key": b64(self.key), "subs": self.subs}, f)
        os.replace(self.path + ".tmp", self.path)

    def notify(self, title, body, tag):
        message = {"title": title, "body": body, "tag": tag, "pc": self.name, "t": int(time.time())}
        if self.dry:
            log.info("[проба] уведомление: %s", title)
            return
        with self.lock:
            subs = list(self.subs)
        for s in subs:
            threading.Thread(target=self._send, args=(s, message), daemon=True).start()

    def _send(self, sub, message):
        error = ""
        for pause in RETRY:
            time.sleep(pause)
            try:
                deliver(self.key, sub, message)
                log.info("Уведомление отправлено: %s", message["title"])
                return
            except urllib.error.HTTPError as e:
                error = "сервер ответил %d" % e.code
                if e.code in (404, 410):          # телефон отписался или приложение удалили
                    with self.lock:
                        self.subs = [s for s in self.subs if s["e"] != sub["e"]]
                        self._save()
                    log.info("Телефон больше не принимает уведомления, убран из списка")
                    return
                if e.code < 500 and e.code != 429:
                    break
            except Exception as e:
                error = str(e)
        log.warning("Уведомление не отправлено: %s", error)
