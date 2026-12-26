// app.js — приложение-пульт «Мой ПК» для телефона.
import * as P from "./proto.js";
import { Live } from "./live.js";
import { initTouchpad } from "./touchpad.js";
import { CameraView } from "./camera.js";
import { ScreenView, initKeyboard } from "./screen.js";
import { FullView } from "./fullscreen.js";
import { StatusView } from "./status.js";
import { forgetPush } from "./temps.js";
import { describe } from "./pcstate.js";

const STORE = "pcr-v2";          // где хранится привязка (ключ зашифрован PIN-кодом)
const FAILS = "pcr-fails";       // счётчик неверных PIN
const REPLY_TIMEOUT = 20000;     // сколько ждать ответа компьютера, мс
const AUTOLOCK_MS = 5 * 60000;   // закрывать пульт, если приложение свёрнуто 5 минут

const $ = (id) => document.getElementById(id);

let keys = null;        // ключи после ввода PIN (только в памяти)
let server = null;      // адрес почтового ящика (Supabase)
let apiKey = null;      // публичный ключ Supabase (пускает только к функциям ящика)
let pcName = "Мой ПК";
let hiddenAt = 0;
let newPair = null;     // данные из QR-ссылки до сохранения

// ------------------------------------------------------------------ экран и сообщения

function show(name) {
  for (const s of document.querySelectorAll(".screen")) s.hidden = s.id !== "scr-" + name;
}

function svgIcon(name) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg"), use = document.createElementNS(NS, "use");
  svg.setAttribute("class", "i");
  use.setAttribute("href", "#i-" + name);
  svg.append(use);
  return svg;
}

let toastTimer = 0;
function toast(text, kind = "") {
  const t = $("toast");
  t.textContent = text;
  t.className = "toast " + kind;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3500);
}

function setDot(state) {
  $("dot").className = "dot " + state;
}

