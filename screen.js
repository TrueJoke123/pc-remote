// screen.js — экран компьютера на тачпаде и печать с телефона.
import { CameraView } from "./camera.js";

const ZOOMS = [1, 2, 3];
const MAX_ZOOM = 6;
const EDGE = 0.2;         // курсор подошёл к краю ближе этой доли — сдвигаем картинку
const BRING_MS = 1500;    // сколько подводить курсор к увеличенному месту

export class ScreenView extends CameraView {
  constructor({ pad, onZoom, ...rest }) {
    super(rest);
    Object.assign(this, { pad, onZoom });
    this.zoom = 1;
    this.at = null;                 // где курсор: доли ширины и высоты экрана
    this.mid = [0.5, 0.5];          // какое место экрана в середине тачпада
    this.pinching = this.centre = this.settle = false;
    this.bring = null;              // подводим курсор: { to, until }
    this.texts = { live: "", relay: "Прямой связи нет: показываю снимки раз в секунду", old: "Компьютер не показал экран. Возможно, на нём старая версия MyPC." };
    for (const e of ["loadedmetadata", "resize"]) this.video.addEventListener(e, () => this.place());
    this.image.addEventListener("load", () => this.place());
    new ResizeObserver(() => this.place()).observe(pad);
  }

  startEvent() { return ["d", this.id]; }

  toggle() { return this.set(!this.cam, false); }

  set(on) {
    const ok = super.set(on, false);
    if (ok && on && this.zoom > 1) this.follow(1);
    return ok;
  }

  nextZoom() {
    this.setZoom(ZOOMS.find((z) => z > this.zoom + 0.05) || 1);
    if (this.at) this.mid = [...this.at];
    else this.centre = true;
    this.place();
  }

  setZoom(z) {
    const was = this.zoom > 1;
    this.zoom = z;
    if (this.cam && was !== z > 1) this.follow(z > 1 ? 1 : 0);
    this.onZoom(z);
  }

  // Компьютер присылает место курсора, только пока картинка увеличена
  follow(on) {
    this.at = this.bring = null;
    this.send(["p", on]);
  }

  // Размеры видимой картинки при увеличении 1× и её пикселей
  size() {
    const v = this.video, i = this.image;
    const [w, h] = !v.hidden && v.videoWidth ? [v.videoWidth, v.videoHeight] : [i.naturalWidth, i.naturalHeight];
    const W = this.pad.clientWidth, H = this.pad.clientHeight;
    if (!w || !h || !W || !H) return null;
    const k = Math.min(W / w, H / h);
    return { box: [W, H], full: [w * k, h * k], px: [w, h] };
  }

  // Два пальца: увеличить место под пальцами и сдвинуть его вслед за ними
  pinch(scale, point, dx, dy) {
    const s = this.size();
    if (!s) return;
    this.pinching = true;
    const z = Math.min(MAX_ZOOM, Math.max(1, this.zoom * scale));
    this.mid = this.mid.map((c, i) => {
      const off = point[i] - s.box[i] / 2, d = i ? dy : dx;
      return c + (off - d) / (s.full[i] * this.zoom) - off / (s.full[i] * z);
    });
    this.setZoom(z);
    this.place();
  }

  // Увеличили место, где курсора нет: подводим его туда, чтобы сразу можно было нажать
  pinchEnd() {
    this.pinching = false;
    if (this.zoom < 1.05) this.setZoom(1);
    this.settle = this.zoom > 1;
    this.place();
    if (this.at) this.cursor(this.at);
  }

  // Палец ведёт курсор сам — больше не подводим
  touched() { this.bring = null; }

  cursor([x, y]) {
    this.at = [x, y];
    const s = this.size();
    if (!s || this.pinching) return;
    if (this.centre) this.mid = [x, y];
    this.centre = false;
    const seen = this.at.map((c, i) => (c - this.mid[i]) * s.full[i] * this.zoom / s.box[i]);   // −0.5…0.5 — курсор виден
    if (this.settle && seen.some((v) => Math.abs(v) > 0.5)) this.bring = { to: [...this.mid], until: Date.now() + BRING_MS };
    this.settle = false;
    if (this.bring && Date.now() < this.bring.until) {
      const d = this.bring.to.map((c, i) => Math.round((c - this.at[i]) * s.px[i]));
      if (Math.hypot(...d) > s.px[0] * 0.03) return void this.send(["m", ...d]);
    }
    this.bring = null;
    this.mid = this.mid.map((c, i) => {
      const over = Math.abs(seen[i]) - (0.5 - EDGE);
      return over > 0 ? c + Math.sign(seen[i]) * over * s.box[i] / (s.full[i] * this.zoom) : c;
    });
    this.place();
  }

  // Вписать экран в тачпад. За край экрана не выходим.
  place() {
    const s = this.size();
    if (s) this.mid = this.mid.map((c, i) => {
      const half = s.box[i] / (2 * s.full[i] * this.zoom);
      return half >= 0.5 ? 0.5 : Math.min(1 - half, Math.max(half, c));
    });
    const W = this.pad.clientWidth, H = this.pad.clientHeight;
    for (const [el, w, h] of [[this.video, this.video.videoWidth, this.video.videoHeight],
      [this.image, this.image.naturalWidth, this.image.naturalHeight]]) {
      if (!w || !h || !W) continue;
      const k = Math.min(W / w, H / h) * this.zoom;
      const pos = (size, box, c) => (size <= box ? (box - size) / 2 : Math.min(0, Math.max(box - size, box / 2 - c * size)));
      el.style.width = w * k + "px";
      el.style.height = h * k + "px";
      el.style.transform = `translate(${pos(w * k, W, this.mid[0])}px, ${pos(h * k, H, this.mid[1])}px)`;
    }
  }
}

// Поле ввода: набранная строка целиком уходит в активное окно компьютера.
export function initKeyboard({ root, input, sendButton, keyButtons, send, onLost }) {
  const key = (name) => send(["y", name]) || (onLost(), false);

  const submit = () => {
    const text = input.value;
    if (!text) return key("enter");      // пустая строка — просто Enter
    const chars = Array.from(text);      // по целым знакам, чтобы не разрезать эмодзи
    for (let i = 0; i < chars.length; i += 200) {
      if (!send(["t", chars.slice(i, i + 200).join("")])) return onLost();
    }
    input.value = "";
  };

  const stay = (e) => e.preventDefault(); // не забирать фокус, чтобы клавиатура телефона не пряталась
  sendButton.addEventListener("pointerdown", stay);
  sendButton.onclick = submit;
  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      submit();
    } else if (e.key === "Backspace" && !input.value) key("back");
  });
  for (const b of keyButtons) {
    b.onclick = () => key(b.dataset.press) && navigator.vibrate?.(10);
    b.addEventListener("mousedown", stay);
  }
  input.addEventListener("focus", () => root.classList.add("typing"));
  input.addEventListener("blur", () => root.classList.remove("typing"));
}
