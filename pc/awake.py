# -*- coding: utf-8 -*-
"""
«Не давать уснуть»: пока включено, Windows сама не засыпает, даже если компьютер заблокирован.
Настройки Windows не меняются: это просьба к системе, она снимается сама, если программа закрылась.
От батареи новые ноутбуки могут не послушаться, а закрытие крышки и кнопка питания усыпляют как обычно.
"""

import ctypes
import logging
import os
import threading
import time
from ctypes import wintypes

import winctl

log = logging.getLogger("pc-remote")
IS_WIN = os.name == "nt"
MAX_HOURS = 24
STEP = 5                 # как часто проверяем время и программу, секунд
REQUESTS = (1, 3)        # система не спит, программы не останавливаются


class _Reason(ctypes.Structure):
    _fields_ = [("version", wintypes.ULONG), ("flags", wintypes.DWORD), ("text", wintypes.LPWSTR),
                ("pad", ctypes.c_void_p * 2)]


class Awake:
    def __init__(self, dry=False):
        self.dry = dry or not IS_WIN
        self.lock = threading.RLock()
        self.until = None                # когда выключить (time.time) или None
        self.app = self.process = None   # за какой программой следим
        self.on = False
        self.request = None
        self.waiting = None              # просьба не спать для режима ожидания
        if not self.dry:
            self.k32 = k = ctypes.WinDLL("kernel32", use_last_error=True)
            k.PowerCreateRequest.restype = wintypes.HANDLE
            k.PowerCreateRequest.argtypes = [ctypes.c_void_p]
            k.PowerSetRequest.argtypes = k.PowerClearRequest.argtypes = [wintypes.HANDLE, ctypes.c_int]
            k.OpenProcess.restype = wintypes.HANDLE
            k.CloseHandle.argtypes = [wintypes.HANDLE]
            k.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.c_void_p]

    def state(self):
        with self.lock:
            return {"on": self.on, "until": int(self.until) if self.until else None, "app": self.app,
                    "bat": self._on_battery()}

    @staticmethod
    def _on_battery():
        if not IS_WIN:
            return False
        buf = (ctypes.c_ubyte * 12)()
        return bool(ctypes.windll.kernel32.GetSystemPowerStatus(buf)) and buf[0] == 0

    def set(self, mode, value=None):
        """off / on / h (часы) / app (номер окна). Вернёт (ok, сообщение)."""
        with self.lock:
            if mode == "off":
                self._stop("выключено с телефона")
                return True, "Компьютер снова засыпает как обычно"
            until = app = process = None
            if mode == "h":
                hours = min(MAX_HOURS, max(0.0, float(value)))
                if not hours > 0:
                    return False, "Неверное время"
                until = time.time() + hours * 3600
            elif mode == "app":
                win = next((w for w in winctl.list_windows(self.dry) if w["id"] == value), None)
                if win is None:
                    return False, "Эта программа уже закрыта"
                app = win["app"]
                if not self.dry:
                    pid = wintypes.DWORD()
                    ctypes.windll.user32.GetWindowThreadProcessId(wintypes.HWND(value), ctypes.byref(pid))
                    process = self.k32.OpenProcess(0x1000, False, pid.value)
                    if not process:
                        return False, "За этой программой Windows следить не даёт"
            elif mode != "on":
                return False, "Неизвестный режим"
            if not self.on:
                self.request = self._hold("не давать уснуть")
            if not self.on and not self.request:
                if process:
                    self.k32.CloseHandle(process)
                return False, "Windows не разрешила"
            self._forget()
            self.until, self.app, self.process = until, app, process
            if not self.on:
                self.on = True
                threading.Thread(target=self._watch, daemon=True).start()
            text = "Компьютер не уснёт" + (", пока работает «%s»" % app if app else
                                           time.strftime(" до %H:%M", time.localtime(until)) if until else "")
            log.info(text)
            return True, text

    def standby(self, on):
        """Режим ожидания: экран гаснет, а компьютер не спит и слушает телефон. Вернёт, удалось ли."""
        with self.lock:
            if on:
                self.waiting = self.waiting or self._hold("ожидание команд")
                return bool(self.waiting)
            self._release(self.waiting)
            self.waiting = None
            return True

    def _hold(self, why):
        if self.dry:
            return True
        reason = _Reason(0, 1, "«Мой ПК»: %s, включено с телефона" % why)
        h = self.k32.PowerCreateRequest(ctypes.byref(reason))
        if not h or h == wintypes.HANDLE(-1).value:
            return None
        if not self.k32.PowerSetRequest(h, REQUESTS[0]):
            self.k32.CloseHandle(h)
            return None
        self.k32.PowerSetRequest(h, REQUESTS[1])
        return h

    def _release(self, h):
        if h and not self.dry:
            for r in REQUESTS:
                self.k32.PowerClearRequest(h, r)
            self.k32.CloseHandle(h)

    def _forget(self):
        if self.process:
            self.k32.CloseHandle(self.process)
        self.until = self.app = self.process = None

    def _stop(self, why):
        if not self.on:
            return
        self.on = False
        self._release(self.request)
        self.request = None
        self._forget()
        log.info("Компьютеру снова можно спать: %s", why)

    def _watch(self):
        me = self.watcher = threading.current_thread()
        while True:
            time.sleep(STEP)
            with self.lock:
                if not self.on or self.watcher is not me:
                    return
                if self.until and time.time() >= self.until:
                    return self._stop("время вышло")
                if self.process:
                    code = wintypes.DWORD()
                    if self.k32.GetExitCodeProcess(self.process, ctypes.byref(code)) and code.value != 259:
                        return self._stop("программа «%s» закрылась" % self.app)