function loadStore() {
  try {
    return JSON.parse(localStorage.getItem(STORE));
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ привязка

function parsePairLink(text) {
  const i = text.indexOf("#");
  const q = new URLSearchParams(i >= 0 ? text.slice(i + 1) : text);
  const k = q.get("k") || "";
  if (!/^[A-Za-z0-9_-]{22,}$/.test(k)) return null;
  const s = (q.get("s") || "").trim().replace(/\/+$/, "");
  if (!/^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(s)) return null; // только https
  const a = (q.get("a") || "").trim();
  if (!/^[A-Za-z0-9._-]{20,400}$/.test(a)) return null;
  const n = (q.get("n") || "Мой ПК").slice(0, 60);
  return { k, s, a, n };
}

function beginPair(p) {
  newPair = p;
  $("new-pc-name").textContent = p.n;
  $("pin1").value = $("pin2").value = "";
  $("setpin-err").textContent = loadStore() ? "Внимание: старая привязка будет заменена." : "";
  show("setpin");
}

$("btn-manual").onclick = () => {
  const p = parsePairLink($("manual-link").value.trim());
  if (!p) return toast("В ссылке нет ключа. Скопируйте её целиком.", "bad");
  $("manual-link").value = "";
  beginPair(p);
};

// ------------------------------------------------------------------ сканер QR-кода

let scanStream = null;
let scanTimer = 0;

function loadJsQR() {
  if (window.jsQR) return Promise.resolve();
  return new Promise((ok, fail) => {
    const sc = document.createElement("script");
    sc.src = "jsqr.js";
    sc.onload = ok;
    sc.onerror = fail;
    document.head.appendChild(sc);
  });
}

function stopScan() {
  clearInterval(scanTimer);
  if (scanStream) scanStream.getTracks().forEach((t) => t.stop());
  scanStream = null;
  $("scanner").hidden = true;
}

async function startScan() {
  try {
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
  } catch {
    toast("Нет доступа к камере. Разрешите камеру для приложения.", "bad");
    return;
  }
  const video = $("scan-video");
  video.srcObject = scanStream;
  $("scanner").hidden = false;
  await video.play().catch(() => {});
  const detector = "BarcodeDetector" in window ? new BarcodeDetector({ formats: ["qr_code"] }) : null;
  if (!detector) await loadJsQR().catch(() => {});
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  let busyFrame = false;
  scanTimer = setInterval(async () => {
    if (busyFrame || !video.videoWidth) return;
    busyFrame = true;
    try {
      let text = null;
      if (detector) {
        const codes = await detector.detect(video);
        if (codes.length) text = codes[0].rawValue;
      } else if (window.jsQR) {
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        ctx.drawImage(video, 0, 0);
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const code = window.jsQR(img.data, img.width, img.height);
        if (code) text = code.data;
      }
      if (text) {
        const p = parsePairLink(text);
        if (p) {
          stopScan();
          beginPair(p);
        } else {
          toast("Это не QR-код программы «Мой ПК».", "bad");
        }
      }
    } catch {}
    busyFrame = false;
  }, 300);
}

$("btn-scan").onclick = startScan;
$("btn-scan-close").onclick = stopScan;

$("btn-setpin").onclick = async () => {
  const a = $("pin1").value, b = $("pin2").value;
  if (!/^\d{4,12}$/.test(a)) return ($("setpin-err").textContent = "PIN — от 4 до 12 цифр.");
  if (a !== b) return ($("setpin-err").textContent = "PIN-коды не совпадают.");
  $("btn-setpin").disabled = true;
  try {
    const box = await P.lockSecret(newPair.k, a);
    localStorage.setItem(STORE, JSON.stringify({ v: 2, name: newPair.n, server: newPair.s, key: newPair.a, box, len: a.length }));
    localStorage.removeItem(FAILS);
    const p = newPair;
    newPair = null;
    await openMain(p.k, p.s, p.a, p.n);
  } finally {
    $("btn-setpin").disabled = false;
  }
};

// ------------------------------------------------------------------ PIN

function failsState() {
  try {
    return JSON.parse(localStorage.getItem(FAILS)) || { n: 0, until: 0 };
  } catch {
    return { n: 0, until: 0 };
  }
}

let pinText = "";        // набранные цифры
let checking = false;

// Длину PIN запоминаем при первом верном вводе, чтобы дальше открывать без кнопки ✓.
function drawPin() {
  const len = loadStore()?.len || 0;
  const n = Math.max(len || 4, pinText.length);
  $("pin-dots").replaceChildren(...Array.from({ length: n }, (_, i) => {
    const d = document.createElement("i");
    if (i < pinText.length) d.className = "full";
    return d;
  }));
  $("pin-dots").setAttribute("aria-label", "Введено цифр: " + pinText.length);
  $("btn-unlock").classList.toggle("unused", len > 0);
  $("btn-unlock").disabled = len > 0 || pinText.length < 4;
}

function pinKey(key) {
  if (checking || $("scr-unlock").hidden) return;
  if (key === "del") pinText = pinText.slice(0, -1);
  else if (pinText.length < 12) pinText += key;
  $("unlock-err").textContent = "";
  drawPin();
  if (pinText.length === loadStore()?.len) tryUnlock();
}

function wrongPin(text) {
  pinText = "";
  drawPin();
  $("unlock-err").textContent = text;
  const dots = $("pin-dots");
  dots.classList.remove("shake");
  void dots.offsetWidth; // перезапустить дрожание
  dots.classList.add("shake");
  if (navigator.vibrate) navigator.vibrate(80);
}

async function tryUnlock() {
  if (checking || pinText.length < 4) return;
  const st = loadStore();
  if (!st) return show("welcome");
  const f = failsState();
  const wait = Math.ceil((f.until - Date.now()) / 1000);
  if (wait > 0) return wrongPin(`Слишком много попыток. Подождите ${wait} с.`);
  checking = true;
  const secret = await P.unlockSecret(st.box, pinText);
  checking = false;
  if (!secret) {
    f.n += 1;
    if (f.n >= 5) f.until = Date.now() + 30000 * 2 ** Math.min(f.n - 5, 6); // 30 с, 1 мин, 2 мин…
    localStorage.setItem(FAILS, JSON.stringify(f));
    return wrongPin("Неверный PIN.");
  }
  localStorage.removeItem(FAILS);
  if (st.len !== pinText.length) localStorage.setItem(STORE, JSON.stringify({ ...st, len: pinText.length }));
  pinText = "";
  await openMain(secret, st.server, st.key, st.name);
}

$("btn-unlock").onclick = tryUnlock;
for (const b of document.querySelectorAll("[data-key]")) b.onclick = () => pinKey(b.dataset.key);
document.addEventListener("keydown", (e) => {   // обычная клавиатура тоже работает
  if ($("scr-unlock").hidden) return;
  if (/^\d$/.test(e.key)) pinKey(e.key);
  else if (e.key === "Backspace") pinKey("del");
  else if (e.key === "Enter" && e.target.tagName !== "BUTTON") tryUnlock();
});

function lockApp() {
  keys = null;
  pcState = null;
  offline = 0;
  closeLive();
  full.close();
  const st = loadStore();
  if (!st) return show("welcome");
  $("unlock-title").textContent = st.name;
  $("unlock-err").textContent = "";
  pinText = "";
  drawPin();
  show("unlock");
}

function forget() {
  if (!confirm("Отвязать компьютер от этого телефона? Чтобы вернуть, понадобится снова QR-код.")) return;
  localStorage.removeItem(STORE);
  forgetPush();
  localStorage.removeItem(FAILS);
  lockApp();
}

$("btn-lockapp").onclick = lockApp;
$("btn-forget").onclick = forget;
$("btn-forget2").onclick = forget;

// ------------------------------------------------------------------ связь

async function openMain(secret, srv, key, name) {
  keys = await P.deriveKeys(secret);
  server = srv;
  apiKey = key;
  pcName = name;
  $("pc-name").textContent = name;
  makeLive(secret);
  selectTab("remote");
  show("main");
  drawState();
  send("ping", true);
  readState();
}

// Вызов функции почтового ящика в Supabase.
async function rpc(name, args) {
  const r = await fetch(`${server}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: apiKey },
    body: JSON.stringify(args),
  });
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r.json();
}

async function checkReply(body) {
  const p = await P.verifyMessage(keys, body || "");
  if (!p || p.v !== 1 || p.d !== "pc" || typeof p.re !== "string") return null;
  if (Math.abs(P.nowSec() - p.t) > 300) return null;
  return p;
}

// ---- Состояние компьютера: последняя запись, которую он оставил на сервере

let pcState = null;     // { s: запись, age: сколько ей было секунд, at: когда прочитали }
let offline = 0;        // сколько раз подряд не удалось прочитать: значит, нет интернета на телефоне

async function readState() {
  if (!keys || document.hidden) return;
  const my = keys;
  let row;
  try {
    [row] = await rpc("relay_state_get", { p_topic: my.replyTopic });
  } catch {
    if (keys === my && pcState && ++offline >= 2) drawState();
    return;
  }
  offline = 0;
  const s = row && (await P.verifyMessage(my, row.body));
  if (keys !== my || !s || s.v !== 1 || s.d !== "state") return;
  const was = pcState && nowState();
  pcState = { s, age: row.age, at: Date.now() };
  drawState();
  if (was && !was.on && nowState().on) send("ping", true); // проснулся или включился: обновить заряд, память, звук
}
const nowState = () => offline >= 2
  ? { title: "Нет связи с сервером", dot: "off", icon: "ping", since: "", detail: "Проверьте интернет на телефоне.", on: false }
  : describe(pcState.s, pcState.age + (Date.now() - pcState.at) / 1000);
setInterval(readState, 5000);

function drawState() {
  const d = pcState && nowState();
  $("pc-state").textContent = d ? [d.title, d.since].filter(Boolean).join(" ") : "";
  $("status-detail").textContent = d ? d.detail : "";
  $("status-detail").hidden = !d?.detail;
  $("status-tiles").hidden = $("status-info").hidden = !!d && !d.on;
  if (!d) return;
  setDot(d.dot);
  const line = [svgIcon(d.icon), Object.assign(document.createElement("span"), { textContent: d.title })];
  if (d.since) line.push(Object.assign(document.createElement("span"), { className: "since", textContent: d.since }));
  $("status-line").replaceChildren(...line);
}

// Ждём ответ компьютера: раз в секунду заглядываем в ящик ответов.
async function waitReply(nonce, afterId) {
  const until = Date.now() + REPLY_TIMEOUT;
  while (Date.now() < until && keys) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const rows = await rpc("relay_get", { p_topic: keys.replyTopic, p_after: afterId });
      for (const row of rows) {
        const p = await checkReply(row.body);
        if (p && p.re === nonce) return p;
      }
    } catch {}
  }
  return null;
}

const busy = new Set();
async function send(cmd, silent = false, btn = null) {
  if (!keys || busy.has(cmd)) return;
  busy.add(cmd);
  if (btn) btn.classList.add("busy");
  try {
    const payload = P.makeCommand(cmd);
    const body = await P.signMessage(keys, payload);
    if (cmd === "ping" && !pcState) {
      setDot("wait");
      $("status-line").textContent = "Проверяю связь…";
    }
    let cmdId;
    try {
      cmdId = await rpc("relay_post", { p_topic: keys.cmdTopic, p_body: body });
      P.knock(server, apiKey, keys.cmdTopic);
    } catch (e) {
      setDot("off");
      $("status-line").textContent = "Нет связи с сервером";
      toast("Не удалось отправить: проверьте интернет на телефоне.", "bad");
      return;
    }
    const reply = await waitReply(payload.n, cmdId);
    if (!keys) return; // пульт закрыли, пока ждали
    if (!reply && pcState) {
      await readState();
      drawState();
      if (!silent) toast(nowState().on ? "Компьютер не ответил." : `Команда не выполнена. Компьютер: ${nowState().title.toLowerCase()}.`, "bad");
      return;
    }
    if (!reply) {
      setDot("off");
      $("status-line").textContent = "Компьютер не отвечает";
      $("status-info").textContent = "Он выключен, спит, нет интернета или агент не запущен.";
      if (!silent) toast("Компьютер не ответил.", "bad");
      return;
    }
    if (!pcState) setDot("on");
    const time = new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
    if (!pcState) $("status-line").textContent = `В сети · проверено в ${time}`;
    if (reply.info && cmd !== "live") renderInfo(reply.info);
    if (cmd === "live") return reply; // об ошибке скажет строка состояния мыши
    if (!(silent && reply.ok)) toast(reply.msg || (reply.ok ? "Готово" : "Ошибка"), reply.ok ? "ok" : "bad");
  } finally {
    busy.delete(cmd);
    if (btn) btn.classList.remove("busy");
  }
}

function fmtMinutes(m) {
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
  if (d) return `${d} д ${h} ч`;
  if (h) return `${h} ч ${mm} мин`;
  return `${mm} мин`;
}

let lastInfo = {};
function renderInfo(info) {
  lastInfo = { ...lastInfo, ...info };
  const i = lastInfo, parts = [], tiles = [];
  if (typeof i.uptime_min === "number") parts.push("Включён " + fmtMinutes(i.uptime_min));
  if (typeof i.idle_min === "number" && i.idle_min > 0) parts.push("без действий " + fmtMinutes(i.idle_min));
  if (typeof i.battery_pct === "number") tiles.push([i.charging ? "Заряжается" : "Заряд", i.battery_pct + "%"]);
  if (typeof i.ram_used_pct === "number") tiles.push(["Память", i.ram_used_pct + "%"]);
  if (typeof i.muted === "boolean") tiles.push(["Звук", i.muted ? "выкл" : i.volume + "%"]);
  if (typeof i.disk_free_gb === "number") tiles.push(["Свободно", i.disk_free_gb + " ГБ"]);
  $("status-tiles").replaceChildren(...tiles.map(([name, value]) => {
    const t = document.createElement("div");
    t.append(Object.assign(document.createElement("span"), { textContent: name }), Object.assign(document.createElement("b"), { textContent: value }));
    return t;
  }));
  $("status-info").textContent = parts.join(" · ");
}

// ------------------------------------------------------------------ кнопки

for (const btn of document.querySelectorAll("[data-cmd]")) {
  btn.addEventListener("click", () => {
    const cmd = btn.dataset.cmd;
    if (btn.classList.contains("danger")) {
      const label = btn.querySelector("span").textContent.toLowerCase();
      const note = cmd === "sleep" ? " Разбудить с телефона не получится, для этого есть «Ожидание»." : "";
      if (!confirm(`Точно «${label}» на компьютере «${pcName}»?${note}`)) return;
    }
    send(cmd, false, btn);
  });
}

// ------------------------------------------------------------------ вкладки, мышь и окна

let live = null;        // быстрый канал, открывается на вкладках «Мышь» и «Приложения»
let tab = "remote";
const SPEED = "pcr-speed";

function closeLive() {
  if (live) live.stop();
  live = null;
  renderWindows([]);
}

function makeLive(secret) {
  closeLive();
  live = new Live({
    secret, server, apiKey,
    async requestSession() {
      const r = await send("live", true);
      if (!r) return null;
      if (r.ok && r.info) return { sid: r.info.sid };
      return { error: r.msg === "Неизвестная команда" ? "Обновите программу MyPC на компьютере" : r.msg };
    },
    onState(state, text) {
      const line = $("live-line");
      line.textContent = text;
      line.className = "live-line " + state;
      line.hidden = tab === "remote" || !text;
      $("tab-mouse").classList.toggle("off", state !== "on");
      $("tab-apps").classList.toggle("off", state !== "on");
      $("tab-camera").classList.toggle("off", state !== "on");
      $("tab-status").classList.toggle("off", state !== "on");
      status.reset();
      if (state === "on") {
        askWindows();
        status.ask();
      } else {
        camera.reset();
        screen.reset();
      }
    },
    onMessage(p) {
      if (Array.isArray(p.w)) renderWindows(p.w), status.windows(p.w);
      if (p.cam) (camera.id ? camera : screen).receive(p.cam);
      if (Array.isArray(p.p)) screen.cursor(p.p);
      if (p.st) status.receive(p.st);
      if (p.aw) status.drawAwake(p.aw);
      if (p.push) status.temps.pushChanged(p.push);
      if (typeof p.msg === "string") toast(p.msg, p.ok ? "ok" : "bad");
    },
  });
}

function selectTab(name) {
  if (tab === "camera" && name !== tab && (camera.cam || camera.mic)) camera.set(false, false); // ушли с вкладки — выключить
  if (tab === "mouse" && name !== tab && screen.cam) screen.set(false);
  full.close();
  tab = name;
  for (const b of document.querySelectorAll("[data-tab]")) b.classList.toggle("sel", b.dataset.tab === name);
  for (const t of ["remote", "mouse", "apps", "camera", "status"]) $("tab-" + t).hidden = t !== name;
  $("live-line").hidden = name === "remote" || !$("live-line").textContent;
  if (name === "remote" || !live) return;
  live.start();
  askWindows();
  status.ask();
}
for (const b of document.querySelectorAll("[data-tab]")) b.onclick = () => selectTab(b.dataset.tab);

const push = (ev) => (live ? live.push(ev) : false);
const askWindows = () => (tab === "apps" || tab === "status") && push(["w"]);
setInterval(askWindows, 5000);

try { $("speed").value = localStorage.getItem(SPEED) || "1.6"; } catch {}
$("speed").onchange = () => { try { localStorage.setItem(SPEED, $("speed").value); } catch {} };

const camera = new CameraView({
  video: $("cam-video"), image: $("cam-image"), send: push,
  onText(text) {
    const on = camera.cam || camera.mic;
    $("cam-text").textContent = text || (on ? "" : "Камера и микрофон выключены.");
    for (const [id, v] of [["btn-cam", camera.cam], ["btn-mic", camera.mic]]) {
      $(id).classList.toggle("held", v);
      $(id).setAttribute("aria-pressed", v);
    }
  },
});
const setCamera = (cam, mic) => camera.set(cam, mic) || toast("Компьютер ещё не подключён.", "bad");
$("btn-cam").onclick = () => setCamera(!camera.cam, camera.mic);
$("btn-mic").onclick = () => setCamera(camera.cam, !camera.mic);

// Экран компьютера прямо на тачпаде: включается первым касанием или кнопкой «Экран»
const SCREEN = "pcr-screen";
const screen = new ScreenView({
  pad: $("pad"), video: $("pc-video"), image: $("pc-image"), send: push,
  onText(text) {
    $("pad-text").textContent = text;
    $("pad-text").hidden = !text;
    $("pad-help").hidden = screen.cam || !!text;
    $("btn-screen").classList.toggle("held", screen.cam);
    $("btn-screen").setAttribute("aria-pressed", screen.cam);
  },
  onZoom(z) {
    for (const id of ["btn-zoom", "full-zoom"]) $(id).textContent = String(Math.round(z * 10) / 10).replace(".", ",") + "×";
  },
});
const full = new FullView({ box: $("tab-mouse"), pad: $("pad"), input: $("type-text"), openButton: $("btn-full"),
  closeButton: $("full-close"), turnButton: $("full-turn"), typeButton: $("full-type") });
$("btn-full").addEventListener("pointerdown", (e) => {
  e.stopPropagation();                      // это кнопка, а не касание тачпада
  if (!screen.cam) showScreen();
});
initTouchpad($("pad"), document.querySelectorAll("[data-mouse]"),
  (ev) => (ev[0] === "m" && screen.touched(), push(ev)), () => Number($("speed").value), {
    canZoom: () => screen.cam,
    move: (dx, dy) => full.move(dx, dy),
    point: (x, y) => full.point(x, y),
    pinch: (...a) => screen.pinch(...a),
    pinchEnd: () => screen.pinchEnd(),
  });
const screenWanted = () => { try { return localStorage.getItem(SCREEN) !== "off"; } catch { return true; } };
$("btn-screen").onclick = () => {
  if (!screen.toggle()) return toast("Компьютер ещё не подключён.", "bad");
  try { localStorage.setItem(SCREEN, screen.cam ? "on" : "off"); } catch {}
};
$("btn-zoom").onclick = $("full-zoom").onclick = () => screen.nextZoom();
const showScreen = () => live?.state === "on" && screen.set(true);
$("pad").addEventListener("pointerdown", () => { if (!screen.cam && screenWanted()) showScreen(); });

initKeyboard({
  root: $("scr-main"), input: $("type-text"), sendButton: $("btn-type"),
  keyButtons: document.querySelectorAll("[data-press]"), send: push,
  onLost: () => toast("Компьютер ещё не подключён.", "bad"),
});
// Клавиатура телефона не должна закрывать поле ввода
window.visualViewport?.addEventListener("resize", () => {
  const cut = window.innerHeight - visualViewport.height;
  $("scr-main").style.bottom = (cut > 80 ? cut : 0) + "px";
});

const status = new StatusView({ root: $("tab-status"), send: push, isOpen: () => tab === "status" && !document.hidden, toast });

let shownWindows = "";
function renderWindows(list) {
  const key = JSON.stringify(list);
  if (key === shownWindows) return; // ничего не изменилось, список под пальцем не дёргаем
  shownWindows = key;
  $("apps-empty").hidden = list.length > 0;
  $("apps").replaceChildren(...list.map((w) => {
    const act = (name, wait = 500) => {
      if (!push(["a", w.id, name])) return toast("Компьютер ещё не подключён.", "bad");
      setTimeout(askWindows, wait);
    };
    const el = (tag, cls, text, onclick) => {
      const n = document.createElement(tag);
      n.className = cls;
      n.textContent = text; // только текст: заголовки окон чужие, как код их не вставляем
      if (onclick) n.onclick = onclick;
      return n;
    };
    const card = el("div", "app" + (w.active ? " active" : "") + (w.min ? " min" : ""), "");
    const open = el("button", "app-open", "", () => act("focus"));
    open.append(el("b", "", w.app), el("span", "", w.title));
    const tools = el("div", "app-tools", "");
    const close = () => confirm(`Закрыть «${w.app}» на компьютере?`) && act("close", 1000);
    for (const [icon, title, fn] of [["minimize", "Свернуть", () => act("min")],
      [w.max ? "windows" : "maximize", w.max ? "Обычный размер" : "На весь экран", () => act("max")], ["close", "Закрыть", close]]) {
      const b = el("button", icon, "", fn);
      b.append(svgIcon(icon));
      b.title = title;
      b.setAttribute("aria-label", title);
      tools.append(b);
    }
    card.append(open, tools);
    return card;
  }));
}

// Через 5 минут в фоне приложение снова просит PIN.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    hiddenAt = Date.now();
    if (live) live.stop();
  } else if (keys) {
    if (Date.now() - hiddenAt > AUTOLOCK_MS) return lockApp();
    send("ping", true);
    readState();
    if (live && tab !== "remote") live.start();
  }
});

// ------------------------------------------------------------------ старт

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});

if (location.hash.includes("k=")) {
  const p = parsePairLink(location.hash);
  history.replaceState(null, "", location.pathname + location.search); // убрать ключ из адресной строки
  if (p) beginPair(p);
  else lockApp();
} else {
  lockApp();
}
