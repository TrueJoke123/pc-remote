// app.js — приложение-пульт «Мой ПК» для телефона.
import * as P from "./proto.js";

const STORE = "pcr-v1";          // где хранится привязка (ключ зашифрован PIN-кодом)
const FAILS = "pcr-fails";       // счётчик неверных PIN
const REPLY_TIMEOUT = 20000;     // сколько ждать ответа компьютера, мс
const AUTOLOCK_MS = 5 * 60000;   // закрывать пульт, если приложение свёрнуто 5 минут

const $ = (id) => document.getElementById(id);

let keys = null;        // ключи после ввода PIN (только в памяти)
let server = null;
let pcName = "Мой ПК";
let es = null;          // поток ответов с сервера
let hiddenAt = 0;
let newPair = null;     // данные из QR-ссылки до сохранения
const pending = new Map(); // номер команды -> ожидание ответа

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
  let s = (q.get("s") || P.DEFAULT_SERVER).trim().replace(/\/+$/, "");
  if (!/^https:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[A-Za-z0-9._~\/-]*)?$/.test(s)) s = P.DEFAULT_SERVER; // только https
  const n = (q.get("n") || "Мой ПК").slice(0, 60);
  return { k, s, n };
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

$("btn-setpin").onclick = async () => {
  const a = $("pin1").value, b = $("pin2").value;
  if (!/^\d{4,12}$/.test(a)) return ($("setpin-err").textContent = "PIN — от 4 до 12 цифр.");
  if (a !== b) return ($("setpin-err").textContent = "PIN-коды не совпадают.");
  $("btn-setpin").disabled = true;
  try {
    const box = await P.lockSecret(newPair.k, a);
    localStorage.setItem(STORE, JSON.stringify({ v: 1, name: newPair.n, server: newPair.s, box }));
    localStorage.removeItem(FAILS);
    const p = newPair;
    newPair = null;
    await openMain(p.k, p.s, p.n);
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
  await openMain(secret, st.server, st.name);
}

$("btn-unlock").onclick = tryUnlock;
$("pin").addEventListener("keydown", (e) => e.key === "Enter" && tryUnlock());

function lockApp() {
  keys = null;
  if (es) es.close();
  es = null;
  for (const w of pending.values()) clearTimeout(w.timer);
  pending.clear();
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

async function openMain(secret, srv, name) {
  keys = await P.deriveKeys(secret);
  server = srv;
  pcName = name;
  $("pc-name").textContent = name;
  show("main");
  connect();
  send("ping", true);
}

function connect() {
  if (es) es.close();
  es = new EventSource(`${server}/${keys.replyTopic}/sse`);
  es.onmessage = (e) => onEvent(e.data);
}

async function onEvent(data) {
  let ev;
  try {
    ev = JSON.parse(data);
  } catch {
    return;
  }
  if (ev.event !== "message" || !keys) return;
  const p = await checkReply(ev.message);
  if (!p) return;
  const w = pending.get(p.re);
  if (w) {
    pending.delete(p.re);
    clearTimeout(w.timer);
    w.resolve(p);
  }
}

async function checkReply(body) {
  const p = await P.verifyMessage(keys, body || "");
  if (!p || p.v !== 1 || p.d !== "pc" || typeof p.re !== "string") return null;
  if (Math.abs(P.nowSec() - p.t) > 300) return null;
  return p;
}

// Запасной путь: если ответ проскочил мимо потока, спросить сервер напрямую.
async function pollReply(nonce, since) {
  try {
    const r = await fetch(`${server}/${keys.replyTopic}/json?poll=1&since=${since - 5}`);
    for (const line of (await r.text()).split("\n")) {
      if (!line.trim()) continue;
      const ev = JSON.parse(line);
      if (ev.event !== "message") continue;
      const p = await checkReply(ev.message);
      if (p && p.re === nonce) return p;
    }
  } catch {}
  return null;
}

async function send(cmd, silent = false, btn = null) {
  if (!keys) return;
  const payload = P.makeCommand(cmd);
  const body = await P.signMessage(keys, payload);
  if (btn) btn.classList.add("busy");
  if (cmd === "ping") {
    setDot("wait");
    $("status-line").textContent = "Проверяю связь…";
  }
  const answer = new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(payload.n);
      resolve(null);
    }, REPLY_TIMEOUT);
    pending.set(payload.n, { resolve, timer });
  });
  try {
    const r = await fetch(`${server}/${keys.cmdTopic}`, { method: "POST", body });
    if (!r.ok) throw new Error("HTTP " + r.status);
  } catch (e) {
    const w = pending.get(payload.n);
    if (w) clearTimeout(w.timer);
    pending.delete(payload.n);
    if (btn) btn.classList.remove("busy");
    setDot("off");
    $("status-line").textContent = "Нет связи с сервером";
    toast("Не удалось отправить: проверьте интернет на телефоне.", "bad");
    return;
  }
  let reply = await answer;
  if (!reply && keys) reply = await pollReply(payload.n, payload.t);
  if (btn) btn.classList.remove("busy");
  if (!keys) return; // пульт закрыли, пока ждали
  if (!reply) {
    setDot("off");
    $("status-line").textContent = "Компьютер не отвечает";
    $("status-info").textContent = "Он выключен, спит, нет интернета или агент не запущен.";
    if (!silent || cmd !== "ping") toast("Компьютер не ответил.", "bad");
    return;
  }
  setDot("on");
  const time = new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  $("status-line").textContent = `В сети · проверено в ${time}`;
  if (reply.info) renderInfo(reply.info);
  if (!(silent && reply.ok)) toast(reply.msg || (reply.ok ? "Готово" : "Ошибка"), reply.ok ? "ok" : "bad");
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

// Свернули приложение — закрываем поток; через 5 минут в фоне просим PIN заново.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    hiddenAt = Date.now();
    if (es) es.close();
    es = null;
  } else if (keys) {
    if (Date.now() - hiddenAt > AUTOLOCK_MS) return lockApp();
    connect();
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
