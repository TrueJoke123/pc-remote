// Проверка быстрого канала (мышь и окна) на поддельном сервере, без настоящих движений мыши.
// Запуск:  node tests/live_test.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as P from "../proto.js";
import { verdict } from "../status.js";
import { Live, deriveLiveKeys, seal } from "../live.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const PY = process.platform === "win32" ? "python" : "python3";
const PORT = 8766, SERVER = `http://127.0.0.1:${PORT}`, KEY = "test_publishable_key_123456";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, cond) => { console.log((cond ? "  ✔ " : "  ✘ ") + name); if (!cond) failed++; };
async function until(fn, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (fn()) return true;
  return false;
}

const secret = P.b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
const cfgPath = join(mkdtempSync(join(tmpdir(), "pcr-")), "config.json");
// список команд как в config.json от версии 1.0, без «live»
writeFileSync(cfgPath, JSON.stringify({ server: SERVER, key: KEY, secret, allow: ["ping"] }));

const server = spawn(PY, ["-I", join(root, "tests/mock_supabase.py"), String(PORT)], { stdio: "inherit" });
await sleep(700);
let log = "";
const agent = spawn(PY, ["-I", join(root, "pc/agent.py")],
  { env: { ...process.env, PYTHONIOENCODING: "utf-8", PCR_CONFIG: cfgPath, PCR_DRY_RUN: "1" } });
agent.stdout.on("data", (d) => (log += d));
agent.stderr.on("data", (d) => (log += d));

const load = (cpu, ram, gpu, free = 50) => ({ cpu, ram: [ram, 100], gpu: [{ n: "A", p: 0 }, { n: "B", p: gpu }], disk: [100 - free, 100, 5],
  top: [{ n: "Счёт", c: 60, r: 5, g: 0 }, { n: "Игра", c: 9, r: 50, g: 90 }] });
check("вывод: виновник назван верно", verdict(load(90, 50, 10)).text.includes("процессор: 90%. Больше всех грузит «Счёт»") &&
  verdict(load(20, 50, 97)).text.includes("видеокарта: 97%. Больше всех грузит «Игра»") &&
  verdict(load(20, 96, 10)).key === "r" && verdict(load(20, 50, 10)).level === "ok" && verdict(load(5, 5, 5, 4)).text.includes("мало места"));

