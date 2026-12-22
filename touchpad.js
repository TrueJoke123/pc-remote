// touchpad.js — жесты тачпада. Превращает касания в события для компьютера.
const TAP_MS = 250;       // касание короче — это нажатие
const TAP_MOVE = 8;       // сдвиг меньше стольких точек — палец не двигался
const DOUBLE_MS = 200;    // сколько ждать второго касания

export function initTouchpad(pad, buttons, send, getSpeed) {
  const pts = new Map();
  let startT = 0, path = 0, fingers = 0;
  let tapTimer = 0;       // первое касание ждёт второго
  let second = false;     // это второе касание подряд
  let dragging = false;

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
    pad.classList.add("touch");
  });

  pad.addEventListener("pointermove", (e) => {
    const p = pts.get(e.pointerId);
    if (!p) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y, dist = Math.hypot(dx, dy);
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
      send(["s", dx * 1.5, dy * 1.5]);
    }
  });

  const up = (e) => {
    if (!pts.delete(e.pointerId) || pts.size) return;
    pad.classList.remove("touch", "drag");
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
