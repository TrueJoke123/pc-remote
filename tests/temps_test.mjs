// Температура и уведомления: перегрев, история, шифрование. Запуск: node tests/temps_test.mjs
import { spawnSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { summary, duration, level } from "../temps.js";

const pc = join(dirname(fileURLToPath(import.meta.url)), "../pc");
const S = crypto.subtle, enc = new TextEncoder();
const b64 = (b) => Buffer.from(b).toString("base64url"), unb64 = (s) => new Uint8Array(Buffer.from(s, "base64url"));
let failed = 0;
const check = (name, cond) => { console.log((cond ? "  ✔ " : "  ✘ ") + name); if (!cond) failed++; };

const s = (now, over = 0) => ({ now, lim: 95, avg: 60, max: 99, over, p: [] });
check("вывод о температуре", summary({ r: "h", s: { cpu: s(97, 60) } }).level === "bad" && summary({ r: "d", s: { cpu: s(60, 600) } }).text.includes("процессор, 10 мин") &&
  summary({ r: "w", s: { cpu: s(60), gpu: s(null) } }).level === "ok" && duration(3700) === "1 ч 2 мин" && level(90, 95) === "warn");

const py = `
import sys, json, tempfile, os
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import temps, push
def ok(name, cond): print(("  ✔ " if cond else "  ✘ ") + name)
said = []
d = tempfile.mkdtemp()
new = lambda: temps.Watch(d, lambda *a: said.append(a), blame=lambda k: "Игра")
w = new(); t = 1800000000
def feed(v, n, key="cpu"):
    global t
    for _ in range(n): t += 10; w.add({key: v}, t)
feed(60, 6); feed(96, 2); feed(60, 1)
ok("короткий скачок не тревожит", not said)
feed(96, 3)
ok("перегрев 30 секунд: одно уведомление с виновником", len(said) == 1 and "96" in said[0][0] and "Игра" in said[0][1])
feed(97, 10); feed(92, 2); feed(96, 5)
ok("пока не остыл, не повторяет", len(said) == 1)
feed(60, 3); feed(100, 1)
ok("новый перегрев сразу после прошлого: записан, но без второго уведомления", len(said) == 1 and len(w.events) == 2)
feed(60, 70); feed(99, 1)
ok("резкий скачок через 10 минут: уведомляет с первого замера", len(said) == 2)
feed(71, 3, "disk")
ok("у диска своя норма", len(said) == 3 and "диск" in said[2][0])
v = w.view("h", t)
ok("итоги за час", v["s"]["cpu"]["max"] == 100 and v["s"]["cpu"]["over"] == 220 and len(v["s"]["cpu"]["p"]) == 60 and len(v["ev"]) == 4)
w._save(); w = new()
ok("история переживает перезапуск", w.view("d", t)["s"]["cpu"]["max"] == 100 and len(w.events) == 4)
ok("размер ответа за неделю", len(json.dumps(w.view("w", t))) < 20000 and w.view("мусор", t)["r"] == "мусор")
p = push.Push(d, "s1"); p.notify = lambda *a: None
key, auth = push.b64(push.public(push.new_key())), push.b64(b"a" * 16)
bad = [p.add(e, key, auth)[0] for e in ("http://fcm.googleapis.com/x", "https://127.0.0.1/x", "https://evilpush.apple.com.ru/x", "https://fcm.googleapis.com:22/x", 5)]
ok("чужие адреса уведомлений отвергнуты", not any(bad))
ok("настоящий адрес принят и сохранён", p.add("https://fcm.googleapis.com/fcm/send/1", key, auth)[0] and len(push.Push(d, "s1").subs) == 1)
ok("после смены секрета список пуст", not push.Push(d, "s2").subs)
`;
const r = spawnSync("python", ["-I", "-c", py, pc], { encoding: "utf8", env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
console.log(r.stdout + r.stderr);
if (r.status || r.stdout.includes("✘") || !r.stdout.includes("✔")) failed++;

// Уведомление принимает «телефон»: проверяет подпись отправителя и расшифровывает текст
const phone = await S.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
const pub = new Uint8Array(await S.exportKey("raw", phone.publicKey)), auth = crypto.getRandomValues(new Uint8Array(16));
const mac = async (key, ...data) => new Uint8Array(await S.sign("HMAC",
  await S.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), Buffer.concat(data)));
const seen = await new Promise((done) => {
  const server = createServer((req, res) => {
    const parts = [];
    req.on("data", (c) => parts.push(c)).on("end", () => { res.writeHead(201).end(); server.close(); done({ h: req.headers, body: new Uint8Array(Buffer.concat(parts)) }); });
  }).listen(0, "127.0.0.1", () => {
    const sub = JSON.stringify({ e: `http://127.0.0.1:${server.address().port}/x`, p: b64(pub), a: b64(auth) });
    spawn("python", ["-I", "-c", `import sys,json; sys.dont_write_bytecode=True; sys.path.insert(0,sys.argv[1]); import push; push.deliver(push.new_key(), json.loads(sys.argv[2]), {"title":"Привет"})`, pc, sub], { stdio: "inherit" });
  });
  setTimeout(() => done(null), 15000);
});
if (seen) {
  const [, jwt, k] = seen.h.authorization.match(/^vapid t=(.+), k=(.+)$/), [a, b, sig] = jwt.split(".");
  const vk = await S.importKey("raw", unb64(k), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const claims = JSON.parse(Buffer.from(b, "base64url"));
  check("подпись отправителя верна", (await S.verify({ name: "ECDSA", hash: "SHA-256" }, vk, unb64(sig), enc.encode(a + "." + b))) && claims.aud === "http://" + seen.h.host);
  const salt = seen.body.slice(0, 16), from = seen.body.slice(21, 86), one = new Uint8Array([1]);
  const shared = new Uint8Array(await S.deriveBits({ name: "ECDH", public: await S.importKey("raw", from, { name: "ECDH", namedCurve: "P-256" }, false, []) }, phone.privateKey, 256));
  const ikm = await mac(await mac(auth, shared), enc.encode("WebPush: info\0"), pub, from, one), prk = await mac(salt, ikm);
  const cek = (await mac(prk, enc.encode("Content-Encoding: aes128gcm\0"), one)).slice(0, 16), iv = (await mac(prk, enc.encode("Content-Encoding: nonce\0"), one)).slice(0, 12);
  const text = await S.decrypt({ name: "AES-GCM", iv }, await S.importKey("raw", cek, "AES-GCM", false, ["decrypt"]), seen.body.slice(86)).then((x) => Buffer.from(x).toString(), () => "");
  check("телефон расшифровал текст", text === '{"title": "Привет"}\u0002');
} else check("уведомление дошло", false);
console.log(failed ? `Ошибок: ${failed}` : "Всё в порядке.");
process.exit(failed ? 1 : 0);
