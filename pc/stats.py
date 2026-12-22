# -*- coding: utf-8 -*-
"""
Нагрузка и журналы для вкладки «Состояние». Всё только читается, права администратора не нужны.
"""

import ctypes
import logging
import os
import re
import shutil
import struct
import subprocess
import threading
import time
import xml.etree.ElementTree as ET
from ctypes import wintypes
from datetime import datetime

import awake
import winctl

log = logging.getLogger("pc-remote")

IS_WIN = os.name == "nt"
TOP = 8                # сколько программ отдавать в каждом списке
JOURNAL = 150          # сколько записей журнала
DAYS = 14
STALE = 8              # прошлый замер старше — делаем новый

SLEEP, WAKE = "Уснул", "Проснулся"
SHORT_SLEEP = 300      # сон короче 5 минут в журнал не берём
LOCKED, UNLOCKED = "Компьютер заблокирован", "Компьютер разблокирован"


NICE = {"system": "Ядро Windows", "memory compression": "Сжатая память Windows", "memcompression": "Сжатая память Windows",
        "svchost.exe": "Службы Windows", "msmpeng.exe": "Антивирус Windows", "dwm.exe": "Рабочий стол Windows",
        "wmiprvse.exe": "Службы Windows", "searchindexer.exe": "Поиск Windows", "tiworker.exe": "Обновление Windows",
        "trustedinstaller.exe": "Обновление Windows"}


class _PdhItem(ctypes.Structure):
    _fields_ = [("name", wintypes.LPWSTR), ("status", wintypes.DWORD), ("value", ctypes.c_double)]


