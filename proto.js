// proto.js — протокол «Мой ПК»: ключи, подпись и проверка команд.
// Тот же протокол повторён в pc/agent.py. Если меняете одно — меняйте и другое.
//
// Как это устроено (коротко):
//  * На компьютере создаётся секрет — 32 случайных байта (как длинный пароль).
//  * Из секрета выводятся: ключ подписи и два «секретных» имени почтовых ящиков
//    в Supabase (ящик команд и ящик ответов). Без секрета ящики не угадать.
//  * Каждая команда подписывается (HMAC-SHA256). Компьютер выполняет только команды
//    с верной подписью, свежим временем (±90 с) и неповторяющимся номером (nonce).

const enc = new TextEncoder();
const dec = new TextDecoder();
const subtle = globalThis.crypto.subtle;

export function b64urlEncode(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(str) {
  const s = str.replace(/-/g, "+").replace(/_/g, "/");
  const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
  const bin = atob(s + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmac(keyBytes, dataBytes) {
  const key = await subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await subtle.sign("HMAC", key, dataBytes));
}

function sameString(a, b) {
  // сравнение без раннего выхода, чтобы время ответа не подсказывало подпись
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// «Позвонить» компьютеру: в ящике новая команда. Не дошло — не страшно, он и сам проверяет ящик, только реже.
export const knock = (server, apiKey, topic) => fetch(server.replace(/\/+$/, "") + "/realtime/v1/api/broadcast", {
  method: "POST",
  headers: { "Content-Type": "application/json", apikey: apiKey },
  body: JSON.stringify({ messages: [{ topic, event: "k", payload: {}, private: false }] }),
}).catch(() => {});

export async function deriveKeys(secretB64) {
  const secret = b64urlDecode(secretB64);
  if (secret.length < 16) throw new Error("Секрет слишком короткий");
  const macKey = await hmac(secret, enc.encode("pcr-mac-v1"));
  const cmdTopic = "pcr_" + toHex(await hmac(secret, enc.encode("pcr-topic-cmd-v1"))).slice(0, 40);
  const replyTopic = "pcr_" + toHex(await hmac(secret, enc.encode("pcr-topic-reply-v1"))).slice(0, 40);
  return { macKey, cmdTopic, replyTopic };
}

export function newNonce() {
  return toHex(globalThis.crypto.getRandomValues(new Uint8Array(16)));
}

export function nowSec() {
  return Math.floor(Date.now() / 1000);
}

// Собрать подписанное сообщение: {"p": "<json полезной нагрузки>", "s": "<hex подписи>"}
export async function signMessage(keys, payload) {
  const p = JSON.stringify(payload);
  const s = toHex(await hmac(keys.macKey, enc.encode(p)));
  return JSON.stringify({ p, s });
}

// Проверить подпись. Вернёт объект полезной нагрузки или null.
export async function verifyMessage(keys, body) {
  let o;
  try {
    o = JSON.parse(body);
  } catch {
    return null;
  }
  if (!o || typeof o.p !== "string" || typeof o.s !== "string") return null;
  const expected = toHex(await hmac(keys.macKey, enc.encode(o.p)));
  if (!sameString(expected, o.s)) return null;
  try {
    return JSON.parse(o.p);
  } catch {
    return null;
  }
}

export function makeCommand(cmd) {
  return { v: 1, d: "phone", c: cmd, t: nowSec(), n: newNonce() };
}

// ---- Хранение секрета на телефоне под PIN-кодом (PBKDF2 + AES-GCM) ----

const PBKDF2_ROUNDS = 250000;

async function pinKey(pin, salt) {
  const base = await subtle.importKey("raw", enc.encode(pin), "PBKDF2", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: PBKDF2_ROUNDS, hash: "SHA-256" },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function lockSecret(secretB64, pin) {
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await pinKey(pin, salt);
  const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(secretB64)));
  return { salt: b64urlEncode(salt), iv: b64urlEncode(iv), ct: b64urlEncode(ct) };
}

// Вернёт секрет или null, если PIN неверный.
export async function unlockSecret(box, pin) {
  try {
    const key = await pinKey(pin, b64urlDecode(box.salt));
    const pt = await subtle.decrypt({ name: "AES-GCM", iv: b64urlDecode(box.iv) }, key, b64urlDecode(box.ct));
    return dec.decode(pt);
  } catch {
    return null;
  }
}
