"""temps.py — температура компьютера: датчики, история за неделю и предупреждения о перегреве.

Всё читается без прав администратора и без сторонних программ:
процессор — датчик системы (счётчик Windows), видеокарта — NVML, диск — запрос к накопителю,
вентиляторы — драйвер ASUS (только чтение, есть не на всех ноутбуках).
"""

import ctypes
import json
import logging
import os
import struct
import sys
import threading
import time
from collections import deque
from ctypes import wintypes

import stats

log = logging.getLogger("pc-remote")
IS_WIN = sys.platform == "win32"

SAMPLE = 10            # как часто измерять, секунд
HOLD = 3               # столько замеров подряд выше нормы — это перегрев, а не секундный скачок
JUMP = 4               # на столько градусов выше нормы — предупреждаем с первого замера
COOL = 5               # остыл — это на столько градусов ниже нормы
PAUSE = 600            # не чаще одного уведомления за столько секунд на каждый датчик
SAVE = 300
EVENTS = 40
NAMES = {"cpu": "Процессор", "gpu": "Видеокарта", "disk": "Диск"}
# Норма. Процессор ноутбука под полной нагрузкой держит 90–94 °C, его предел 100;
# видеокарта сама удерживает 87; диск просит не выше 77.
LIMITS = {"cpu": 95, "gpu": 88, "disk": 70}
RANGES = {"h": (60, 60), "d": (600, 144), "w": (3600, 168)}   # шаг в секундах, число точек


class Sensors:
    def __init__(self):
        k = self.k32 = ctypes.WinDLL("kernel32")
        k.CreateFileW.restype = wintypes.HANDLE
        k.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
                                  wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
        k.CloseHandle.argtypes = [wintypes.HANDLE]
        k.DeviceIoControl.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.c_char_p, wintypes.DWORD,
                                      ctypes.c_void_p, wintypes.DWORD, ctypes.c_void_p, ctypes.c_void_p]
        self.zone = stats._Pdh({"zone": r"\Thermal Zone Information(*)\High Precision Temperature"})
        self.nvidia = self._nvidia_node()

    def read(self):
        """{"cpu": 61.0, "gpu": 47, "disk": 36, "fans": [3100, 3100]}; чего нет, того нет."""
        out = {}
        self.zone.collect()
        zones = [v / 10 - 273.15 for _, v in self.zone.read("zone")]
        out["cpu"] = round(max(zones, default=0), 1)
        if self.nvidia is not None and self._awake(self.nvidia):
            out["gpu"] = stats._nvidia_temp()
        out["disk"] = self._disk()
        out = {k: v for k, v in out.items() if v and 1 < v < 130}
        fans = self._fans()
        if fans:
            out["fans"] = fans
        return out

    def _io(self, path, access, code, data, size=512):
        h = self.k32.CreateFileW(path, access, 3, None, 3, 0, None)
        if not h or h == wintypes.HANDLE(-1).value:
            return b""
        try:
            buf, got = ctypes.create_string_buffer(size), wintypes.DWORD()
            ok = self.k32.DeviceIoControl(h, code, data, len(data), buf, size, ctypes.byref(got), None)
            return buf.raw[:got.value] if ok else b""
        finally:
            self.k32.CloseHandle(h)

    def _disk(self):       # IOCTL_STORAGE_QUERY_PROPERTY, StorageDeviceTemperatureProperty
        r = self._io(r"\\.\PhysicalDrive0", 0, 0x2D1400, struct.pack("<III", 52, 0, 0))
        return struct.unpack_from("<h", r, 26)[0] if len(r) >= 40 and struct.unpack_from("<H", r, 12)[0] else None

    def _fans(self):       # ASUS: DSTS, номера датчиков вентиляторов процессора и видеокарты
        out = []
        for dev in (0x110013, 0x110014):
            r = self._io(r"\\.\ATKACPI", 0xC0000000, 0x22240C, struct.pack("<IIII", 0x53545344, 8, dev, 0), 16)
            v = struct.unpack_from("<I", r)[0] if len(r) >= 4 else 0
            if v >> 16 == 1 and v & 0xFFFF < 100:
                out.append((v & 0xFFFF) * 100)
        return out

    # Опрос NVML будит спящую видеокарту и тратит батарею, поэтому сначала спрашиваем Windows, не спит ли она.

    def _nvidia_node(self):
        try:
            cfg = self.cfg = ctypes.WinDLL("cfgmgr32")
            kind, flags, size = "{4d36e968-e325-11ce-bfc1-08002be10318}", 0x300, wintypes.ULONG()
            if cfg.CM_Get_Device_ID_List_SizeW(ctypes.byref(size), kind, flags):
                return None
            buf = ctypes.create_unicode_buffer(size.value)
            if cfg.CM_Get_Device_ID_ListW(kind, buf, size, flags):
                return None
            for name in buf[:].split("\0"):
                node = wintypes.DWORD()
                if "VEN_10DE" in name and cfg.CM_Locate_DevNodeW(ctypes.byref(node), name, 0) == 0:
                    return node.value
        except (OSError, AttributeError):
            pass
        return None

    def _awake(self, node):
        key = bytes.fromhex("4e255ca41cdffd4e802067d146a850e0") + struct.pack("<I", 32)   # DEVPKEY_Device_PowerData
        kind, size, buf = wintypes.ULONG(), wintypes.ULONG(256), ctypes.create_string_buffer(256)
        if self.cfg.CM_Get_DevNode_PropertyW(node, key, ctypes.byref(kind), buf, ctypes.byref(size), 0):
            return True
        return struct.unpack_from("<I", buf, 4)[0] == 1       # 1 — D0, работает


