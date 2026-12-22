// live.js — быстрый канал «Мой ПК» для мыши и окон (Supabase Realtime, задержка около 0,1 с).
// Каждое сообщение зашифровано и подписано. Формат должен совпадать с pc/live.py.
import { b64urlEncode, b64urlDecode, toHex } from "./proto.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
const subtle = globalThis.crypto.subtle;
const FLUSH_MS = 40;        // мышь отправляем не чаще 25 раз в секунду
const KEEP_MS = 15000;      // «я ещё здесь»
const LOST_MS = 35000;      // компьютер молчит дольше — подключаемся заново

const hmacKey = (raw) => subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
const mac = async (key, data) => new Uint8Array(await subtle.sign("HMAC", key, data));

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

export async function deriveLiveKeys(secretB64) {
  const root = await hmacKey(b64urlDecode(secretB64));
  return {
    enc: await hmacKey(await mac(root, enc.encode("pcr-live-enc-v1"))),
    mac: await hmacKey(await mac(root, enc.encode("pcr-live-mac-v1"))),
    topic: "pcr_" + toHex(await mac(root, enc.encode("pcr-topic-live-v1"))).slice(0, 40),
  };
}

// Потоковый шифр: гамма из HMAC-SHA256 по счётчику.
async function xor(key, nonce, data) {
  const jobs = [];
  for (let i = 0; i * 32 < data.length; i++) {
    const n = new Uint8Array(20);
    n.set(nonce);
    new DataView(n.buffer).setUint32(16, i);
    jobs.push(mac(key, n));
  }
  const gamma = await Promise.all(jobs);
  return data.map((b, i) => b ^ gamma[i >> 5][i & 31]);
}

export async function seal(keys, payload) {
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const data = await xor(keys.enc, nonce, enc.encode(JSON.stringify(payload)));
  return { n: b64urlEncode(nonce), c: b64urlEncode(data), s: toHex(await mac(keys.mac, concat(nonce, data))) };
}

export async function unseal(keys, box) {
  try {
    const nonce = b64urlDecode(box.n), data = b64urlDecode(box.c), sign = toHex(await mac(keys.mac, concat(nonce, data)));
    if (nonce.length !== 16 || typeof box.s !== "string" || sign.length !== box.s.length) return null;
    let diff = 0;
    for (let i = 0; i < sign.length; i++) diff |= sign.charCodeAt(i) ^ box.s.charCodeAt(i);
    return diff ? null : JSON.parse(dec.decode(await xor(keys.enc, nonce, data)));
  } catch {
    return null;
  }
}

export class Live {
  // requestSession() просит у компьютера номер сеанса: вернёт {sid}, {error} или null
  constructor({ secret, server, apiKey, requestSession, onState, onMessage }) {
    Object.assign(this, { secret, server, apiKey, requestSession, onState, onMessage });
    this.state = "off";
    this.wanted = false;
    this.run = 0;          // номер попытки: всё от старых попыток пропускаем
    this.queue = [];
    this.held = new Set();
    this.chain = Promise.resolve();
  }

  setState(state, text = "") {
    this.state = state;
    this.onState(state, text);
  }

  start() {
    if (this.wanted) return;
    this.wanted = true;
    this.fails = 0;
    this.connect();
  }

  stop() {
    if (!this.wanted) return;
    this.wanted = false;
    if (this.state === "on") {
      this.queue = [["x"]];
      this.flush();
    }
    const ws = this.ws;
    this.chain.then(() => setTimeout(() => ws && ws.close(), 100));
    this.reset();
    this.setState("off");
  }

  reset() {
    this.run++;
    clearInterval(this.beat);
    clearTimeout(this.flushTimer);
    clearTimeout(this.retry);
    this.flushTimer = 0;
    this.queue = [];
    this.held.clear();
    this.sid = null;
    this.ws = null;
  }

  fail(text) {
    const ws = this.ws;
    this.reset();
    if (ws) ws.close();
    if (!this.wanted) return;
    this.fails++;
    this.setState("bad", text);
    this.retry = setTimeout(() => this.connect(), Math.min(30000, 2000 * 2 ** this.fails));
  }

