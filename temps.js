// temps.js — страница «Температура»: сейчас, графики, итоги и уведомления о перегреве.
const NATIVE = globalThis.MyPCPush;   // приложение из MyPC.apk: уведомления показывает само
const NAMES = { cpu: "Процессор", gpu: "Видеокарта", disk: "Диск" };
const SPAN = { h: "За час", d: "За сутки", w: "За неделю" };
const NS = "http://www.w3.org/2000/svg";
const W = 320, H = 96, TOP = 6, BOTTOM = 80, LOW = 20, HIGH = 105;   // место графика и шкала в градусах

const el = (tag, cls, text = "") => {
  const n = document.createElement(tag);
  n.className = cls;
  n.textContent = text;
  return n;
};
const svg = (tag, attrs, text) => {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (text !== undefined) n.textContent = text;
  return n;
};
const clock = (t) => new Date(t * 1000).toLocaleTimeString("ru", { hour: "2-digit", minute: "2-digit" });
const date = (t) => new Date(t * 1000).toLocaleDateString("ru", { day: "numeric", month: "short" });

export function duration(s) {
  if (s < 60) return "меньше минуты";
  const m = Math.round(s / 60);
  return m < 60 ? `${m} мин` : `${Math.floor(m / 60)} ч${m % 60 ? ` ${m % 60} мин` : ""}`;
}

// Норма общая с программой на компьютере: предел присылает она.
export const level = (v, lim) => (v >= lim ? "bad" : v >= lim - 7 ? "warn" : "ok");

export function summary(d) {
  const hot = Object.entries(d.s).filter(([, s]) => s.now != null && s.now >= s.lim).map(([k]) => NAMES[k].toLowerCase());
  if (hot.length) return { level: "bad", text: `Сейчас выше нормы: ${hot.join(", ")}. Закройте тяжёлые программы и проверьте, не закрыты ли решётки ноутбука.` };
  const over = Object.entries(d.s).filter(([, s]) => s.over > 0).sort((a, b) => b[1].over - a[1].over)[0];
  if (over) return { level: "warn", text: `Сейчас в норме. ${SPAN[d.r]} выше нормы: ${NAMES[over[0]].toLowerCase()}, ${duration(over[1].over)}.` };
  return { level: "ok", text: `Температура в норме. ${SPAN[d.r]} перегрева не было.` };
}

const y = (v) => BOTTOM - ((Math.max(LOW, Math.min(HIGH, v)) - LOW) / (HIGH - LOW)) * (BOTTOM - TOP);

function chart(d, s, read) {
  const n = s.p.length, x = (i) => (i / (n - 1)) * W;
  const box = svg("svg", { viewBox: `0 0 ${W} ${H}`, class: "t-chart", role: "img", "aria-label": `Среднее ${s.avg} °C, максимум ${s.max} °C` });
  for (const v of [40, 60, 80]) box.append(svg("line", { x1: 0, x2: W, y1: y(v), y2: y(v), class: "t-grid" }));
  // Пропуски (компьютер спал или был выключен) не соединяем
  let run = [];
  const flush = () => {
    if (!run.length) return;
    if (run.length === 1) box.append(svg("circle", { cx: x(run[0]), cy: y(s.p[run[0]][0]), r: 2, class: "t-dot" }));
    else {
      const avg = run.map((i) => `${x(i).toFixed(1)},${y(s.p[i][0]).toFixed(1)}`);
      const max = run.map((i) => `${x(i).toFixed(1)},${y(s.p[i][1]).toFixed(1)}`);
      box.append(svg("polygon", { points: [...max, ...avg.slice().reverse()].join(" "), class: "t-band" }),
        svg("polyline", { points: avg.join(" "), class: "t-line" }));
    }
    run = [];
  };
  s.p.forEach((p, i) => (p ? run.push(i) : flush()));
  flush();
  box.append(svg("line", { x1: 0, x2: W, y1: y(s.lim), y2: y(s.lim), class: "t-limit" }));
  for (const v of [40, 80]) box.append(svg("text", { x: 0, y: y(v) - 2, class: "t-label" }, v + "°"));
  const mark = (i) => (d.r === "w" ? date : clock)(d.t0 + i * d.step);
  box.append(svg("text", { x: 0, y: H - 3, class: "t-label" }, mark(0)),
    svg("text", { x: W / 2, y: H - 3, class: "t-label", "text-anchor": "middle" }, mark(Math.floor(n / 2))),
    svg("text", { x: W, y: H - 3, class: "t-label", "text-anchor": "end" }, "сейчас"));
  const cross = svg("line", { x1: 0, x2: 0, y1: TOP, y2: BOTTOM, class: "t-cross", visibility: "hidden" });
  box.append(cross);
  const move = (e) => {
    const r = box.getBoundingClientRect();
    const i = Math.max(0, Math.min(n - 1, Math.round(((e.clientX - r.left) / r.width) * (n - 1))));
    const t = d.t0 + i * d.step, p = s.p[i];
    cross.setAttribute("x1", x(i));
    cross.setAttribute("x2", x(i));
    cross.setAttribute("visibility", "visible");
    read(`${d.r === "h" ? "" : date(t) + ", "}${clock(t)}: ` + (p ? `${p[0]} °C, максимум ${p[1]} °C` : "нет данных"));
  };
  const leave = () => {
    cross.setAttribute("visibility", "hidden");
    read("");
  };
  box.onpointerdown = box.onpointermove = move;
  box.onpointerleave = box.onpointercancel = box.onpointerup = leave;
  return box;
}

