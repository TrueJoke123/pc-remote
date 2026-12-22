// status.js — вкладка «Состояние»: нагрузка компьютера, самые тяжёлые программы и журналы.
import { TempView } from "./temps.js";

const GB = 2 ** 30;
const num = (x, d = 1) => x.toFixed(d).replace(".", ",");
const size = (b) => (b >= GB ? num(b / GB) + " ГБ" : Math.round(b / 2 ** 20) + " МБ");
const pct = (x) => (x > 0 && x < 1 ? "<1%" : Math.round(x) + "%");

// Что нагружено сильнее всего и кто виноват. Порог у каждого свой: память и в покое занята наполовину.
export function verdict(d) {
  const gpu = d.gpu.reduce((a, g) => (g.p > (a?.p ?? -1) ? g : a), null);
  const parts = [
    { key: "c", p: d.cpu, hot: 75, text: "процессор" },
    { key: "r", p: (d.ram[0] / d.ram[1]) * 100, hot: 85, text: "оперативная память" },
    { key: "g", p: gpu ? gpu.p : 0, hot: 80, text: "видеокарта" },
    { key: null, p: d.disk[2] ?? 0, hot: 85, text: "диск" },
  ];
  const hot = parts.filter((x) => x.p >= x.hot).sort((a, b) => b.p / b.hot - a.p / a.hot)[0];
  const free = d.disk[1] - d.disk[0];
  const low = free < d.disk[1] * 0.1 ? `. На диске мало места: свободно ${size(free)}` : "";
  if (!hot) return { level: low ? "warn" : "ok", key: "c", text: "Компьютер не перегружен" + low };
  const app = hot.key && [...d.top].sort((a, b) => b[hot.key] - a[hot.key])[0];
  return { level: hot.p >= 95 ? "bad" : "warn", key: hot.key || "c",
    text: `Сильнее всего загружен${hot.key === "c" || !hot.key ? "" : "а"} ${hot.text}: ${pct(hot.p)}` +
      (app && app[hot.key] ? `. Больше всех грузит «${app.n}»` : "") + low };
}

const el = (tag, cls, text = "") => {
  const n = document.createElement(tag);
  n.className = cls;
  n.textContent = text; // только текст: названия программ и строки журнала чужие
  return n;
};

function meter(name, value, detail, warn = 75, bad = 90) {
  const box = el("div", "meter " + (value >= bad ? "bad" : value >= warn ? "warn" : "ok"));
  const head = el("div", "meter-head");
  head.append(el("b", "", name), el("strong", "", pct(value)));
  const bar = el("div", "bar"), fill = el("i", "");
  fill.style.width = Math.max(1, Math.min(100, value)) + "%";
  bar.append(fill);
  box.append(head, bar, el("span", "muted", detail));
  return box;
}

const day = (t) => new Date(t * 1000).toLocaleDateString("ru", { day: "numeric", month: "long" });
const time = (t) => new Date(t * 1000).toLocaleTimeString("ru", { hour: "2-digit", minute: "2-digit" });

export class StatusView {
  constructor({ root, send, isOpen, toast }) {
    Object.assign(this, { send, isOpen });
    this.q = (s) => root.querySelector(s);
    this.page = "load";
    this.sort = null;           // null — по тому, что нагружено сильнее
    for (const b of root.querySelectorAll("[data-page]")) b.onclick = () => this.show(b.dataset.page);
    for (const b of root.querySelectorAll("[data-sort]")) b.onclick = () => { this.sort = b.dataset.sort; this.draw(); };
    this.root = root;
    this.temps = new TempView({ root, send, toast, ask: () => this.ask() });
    this.windows([]);
    this.q(".awake-btn").onclick = () => {
      const [mode, value] = this.q(".awake select").value.split(":");
      this.send(this.awake?.on ? ["z", "off"] : value ? ["z", mode, Number(value)] : ["z", mode]);
    };
    setInterval(() => this.page === "load" && this.ask(), 3000);
    setInterval(() => this.page === "temp" && this.ask(), 10000);
  }

  show(page) {
    this.page = page;
    for (const b of this.root.querySelectorAll("[data-page]")) b.classList.toggle("sel", b.dataset.page === page);
    this.q(".st-load").hidden = page !== "load" || !this.data;
    this.q(".st-temp").hidden = page !== "temp" || !this.temps.push;
    this.q(".st-log").hidden = page === "load" || page === "temp";
    this.q(".st-log").replaceChildren();
    this.note((page === "load" && this.data) || (page === "temp" && this.temps.push) ? "" : "Загружаю…");
    this.ask();
  }