  async connect() {
    const run = ++this.run;
    const stale = () => run !== this.run;
    this.setState("wait", "Подключаюсь к компьютеру…");
    try {
      this.keys ||= await deriveLiveKeys(this.secret);
      if (stale()) return;
      await this.join(stale);
      if (stale()) return;
      const s = await this.requestSession();
      if (stale()) return;
      if (!s) return this.fail("Компьютер не отвечает");
      if (!s.sid) return this.fail(s.error || "Быстрый канал не открылся");
      this.sid = s.sid;
      this.out = 0;
      this.seen = 0;
      this.heard = this.sent = Date.now();
      this.fails = 0;
      this.beat = setInterval(() => this.tick(), 1000);
      this.setState("on");
    } catch {
      if (!stale()) this.fail("Нет связи с сервером");
    }
  }

  join(stale) {
    return new Promise((ok, no) => {
      const url = this.server.replace(/^http/, "ws") +
        `/realtime/v1/websocket?apikey=${encodeURIComponent(this.apiKey)}&vsn=1.0.0`;
      const ws = (this.ws = new WebSocket(url));
      this.ref = 1;
      this.beatAt = Date.now();
      let inbox = Promise.resolve();
      const timer = setTimeout(() => no(new Error("timeout")), 10000);
      ws.onopen = () => this.raw("phx_join", { config: { broadcast: { ack: false, self: false },
        presence: { key: "" }, postgres_changes: [], private: false } });
      ws.onmessage = (e) => {
        if (stale()) return;
        const m = JSON.parse(e.data);
        if (m.event === "phx_reply" && m.ref === "1") {
          clearTimeout(timer);
          m.payload.status === "ok" ? ok() : no(new Error("join"));
        } else if (m.event === "broadcast" && m.payload.event === "c") {
          inbox = inbox.then(() => this.receive(m.payload.payload, stale)).catch(() => {});
        }
      };
      ws.onclose = () => {
        clearTimeout(timer);
        no(new Error("closed"));
        if (!stale() && this.state === "on") this.fail("Связь прервалась");
      };
    });
  }

  raw(event, payload, topic = "realtime:" + this.keys.topic, ws = this.ws) {
    if (!ws || ws.readyState !== 1) return;
    const msg = { topic, event, payload, ref: String(this.ref++) };
    if (topic !== "phoenix") msg.join_ref = "1";
    ws.send(JSON.stringify(msg));
  }

  async receive(box, stale) {
    const p = await unseal(this.keys, box);
    if (stale() || !p || p.v !== 1 || p.d !== "pc" || p.sid !== this.sid || !(p.q > this.seen)) return;
    this.seen = p.q;
    this.heard = Date.now();
    this.onMessage(p);
  }

  tick() {
    const now = Date.now();
    if (now - this.beatAt > 25000) {
      this.beatAt = now;
      this.raw("heartbeat", {}, "phoenix");
    }
    if (now - this.heard > LOST_MS) return this.fail("Компьютер не отвечает");
    // пока кнопка мыши зажата, напоминаем о себе каждую секунду, иначе ПК её отпустит
    if (now - this.sent > (this.held.size ? 900 : KEEP_MS)) this.push(["k"]);
  }

  // Поставить событие в очередь. Соседние сдвиги складываются в один.
  push(ev) {
    if (this.state !== "on") return false;
    if (ev[0] === "b") ev[2] ? this.held.add(ev[1]) : this.held.delete(ev[1]);
    const last = this.queue.at(-1);
    if ((ev[0] === "m" || ev[0] === "s") && last && last[0] === ev[0]) {
      last[1] += ev[1];
      last[2] += ev[2];
    } else {
      this.queue.push(ev);
    }
    if (!this.flushTimer) {
      const wait = Math.max(0, FLUSH_MS - (Date.now() - this.sent));
      this.flushTimer = setTimeout(() => this.flush(), wait);
    }
    return true;
  }

  flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = 0;
    if (!this.queue.length || !this.sid) return;
    const e = this.queue.map((ev) => ev.map((x) => (typeof x === "number" ? Math.round(x * 100) / 100 : x)));
    this.queue = [];
    this.sent = Date.now();
    const payload = { v: 1, d: "phone", sid: this.sid, q: ++this.out, e };
    const { ws, keys } = this;
    this.chain = this.chain
      .then(() => seal(keys, payload))
      .then((box) => this.raw("broadcast", { type: "broadcast", event: "p", payload: box }, undefined, ws))
      .catch(() => {});
  }
}