export class TempView {
  constructor({ root, send, ask, toast }) {
    Object.assign(this, { send, ask, toast });
    this.q = (s) => root.querySelector(s);
    this.range = "h";
    for (const b of root.querySelectorAll("[data-range]")) {
      b.onclick = () => {
        this.range = b.dataset.range;
        for (const o of root.querySelectorAll("[data-range]")) o.classList.toggle("sel", o === b);
        this.ask();
      };
    }
    // Пока палец на графике, не перерисовываем его
    this.touching = false;
    root.addEventListener("pointerdown", (e) => (this.touching = !!e.target.closest(".t-chart")));
    for (const type of ["pointerup", "pointercancel"]) addEventListener(type, () => (this.touching = false));
    this.q(".push-btn").onclick = () => this.toggle();
  }

  receive(d) {
    if (d.r !== this.range || this.touching) return;
    const v = summary(d);
    this.q(".t-verdict").textContent = v.text;
    this.q(".t-verdict").className = "t-verdict st-verdict " + v.level;
    this.q(".t-cards").replaceChildren(...Object.keys(NAMES).filter((k) => d.s[k]).map((k) => {
      const s = d.s[k], card = el("div", "meter " + (s.now == null ? "" : level(s.now, s.lim)));
      const head = el("div", "meter-head");
      head.append(el("b", "", NAMES[k]), el("strong", "t-now", s.now == null ? (k === "gpu" ? "спит" : "нет данных") : Math.round(s.now) + " °C"));
      const total = s.avg == null ? "Данных пока нет" : `Среднее ${s.avg} °C · максимум ${s.max} °C · норма до ${s.lim} °C`;
      const line = el("span", "muted", total);
      card.append(head);
      if (s.avg != null) card.append(chart(d, s, (text) => (line.textContent = text || total)));
      card.append(line);
      return card;
    }));
    const fans = d.fans.filter((x) => x >= 0);
    this.q(".t-fans").textContent = fans.length ? `Вентиляторы: ${fans.join(" и ")} об/мин` : "";
    this.q(".t-events").replaceChildren(...(d.ev.length ? d.ev.map((e) => {
      const row = el("div", "log-row");
      row.append(el("time", "", `${date(e.t)} ${clock(e.t)}`), el("span", "",
        `${NAMES[e.k]}: до ${Math.round(e.max)} °C, ${e.on ? "продолжается" : duration(e.end - e.t)}${e.app ? `. Грузил «${e.app}»` : ""}`));
      return row;
    }) : [el("p", "muted", "Перегрева не было.")]));
    this.push = d.push;
    this.drawPush();
  }

  // ---- уведомления