class _Pdh:
    """Счётчики Windows: видеокарта и диск."""

    PATHS = {"gpu": r"\GPU Engine(*)\Utilization Percentage", "vram": r"\GPU Adapter Memory(*)\Dedicated Usage",
             "idle": r"\PhysicalDisk(_Total)\% Idle Time"}

    def __init__(self, paths=None):
        self.dll = ctypes.WinDLL("pdh")
        self.dll.PdhAddEnglishCounterW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR, ctypes.c_size_t, ctypes.c_void_p]
        self.dll.PdhCollectQueryData.argtypes = [ctypes.c_void_p]
        self.dll.PdhGetFormattedCounterArrayW.argtypes = [
            ctypes.c_void_p, wintypes.DWORD, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
        self.query = ctypes.c_void_p()
        self.dll.PdhOpenQueryW(None, 0, ctypes.byref(self.query))
        self.counters = {}
        for key, path in (paths or self.PATHS).items():
            h = ctypes.c_void_p()
            if self.dll.PdhAddEnglishCounterW(self.query, path, 0, ctypes.byref(h)) == 0:
                self.counters[key] = h

    def collect(self):
        self.dll.PdhCollectQueryData(self.query)

    def read(self, key):
        if key not in self.counters:
            return []
        size, count = wintypes.DWORD(0), wintypes.DWORD(0)
        args = (self.counters[key], 0x8200, ctypes.byref(size), ctypes.byref(count))  # double, без потолка 100
        self.dll.PdhGetFormattedCounterArrayW(*args, None)
        if not size.value:
            return []
        buf = ctypes.create_string_buffer(size.value)
        if self.dll.PdhGetFormattedCounterArrayW(*args, buf):
            return []
        items = ctypes.cast(buf, ctypes.POINTER(_PdhItem))
        return [(items[i].name, items[i].value) for i in range(count.value) if items[i].status in (0, 1)]


def _gpu_names():
    """Номер видеокарты (LUID) → название и объём памяти. Windows хранит это в реестре."""
    import winreg
    out = {}
    try:
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\DirectX") as root:
            for i in range(winreg.QueryInfoKey(root)[0]):
                try:
                    with winreg.OpenKey(root, winreg.EnumKey(root, i)) as k:
                        luid = winreg.QueryValueEx(k, "AdapterLuid")[0]
                        name = winreg.QueryValueEx(k, "Description")[0]
                        if "Basic Render" not in name:
                            out[luid] = (name, winreg.QueryValueEx(k, "DedicatedVideoMemory")[0])
                except OSError:
                    continue
    except OSError:
        pass
    return out


def _nvidia_temp():
    """Температура видеокарты NVIDIA или None."""
    try:
        nv = ctypes.WinDLL("nvml.dll")
        dev, temp = ctypes.c_void_p(), wintypes.UINT()
        if nv.nvmlInit_v2():
            return None
        try:
            if nv.nvmlDeviceGetHandleByIndex_v2(0, ctypes.byref(dev)) == 0 and \
                    nv.nvmlDeviceGetTemperature(dev, 0, ctypes.byref(temp)) == 0:
                return temp.value
        finally:
            nv.nvmlShutdown()
    except (OSError, AttributeError):
        pass
    return None


class Load:
    """Замер нагрузки: считается разница между двумя чтениями."""

    def __init__(self):
        self.k32 = ctypes.WinDLL("kernel32")
        self.k32.OpenProcess.restype = wintypes.HANDLE
        self.k32.CloseHandle.argtypes = [wintypes.HANDLE]
        self.k32.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.c_void_p]
        self.nt = ctypes.WinDLL("ntdll")
        self.nt.NtQuerySystemInformation.argtypes = [ctypes.c_int, ctypes.c_void_p, wintypes.ULONG, ctypes.c_void_p]
        self.pdh = _Pdh()
        self.gpus = _gpu_names()
        self.names = {}                  # (номер, время запуска) → название программы
        self.prev = None

    def _processes(self):
        size = 1 << 20
        while True:
            buf = ctypes.create_string_buffer(size)
            need = wintypes.ULONG()
            rc = self.nt.NtQuerySystemInformation(5, buf, size, ctypes.byref(need)) & 0xFFFFFFFF
            if rc == 0:
                break
            if rc != 0xC0000004 or size > 1 << 26:
                raise OSError("список программ не прочитан: %X" % rc)
            size = need.value + (1 << 17)
        data, base, at, out = buf.raw, ctypes.addressof(buf), 0, {}
        while True:
            step = struct.unpack_from("<I", data, at)[0]
            private, = struct.unpack_from("<q", data, at + 8)
            born, user, kernel = struct.unpack_from("<qqq", data, at + 32)
            length, = struct.unpack_from("<H", data, at + 56)
            ptr, = struct.unpack_from("<Q", data, at + 64)
            pid, = struct.unpack_from("<Q", data, at + 80)
            if pid:
                raw = data[ptr - base:ptr - base + length].decode("utf-16-le", "replace") if ptr else ""
                out[pid] = (born, user + kernel, private, raw)
            if not step:
                return out
            at += step

    def _name(self, pid, born, raw):
        key = (pid, born)
        if key not in self.names:
            path = ""
            h = self.k32.OpenProcess(0x1000, False, pid)
            if h:
                buf, n = ctypes.create_unicode_buffer(1024), wintypes.DWORD(1024)
                if self.k32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(n)):
                    path = buf.value
                self.k32.CloseHandle(h)
            self.names[key] = NICE.get(raw.lower()) or (
                winctl._app_name(path) if path else re.sub(r"\.exe$", "", raw, flags=re.I) or "?")
        return self.names[key]

    def _sample(self):
        idle, kernel, user = ctypes.c_uint64(), ctypes.c_uint64(), ctypes.c_uint64()
        self.k32.GetSystemTimes(ctypes.byref(idle), ctypes.byref(kernel), ctypes.byref(user))
        self.pdh.collect()
        return {"at": time.monotonic(), "idle": idle.value, "all": kernel.value + user.value, "p": self._processes()}

    def read(self):
        if self.prev is None or time.monotonic() - self.prev["at"] > STALE:
            self.prev = self._sample()
            time.sleep(1)
        a, b = self.prev, self._sample()
        self.prev = b
        total = max(1, b["all"] - a["all"])

        apps = {}
        by_pid = {}
        for pid, (born, cpu, private, raw) in b["p"].items():
            name = by_pid[pid] = self._name(pid, born, raw)
            app = apps.setdefault(name, {"n": name, "c": 0.0, "r": 0, "g": 0.0})
            old = a["p"].get(pid)
            app["c"] += (cpu - (old[1] if old and old[0] == born else 0)) * 100 / total
            app["r"] += private
        alive = {(pid, p[0]) for pid, p in b["p"].items()}
        self.names = {k: v for k, v in self.names.items() if k in alive}

        # Видеокарта: у неё несколько блоков (3D, видео, копирование), как в Диспетчере задач берём самый занятый
        engines, app_engines = {}, {}
        for inst, value in self.pdh.read("gpu"):
            m = re.match(r"pid_(\d+)_luid_0x([0-9A-Fa-f]+)_0x([0-9A-Fa-f]+)_phys_\d+_eng_(\d+)", inst or "")
            if not m or value <= 0:
                continue
            luid = int(m[2], 16) << 32 | int(m[3], 16)
            engines[luid, m[4]] = engines.get((luid, m[4]), 0) + value
            name = by_pid.get(int(m[1]))
            if name:
                app_engines[name, luid, m[4]] = app_engines.get((name, luid, m[4]), 0) + value
        for (name, _, _), value in app_engines.items():
            apps[name]["g"] = max(apps[name]["g"], value)
        vram = {}
        for inst, value in self.pdh.read("vram"):
            m = re.match(r"luid_0x([0-9A-Fa-f]+)_0x([0-9A-Fa-f]+)", inst or "")
            if m:
                luid = int(m[1], 16) << 32 | int(m[2], 16)
                vram[luid] = vram.get(luid, 0) + value
        gpus = []
        for luid, (name, memory) in self.gpus.items():
            g = {"n": name, "p": min(100, round(max([v for (l, _), v in engines.items() if l == luid], default=0)))}
            if memory > 1 << 30:             # у встроенной своей памяти нет
                g["m"], g["mt"] = int(vram.get(luid, 0)), memory
            if "nvidia" in name.lower():
                g["t"] = _nvidia_temp()
            gpus.append(g)

        class MEM(ctypes.Structure):
            _fields_ = [("size", wintypes.DWORD), ("load", wintypes.DWORD), ("v", ctypes.c_uint64 * 7)]
        mem = MEM(size=ctypes.sizeof(MEM))
        self.k32.GlobalMemoryStatusEx(ctypes.byref(mem))
        disk = shutil.disk_usage(os.environ.get("SystemDrive", "C:") + "\\")
        idle = self.pdh.read("idle")

        top = {}
        for key in "crg":
            for app in sorted(apps.values(), key=lambda x: -x[key])[:TOP]:
                if app["c"] < 0.1 and app["g"] < 0.1 and app["r"] < 50 << 20:
                    continue
                top[app["n"]] = app
        return {
            "cpu": max(0, min(100, round(100 - (b["idle"] - a["idle"]) * 100 / total))),
            "ram": [mem.v[0] - mem.v[1], mem.v[0]], "gpu": gpus,
            "disk": [disk.used, disk.total, max(0, min(100, round(100 - idle[0][1]))) if idle else None],
            "top": [{"n": x["n"], "c": round(max(0, x["c"]), 1), "r": x["r"], "g": round(x["g"], 1)} for x in top.values()],
        }


