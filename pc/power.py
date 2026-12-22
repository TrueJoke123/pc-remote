# -*- coding: utf-8 -*-
"""Состояние компьютера для телефона: включён, экран погашен, заблокирован, спит, выключен.

Выключенный или спящий компьютер ответить не может, поэтому агент каждый раз оставляет на сервере
последнюю запись, а перед сном и выключением успевает её исправить. Пока всё работает, запись
обновляется каждые 30 секунд: если она устарела, телефон понимает, что связь пропала.
"""

import ctypes
import logging
import sys
import threading
import time

log = logging.getLogger("pc-remote")
IS_WIN = sys.platform == "win32"
if IS_WIN:
    from ctypes import wintypes

BEAT = 30          # как часто подтверждать, что компьютер работает, с
SLEEP_HOLD = 20    # после записи «спит» столько секунд её не трогаем: компьютер вот-вот уснёт

WM_QUERYENDSESSION, WM_ENDSESSION, WM_POWERBROADCAST = 0x11, 0x16, 0x218
PBT_SUSPEND, PBT_RESUME, PBT_RESUME_AUTO, PBT_SETTING = 4, 7, 18, 0x8013
LOGOFF = 0x80000000
DISPLAY_STATE = bytes.fromhex("5695e66f4a70a0478f24c28d936fda47")   # GUID_CONSOLE_DISPLAY_STATE


class Power:
    """send(запись, сколько секунд ждать сеть) сохраняет запись на сервере."""

    def __init__(self, send, locked=None, dry=False):
        self.send, self.dry = send, dry
        now = int(time.time())
        self.state = {"p": "on", "l": locked, "s": 1, "lt": now, "st": now, "w": 0}
        self.next = None          # что попросил телефон: "off" или "restart"
        self.hold = 0             # до этого момента «спит» не меняем на «включён»
        self.failed = False
        self.wake = threading.Event()
        self.lock = threading.Lock()

    def start(self):
        threading.Thread(target=self._beat, daemon=True).start()
        if IS_WIN and not self.dry:
            threading.Thread(target=self._window, daemon=True).start()

    # ---- что изменилось

    def locked(self, value):
        self._change("l", "lt", value)

    def display(self, value):     # 0 — погашен, 1 — горит, 2 — притушен
        self._change("s", "st", value)

    def standby(self, on):        # режим ожидания: не спим и ждём команд
        if self.state["w"] != int(on):
            self.state["w"] = int(on)
            self.wake.set()

    def _change(self, key, since, value):
        if self.state[key] != value:
            self.state.update({key: value, since: int(time.time())})
            self.wake.set()

    def leaving(self, kind):
        """Компьютер сейчас уснёт ("sleep"), выключится ("off", "restart") или пользователь выйдет ("out")."""
        self.hold = time.monotonic() + SLEEP_HOLD if kind == "sleep" else float("inf")
        self.state["p"] = kind
        self._post(3)

    def back(self):
        self.hold = 0
        self.wake.set()

    # ---- отправка

    def _post(self, timeout):
        with self.lock:
            try:
                self.send(dict(self.state, t=int(time.time())), timeout)
                self.failed = False
            except Exception as e:
                if not self.failed:      # одну и ту же ошибку в журнал не повторяем
                    log.warning("Состояние не отправлено: %s", e)
                self.failed = True

    def _beat(self):
        while True:
            if time.monotonic() >= self.hold:
                self.state["p"] = "on"
                self._post(6)
            self.wake.wait(5 if self.hold or self.failed else BEAT)
            self.wake.clear()

    # ---- сообщения Windows

    def _message(self, msg, wparam, lparam):
        if msg == WM_POWERBROADCAST:
            if wparam == PBT_SETTING and ctypes.string_at(lparam, 16) == DISPLAY_STATE:
                self.display(ctypes.string_at(lparam + 20, 1)[0])
            elif wparam == PBT_SUSPEND:
                self.leaving("sleep")
            elif wparam in (PBT_RESUME, PBT_RESUME_AUTO):
                self.back()
        elif msg == WM_ENDSESSION and wparam:
            self.leaving("out" if lparam & LOGOFF else self.next or "off")

    def _window(self):
        """Невидимое окно: только окнам Windows сообщает о сне, экране и выключении."""
        u32, k32 = ctypes.WinDLL("user32", use_last_error=True), ctypes.WinDLL("kernel32")
        LRESULT = ctypes.c_ssize_t
        PROC = ctypes.WINFUNCTYPE(LRESULT, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)
        u32.DefWindowProcW.restype = LRESULT
        u32.DefWindowProcW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
        u32.CreateWindowExW.restype = wintypes.HWND
        u32.CreateWindowExW.argtypes = [wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
                                        ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                        wintypes.HWND, wintypes.HMENU, wintypes.HINSTANCE, wintypes.LPVOID]
        for name in ("RegisterPowerSettingNotification", "RegisterSuspendResumeNotification"):
            getattr(u32, name).restype = wintypes.HANDLE
        u32.RegisterPowerSettingNotification.argtypes = [wintypes.HANDLE, ctypes.c_char_p, wintypes.DWORD]
        u32.RegisterSuspendResumeNotification.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        k32.GetModuleHandleW.restype = wintypes.HMODULE
        k32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]

        class WNDCLASS(ctypes.Structure):
            _fields_ = [("style", wintypes.UINT), ("proc", PROC), ("cls", ctypes.c_int), ("wnd", ctypes.c_int),
                        ("inst", wintypes.HINSTANCE), ("icon", wintypes.HANDLE), ("cursor", wintypes.HANDLE),
                        ("brush", wintypes.HANDLE), ("menu", wintypes.LPCWSTR), ("name", wintypes.LPCWSTR)]

        def proc(hwnd, msg, wparam, lparam):
            try:
                self._message(msg, wparam, lparam)
            except Exception as e:
                log.warning("Состояние: %s", e)
            if msg in (WM_QUERYENDSESSION, WM_POWERBROADCAST):
                return 1                 # не мешаем ни сну, ни выключению
            return u32.DefWindowProcW(hwnd, msg, wparam, lparam)

        self._proc = PROC(proc)          # держим ссылку, пока окно живо
        inst = k32.GetModuleHandleW(None)
        cls = WNDCLASS(proc=self._proc, inst=inst, name="MyPCPower")
        u32.RegisterClassW(ctypes.byref(cls))
        hwnd = u32.CreateWindowExW(0, "MyPCPower", "MyPC", 0, 0, 0, 0, 0, None, None, inst, None)
        if not hwnd:
            log.warning("Состояние: окно для сообщений Windows не создано (%s)", ctypes.get_last_error())
            return
        u32.RegisterPowerSettingNotification(hwnd, DISPLAY_STATE, 0)
        u32.RegisterSuspendResumeNotification(hwnd, 0)
        msg = wintypes.MSG()
        while u32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            u32.DispatchMessageW(ctypes.byref(msg))