  problem() {
    if (NATIVE) return "";
    const ios = /iPhone|iPad/.test(navigator.userAgent);
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
      return navigator.userAgent.includes("; wv)") ? "Эта версия приложения не умеет показывать уведомления. Установите новый MyPC.apk." : ios ? "На iPhone уведомления работают только с экрана «Домой»: откройте сайт в Safari, нажмите «Поделиться» → «На экран „Домой“» и запустите приложение оттуда."
        : "Этот браузер не умеет показывать уведомления. Откройте страницу в Chrome.";
    }
    return Notification.permission === "denied" ? "Уведомления запрещены в настройках телефона. Разрешите их для «Мой ПК» и откройте приложение снова." : "";
  }

  // {endpoint, p256dh, auth} или null
  async subscription() {
    if (NATIVE) {
      const s = JSON.parse(NATIVE.state());
      return s.endpoint && s.allowed && s.vapid === this.push?.key ? s : null;
    }
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = Notification.permission === "granted" && (await reg?.pushManager.getSubscription());
    return sub ? { endpoint: sub.endpoint, ...sub.toJSON().keys } : null;
  }

  async drawPush() {
    const bad = this.problem(), btn = this.q(".push-btn"), text = this.q(".push-text");
    btn.disabled = !!bad || !this.push || !!this.busy;
    this.on = false;
    if (!bad) {
      const sub = await this.subscription().catch(() => null);
      const id = sub && [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sub.endpoint)))]
        .map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
      this.on = !!id && !!this.push?.ids.includes(id);
      // Телефон сменил адрес: сообщаем компьютеру новый
      if (id && NATIVE && this.push && !this.on && this.told !== sub.endpoint && this.tell(sub)) this.told = sub.endpoint;
    }
    btn.textContent = this.on ? "Выключить" : "Включить";
    btn.classList.toggle("held", this.on);
    text.textContent = bad || (this.on ? "Включены на этом телефоне. Приходят, даже когда приложение закрыто."
      : "Телефон сразу сообщит, если температура поднимется выше нормы.");
  }

  async toggle() {
    if (this.busy) return;
    this.busy = true;
    this.q(".push-btn").disabled = true;
    try {
      if (this.on) {
        const sub = await this.subscription();
        if (sub && this.send(["n", "off", sub.endpoint])) await forgetPush();
        return;
      }
      if (NATIVE) {
        const error = await new Promise((done) => {
          addEventListener("native-push", (e) => done(e.detail), { once: true });
          NATIVE.subscribe(this.push.key);
        });
        if (error) throw new Error(error);
        const s = await this.subscription();
        if (!s) throw new Error("разрешите уведомления для «Мой ПК» в настройках телефона");
        this.told = s.endpoint;
        if (!this.tell(s)) this.toast("Нет связи с компьютером, попробуйте ещё раз", "bad");
        return;
      }
      if ((await Notification.requestPermission()) !== "granted") return this.toast("Телефон не разрешил уведомления", "bad");
      const reg = await navigator.serviceWorker.ready;
      await (await reg.pushManager.getSubscription())?.unsubscribe(); // старая могла быть с другим ключом
      const raw = atob(this.push.key.replace(/-/g, "+").replace(/_/g, "/"));
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(raw, (c) => c.charCodeAt(0)) });
      if (!this.tell({ endpoint: sub.endpoint, ...sub.toJSON().keys })) this.toast("Нет связи с компьютером, попробуйте ещё раз", "bad");
    } catch (e) {
      this.toast("Не удалось включить уведомления: " + e.message, "bad");
    } finally {
      this.busy = false;
      this.drawPush();
    }
  }

  tell(s) {
    return this.send(["n", "on", s.endpoint, s.p256dh, s.auth]);
  }

  pushChanged(state) {
    this.push = state;
    this.drawPush();
  }
}

// Забыли компьютер — уведомления от него больше не нужны
export async function forgetPush() {
  try {
    if (NATIVE) return NATIVE.unsubscribe();
    const reg = await navigator.serviceWorker.getRegistration();
    await (await reg?.pushManager?.getSubscription())?.unsubscribe();
  } catch {}
}
