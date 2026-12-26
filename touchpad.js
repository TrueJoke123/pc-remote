// touchpad.js — жесты тачпада. Превращает касания в события для компьютера.
const TAP_MS = 250;       // касание короче — это нажатие
const TAP_MOVE = 8;       // сдвиг меньше стольких точек — палец не двигался
const DOUBLE_MS = 200;    // сколько ждать второго касания
const PINCH = 22;         // пальцы разошлись или сошлись на столько точек — это увеличение
const SCROLL = 12;        // пальцы сдвинулись вместе — это прокрутка

export function initTouchpad(pad, buttons, send, getSpeed, view) {
  const pts = new Map();
  let startT = 0, path = 0, fingers = 0;
  let tapTimer = 0;       // первое касание ждёт второго
  let second = false;     // это второе касание подряд
  let dragging = false;
  let two = null;         // жест двумя пальцами: { mode, d, x, y }

  const pair = () => {
    const [a, b] = [...pts.values()];
    return { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  };

  const click = (name) => {
    if (send(["c", name]) && navigator.vibrate) navigator.vibrate(10);
  };

  pad.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    try { pad.setPointerCapture(e.pointerId); } catch {}
    if (!pts.size) {
      startT = e.timeStamp;
      path = 0;
      fingers = 0;
      second = tapTimer !== 0;
      clearTimeout(tapTimer);
      tapTimer = 0;
    }
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY, t: e.timeStamp });
    fingers = Math.max(fingers, pts.size);
    if (pts.size === 2 && !two) two = { mode: view.canZoom() ? "" : "scroll", ...pair() };
    pad.classList.add("touch");
  });

  pad.addEventListener("pointermove", (e) => {
    const p = pts.get(e.pointerId);
    if (!p) return;
    const [dx, dy] = view.move(e.clientX - p.x, e.clientY - p.y), dist = Math.hypot(dx, dy);
    const dt = Math.max(1, e.timeStamp - p.t);
    Object.assign(p, { x: e.clientX, y: e.clientY, t: e.timeStamp });
    path += dist;
    if (path < TAP_MOVE) return;
    if (fingers === 1) {
      if (second && !dragging) {   // коснулись дважды и повели — перетаскивание
        dragging = true;
        send(["b", "l", 1]);
        pad.classList.add("drag");
      }
      const gain = getSpeed() * (1 + Math.min(dist / dt, 2) * 0.8); // быстрый жест двигает дальше
      send(["m", dx * gain, dy * gain]);
    } else if (fingers === 2 && pts.size === 2) {
      const now = pair();
      if (!two.mode) {
        const spread = Math.abs(now.d - two.d), shift = Math.hypot(now.x - two.x, now.y - two.y);
        if (spread > PINCH && spread > shift) two = { mode: "zoom", ...now };
        else if (shift > SCROLL && shift > spread) two.mode = "scroll";
      } else if (two.mode === "zoom") {
        const [sx, sy] = view.move(now.x - two.x, now.y - two.y);
        view.pinch(now.d / Math.max(1, two.d), view.point(now.x, now.y), sx, sy);
        Object.assign(two, now);
      } else send(["s", dx * 1.5, dy * 1.5]);
    }
  });

  const up = (e) => {
    if (!pts.delete(e.pointerId) || pts.size) return;
    pad.classList.remove("touch", "drag");
    if (two?.mode === "zoom") view.pinchEnd();
    two = null;
    const tap = e.type === "pointerup" && path < TAP_MOVE && e.timeStamp - startT < TAP_MS;
    if (dragging) {
      dragging = false;
      send(["b", "l", 0]);
    } else {
      if (second) click("l");      // первое касание, которое ждало
      if (tap && fingers === 2) click("r");
      else if (tap && fingers === 1) {
        if (second) click("l");
        else tapTimer = setTimeout(() => { tapTimer = 0; click("l"); }, DOUBLE_MS);
      }
    }
    second = false;
  };
  pad.addEventListener("pointerup", up);
  pad.addEventListener("pointercancel", up);
  pad.addEventListener("contextmenu", (e) => e.preventDefault());

  // Кнопки: можно держать одним пальцем и вести другим по тачпаду
  for (const b of buttons) {
    const name = b.dataset.mouse;
    const set = (down) => (e) => {
      e.preventDefault();
      if (b.classList.contains("held") === down) return;
      b.classList.toggle("held", down);
      if (down) try { b.setPointerCapture(e.pointerId); } catch {}
      send(["b", name, down ? 1 : 0]);
      if (down && navigator.vibrate) navigator.vibrate(10);
    };
    b.addEventListener("pointerdown", set(true));
    b.addEventListener("pointerup", set(false));
    b.addEventListener("pointercancel", set(false));
    b.addEventListener("contextmenu", (e) => e.preventDefault());
  }
}