  // Список «пока работает…» собираем из открытых окон
  windows(list) {
    const select = this.q(".awake select");
    if (document.activeElement === select) return; // список открыт под пальцем
    const was = select.value, seen = new Set();
    const apps = list.filter((w) => !seen.has(w.app) && seen.add(w.app)).map((w) => ["app:" + w.id, `Пока работает «${w.app}»`]);
    select.replaceChildren(...[["on", "Пока не выключу"], ["h:1", "1 час"], ["h:3", "3 часа"], ["h:8", "8 часов"], ...apps]
      .map(([v, text]) => new Option(text, v)));
    if ([...select.options].some((o) => o.value === was)) select.value = was;
  }

  drawAwake(a) {
    this.awake = a;
    const btn = this.q(".awake-btn"), select = this.q(".awake select");
    btn.textContent = a.on ? "Выключить" : "Включить";
    btn.classList.toggle("held", a.on);
    select.disabled = a.on;
    this.q(".awake-text").textContent = !a.on ? "Работает и на заблокированном компьютере. Экран при этом гаснет."
      : (a.app ? `Не уснёт, пока работает «${a.app}».` : a.until ? `Не уснёт до ${time(a.until)}.` : "Не уснёт, пока не выключите.") +
        (a.bat ? " Подключите зарядку: от батареи Windows может всё равно усыпить." : " Крышку не закрывайте.");
  }

  note(text) {
    this.q(".st-note").textContent = text;
    this.q(".st-note").hidden = !text;
  }

  ask() {
    if (!this.isOpen() || !this.send(this.page === "temp" ? ["i", "temp", this.temps.range] : ["i", this.page])) return;
    this.wait ||= setTimeout(() => {
      this.wait = 0;
      this.note("Компьютер не прислал данные. Возможно, на нём старая версия MyPC.");
    }, 12000);
  }

  reset() {
    clearTimeout(this.wait);
    this.wait = 0;
  }

  receive(m) {
    if (m.t !== this.page) return;
    this.reset();
    if (m.err) return this.note(m.err);
    this.note("");
    if (m.t === "temp") {
      this.temps.receive(m.d);
      this.q(".st-temp").hidden = false;
    } else if (m.t === "load") {
      this.data = m.d;
      this.draw();
    } else this.drawLog(m.d);
  }

  draw() {
    const d = this.data;
    if (!d) return;
    this.q(".st-load").hidden = this.page !== "load";
    if (d.aw) this.drawAwake(d.aw);
    const v = verdict(d);
    this.q(".st-verdict").textContent = v.text;
    this.q(".st-verdict").className = "st-verdict " + v.level;
    this.q(".st-meters").replaceChildren(
      meter("Процессор", d.cpu, "все ядра вместе"),
      meter("Оперативная память", (d.ram[0] / d.ram[1]) * 100, `занято ${size(d.ram[0])} из ${size(d.ram[1])}`, 85, 95),
      ...d.gpu.map((g) => meter(g.n.replace(/\((R|TM)\)/g, ""), g.p, ["видеокарта", g.mt && `память ${size(g.m)} из ${size(g.mt)}`,
        g.t && `${g.t} °C`].filter(Boolean).join(" · "), 80, 95)),
      meter("Диск C:", d.disk[2] ?? 0, `занятость диска · свободно ${size(d.disk[1] - d.disk[0])} из ${size(d.disk[1])}`, 85, 95));
    const key = this.sort || v.key;
    for (const b of this.root.querySelectorAll("[data-sort]")) b.classList.toggle("sel", b.dataset.sort === key);
    const shown = (a) => (key === "r" ? size(a.r) : pct(a[key]));
    const top = d.top.filter((a) => a[key] > 0).sort((a, b) => b[key] - a[key]).slice(0, 8);
    this.q(".st-top").replaceChildren(...top.map((a, i) => {
      const row = el("div", "st-row");
      row.append(el("span", "st-n", i + 1), el("b", "", a.n), el("strong", "", shown(a)));
      return row;
    }));
    if (!top.length) this.q(".st-top").append(el("p", "muted", "Сейчас никто не нагружает."));
  }

  drawLog(rows) {
    let last = "";
    const out = [];
    for (const [t, level, text] of rows) {
      if (day(t) !== last) out.push(el("h3", "", (last = day(t))));
      const row = el("div", "log-row l" + level);
      row.append(el("time", "", time(t)), el("span", "", text));
      out.push(row);
    }
    if (!out.length) out.push(el("p", "muted", "Записей пока нет."));
    this.q(".st-log").replaceChildren(...out);
  }
}
