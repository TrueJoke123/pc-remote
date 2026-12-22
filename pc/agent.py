#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
«Мой ПК» — программа-агент для Windows.

Что делает: раз в пару секунд проверяет свой «почтовый ящик» в Supabase
и выполняет команды с телефона из короткого списка (заблокировать, звук, выключить и т.д.).

Безопасность:
  * на компьютере НЕ открывается ни один порт: агент сам ходит в интернет;
  * команды подписаны секретным ключом, чужие и поддельные игнорируются;
  * команда живёт 90 секунд, повтор той же команды не сработает;
  * выполняются только команды из списка ALL_COMMANDS — никакого «выполни что угодно».

Запуск:
  python agent.py            — работать (слушать команды)
  python agent.py menu       — меню со всеми действиями (MyPC.exe открывает его сам)
  python agent.py pair       — показать QR-код для привязки телефона
  python agent.py check      — проверить связь с сервером
  python agent.py newkey     — сменить секрет (старый телефон перестанет работать)
  python agent.py autostart on|off — запуск вместе с Windows

Нужен только Python 3.8+ — дополнительные библиотеки ставить не надо.
"""

import base64
import hashlib
import hmac
import json
import logging
import logging.handlers
import os
import platform
import secrets
import shutil
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
import webbrowser

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # для запуска с ключом -I
import live
import power
import stats

VERSION = "1.7"
FROZEN = getattr(sys, "frozen", False)  # True, если это собранный MyPC.exe
HERE = os.path.dirname(sys.executable) if FROZEN else os.path.dirname(os.path.abspath(__file__))
RES = getattr(sys, "_MEIPASS", HERE)     # где лежат вложенные файлы (qrcode.js)
AGENT_EXE = "MyPC-agent.exe"             # фоновая версия без окна
CONFIG_PATH = os.environ.get("PCR_CONFIG") or os.path.join(HERE, "config.json")
LOG_PATH = os.path.join(os.path.dirname(CONFIG_PATH), "agent.log")
IS_WIN = sys.platform == "win32"
DRY_RUN = os.environ.get("PCR_DRY_RUN") == "1" or not IS_WIN  # не на Windows — только пишем в журнал

MAX_SKEW = 90          # сколько секунд команда считается свежей
RATE_LIMIT = 20        # не больше стольких команд…
RATE_WINDOW = 60       # …за столько секунд
USER_AGENT = "pc-remote-agent/" + VERSION
APP_URL_PLACEHOLDER = "https://ВАШ_ЛОГИН.github.io/pc-remote/"
POLL_SECONDS = 1.5     # как часто проверять почтовый ящик, если звонок от телефона не работает
IDLE_SECONDS = float(os.environ.get("PCR_IDLE") or 15)  # а если работает: меньше, чем телефон ждёт ответа (20 с)
DISTRUST_SECONDS = 600 # команда пришла без звонка: столько времени проверяем часто

# Свой проект Supabase «pc-remote» (почтовый ящик для команд).
# Ключ публичный: он только пускает к двум функциям ящика, к остальному доступа нет.
DEFAULT_SERVER = "https://dsauvqhlogpswodwalwx.supabase.co"
DEFAULT_KEY = "sb_publishable_OKNAdV4wEmndNibkRYIlZw_lko4AOmo"

# команда -> (описание, опасная ли)
ALL_COMMANDS = {
    "ping":       ("Проверка связи и состояние ПК", False),
    "lock":       ("Заблокировать экран", False),
    "mute":       ("Звук: выключить / включить", False),
    "vol_up":     ("Громкость +10%", False),
    "vol_down":   ("Громкость −10%", False),
    "media_play": ("Пауза / воспроизведение", False),
    "media_next": ("Следующий трек", False),
    "media_prev": ("Предыдущий трек", False),
    "screen_off": ("Погасить монитор", False),
    "standby":    ("Ожидание: заблокировать, погасить экран, но не спать", False),
    "wake":       ("Разбудить: включить экран", False),
    "sleep":      ("Спящий режим", True),
    "shutdown":   ("Выключить ПК (через задержку)", True),
    "restart":    ("Перезагрузить ПК (через задержку)", True),
    "cancel":     ("Отменить выключение/перезагрузку", False),
    "live":       ("Мышь и список открытых окон", False),
    "camera":     ("Камера и микрофон (вкладка «Камера»)", False),
    "screen":     ("Экран компьютера (вкладка «Мышь»)", False),
}

log = logging.getLogger("pc-remote")


# --------------------------------------------------------------------------- вывод

def say(text=""):
    """print, который не падает под pythonw (там нет консоли)."""
    if sys.stdout is not None:
        try:
            print(text)
        except Exception:
            pass


def setup_logging():
    log.setLevel(logging.INFO)
    fmt = logging.Formatter("%(asctime)s  %(levelname)s  %(message)s", "%Y-%m-%d %H:%M:%S")
    fh = logging.handlers.RotatingFileHandler(LOG_PATH, maxBytes=1_000_000, backupCount=2, encoding="utf-8")
    fh.setFormatter(fmt)
    log.addHandler(fh)
    if sys.stdout is not None:
        sh = logging.StreamHandler(sys.stdout)
        sh.setFormatter(fmt)
        log.addHandler(sh)


# --------------------------------------------------------------------------- настройки

def default_config():
    return {
        "server": DEFAULT_SERVER,
        "key": DEFAULT_KEY,
        "app_url": "https://truejoke123.github.io/pc-remote/",
        "pc_name": platform.node() or "Мой ПК",
        "secret": "",
        "shutdown_delay": 60,
        "allow": list(ALL_COMMANDS.keys()),
        "allow_v": 5,
    }


def load_config():
    cfg = default_config()
    if os.path.exists(CONFIG_PATH):
        with open(CONFIG_PATH, "r", encoding="utf-8") as f:
            saved = json.load(f)
        cfg.update(saved)
        old = saved.get("allow_v", 1)
        if "allow" in saved and old < 5:
            # файл от прежней версии: один раз добавляем новые команды, дальше список меняет только хозяин
            new = ["live", "camera", "screen", "standby", "wake"][old - 1:]
            cfg["allow"] = [c for c in saved["allow"] if c not in new] + new
            cfg["allow_v"] = 5
            save_config(cfg)
    if not cfg.get("secret"):
        cfg["secret"] = new_secret()
        save_config(cfg)
    return cfg


def save_config(cfg):
    tmp = CONFIG_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
    os.replace(tmp, CONFIG_PATH)


def new_secret():
    return base64.urlsafe_b64encode(secrets.token_bytes(32)).decode().rstrip("=")


# --------------------------------------------------------------------------- протокол
# Должен совпадать с phone/proto.js

def b64url_decode(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def _hmac(key, data):
    return hmac.new(key, data, hashlib.sha256).digest()


def derive_keys(secret_b64):
    secret = b64url_decode(secret_b64)
    if len(secret) < 16:
        raise ValueError("Секрет слишком короткий")
    return {
        "mac": _hmac(secret, b"pcr-mac-v1"),
        "cmd_topic": "pcr_" + _hmac(secret, b"pcr-topic-cmd-v1").hex()[:40],
        "reply_topic": "pcr_" + _hmac(secret, b"pcr-topic-reply-v1").hex()[:40],
    }


def sign_message(keys, payload):
    p = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    s = _hmac(keys["mac"], p.encode("utf-8")).hex()
    return json.dumps({"p": p, "s": s}, ensure_ascii=False)


def verify_message(keys, body):
    try:
        o = json.loads(body)
        p, s = o["p"], o["s"]
        if not isinstance(p, str) or not isinstance(s, str):
            return None
    except Exception:
        return None
    expected = _hmac(keys["mac"], p.encode("utf-8")).hex()
    if not hmac.compare_digest(expected, s):
        return None
    try:
        return json.loads(p)
    except Exception:
        return None


# --------------------------------------------------------------------------- сеть

def rpc(cfg, name, args=None, timeout=20):
    """Вызвать функцию почтового ящика в Supabase и вернуть её ответ."""
    url = cfg["server"].rstrip("/") + "/rest/v1/rpc/" + name
    req = urllib.request.Request(
        url,
        data=json.dumps(args or {}).encode("utf-8"),
        method="POST",
        headers={"User-Agent": USER_AGENT, "Content-Type": "application/json", "apikey": cfg["key"]},
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8") or "null")


def publish_state(cfg, keys, state, timeout):
    """Оставить на сервере последнее состояние ПК: телефон прочтёт его, даже когда ПК выключен."""
    body = sign_message(keys, dict(state, v=1, d="state"))
    rpc(cfg, "relay_state_set", {"p_topic": keys["reply_topic"], "p_body": body}, timeout)


def publish_reply(cfg, keys, payload):
    try:
        rpc(cfg, "relay_post", {"p_topic": keys["reply_topic"], "p_body": sign_message(keys, payload)})
    except Exception as e:
        log.warning("Не удалось отправить ответ: %s", e)


# --------------------------------------------------------------------------- действия Windows

if IS_WIN:
    import ctypes
    from ctypes import wintypes

CREATE_NO_WINDOW = 0x08000000

# Громкость через Windows Core Audio (стандартный способ, без сторонних программ).
# Скрипт фиксированный: в него не подставляется ничего, что пришло из сети.
_PS_AUDIO = r"""
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioEndpointVolume {
  int f(); int g(); int h(); int i();
  int SetMasterVolumeLevelScalar(float fLevel, System.Guid pguidEventContext);
  int j();
  int GetMasterVolumeLevelScalar(out float pfLevel);
  int k(); int l(); int m(); int n();
  int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, System.Guid pguidEventContext);
  int GetMute(out bool pbMute);
}
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice { int Activate(ref System.Guid id, int clsCtx, int activationParams, out IAudioEndpointVolume aev); }
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator { int f(); int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint); }
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorComObject { }
public class PcrAudio {
  static IAudioEndpointVolume Vol() {
    var en = new MMDeviceEnumeratorComObject() as IMMDeviceEnumerator;
    IMMDevice dev = null;
    Marshal.ThrowExceptionForHR(en.GetDefaultAudioEndpoint(0, 1, out dev));
    IAudioEndpointVolume epv = null;
    var id = typeof(IAudioEndpointVolume).GUID;
    Marshal.ThrowExceptionForHR(dev.Activate(ref id, 23, 0, out epv));
    return epv;
  }
  public static float Volume {
    get { float v = -1; Marshal.ThrowExceptionForHR(Vol().GetMasterVolumeLevelScalar(out v)); return v; }
    set { Marshal.ThrowExceptionForHR(Vol().SetMasterVolumeLevelScalar(value, System.Guid.Empty)); }
  }
  public static bool Mute {
    get { bool m; Marshal.ThrowExceptionForHR(Vol().GetMute(out m)); return m; }
    set { Marshal.ThrowExceptionForHR(Vol().SetMute(value, System.Guid.Empty)); }
  }
}
'@
"""

_PS_ACTIONS = {
    "get": "",
    "mute": "[PcrAudio]::Mute = -not [PcrAudio]::Mute\n",
    "vol_up": "[PcrAudio]::Mute = $false; [PcrAudio]::Volume = [Math]::Min(1.0, [PcrAudio]::Volume + 0.1)\n",
    "vol_down": "[PcrAudio]::Volume = [Math]::Max(0.0, [PcrAudio]::Volume - 0.1)\n",
}


def audio(action):
    """Вернёт (громкость 0-100, звук_выключен)."""
    if DRY_RUN:
        return 50, False
    script = _PS_AUDIO + _PS_ACTIONS[action] + '"{0}|{1}" -f [int]([PcrAudio]::Volume*100), [PcrAudio]::Mute\n'
    encoded = base64.b64encode(script.encode("utf-16-le")).decode()
    out = subprocess.run(
        ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
        capture_output=True, text=True, timeout=30, creationflags=CREATE_NO_WINDOW,
    )
    line = (out.stdout or "").strip().splitlines()[-1:] or [""]
    try:
        vol, muted = line[0].split("|")
        return int(vol), muted.strip().lower() == "true"
    except Exception:
        raise RuntimeError("Не удалось прочитать громкость: " + (out.stderr or "").strip()[:200])


def press_key(vk):
    if DRY_RUN:
        return
    user32 = ctypes.windll.user32
    user32.keybd_event(vk, 0, 0, 0)
    user32.keybd_event(vk, 0, 2, 0)  # 2 = KEYEUP


def run_quiet(args):
    if DRY_RUN:
        log.info("[проба] %s", " ".join(args))
        return
    subprocess.run(args, timeout=30, creationflags=CREATE_NO_WINDOW, check=True)


def later(seconds, fn):
    """Выполнить чуть позже, чтобы телефон успел получить ответ."""
    t = threading.Timer(seconds, fn)
    t.daemon = True
    t.start()


def pc_info():
    info = {"name": platform.node(), "agent": VERSION}
    try:
        total, used, free = shutil.disk_usage(os.environ.get("SystemDrive", "C:") + "\\" if IS_WIN else "/")
        info["disk_free_gb"] = round(free / 1e9, 1)
    except Exception:
        pass
    if IS_WIN:
        k32 = ctypes.windll.kernel32
        k32.GetTickCount64.restype = ctypes.c_ulonglong
        info["uptime_min"] = int(k32.GetTickCount64() // 60000)

        class MEMSTAT(ctypes.Structure):
            _fields_ = [("dwLength", wintypes.DWORD), ("dwMemoryLoad", wintypes.DWORD),
                        ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                        ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                        ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                        ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]
        m = MEMSTAT()
        m.dwLength = ctypes.sizeof(MEMSTAT)
        if k32.GlobalMemoryStatusEx(ctypes.byref(m)):
            info["ram_used_pct"] = int(m.dwMemoryLoad)

        class POWER(ctypes.Structure):
            _fields_ = [("ACLineStatus", ctypes.c_byte), ("BatteryFlag", ctypes.c_byte),
                        ("BatteryLifePercent", ctypes.c_ubyte), ("SystemStatusFlag", ctypes.c_byte),
                        ("BatteryLifeTime", wintypes.DWORD), ("BatteryFullLifeTime", wintypes.DWORD)]
        p = POWER()
        if k32.GetSystemPowerStatus(ctypes.byref(p)) and p.BatteryLifePercent != 255:
            info["battery_pct"] = int(p.BatteryLifePercent)
            info["charging"] = p.ACLineStatus == 1

        class LASTINPUT(ctypes.Structure):
            _fields_ = [("cbSize", wintypes.UINT), ("dwTime", wintypes.DWORD)]
        li = LASTINPUT()
        li.cbSize = ctypes.sizeof(LASTINPUT)
        if ctypes.windll.user32.GetLastInputInfo(ctypes.byref(li)):
            info["idle_min"] = int(((k32.GetTickCount() - li.dwTime) & 0xFFFFFFFF) // 60000)
    try:
        info["volume"], info["muted"] = audio("get")
    except Exception as e:
        log.warning("Громкость не прочитана: %s", e)
    return info


LIVE = None  # быстрый канал, создаётся в listen()
POWER = None # состояние ПК для телефона, создаётся там же


def fall_asleep():
    if POWER:
        POWER.leaving("sleep")     # заранее: после команды сна сеть может уже не работать
    ctypes.windll.powrprof.SetSuspendState(0, 1, 0)


def standby(on):
    ok = LIVE.status.awake.standby(on)
    if ok and POWER:
        POWER.standby(on)
    return ok


def lock_changed(locked):
    POWER.locked(locked)
    if locked is False:
        standby(False)             # хозяин вошёл в Windows: ожидание больше не нужно


def light_up():
    """Включить погашенный экран: просьба к Windows и крошечное движение мыши."""
    ctypes.windll.kernel32.SetThreadExecutionState(2)      # ES_DISPLAY_REQUIRED
    for dx in (1, -1):
        ctypes.windll.user32.mouse_event(1, dx, 0, 0, 0)


def going(kind):
    if POWER:
        POWER.next = kind


def execute(cmd, cfg):
    """Выполнить команду из списка. Вернёт (ok, сообщение, данные)."""
    delay = max(10, min(600, int(cfg.get("shutdown_delay", 60))))

    if cmd == "ping":
        return True, "На связи", pc_info()
    if cmd == "lock":
        if not DRY_RUN:
            ctypes.windll.user32.LockWorkStation()
        return True, "Экран заблокирован", None
    if cmd in ("mute", "vol_up", "vol_down"):
        vol, muted = audio(cmd)
        return True, ("Звук выключен" if muted else "Громкость %d%%" % vol), {"volume": vol, "muted": muted}
    if cmd == "media_play":
        press_key(0xB3)
        return True, "Пауза / воспроизведение", None
    if cmd == "media_next":
        press_key(0xB0)
        return True, "Следующий трек", None
    if cmd == "media_prev":
        press_key(0xB1)
        return True, "Предыдущий трек", None
    if cmd == "screen_off":
        if not DRY_RUN:
            later(1, lambda: ctypes.windll.user32.PostMessageW(0xFFFF, 0x0112, 0xF170, 2))
        return True, "Монитор гаснет", None
    if cmd == "standby":
        # Гасить экран самим нельзя: новые ноутбуки от этого сразу засыпают. На экране блокировки
        # Windows гасит его сама примерно через полминуты.
        if not standby(True):
            return False, "Windows не разрешила режим ожидания", None
        if not DRY_RUN:
            ctypes.windll.user32.LockWorkStation()
        battery = LIVE.status.awake._on_battery()
        return True, "Компьютер ждёт команд" + (". От батареи он всё же может уснуть" if battery else ""), None
    if cmd == "wake":
        if not DRY_RUN:
            light_up()
        return True, "Экран включён", None
    if cmd == "sleep":
        standby(False)
        if not DRY_RUN:
            later(3, fall_asleep)
        return True, "Компьютер засыпает", None
    if cmd == "shutdown":
        run_quiet(["shutdown", "/s", "/t", str(delay), "/c", "Мой ПК: выключение с телефона"])
        going("off")
        return True, "Выключение через %d с. Можно отменить." % delay, None
    if cmd == "restart":
        run_quiet(["shutdown", "/r", "/t", str(delay), "/c", "Мой ПК: перезагрузка с телефона"])
        going("restart")
        return True, "Перезагрузка через %d с. Можно отменить." % delay, None
    if cmd == "cancel":
        going(None)
        try:
            run_quiet(["shutdown", "/a"])
            return True, "Выключение отменено", None
        except subprocess.CalledProcessError:
            return True, "Нечего отменять", None
    if cmd == "live":
        sid = LIVE.open() if LIVE else None
        return (True, "Мышь подключена", {"sid": sid}) if sid else (False, "Быстрый канал не открылся", None)
    if cmd in ("camera", "screen"):
        return False, "Включается во вкладках «Камера» и «Мышь»", None
    return False, "Неизвестная команда", None


# --------------------------------------------------------------------------- приём команд

class Guard:
    """Проверки: свежесть, повтор, частота."""

    def __init__(self):
        self.seen = {}   # nonce -> время
        self.recent = []  # времена выполненных команд

    def check(self, payload):
        now = time.time()
        for n, t in list(self.seen.items()):
            if now - t > 2 * MAX_SKEW + 60:
                del self.seen[n]
        if not isinstance(payload, dict) or payload.get("v") != 1 or payload.get("d") != "phone":
            return "неверный формат"
        t, n, c = payload.get("t"), payload.get("n"), payload.get("c")
        if not isinstance(t, (int, float)) or abs(now - t) > MAX_SKEW:
            return "устаревшая или будущая команда (проверьте время на телефоне и ПК)"
        if not isinstance(n, str) or not (16 <= len(n) <= 64):
            return "нет номера команды"
        if not isinstance(c, str) or len(c) > 32:
            return "нет команды"
        if n in self.seen:
            return "повтор"
        self.seen[n] = now
        self.recent = [x for x in self.recent if now - x < RATE_WINDOW]
        if len(self.recent) >= RATE_LIMIT:
            return "слишком часто"
        self.recent.append(now)
        return None


def handle(body, cfg, keys, guard):
    payload = verify_message(keys, body)
    if payload is None:
        log.warning("Отклонено: неверная подпись")
        return
    problem = guard.check(payload)
    if problem:
        log.warning("Отклонено: %s", problem)
        if problem == "слишком часто":
            publish_reply(cfg, keys, {"v": 1, "d": "pc", "re": payload.get("n"), "t": int(time.time()),
                                      "ok": False, "msg": "Слишком много команд, подождите минуту"})
        return
    cmd = payload["c"]
    if cmd not in ALL_COMMANDS:
        ok, msg, data = False, "Неизвестная команда", None
    elif cmd not in cfg.get("allow", []):
        ok, msg, data = False, "Эта команда отключена в config.json", None
    else:
        try:
            ok, msg, data = execute(cmd, cfg)
        except Exception as e:
            ok, msg, data = False, "Ошибка: %s" % e, None
    log.info("Команда %s → %s (%s)", cmd, "ок" if ok else "нет", msg)
    reply = {"v": 1, "d": "pc", "re": payload["n"], "c": cmd, "t": int(time.time()), "ok": ok, "msg": msg}
    if data:
        reply["info"] = data
    publish_reply(cfg, keys, reply)


def listen(cfg, keys):
    global LIVE, POWER
    LIVE = live.Live(cfg, DRY_RUN, LOG_PATH)
    POWER = power.Power(lambda s, timeout: publish_state(cfg, keys, s, timeout), stats.is_locked(), DRY_RUN)
    if "ping" in cfg.get("allow", []):
        POWER.start()
    LIVE.temps.start()
    stats.watch_lock(lock_changed)
    guard = Guard()
    bell = live.Bell(cfg, keys["cmd_topic"])
    distrust = 0      # до какого времени звонку не верим
    rung = True
    after = None      # номер последнего прочитанного письма
    backoff = 2
    online = False
    while True:
        try:
            if after is None:
                after = int(rpc(cfg, "relay_last") or 0)  # старые письма не читаем
            rows = rpc(cfg, "relay_get", {"p_topic": keys["cmd_topic"], "p_after": after}) or []
            if not online:
                log.info("Подключено к почтовому ящику, жду команды")
                online = True
                backoff = 2
            for row in rows:
                after = max(after, int(row["id"]))
                handle(row.get("body", ""), cfg, keys, guard)
            if rows and not rung and bell.ready and time.monotonic() >= distrust and not bell.wait(3):
                log.info("Команда пришла без звонка, проверяю ящик чаще")
                distrust = time.monotonic() + DISTRUST_SECONDS
            quiet = bell.ready and time.monotonic() >= distrust
            rung = bell.wait(IDLE_SECONDS if quiet else POLL_SECONDS)
        except Exception as e:
            if online or backoff == 2:
                log.warning("Связь потеряна (%s). Повторяю…", e)
            online = False
            time.sleep(backoff)
            backoff = min(backoff * 2, 60)


def single_instance():
    """Не даём запустить второй агент: иначе команды выполнялись бы дважды."""
    if not IS_WIN or DRY_RUN:  # пробный запуск рабочему агенту не мешает
        return True
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.CreateMutexW.restype = wintypes.HANDLE
    single_instance.handle = k32.CreateMutexW(None, False, "Local\\pc-remote-agent")  # держим до выхода
    return ctypes.get_last_error() != 183  # 183 = такой агент уже запущен


# --------------------------------------------------------------------------- подкоманды

def cmd_pair(cfg):
    if not cfg.get("app_url") or cfg["app_url"] == APP_URL_PLACEHOLDER:
        say("Адрес приложения для телефона ещё не указан.")
        say("Пример: https://login.github.io/pc-remote/")
        url = input("Вставьте адрес и нажмите Enter: ").strip()
        if not url.startswith("https://"):
            say("Адрес должен начинаться с https://")
            return
        cfg["app_url"] = url if url.endswith("/") else url + "/"
        save_config(cfg)
    frag = urllib.parse.urlencode({"k": cfg["secret"], "s": cfg["server"], "a": cfg["key"], "n": cfg["pc_name"]})
    link = cfg["app_url"] + "#" + frag
    with open(os.path.join(RES, "qrcode.js"), "r", encoding="utf-8") as f:
        qrlib = f.read()
    page = """<!doctype html><html lang="ru"><meta charset="utf-8"><title>Привязка телефона</title>
