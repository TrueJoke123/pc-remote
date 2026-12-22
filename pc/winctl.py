# -*- coding: utf-8 -*-
"""Мышь и окна Windows для «Мой ПК». Только стандартная библиотека Python."""

import logging
import os
import sys
import threading
import time

IS_WIN = sys.platform == "win32"
log = logging.getLogger("pc-remote")

MAX_WINDOWS = 40
WHEEL_STEP = 120       # один щелчок колеса: шаги мельче понимают не все программы

if IS_WIN:
    import ctypes
    from ctypes import wintypes

    # Свои экземпляры библиотек: описания функций не пересекаются с agent.py.
    u32 = ctypes.WinDLL("user32", use_last_error=True)
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    dwm = ctypes.WinDLL("dwmapi")
    ver = ctypes.WinDLL("version")

    class MOUSEINPUT(ctypes.Structure):
        _fields_ = [("dx", wintypes.LONG), ("dy", wintypes.LONG), ("mouseData", wintypes.DWORD),
                    ("dwFlags", wintypes.DWORD), ("time", wintypes.DWORD), ("dwExtraInfo", ctypes.c_size_t)]

    class INPUT(ctypes.Structure):
        # MOUSEINPUT — самый большой вариант объединения, поэтому размер верный
        _fields_ = [("type", wintypes.DWORD), ("mi", MOUSEINPUT)]

    class KEYBDINPUT(ctypes.Structure):
        _fields_ = [("wVk", wintypes.WORD), ("wScan", wintypes.WORD), ("dwFlags", wintypes.DWORD),
                    ("time", wintypes.DWORD), ("dwExtraInfo", ctypes.c_size_t)]

    class KEYINPUT(ctypes.Structure):     # тот же INPUT, но для клавиатуры: размер обязан совпасть
        _fields_ = [("type", wintypes.DWORD), ("ki", KEYBDINPUT),
                    ("pad", ctypes.c_ubyte * (ctypes.sizeof(MOUSEINPUT) - ctypes.sizeof(KEYBDINPUT)))]

    WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def _sig(fn, res, *args):
        fn.restype, fn.argtypes = res, list(args)

    _H = wintypes.HWND
    _sig(u32.SendInput, wintypes.UINT, wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int)
    _sig(u32.GetCursorPos, wintypes.BOOL, ctypes.POINTER(wintypes.POINT))
    _sig(u32.SetThreadDpiAwarenessContext, ctypes.c_void_p, ctypes.c_void_p)
    _sig(u32.GetSystemMetrics, ctypes.c_int, ctypes.c_int)
    _sig(u32.EnumWindows, wintypes.BOOL, WNDENUMPROC, wintypes.LPARAM)
    _sig(u32.IsWindowVisible, wintypes.BOOL, _H)
    _sig(u32.IsIconic, wintypes.BOOL, _H)
    _sig(u32.IsZoomed, wintypes.BOOL, _H)
    _sig(u32.GetWindow, _H, _H, wintypes.UINT)
    _sig(u32.GetWindowLongW, wintypes.LONG, _H, ctypes.c_int)
    _sig(u32.GetWindowTextW, ctypes.c_int, _H, wintypes.LPWSTR, ctypes.c_int)
    _sig(u32.GetClassNameW, ctypes.c_int, _H, wintypes.LPWSTR, ctypes.c_int)
    _sig(u32.GetForegroundWindow, _H)
    _sig(u32.SetForegroundWindow, wintypes.BOOL, _H)
    _sig(u32.ShowWindowAsync, wintypes.BOOL, _H, ctypes.c_int)
    _sig(u32.PostMessageW, wintypes.BOOL, _H, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)
    _sig(u32.GetWindowThreadProcessId, wintypes.DWORD, _H, ctypes.POINTER(wintypes.DWORD))
    _sig(dwm.DwmGetWindowAttribute, ctypes.c_long, _H, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD)
    _sig(k32.OpenProcess, wintypes.HANDLE, wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    _sig(k32.CloseHandle, wintypes.BOOL, wintypes.HANDLE)
    _sig(k32.QueryFullProcessImageNameW, wintypes.BOOL, wintypes.HANDLE, wintypes.DWORD,
         wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD))
    _sig(ver.GetFileVersionInfoSizeW, wintypes.DWORD, wintypes.LPCWSTR, ctypes.POINTER(wintypes.DWORD))
    _sig(ver.GetFileVersionInfoW, wintypes.BOOL, wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p)
    _sig(ver.VerQueryValueW, wintypes.BOOL, ctypes.c_void_p, wintypes.LPCWSTR,
         ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(wintypes.UINT))


