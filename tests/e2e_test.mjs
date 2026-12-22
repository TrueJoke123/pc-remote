// Проверка «телефон → сервер → агент → ответ» без интернета, на поддельном сервере.
// Запуск из папки pc-remote:  node tests/e2e_test.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe } from "../pcstate.js";
import * as P from "../proto.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 8765;
const PY = process.platform === "win32" ? "python" : "python3";
const SERVER = `http://127.0.0.1:${PORT}`;
const KEY = "test_publishable_key_123456";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, cond) => {
  console.log((cond ? "  ✔ " : "  ✘ ") + name);
  if (!cond) failed++;
};

const secret = P.b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
const dir = mkdtempSync(join(tmpdir(), "pcr-"));
const cfgPath = join(dir, "config.json");
writeFileSync(cfgPath, JSON.stringify({ server: SERVER, key: KEY, secret, pc_name: "Тестовый ПК", shutdown_delay: 60,
  allow: ["ping", "lock", "mute", "vol_up", "vol_down", "media_play", "media_next", "media_prev", "screen_off", "standby", "wake", "sleep", "shutdown", "cancel"] }));

const server = spawn(PY, ["-I", join(root, "tests/mock_supabase.py"), String(PORT)], { stdio: "inherit" });
await sleep(700);
let agentLog = "";
const agent = spawn(PY, ["-I", join(root, "pc/agent.py")], {
  env: { ...process.env, PYTHONIOENCODING: "utf-8", PCR_CONFIG: cfgPath, PCR_DRY_RUN: "1", PCR_IDLE: "6" },
});
agent.stdout.on("data", (d) => (agentLog += d));
agent.stderr.on("data", (d) => (agentLog += d));
for (let i = 0; i < 50 && !agentLog.includes("Подключено"); i++) await sleep(100);