<style>body{font-family:Segoe UI,Arial,sans-serif;background:#0f172a;color:#e2e8f0;text-align:center;padding:30px}
#qr{background:#fff;display:inline-block;padding:16px;border-radius:12px}
p{max-width:520px;margin:12px auto;line-height:1.5}.warn{color:#fca5a5}</style>
<h1>Привязка телефона к «%s»</h1>
<div id="qr"></div>
<p>1. На телефоне откройте приложение «Мой ПК» и нажмите «Сканировать QR-код».<br>
Или наведите обычную камеру на код и откройте ссылку в Chrome.</p>
<p>2. Придумайте PIN-код. Готово.</p>
<p class="warn">Никому не показывайте этот код: с ним можно управлять компьютером.<br>
Закройте эту страницу после привязки — агент сам удалит файл.</p>
<script>%s</script>
<script>var q=qrcode(0,'M');q.addData(%s);q.make();
document.getElementById('qr').innerHTML=q.createSvgTag(6,2);</script></html>""" % (
        cfg["pc_name"].replace("<", ""), qrlib, json.dumps(link))
    path = os.path.join(HERE, "pair.html")
    with open(path, "w", encoding="utf-8") as f:
        f.write(page)
    webbrowser.open("file:///" + path.replace("\\", "/"))
    say("Открыл страницу с QR-кодом в браузере.")
    try:
        input("Когда телефон привязан, нажмите Enter (файл с кодом будет удалён)... ")
    finally:
        try:
            os.remove(path)
        except OSError:
            pass
    say("Готово. Теперь запустите агент." if FROZEN else "Готово. Теперь запустите агент: python agent.py")


def cmd_check(cfg, keys):
    say("Сервер: " + cfg["server"])
    say("Компьютер: " + cfg["pc_name"])
    try:
        rpc(cfg, "relay_last")
        say("Связь с сервером есть ✔")
    except Exception as e:
        say("Нет связи с сервером: %s" % e)


def cmd_newkey(cfg):
    cfg["secret"] = new_secret()
    save_config(cfg)
    say("Секрет заменён. Старые телефоны больше не управляют этим ПК.")
    say("Перезапустите агент и снова привяжите телефон.")


def cmd_autostart(on):
    if not IS_WIN:
        say("Автозапуск настраивается только на Windows.")
        return
    startup = os.path.join(os.environ["APPDATA"], r"Microsoft\Windows\Start Menu\Programs\Startup")
    target = os.path.join(startup, "pc-remote.cmd")
    if on:
        if FROZEN:
            exe = os.path.join(HERE, AGENT_EXE)
            line = '"%s" run' % (exe if os.path.exists(exe) else sys.executable)
        else:
            pyw = os.path.join(os.path.dirname(sys.executable), "pythonw.exe")
            if not os.path.exists(pyw):
                pyw = sys.executable
            line = '"%s" "%s"' % (pyw, os.path.abspath(__file__))
        with open(target, "w", encoding="cp866", errors="replace") as f:
            f.write('@echo off\r\nstart "" %s\r\n' % line)
        say("Автозапуск включён: агент будет стартовать вместе с Windows (без окна).")
    else:
        try:
            os.remove(target)
            say("Автозапуск выключен.")
        except FileNotFoundError:
            say("Автозапуск и так был выключен.")


def start_background():
    """Запустить фоновый агент (без окна) и не ждать его."""
    if FROZEN and os.path.exists(os.path.join(HERE, AGENT_EXE)):
        cmd = [os.path.join(HERE, AGENT_EXE), "run"]
    else:
        pyw = os.path.join(os.path.dirname(sys.executable), "pythonw.exe")
        cmd = [pyw if os.path.exists(pyw) else sys.executable, os.path.abspath(__file__), "run"]
    flags = 0x00000008 | 0x00000200 if IS_WIN else 0  # DETACHED_PROCESS | NEW_PROCESS_GROUP
    subprocess.Popen(cmd, cwd=HERE, creationflags=flags, close_fds=True)
    say("Агент запущен в фоне. Окно можно закрыть.")


def stop_background():
    if not IS_WIN:
        return say("Только для Windows.")
    names = [AGENT_EXE] if FROZEN else ["pythonw.exe"]
    for n in names:
        r = subprocess.run(["taskkill", "/IM", n, "/F"], capture_output=True, text=True)
        say("Агент остановлен." if r.returncode == 0 else "Фоновый агент не найден.")


def menu(cfg, keys):
    items = [
        ("1", "Привязать телефон (QR-код)", lambda: cmd_pair(cfg)),
        ("2", "Запустить агент в фоне", start_background),
        ("3", "Запустить агент в этом окне (виден журнал)", lambda: run_agent(cfg, keys)),
        ("4", "Включить автозапуск с Windows", lambda: cmd_autostart(True)),
        ("5", "Выключить автозапуск", lambda: cmd_autostart(False)),
        ("6", "Проверить связь", lambda: cmd_check(cfg, keys)),
        ("7", "Остановить фоновый агент", stop_background),
        ("8", "Сменить ключ (если потеряли телефон)", lambda: cmd_newkey(cfg)),
    ]
    while True:
        say("")
        say("=== Мой ПК %s — компьютер «%s» ===" % (VERSION, cfg["pc_name"]))
        for key, text, _ in items:
            say("  %s. %s" % (key, text))
        say("  0. Выход")
        try:
            choice = input("Введите цифру и нажмите Enter: ").strip()
        except EOFError:
            return
        if choice == "0":
            return
        for key, _, fn in items:
            if choice == key:
                try:
                    fn()
                except Exception as e:
                    say("Ошибка: %s" % e)
                if key == "8":
                    cfg.update(load_config())
                    keys.update(derive_keys(cfg["secret"]))
                break
        else:
            say("Нет такого пункта.")


def run_agent(cfg, keys):
    setup_logging()
    if not single_instance():
        log.warning("Агент уже запущен, второй не нужен.")
        return
    log.info("«Мой ПК» %s запущен%s. Компьютер: %s", VERSION, " (пробный режим)" if DRY_RUN else "", cfg["pc_name"])
    listen(cfg, keys)


def main():
    args = sys.argv[1:]
    cfg = load_config()
    keys = derive_keys(cfg["secret"])
    exe_name = os.path.basename(sys.executable).lower()
    if not args and FROZEN:
        args = ["run"] if "agent" in exe_name else ["menu"]
    if args[:1] == ["menu"]:
        return menu(cfg, keys)
    if args[:1] == ["pair"]:
        return cmd_pair(cfg)
    if args[:1] == ["check"]:
        return cmd_check(cfg, keys)
    if args[:1] == ["newkey"]:
        return cmd_newkey(cfg)
    if args[:1] == ["autostart"]:
        return cmd_autostart(args[1:2] != ["off"])
    if args and args != ["run"]:
        say(__doc__)
        return
    run_agent(cfg, keys)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        say("\nОстановлено.")