def _clamp(v, lo, hi):
    return max(lo, min(hi, v))


# --------------------------------------------------------------------------- мышь

class Mouse:
    """Двигает курсор плавно: сдвиг с телефона приходит порциями и раскладывается на мелкие шаги."""

    DOWN = {"l": 0x0002, "r": 0x0008}
    UP = {"l": 0x0004, "r": 0x0010}

    def __init__(self, dry=False):
        self.dry = dry or not IS_WIN
        self.lock = threading.RLock()
        self.wake = threading.Event()
        self.dx = self.dy = 0.0           # сколько ещё осталось сдвинуть
        self.wheel_y = self.wheel_x = 0.0
        self.held = set()
        threading.Thread(target=self._loop, daemon=True).start()

    def _send(self, flags, dx=0, dy=0, data=0):
        if self.dry:
            return
        inp = INPUT(0, MOUSEINPUT(dx, dy, data & 0xFFFFFFFF, flags, 0, 0))
        u32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(INPUT))

    def _shift(self, ix, iy):
        if self.dry or not (ix or iy):
            return
        # настоящие пиксели: при масштабе 125% и больше иначе копится ошибка округления
        u32.SetThreadDpiAwarenessContext(-4)
        p = wintypes.POINT()
        if not u32.GetCursorPos(ctypes.byref(p)):
            return  # экран заблокирован
        vx, vy, vw, vh = (u32.GetSystemMetrics(i) for i in (76, 77, 78, 79))
        x = _clamp(p.x + ix, vx, vx + vw - 1) - vx
        y = _clamp(p.y + iy, vy, vy + vh - 1) - vy
        # MOVE | ABSOLUTE | VIRTUALDESK: точный сдвиг без «ускорения» Windows
        self._send(0xC001, (2 * x + 1) * 65536 // (2 * vw), (2 * y + 1) * 65536 // (2 * vh))

    def _step(self, part):
        with self.lock:
            ix, iy = self.dx * part, self.dy * part
            ix = int(ix) if abs(ix) >= 1 else int(self.dx)
            iy = int(iy) if abs(iy) >= 1 else int(self.dy)
            self.dx -= ix
            self.dy -= iy
            self._shift(ix, iy)
            return abs(self.dx) >= 1 or abs(self.dy) >= 1

    def _loop(self):
        while True:
            self.wake.wait()
            self.wake.clear()
            while self._step(0.35):
                time.sleep(0.008)

    def move(self, dx, dy):
        with self.lock:
            self.dx = _clamp(self.dx + dx, -8000, 8000)
            self.dy = _clamp(self.dy + dy, -8000, 8000)
        self.wake.set()

    def button(self, name, down):
        with self.lock:
            self._step(1)  # сначала довести курсор, потом нажимать
            if down and name not in self.held:
                self.held.add(name)
                self._send(self.DOWN[name])
            elif not down and name in self.held:
                self.held.discard(name)
                self._send(self.UP[name])

    def click(self, name):
        with self.lock:
            self.button(name, False)
            self.button(name, True)
            self.button(name, False)

    def release_all(self):
        with self.lock:
            for name in list(self.held):
                self.button(name, False)

    def scroll(self, dx, dy):
        with self.lock:
            self.wheel_y = _clamp(self.wheel_y + dy, -6000, 6000)
            self.wheel_x = _clamp(self.wheel_x - dx, -6000, 6000)
            y = int(self.wheel_y / WHEEL_STEP) * WHEEL_STEP
            x = int(self.wheel_x / WHEEL_STEP) * WHEEL_STEP
            self.wheel_y -= y
            self.wheel_x -= x
            if y:
                self._send(0x0800, data=y)
            if x:
                self._send(0x1000, data=x)


    def position(self):
        """Где курсор на основном экране: доли ширины и высоты. None — неизвестно или другой экран."""
        if self.dry:
            return [0.5, 0.5]
        u32.SetThreadDpiAwarenessContext(-4)
        p = wintypes.POINT()
        if not u32.GetCursorPos(ctypes.byref(p)):
            return None
        x, y = p.x / u32.GetSystemMetrics(0), p.y / u32.GetSystemMetrics(1)
        return [round(x, 4), round(y, 4)] if 0 <= x < 1 and 0 <= y < 1 else None


# --------------------------------------------------------------------------- клавиатура

MAX_TEXT = 500
KEYS = {"enter": (0x0D,), "back": (0x08,), "tab": (0x09,), "esc": (0x1B,), "del": (0x2E,),
        "left": (0x25,), "up": (0x26,), "right": (0x27,), "down": (0x28,), "home": (0x24,), "end": (0x23,),
        "copy": (0x11, 0x43), "paste": (0x11, 0x56), "undo": (0x11, 0x5A), "all": (0x11, 0x41)}
EXTENDED = {0x2E, 0x25, 0x26, 0x27, 0x28, 0x24, 0x23}


def _press(strokes):
    arr = (KEYINPUT * len(strokes))(*[KEYINPUT(1, KEYBDINPUT(*s)) for s in strokes])
    return u32.SendInput(len(arr), ctypes.cast(arr, ctypes.POINTER(INPUT)), ctypes.sizeof(INPUT)) == len(arr)


def press_key(name, dry=False):
    codes = KEYS[name]
    if dry:
        return True
    ext = [(vk, 1 if vk in EXTENDED else 0) for vk in codes]
    return _press([(vk, 0, f, 0, 0) for vk, f in ext] + [(vk, 0, f | 2, 0, 0) for vk, f in reversed(ext)])


def type_text(text, dry=False):
    """Напечатать текст в активном окне: буквы идут как есть, раскладка клавиатуры не важна."""
    if not isinstance(text, str) or len(text) > MAX_TEXT:
        raise ValueError("неверный текст")
    text = "".join(c for c in text.replace("\r\n", "\n") if c == "\n" or c == "\t" or c >= " ")
    if dry:
        return True
    raw = text.encode("utf-16-le", "ignore")
    strokes = []
    for i in range(0, len(raw), 2):
        code = raw[i] | raw[i + 1] << 8
        vk = {10: 0x0D, 9: 0x09}.get(code)
        for up in (0, 2):
            strokes.append((vk, 0, up, 0, 0) if vk else (0, code, 4 | up, 0, 0))
    ok = True
    for i in range(0, len(strokes), 40):   # порциями: медленные программы иначе теряют буквы
        ok = _press(strokes[i:i + 40]) and ok
        time.sleep(0.01)
    return ok


# --------------------------------------------------------------------------- окна

_names = {}  # путь к программе -> понятное название

_DRY_WINDOWS = [
    {"id": 101, "app": "Блокнот", "title": "Заметки.txt — Блокнот", "active": True, "min": False, "max": False},
    {"id": 102, "app": "Google Chrome", "title": "Новая вкладка", "active": False, "min": True, "max": False},
]


def _exe_path(hwnd):
    pid = wintypes.DWORD()
    u32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    h = k32.OpenProcess(0x1000, False, pid.value)  # только узнать имя
    if not h:
        return ""
    try:
        buf = ctypes.create_unicode_buffer(1024)
        n = wintypes.DWORD(1024)
        return buf.value if k32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(n)) else ""
    finally:
        k32.CloseHandle(h)


