// screen.js — экран компьютера на тачпаде и печать с телефона.
import { CameraView } from "./camera.js";

const ZOOMS = [1, 2, 3];

export class ScreenView extends CameraView {
  constructor({ pad, onZoom, ...rest }) {
    super(rest);
    Object.assign(this, { pad, onZoom });
    this.zoom = 1;
    this.at = [0.5, 0.5];           // где курсор: доли ширины и высоты экрана
    this.texts = { live: "", relay: "Прямой связи нет: показываю снимки раз в секунду", old: "Компьютер не показал экран. Возможно, на нём старая версия MyPC." };
    for (const e of ["loadedmetadata", "resize"]) this.video.addEventListener(e, () => this.place());
    this.image.addEventListener("load", () => this.place());
    new ResizeObserver(() => this.place()).observe(pad);
  }

  startEvent() { return ["d", this.id]; }

  toggle() { return this.set(!this.cam, false); }

  set(on) {
    const ok = super.set(on, false);
    if (ok && on && this.zoom > 1) this.send(["p", 1]);
    return ok;
  }

  nextZoom() {
    this.zoom = ZOOMS[(ZOOMS.indexOf(this.zoom) + 1) % ZOOMS.length];
    if (this.cam) this.send(["p", this.zoom > 1 ? 1 : 0]);
    this.onZoom(this.zoom);
    this.place();
  }

  cursor([x, y]) {
    this.at = [x, y];
    this.place();
  }

  // Вписать экран в тачпад. При увеличении держим курсор в середине, но за край экрана не выходим.
  place() {
    const W = this.pad.clientWidth, H = this.pad.clientHeight;
    for (const [el, w, h] of [[this.video, this.video.videoWidth, this.video.videoHeight],
      [this.image, this.image.naturalWidth, this.image.naturalHeight]]) {
      if (!w || !h || !W) continue;
      const k = Math.min(W / w, H / h) * this.zoom;
      const pos = (size, box, c) => (size <= box ? (box - size) / 2 : Math.min(0, Math.max(box - size, box / 2 - c * size)));
      el.style.width = w * k + "px";
      el.style.height = h * k + "px";
      el.style.transform = `translate(${pos(w * k, W, this.at[0])}px, ${pos(h * k, H, this.at[1])}px)`;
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
