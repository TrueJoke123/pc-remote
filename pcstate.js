// pcstate.js — понятное описание состояния компьютера по последней записи, которую он оставил на сервере.
const STALE = 75;           // запись обновляется каждые 30 с; старше этого — компьютер замолчал

export function since(t, now = Date.now() / 1000) {
  const d = new Date(t * 1000), at = d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  const same = d.toDateString() === new Date(now * 1000).toDateString();
  return same ? `с ${at}` : `с ${d.toLocaleDateString("ru-RU", { day: "numeric", month: "long" })}, ${at}`;
}

// s — запись компьютера, age — сколько секунд назад сервер её получил.
// on: отвечает ли компьютер сейчас; dot — цвет точки.
export function describe(s, age, now = Date.now() / 1000) {
  const last = since(now - age, now);
  const say = (title, dot, icon, from, detail = "") => ({ title, dot, icon, since: from, detail, on: dot === "on" });
  if (s.p === "off") return say("Выключен", "none", "shutdown", last, "Или уже включён, но в Windows ещё никто не вошёл.");
  if (s.p === "restart") {
    return age < 300 ? say("Перезагружается", "wait", "restart", last)
      : say("Перезагружен", "none", "restart", last, "В Windows ещё никто не вошёл, поэтому управлять нельзя.");
  }
  if (s.p === "out") return say("Выполнен выход из Windows", "none", "key", last, "Управлять можно после входа в Windows.");
  if (s.p === "sleep") return say("Спит", "wait", "sleep", last, "С телефона не разбудить: нажмите клавишу на компьютере. Чтобы такого не было, выбирайте «Ожидание».");
  if (age > STALE) {
    if (s.s === 0) return say("Спит", "wait", "sleep", last, "Экран погас, потом компьютер перестал отвечать. Разбудить можно только на месте.");
    return say("Не отвечает", "off", "ping", last, "Пропал интернет, компьютер резко выключился или закрыта программа MyPC.");
  }
  if (s.w) return say("В ожидании", "on", "awake", since(s.lt, now), "Заблокирован, но не спит: управлять можно.");
  if (s.l && s.s === 0) return say("Заблокирован, экран выключен", "on", "lock", since(Math.max(s.lt, s.st), now));
  if (s.l) return say("Заблокирован", "on", "lock", since(s.lt, now));
  if (s.s === 0) return say("Включён, экран выключен", "on", "screen-off", since(s.st, now));
  return say("Включён", "on", "screen", "");
}