def _app_name(path):
    """Название программы из её файла («Google Chrome» вместо chrome.exe)."""
    if not path:
        return ""
    if path not in _names:
        name = ""
        size = ver.GetFileVersionInfoSizeW(path, None)
        if size:
            data = ctypes.create_string_buffer(size)
            ptr, n = ctypes.c_void_p(), wintypes.UINT()
            if ver.GetFileVersionInfoW(path, 0, size, data) and \
                    ver.VerQueryValueW(data, "\\VarFileInfo\\Translation", ctypes.byref(ptr), ctypes.byref(n)) \
                    and n.value >= 4:
                lang, page = ctypes.cast(ptr, ctypes.POINTER(wintypes.WORD * 2)).contents
                key = "\\StringFileInfo\\%04x%04x\\FileDescription" % (lang, page)
                if ver.VerQueryValueW(data, key, ctypes.byref(ptr), ctypes.byref(n)) and n.value:
                    name = ctypes.wstring_at(ptr.value).strip()
        _names[path] = (name or os.path.splitext(os.path.basename(path))[0])[:60]
    return _names[path]


def list_windows(dry=False):
    """Окна, которые видны в Alt+Tab, от верхнего к нижнему."""
    if dry or not IS_WIN:
        return [dict(w) for w in _DRY_WINDOWS]
    found = []

    def visit(hwnd, _):
        try:
            if not u32.IsWindowVisible(hwnd):
                return True
            ex = u32.GetWindowLongW(hwnd, -20)
            if ex & 0x80 or (u32.GetWindow(hwnd, 4) and not ex & 0x40000):  # служебные и дочерние
                return True
            cloaked = wintypes.DWORD()
            dwm.DwmGetWindowAttribute(hwnd, 14, ctypes.byref(cloaked), 4)
            if cloaked.value:  # спящие приложения и другие рабочие столы
                return True
            buf = ctypes.create_unicode_buffer(256)
            u32.GetClassNameW(hwnd, buf, 256)
            if buf.value in ("Progman", "WorkerW", "Shell_TrayWnd"):
                return True
            u32.GetWindowTextW(hwnd, buf, 256)
            if buf.value.strip():
                found.append((hwnd, buf.value.strip()))
        except Exception:
            pass
        return True

    u32.EnumWindows(WNDENUMPROC(visit), 0)
    front = u32.GetForegroundWindow()
    out = []
    for hwnd, title in found[:MAX_WINDOWS]:
        path = _exe_path(hwnd)
        app = "" if path.lower().endswith("applicationframehost.exe") else _app_name(path)
        out.append({"id": int(hwnd), "app": app or title[:60], "title": title[:120], "active": hwnd == front,
                    "min": bool(u32.IsIconic(hwnd)), "max": bool(u32.IsZoomed(hwnd))})
    return out