# ------------------------------------------------------------------ журналы

_LINE = re.compile(r"^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)  (\w+)  (.*)$")


def _log_lines(path):
    out = []
    for name in (path + ".1", path):
        try:
            with open(name, encoding="utf-8", errors="replace") as f:
                for line in f:
                    m = _LINE.match(line.rstrip("\n"))
                    if m:
                        out.append((int(datetime.strptime(m[1], "%Y-%m-%d %H:%M:%S").timestamp()), m[2], m[3]))
        except OSError:
            pass
    return out


def app_journal(path):
    """Журнал программы, новые записи первыми. Проверки связи (ping) не показываем."""
    rows = [[t, {"INFO": 0, "WARNING": 1}.get(lvl, 2), msg[:200]] for t, lvl, msg in _log_lines(path)
            if not msg.startswith("Команда ping → ок") and msg not in (LOCKED, UNLOCKED)]
    return rows[:-JOURNAL - 1:-1]


def _events(channel, where):
    query = "*[System[TimeCreated[timediff(@SystemTime) <= %d] and (%s)]]" % (DAYS * 86400000, where)
    done = subprocess.run(["wevtutil", "qe", channel, "/q:" + query, "/f:xml", "/rd:true", "/c:1000", "/uni:true"],
                          capture_output=True, timeout=20, creationflags=0x08000000)
    if done.returncode:
        raise RuntimeError("журнал Windows не открылся (код %d)" % done.returncode)
    raw = done.stdout
    text = raw.decode("utf-16-le" if b"\0" in raw[:4] or raw[:2] == b"\xff\xfe" else "utf-8", "replace").lstrip("\ufeff")
    text = re.sub(r"<\?xml[^>]*\?>|[\x00-\x08\x0b\x0c\x0e-\x1f]", "", text)
    ns = "{http://schemas.microsoft.com/win/2004/08/events/event}"
    for ev in ET.fromstring("<r>" + text + "</r>"):
        s = ev.find(ns + "System")
        when = s.find(ns + "TimeCreated").get("SystemTime")[:19]
        data = [(d.get("Name"), d.text or "") for d in ev.iter(ns + "Data")]
        yield (int(datetime.fromisoformat(when + "+00:00").timestamp()), s.find(ns + "Provider").get("Name"),
               int(s.find(ns + "EventID").text), data)


