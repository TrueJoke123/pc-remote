// app.js — приложение-пульт «Мой ПК» для телефона.
import * as P from "./proto.js";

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
    localStorage.setItem(STORE, JSON.stringify({ v: 2, name: newPair.n, server: newPair.s, key: newPair.a, box }));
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

async function tryUnlock() {
  const st = loadStore();
  if (!st) return show("welcome");
  const f = failsState();
  const wait = Math.ceil((f.until - Date.now()) / 1000);
  if (wait > 0) return ($("unlock-err").textContent = `Слишком много попыток. Подождите ${wait} с.`);
  $("btn-unlock").disabled = true;
  const secret = await P.unlockSecret(st.box, $("pin").value);
  $("btn-unlock").disabled = false;
  $("pin").value = "";
  if (!secret) {
    f.n += 1;
    if (f.n >= 5) f.until = Date.now() + 30000 * 2 ** Math.min(f.n - 5, 6); // 30 с, 1 мин, 2 мин…
    localStorage.setItem(FAILS, JSON.stringify(f));
    $("unlock-err").textContent = "Неверный PIN.";
    return;
  }
  localStorage.removeItem(FAILS);
  $("unlock-err").textContent = "";
  await openMain(secret, st.server, st.key, st.name);
}

$("btn-unlock").onclick = tryUnlock;
$("pin").addEventListener("keydown", (e) => e.key === "Enter" && tryUnlock());

function lockApp() {
  keys = null;
  const st = loadStore();
  if (!st) return show("welcome");
  $("unlock-title").textContent = st.name;
  show("unlock");
}

function forget() {
  if (!confirm("Отвязать компьютер от этого телефона? Чтобы вернуть, понадобится снова QR-код.")) return;
  localStorage.removeItem(STORE);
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
  show("main");
  send("ping", true);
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
    if (cmd === "ping") {
      setDot("wait");
      $("status-line").textContent = "Проверяю связь…";
    }
    let cmdId;
    try {
      cmdId = await rpc("relay_post", { p_topic: keys.cmdTopic, p_body: body });
    } catch (e) {
      setDot("off");
      $("status-line").textContent = "Нет связи с сервером";
      toast("Не удалось отправить: проверьте интернет на телефоне.", "bad");
      return;
    }
    const reply = await waitReply(payload.n, cmdId);
    if (!keys) return; // пульт закрыли, пока ждали
    if (!reply) {
      setDot("off");
      $("status-line").textContent = "Компьютер не отвечает";
      $("status-info").textContent = "Он выключен, спит, нет интернета или агент не запущен.";
      if (!silent) toast("Компьютер не ответил.", "bad");
      return;
    }
    setDot("on");
    const time = new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
    $("status-line").textContent = `В сети · проверено в ${time}`;
    if (reply.info) renderInfo(reply.info);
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
  const i = lastInfo, parts = [];
  if (typeof i.uptime_min === "number") parts.push("Включён " + fmtMinutes(i.uptime_min));
  if (typeof i.idle_min === "number" && i.idle_min > 0) parts.push("без действий " + fmtMinutes(i.idle_min));
  if (typeof i.battery_pct === "number") parts.push(`батарея ${i.battery_pct}%${i.charging ? " ⚡" : ""}`);
  if (typeof i.ram_used_pct === "number") parts.push(`память ${i.ram_used_pct}%`);
  if (typeof i.muted === "boolean") parts.push(i.muted ? "звук выключен" : `громкость ${i.volume}%`);
  if (typeof i.disk_free_gb === "number") parts.push(`диск: ${i.disk_free_gb} ГБ свободно`);
  $("status-info").textContent = parts.join(" · ");
}

// ------------------------------------------------------------------ кнопки

for (const btn of document.querySelectorAll("[data-cmd]")) {
  btn.addEventListener("click", () => {
    const cmd = btn.dataset.cmd;
    if (btn.classList.contains("danger")) {
      const label = btn.querySelector("span").textContent.toLowerCase();
      if (!confirm(`Точно «${label}» на компьютере «${pcName}»?`)) return;
    }
    send(cmd, false, btn);
  });
}

// Через 5 минут в фоне приложение снова просит PIN.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    hiddenAt = Date.now();
  } else if (keys) {
    if (Date.now() - hiddenAt > AUTOLOCK_MS) return lockApp();
    send("ping", true);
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