def _bring(wid):
    # Пустое движение мыши: после него Windows разрешает нам вывести окно вперёд
    u32.SendInput(1, ctypes.byref(INPUT(0, MOUSEINPUT())), ctypes.sizeof(INPUT))
    u32.SetForegroundWindow(wid)


def keep_focus(ours, seconds=10):
    """Окна трансляции (ours(pid) — наш ли это процесс) при появлении забирают фокус. Возвращаем его прежней программе, но каждому окну
    отказываем один раз: если человек сам нажмёт на окно трансляции, мешать не будем."""
    before, seen, until = u32.GetForegroundWindow(), set(), time.monotonic() + seconds
    while time.monotonic() < until:
        now, owner = u32.GetForegroundWindow(), wintypes.DWORD()
        u32.GetWindowThreadProcessId(now, ctypes.byref(owner))
        if not ours(owner.value):
            before = now or before
        elif now not in seen and before:
            seen.add(now)
            _bring(before)
        time.sleep(0.03)


def window_action(wid, action, dry=False):
    """focus / min / max / close. Вернёт (ok, сообщение)."""
    win = next((w for w in list_windows(dry) if w["id"] == wid), None)
    if win is None:
        return False, "Это окно уже закрыто"
    if dry or not IS_WIN:
        return True, "[проба] %s: %s" % (action, win["app"])
    if action == "focus":
        if win["min"]:
            u32.ShowWindowAsync(wid, 9)
            time.sleep(0.15)
        _bring(wid)
        for _ in range(10):
            if u32.GetForegroundWindow() == wid:
                return True, "Открыто: " + win["app"]
            time.sleep(0.05)
        return False, "Windows не дала вывести окно вперёд"
    if action == "min":
        u32.ShowWindowAsync(wid, 6)
        return True, "Свёрнуто: " + win["app"]
    if action == "max":
        u32.ShowWindowAsync(wid, 9 if win["max"] else 3)
        return True, ("Обычный размер: " if win["max"] else "На весь экран: ") + win["app"]
    if action == "close":
        # Обычное закрытие, как крестиком: программа сама спросит про несохранённое
        if not u32.PostMessageW(wid, 0x0010, 0, 0):
            return False, "Окно запущено от администратора, закрыть его нельзя"
        return True, "Закрываю: " + win["app"]
    return False, "Неизвестное действие"