def _where(pairs):
    return " or ".join("(Provider[@Name='%s'] and (%s))" % (p, " or ".join("EventID=%d" % i for i in ids))
                       for p, ids in pairs)


def _explain(provider, eid, data):
    """Событие Windows понятными словами: (важность, текст) или None."""
    d = dict(data)
    v = [x[1] for x in data]
    short = provider.replace("Microsoft-Windows-", "")
    if short == "Kernel-General":
        return (0, "Компьютер включён") if eid == 12 else (0, "Компьютер выключен")
    if short == "Kernel-Power":
        return {41: (2, "Компьютер выключился аварийно: питание, зависание или сброс кнопкой"),
                42: (0, SLEEP), 506: (0, SLEEP), 107: (0, WAKE), 507: (0, WAKE)}[eid]
    if short == "Winlogon":
        return (0, "Вход в Windows") if eid == 7001 else (0, "Выход из Windows")
    if short == "User32" and len(v) >= 5:
        app = os.path.basename(v[0].split(" (")[0])
        return 0, "%s: запросила программа %s" % (v[4].capitalize() or "Выключение", app)
    if short == "WindowsUpdateClient":
        title = d.get("updateTitle", "")
        if "KB" not in title or "KB2267602" in title:  # приложения из магазина и базы антивируса — шум
            return None
        return (0, "Установлено обновление: " + title) if eid == 19 else (1, "Обновление не установилось: " + title)
    if short == "WER-SystemErrorReporting":
        return 2, "Синий экран: " + (v[0] if v else "")
    if short == "Application Error" and v:
        return 1, "Сбой программы " + v[0]
    if short == "Application Hang" and v:
        return 1, "Программа зависла: " + v[0]
    return None