try {
  await until(() => log.includes("Подключено"));
  const saved = JSON.parse(readFileSync(cfgPath, "utf8"));
  check("старый config.json: добавлены новые команды", saved.allow.join() === "ping,live,camera,screen,standby,wake" && saved.secret === secret);

  const keys = await P.deriveKeys(secret);
  const rpc = async (name, args) => (await fetch(`${SERVER}/rest/v1/rpc/${name}`, {
    method: "POST", headers: { "Content-Type": "application/json", apikey: KEY }, body: JSON.stringify(args) })).json();
  const got = [], states = [];
  const live = new Live({
    secret, server: SERVER, apiKey: KEY,
    async requestSession() {
      const cmd = P.makeCommand("live");
      await rpc("relay_post", { p_topic: keys.cmdTopic, p_body: await P.signMessage(keys, cmd) });
      P.knock(SERVER, KEY, keys.cmdTopic);
      for (let i = 0; i < 40; i++, await sleep(200)) {
        for (const row of await rpc("relay_get", { p_topic: keys.replyTopic, p_after: 0 })) {
          const r = await P.verifyMessage(keys, row.body);
          if (r?.re === cmd.n) return r.ok ? { sid: r.info.sid } : { error: r.msg };
        }
      }
      return null;
    },
    onState: (s, t) => states.push(s + t),
    onMessage: (m) => got.push(m),
  });
  live.start();
  check("канал открылся", await until(() => live.state === "on", 15000));

  live.push(["w"]);
  check("список окон пришёл, кириллица цела", await until(() => got.some((m) => m.w?.[0].app === "Блокнот")));
  live.push(["a", 102, "focus"]);
  check("действие с окном выполнено", await until(() => got.some((m) => m.ok && m.msg.includes("focus: Google Chrome"))));
  live.push(["a", 999, "close"]);
  check("чужой номер окна → отказ", await until(() => got.some((m) => m.ok === false)));

  live.push(["i", "load"]);
  live.push(["i", "app"]);
  live.push(["i", "pc"]);
  live.push(["i", "../config.json"]);
  const st = (t) => got.find((m) => m.st?.t === t)?.st;
  check("нагрузка: процессор, память и программы", await until(() => st("load")) && st("load").d?.ram[1] > 0 &&
    st("load").d.cpu >= 0 && st("load").d.cpu <= 100 && st("load").d.top.length > 0);
  check("журнал приложения читается", await until(() => st("app")) && st("app").d?.some((r) => r[2].includes("Быстрый канал открыт")));
  check("журнал ноутбука читается", await until(() => st("pc")) && Array.isArray(st("pc").d));
  const aw = () => got.findLast((m) => m.aw && m.msg)?.aw;
  live.push(["z", "h", 3]);
  check("не давать уснуть: на 3 часа", await until(() => aw()?.on && Math.abs(aw().until - Date.now() / 1000 - 10800) < 10));
  live.push(["z", "off"]);
  check("не давать уснуть: выключается", await until(() => aw()?.on === false));
  live.push(["z", "h", -1]);
  check("не давать уснуть: неверное время → отказ", await until(() => got.some((m) => m.msg === "Неверное время" && m.ok === false)));
  live.push(["v", 1, 1, 77]);
  check("камера: предложение связи пришло", await until(() => got.some((m) => m.cam?.t === "offer" && m.cam.id === 77)));
  live.push(["v", 0, 0, 0]);
  check("камера выключается", await until(() => log.includes("Трансляция остановлена")));

  live.push(["d", 88]);
  live.push(["p", 1]);
  check("экран: предложение связи пришло", await until(() => got.some((m) => m.cam?.t === "offer" && m.cam.id === 88)) && log.includes("Трансляция: экран"));
  check("место курсора приходит для увеличения", await until(() => got.some((m) => m.p?.length === 2)));
  live.push(["v", 0, 0, 0]);
  live.push(["t", "Привет, мир 🙂"]);
  live.push(["t", "я".repeat(501)]);
  live.push(["y", "enter"]);
  live.push(["y", "format"]);
  check("текст и клавиши доходят, слишком длинный текст отброшен", await until(() => log.includes('["y", "format"]')) &&
    log.includes('["t", "\\u041f') && log.includes("неверный текст"));

  live.push(["i", "temp", "h"]);
  check("температура приходит вместе с ключом уведомлений", await until(() => got.some((m) => m.st?.t === "temp" && m.st.d?.s.cpu.now === 61 && m.st.d.push.key.length === 87)));
  live.push(["n", "on", "https://example.com/x", "AA", "AA"]);
  check("чужой адрес уведомлений отклонён", await until(() => got.some((m) => m.ok === false && m.msg?.includes("не подходит"))));

  await sleep(100);
  log = "";
  for (let i = 0; i < 50; i++) { live.push(["m", 2, -1]); await sleep(5); }
  live.push(["c", "r"]);
  await until(() => log.includes('["c", "r"]'));
  const moves = [...log.matchAll(/\["m", (-?[\d.]+), (-?[\d.]+)\]/g)];
  check(`сдвиги сложены в пачки (${moves.length}) без потерь`, moves.length < 20 &&
    moves.reduce((s, m) => s + +m[1], 0) === 100 && moves.reduce((s, m) => s + +m[2], 0) === -50);

  console.log("Защита:");
  const lk = await deriveLiveKeys(secret);
  const inject = (box) => live.raw("broadcast", { type: "broadcast", event: "p", payload: box });
  const msg = (extra) => ({ v: 1, d: "phone", sid: live.sid, q: live.out + 1000, e: [["c", "l"]], ...extra });
  log = "";
  inject(await seal(lk, msg({ q: 1 })));
  inject(await seal(lk, msg({ sid: "0".repeat(32) })));
  inject(await seal(lk, msg({ d: "pc" })));
  inject(await seal(await deriveLiveKeys(P.b64urlEncode(crypto.getRandomValues(new Uint8Array(32)))), msg({})));
  const forged = await seal(lk, msg({}));
  forged.c = (forged.c[0] === "A" ? "B" : "A") + forged.c.slice(1);
  inject(forged);
  await sleep(800);
  check("повтор, чужой сеанс, чужой ключ и подделка отброшены", !log.includes("[проба]"));
  inject(await seal(lk, msg({ q: ++live.out, e: [["m", "x", 1], ["m", null, 1], ["zzz"], 5, ["c", "l"]] })));
  check("кривые события не роняют канал", await until(() => log.includes('["c", "l"]')));

  live.stop();
  check("после закрытия телефона канал закрывается", await until(() => log.includes("Быстрый канал закрыт")));
  live.start();
  check("канал открывается снова", await until(() => live.state === "on", 15000));
  live.stop();
} finally {
  agent.kill();
  server.kill();
}
console.log(failed ? `\nОшибок: ${failed}\n${log}` : "\nВсё в порядке.");
process.exit(failed ? 1 : 0);
