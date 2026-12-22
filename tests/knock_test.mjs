// Экономный режим: телефон «звонит» после команды, а агент проверяет ящик редко. Запуск: node tests/knock_test.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as P from "../proto.js";

const root = join(dirname(fileURLToPath(import.meta.url)), ".."), PY = process.platform === "win32" ? "python" : "python3";
const PORT = 8791, SERVER = `http://127.0.0.1:${PORT}`, KEY = "test_publishable_key_123456", IDLE = 6;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, more = "") => { console.log(`${ok ? "✔" : "✘"} ${name} ${more}`); if (!ok) failed++; };

const secret = P.b64urlEncode(crypto.getRandomValues(new Uint8Array(32))), keys = await P.deriveKeys(secret);
const cfgPath = join(mkdtempSync(join(tmpdir(), "mypc-knock-")), "config.json");
writeFileSync(cfgPath, JSON.stringify({ server: SERVER, key: KEY, secret, pc_name: "Тест", allow: ["ping"], allow_v: 5 }));
const server = spawn(PY, ["-I", join(root, "tests/mock_supabase.py"), String(PORT)], { stdio: "inherit" });
await sleep(700);
let log = "";
const agent = spawn(PY, ["-I", join(root, "pc/agent.py")], { env: { ...process.env, PYTHONIOENCODING: "utf-8", PCR_CONFIG: cfgPath, PCR_DRY_RUN: "1", PCR_IDLE: String(IDLE) } });
agent.stdout.on("data", (d) => (log += d));
agent.stderr.on("data", (d) => (log += d));
const rpc = async (name, args = {}) => (await fetch(`${SERVER}/rest/v1/rpc/${name}`, {
  method: "POST", headers: { "Content-Type": "application/json", apikey: KEY }, body: JSON.stringify(args) })).json();
// Отправить ping и вернуть, через сколько мс пришёл ответ
async function ping(ring) {
  const cmd = P.makeCommand("ping"), body = await P.signMessage(keys, cmd), t = Date.now();
  await rpc("relay_post", { p_topic: keys.cmdTopic, p_body: body });
  if (ring) await P.knock(SERVER + "/", KEY, keys.cmdTopic);
  while (Date.now() - t < 12000) {
    for (const r of await rpc("relay_get", { p_topic: keys.replyTopic, p_after: 0 }))
      if ((await P.verifyMessage(keys, r.body))?.re === cmd.n) return Date.now() - t;
    await sleep(50);
  }
  return Infinity;
}
try {
  for (let i = 0; i < 80 && !log.includes("Звонок подключён"); i++) await sleep(100);
  check("звонок подключается", log.includes("Звонок подключён"));
  await sleep(500);
  const a = (await rpc("count")).relay_get;
  await sleep(IDLE * 2000 + 1000);
  const n = (await rpc("count")).relay_get - a;
  check("в покое ящик проверяется редко", n >= 1 && n <= 3, `(${n} за ${IDLE * 2 + 1} с, раньше было бы 8)`);
  let ms = await ping(true);
  check("со звонком ответ сразу", ms < 1500, `(${ms} мс)`);
  check("обычная команда не включает частый режим", !log.includes("без звонка"));
  await sleep(700);
  ms = await ping(false);
  check("без звонка команда тоже выполняется", ms < IDLE * 1000 + 1500, `(${ms} мс)`);
  await sleep(3500);
  check("и агент переходит на частые проверки", log.includes("без звонка"));
  ms = await ping(false);
  check("следующая без звонка уже быстрая", ms < 3000, `(${ms} мс)`);
  const joins = () => log.split("Звонок подключён").length - 1;
  const was = joins();
  await rpc("drop");
  await sleep(300);
  check("обрыв замечен", log.includes("Звонок отключился"));
  ms = await ping(false);
  check("при обрыве команда доходит", ms < 3000, `(${ms} мс)`);
  for (let i = 0; i < 60 && joins() === was; i++) await sleep(100);
  check("звонок подключается снова", joins() === was + 1);
} finally {
  agent.kill();
  server.kill();
}
console.log(failed ? `\nОшибок: ${failed}\n${log}` : "\nВсё в порядке.");
process.exit(failed ? 1 : 0);