def pc_journal(log_path):
    """Важные события ноутбука за две недели, новые первыми."""
    rows = [[t, 0, msg] for t, _, msg in _log_lines(log_path) if msg in (LOCKED, UNLOCKED)]
    mw = "Microsoft-Windows-"
    for channel, pairs in (("System", [(mw + "Kernel-General", (12, 13)), (mw + "Kernel-Power", (41, 42, 107, 506, 507)),
                                       (mw + "Winlogon", (7001, 7002)), ("User32", (1074,)),
                                       (mw + "WindowsUpdateClient", (19, 20)), (mw + "WER-SystemErrorReporting", (1001,))]),
                           ("Application", [("Application Error", (1000,)), ("Application Hang", (1002,))])):
        for t, provider, eid, data in _events(channel, _where(pairs)):
            e = _explain(provider, eid, data)
            if e:
                rows.append([t, e[0], e[1][:200]])
    out, slept = [], None
    for row in sorted(rows, key=lambda r: r[0]):  # засыпание и пробуждение — одной строкой
        if row[2] == SLEEP:
            slept = slept or row[0]
        elif row[2] == WAKE:
            if slept and row[0] - slept >= SHORT_SLEEP:
                h, m = divmod((row[0] - slept) // 60, 60)
                out.append([row[0], 0, "%s, спал %s%d мин" % (WAKE, "%d ч " % h if h else "", m)])
            slept = None
        else:
            if row[2].startswith("Компьютер вкл"):
                slept = None
            out.append(row)
    return out[:-JOURNAL - 1:-1]


def is_locked():
    if not IS_WIN:
        return False
    wts = ctypes.WinDLL("wtsapi32")
    buf, n = ctypes.c_void_p(), wintypes.DWORD()
    if not wts.WTSQuerySessionInformationW(None, wintypes.DWORD(-1), 25, ctypes.byref(buf), ctypes.byref(n)):
        return None
    try:
        flags = struct.unpack_from("<i", ctypes.string_at(buf, 20), 16)[0]
        return {0: True, 1: False}.get(flags)
    finally:
        wts.WTSFreeMemory(buf)


def watch_lock(changed=lambda locked: None):
    """Записывать в журнал блокировку и разблокировку и сообщать о них."""
    def run():
        was = is_locked()
        while True:
            time.sleep(2)
            now = is_locked()
            if now is not None and now != was:
                if was is not None:
                    log.info(LOCKED if now else UNLOCKED)
                was = now
                changed(now)
    if IS_WIN:
        threading.Thread(target=run, daemon=True).start()


class Status:
    """Отвечает телефону в отдельном потоке, чтобы мышь не ждала."""

    def __init__(self, emit, log_path, dry=False):
        self.awake = awake.Awake(dry)
        self.emit, self.log_path = emit, log_path
        self.load = self.temps = self.push = None      # температуру и уведомления подключает live.py
        self.busy = set()

    def ask(self, sid, kind, arg=None):
        if kind in self.busy or kind not in ("load", "temp", "app", "pc"):
            return
        self.busy.add(kind)
        threading.Thread(target=self._answer, args=(sid, kind, arg), daemon=True).start()

    def _answer(self, sid, kind, arg):
        try:
            if kind == "app":
                data = app_journal(self.log_path)
            elif not IS_WIN:
                raise RuntimeError("доступно только на Windows")
            elif kind == "temp":
                data = dict(self.temps.view(arg if isinstance(arg, str) else "h"), push=self.push.state())
            elif kind == "pc":
                data = pc_journal(self.log_path)
            else:
                self.load = self.load or Load()
                data = self.load.read()
                data["aw"] = self.awake.state()
            self.emit(sid, {"st": {"t": kind, "d": data}})
        except Exception as e:
            log.warning("Состояние (%s) не прочитано: %s", kind, e)
            self.emit(sid, {"st": {"t": kind, "err": "Не удалось прочитать: %s" % e}})
        finally:
            self.busy.discard(kind)