try {
  const keys = await P.deriveKeys(secret);

  // темы совпадают с Python
  const py = spawn(PY, ["-I", "-c",
    `import sys,json;sys.path.insert(0,${JSON.stringify(join(root, "pc"))});import agent;k=agent.derive_keys(${JSON.stringify(secret)});print(json.dumps([k['cmd_topic'],k['reply_topic'],k['mac'].hex()]))`]);
  let pyOut = "";
  py.stdout.on("data", (d) => (pyOut += d));
  await new Promise((r) => py.on("close", r));
  const [ct, rt, mac] = JSON.parse(pyOut);
  console.log("Ключи и каналы:");
  check("канал команд одинаковый в JS и Python", ct === keys.cmdTopic);
  check("канал ответов одинаковый", rt === keys.replyTopic);
  check("ключ подписи одинаковый", mac === P.toHex(keys.macKey));
  check("агент подключился к серверу", agentLog.includes("Подключено"));

  const rpc = async (name, args) => (await fetch(`${SERVER}/rest/v1/rpc/${name}`, {
    method: "POST", headers: { "Content-Type": "application/json", apikey: KEY }, body: JSON.stringify(args) })).json();
  const post = async (body, ring = true) => {
    await rpc("relay_post", { p_topic: keys.cmdTopic, p_body: body });
    if (ring) await P.knock(SERVER, KEY, keys.cmdTopic);
  };
  async function replies() {
    const rows = await rpc("relay_get", { p_topic: keys.replyTopic, p_after: 0 });
    const out = [];
    for (const row of rows) out.push(await P.verifyMessage(keys, row.body));
    return out;
  }
  async function cmd(payload, wait = 2500) {
    const body = await P.signMessage(keys, payload);
    await post(body);
    await sleep(wait);
    return { body, reply: (await replies()).find((r) => r && r.re === payload.n) };
  }

  console.log("Команды:");
  const ping = await cmd(P.makeCommand("ping"));
  check("ping: ответ пришёл и подпись верна", ping.reply && ping.reply.ok === true);
  check("ping: в ответе есть данные ПК", ping.reply && ping.reply.info && "agent" in ping.reply.info);

  const [row] = await rpc("relay_state_get", { p_topic: keys.replyTopic });
  const st = row && (await P.verifyMessage(keys, row.body));
  check("состояние ПК лежит на сервере и подписано", st && st.d === "state" && st.p === "on" && row.age < 40);
  const now = Date.now() / 1000, on = { p: "on", l: false, s: 1, lt: now, st: now };
  const title = (s, age = 5) => describe({ ...on, ...s }, age).title;
  check("состояния называются верно", title({}) === "Включён" && title({ l: true }) === "Заблокирован"
    && title({ s: 0 }) === "Включён, экран выключен" && title({ l: true, s: 0 }) === "Заблокирован, экран выключен"
    && title({ p: "sleep" }, 9999) === "Спит" && title({ p: "off" }, 99999) === "Выключен"
    && title({ p: "restart" }) === "Перезагружается" && title({ s: 0 }, 300) === "Спит" && title({}, 300) === "Не отвечает");

  const lock = await cmd(P.makeCommand("lock"));
  check("lock: «Экран заблокирован»", lock.reply && lock.reply.msg === "Экран заблокирован");

  const sb = await cmd(P.makeCommand("standby"));
  check("ожидание включается", sb.reply?.ok && sb.reply.msg.includes("ждёт команд"));
  const [r2] = await rpc("relay_state_get", { p_topic: keys.replyTopic });
  const s2 = await P.verifyMessage(keys, r2.body);
  check("телефон видит «В ожидании»", s2.w === 1 && describe(s2, r2.age).title === "В ожидании" && describe(s2, 300).title !== "В ожидании");
  const wk = await cmd(P.makeCommand("wake"));
  check("разбудить: ответ пришёл", wk.reply?.ok === true);

  const vol = await cmd(P.makeCommand("vol_up"));
  check("vol_up: вернул громкость", vol.reply && typeof vol.reply.info?.volume === "number");

  const sd = await cmd(P.makeCommand("shutdown"));
  check("shutdown: выключение через 60 с", sd.reply && sd.reply.msg.includes("60"));

  const rs = await cmd(P.makeCommand("restart"));
  check("restart отключён в config → отказ", rs.reply && rs.reply.ok === false && rs.reply.msg.includes("отключена"));

  const unk = await cmd(P.makeCommand("format_c"));
  check("неизвестная команда → отказ", unk.reply && unk.reply.ok === false);

  console.log("Защита:");
  const before = (await replies()).length;
  await post(lock.body); // повтор той же команды
  await sleep(2500);
  check("повтор старой команды не выполняется", (await replies()).length === before);

  const forged = JSON.parse(await P.signMessage(keys, P.makeCommand("lock")));
  forged.s = forged.s.replace(/^./, (c) => (c === "0" ? "1" : "0"));
  await post(JSON.stringify(forged));
  await sleep(2500);
  check("поддельная подпись игнорируется", (await replies()).length === before);

  const wrongKeys = await P.deriveKeys(P.b64urlEncode(crypto.getRandomValues(new Uint8Array(32))));
  await post(await P.signMessage(wrongKeys, P.makeCommand("lock")));
  await sleep(2500);
  check("команда с чужим ключом игнорируется", (await replies()).length === before);

  const old = P.makeCommand("lock");
  old.t -= 300;
  await cmd(old);
  check("команда 5-минутной давности игнорируется", (await replies()).length === before);

  const fromPc = { ...P.makeCommand("lock"), d: "pc" };
  await cmd(fromPc);
  check("сообщение «от ПК» не принимается как команда", (await replies()).length === before);

  for (let i = 0; i < 20; i++) await post(await P.signMessage(keys, P.makeCommand("ping")));
  await sleep(6000);
  const all = await replies();
  check("ограничение частоты срабатывает", all.some((r) => r && r.msg && r.msg.includes("Слишком много")));
  check("все ответы ПК подписаны верно", all.every((r) => r && r.d === "pc"));

  const badKey = await fetch(`${SERVER}/rest/v1/rpc/relay_last`, { method: "POST", headers: { apikey: "wrong" }, body: "{}" });
  check("без ключа Supabase ящик не открывается", badKey.status === 401);

  console.log("PIN-код на телефоне:");
  const box = await P.lockSecret(secret, "4821");
  check("верный PIN открывает ключ", (await P.unlockSecret(box, "4821")) === secret);
  check("неверный PIN не открывает", (await P.unlockSecret(box, "0000")) === null);
} finally {
  agent.kill();
  server.kill();
}
console.log(failed ? `\nОшибок: ${failed}` : "\nВсё в порядке.");
if (failed) console.log("\nЖурнал агента:\n" + agentLog);
process.exit(failed ? 1 : 0);