def heaviest(kind):
    """Кто сейчас сильнее всех нагружает процессор или видеокарту."""
    try:
        top = stats.Load().read()["top"]
        key = "g" if kind == "gpu" else "c"
        best = max(top, key=lambda a: a[key], default=None)
        return best["n"] if best and best[key] >= 5 else ""
    except Exception as e:
        log.warning("Не удалось узнать, кто нагружает: %s", e)
        return ""


class Watch:
    """Измеряет, помнит неделю и вызывает notify(title, body, tag) при перегреве."""

    def __init__(self, folder, notify, dry=False, blame=heaviest):
        self.path = None if dry or not folder else os.path.join(folder, "temps.json")
        self.notify, self.dry, self.blame = notify, dry, blame
        self.lock = threading.Lock()
        self.now, self.at = {}, 0
        self.short, self.long = deque(maxlen=180), deque(maxlen=1008)   # по минуте и по 10 минут
        self.events = deque(maxlen=EVENTS)
        self.hot, self.open, self.told = {}, {}, {}
        self.saved = time.time()
        self._load()

    def start(self):
        if IS_WIN:
            threading.Thread(target=self._run, daemon=True).start()

    def _run(self):
        try:
            read = (lambda: {"cpu": 61.0, "gpu": 47, "disk": 36, "fans": [3100, 3000]}) if self.dry else Sensors().read
        except Exception as e:
            log.warning("Датчики температуры недоступны: %s", e)
            return
        failed = False
        while True:
            try:
                self.add(read(), time.time())
                failed = False
            except Exception as e:
                if not failed:
                    log.warning("Температура не прочитана: %s", e)
                failed = True
            time.sleep(SAMPLE)

    def add(self, values, t):
        alerts = []
        with self.lock:
            self.now, self.at = values, t
            for box, step in ((self.short, 60), (self.long, 600)):
                start = int(t // step * step)
                if not box or box[-1][0] != start:
                    box.append([start, {}])
                for k in NAMES:
                    if k in values:
                        s = box[-1][1].setdefault(k, [0, 0, 0, 0])     # сумма, число, максимум, секунд выше нормы
                        s[0] = round(s[0] + values[k], 1)
                        s[1] += 1
                        s[2] = max(s[2], values[k])
                        s[3] += SAMPLE if values[k] >= LIMITS[k] else 0
            for k in NAMES:
                if self._check(k, values.get(k), t):
                    alerts.append(k)
        for k in alerts:
            app = "" if k == "disk" else self.blame(k)
            with self.lock:
                self.open[k]["app"] = app
            text = "%s: %d °C, выше нормы (%d °C)" % (NAMES[k], values[k], LIMITS[k])
            log.warning("Перегрев. %s%s", text, ". Больше всех грузит «%s»" % app if app else "")
            if t - self.told.get(k, -PAUSE) >= PAUSE:
                self.told[k] = t
                self.notify("Перегрев: %s %d °C" % (NAMES[k].lower(), values[k]),
                            "Норма до %d °C.%s" % (LIMITS[k], " Больше всех грузит «%s»." % app if app else ""), "heat-" + k)
        if alerts or t - self.saved > SAVE:
            self.saved = t
            self._save()

    def _check(self, k, v, t):
        """True, если перегрев только что начался."""
        ev = self.open.get(k)
        if v is None:                       # видеокарта уснула или датчик пропал
            self.hot[k] = 0
            self.open.pop(k, None)
            return False
        if ev:
            if v < LIMITS[k] - COOL or t - ev["end"] > 10 * SAMPLE:      # остыл или компьютер спал
                del self.open[k]
                self.hot[k] = 0
            else:
                ev["end"], ev["max"] = int(t), max(ev["max"], v)
            return False
        self.hot[k] = self.hot.get(k, 0) + 1 if v >= LIMITS[k] else 0
        if self.hot[k] >= HOLD or v >= LIMITS[k] + JUMP:
            self.open[k] = {"k": k, "t": int(t), "end": int(t), "max": v, "app": ""}
            self.events.append(self.open[k])
            return True
        return False

    def view(self, name, t=None):
        """Данные для телефона: сейчас, график и итоги за час, сутки или неделю."""
        step, count = RANGES.get(name, RANGES["h"])
        t = t or time.time()
        first = int(t // step - count + 1) * step
        with self.lock:
            box = self.short if step == 60 else self.long
            sums = {k: [None] * count for k in NAMES}
            for start, data in box:
                i = (start - first) // step
                if not 0 <= i < count:
                    continue
                for k, s in data.items():
                    a = sums[k][i]
                    sums[k][i] = [a[0] + s[0], a[1] + s[1], max(a[2], s[2]), a[3] + s[3]] if a else list(s)
            out = {}
            for k, pts in sums.items():
                have = [p for p in pts if p]
                if not have and k not in self.now:
                    continue
                out[k] = {"now": self.now.get(k) if t - self.at < 60 else None, "lim": LIMITS[k],
                          "avg": round(sum(p[0] for p in have) / sum(p[1] for p in have)) if have else None,
                          "max": round(max(p[2] for p in have)) if have else None, "over": sum(p[3] for p in have),
                          "p": [[round(p[0] / p[1]), round(p[2])] if p else 0 for p in pts]}
            return {"r": name, "t0": first, "step": step, "s": out, "fans": self.now.get("fans", []),
                    "ev": [dict(e, on=int(e is self.open.get(e["k"]))) for e in self.events if e["end"] >= first][::-1]}

    def _load(self):
        if not self.path:
            return
        try:
            with open(self.path, encoding="utf-8") as f:
                d = json.load(f)
            self.short.extend(d["short"])
            self.long.extend(d["long"])
            self.events.extend(d["events"])
        except FileNotFoundError:
            pass
        except (OSError, ValueError, KeyError, TypeError) as e:
            log.warning("История температуры не прочитана, начинаю заново: %s", e)

    def _save(self):
        if not self.path:
            return
        with self.lock:
            text = json.dumps({"short": list(self.short), "long": list(self.long), "events": list(self.events)}, ensure_ascii=False)
        try:
            with open(self.path + ".tmp", "w", encoding="utf-8") as f:
                f.write(text)
            os.replace(self.path + ".tmp", self.path)
        except OSError as e:
            log.warning("История температуры не сохранена: %s", e)
