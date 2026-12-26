// fullscreen.js — экран компьютера во весь телефон. Поворачивается вслед за телефоном, даже если
// само приложение закреплено вертикально: картинку поворачиваем сами, по датчику наклона.
const SETTLE_MS = 250;    // сколько телефон должен пробыть в новом положении

// Как повёрнут телефон: 0 — стоит прямо, 90 — лежит на левом боку, 270 — на правом. null — непонятно (лежит на столе).
export function tilt(x, y) {
  if (Math.hypot(x, y) < 5) return null;
  if (Math.abs(x) > Math.abs(y) * 1.7) return x > 0 ? 90 : 270;
  if (y > Math.abs(x) * 1.7) return 0;
  return null;
}

// Сдвиг пальца по стеклу → сдвиг по повёрнутой картинке
export function turnMove(angle, dx, dy) {
  return angle === 90 ? [dy, -dx] : angle === 270 ? [-dy, dx] : [dx, dy];
}

export class FullView {
  constructor({ box, pad, input, openButton, closeButton, turnButton, typeButton }) {
    Object.assign(this, { box, pad, input });
    this.on = false;
    this.angle = 0;         // на сколько повёрнута картинка
    this.want = 0;          // то же, но без учёта клавиатуры
    this.phys = null;       // положение телефона
    this.manual = null;     // повернули кнопкой: держим, пока телефон не повернут
    this.motion = (e) => this.sense(e);
    this.redraw = () => {
      // Клавиатуру спрятали кнопкой «Назад»: поле ввода об этом не узнаёт, видно только по высоте
      const h = window.visualViewport?.height;
      if (h && box.classList.contains("kb")) {
        if (h > this.low + 120) return this.hideKeyboard();
        this.low = Math.min(this.low, h);
      }
      this.layout();
    };

    openButton.onclick = () => this.open();
    closeButton.onclick = () => this.close();
    turnButton.onclick = () => {
      this.manual = { phys: this.phys };
      this.want = this.want % 180 ? 0 : 90;
      this.layout();
    };
    // Клавиатура телефона всегда внизу телефона, поэтому на время печати картинка стоит прямо
    typeButton.addEventListener("mousedown", (e) => e.preventDefault());
    typeButton.onclick = () => {
      if (box.classList.contains("kb")) return this.hideKeyboard();
      this.low = Infinity;
      box.classList.add("kb");
      input.focus();
      this.layout();
    };
    input.addEventListener("blur", () => this.hideKeyboard());
    addEventListener("popstate", () => this.close(true));       // кнопка «Назад»
    document.addEventListener("fullscreenchange", () => document.fullscreenElement || this.close());
  }

  open() {
    if (this.on) return;
    this.on = true;
    this.phys = this.manual = null;
    this.want = 0;
    history.pushState({ full: 1 }, "");
    document.documentElement.requestFullscreen?.({ navigationUI: "hidden" })?.catch(() => {});
    // iPhone показывает датчик наклона только с разрешения
    window.DeviceMotionEvent?.requestPermission?.().catch(() => {});
    addEventListener("devicemotion", this.motion);
    addEventListener("resize", this.redraw);
    window.visualViewport?.addEventListener("resize", this.redraw);
    window.visualViewport?.addEventListener("scroll", this.redraw);
    this.box.classList.add("full");
    this.layout();
  }

  close(back = false) {
    if (!this.on) return;
    this.on = false;
    removeEventListener("devicemotion", this.motion);
    removeEventListener("resize", this.redraw);
    window.visualViewport?.removeEventListener("resize", this.redraw);
    window.visualViewport?.removeEventListener("scroll", this.redraw);
    this.input.blur();
    this.box.classList.remove("full", "land", "kb");
    this.layout();
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    if (!back && history.state?.full) history.back();
  }

  hideKeyboard() {
    if (!this.box.classList.contains("kb")) return;
    this.box.classList.remove("kb");
    this.input.blur();
    this.layout();
  }

  sense(e) {
    const g = e.accelerationIncludingGravity;
    if (!g || g.x === null) return;
    const s = /iPhone|iPad|Macintosh/.test(navigator.userAgent) ? -1 : 1;   // у iPhone знаки обратные
    const now = tilt(g.x * s, g.y * s);
    if (now === null || now === this.phys) return void (this.next = null);
    if (this.next !== now) {
      this.next = now;
      this.since = e.timeStamp;
    }
    if (this.phys !== null && e.timeStamp - this.since < SETTLE_MS) return;
    this.phys = now;
    if (this.manual) {
      if (this.manual.phys === null) this.manual.phys = now;
      if (this.manual.phys === now) return;
      this.manual = null;
    }
    this.layout();
  }

  layout() {
    const st = this.box.style;
    if (!this.on) {
      this.angle = 0;
      st.width = st.height = st.top = st.transform = "";
      return;
    }
    const typing = this.box.classList.contains("kb"), vv = window.visualViewport;
    // Если экран телефона повернулся сам, эту часть поворота вычитаем
    if (this.phys !== null && !this.manual) {
      const own = screen.orientation?.angle ?? window.orientation ?? 0;
      this.want = (this.phys - own + 720) % 360;
      if (this.want === 180) this.want = 0;
    }
    const a = (this.angle = typing ? 0 : this.want);
    const W = innerWidth, H = typing && vv ? vv.height : innerHeight;
    const [w, h] = a % 180 ? [H, W] : [W, H];
    st.width = w + "px";
    st.height = h + "px";
    st.top = (typing && vv ? vv.offsetTop : 0) + "px";
    st.transform = a === 90 ? `translate(${W}px, 0) rotate(90deg)` : a === 270 ? `translate(0, ${H}px) rotate(-90deg)` : "";
    this.box.classList.toggle("land", w > h);
  }

  move(dx, dy) { return turnMove(this.angle, dx, dy); }

  // Точка на стекле → точка внутри тачпада
  point(x, y) {
    const r = this.pad.getBoundingClientRect(), px = x - r.left, py = y - r.top;
    return this.angle === 90 ? [py, r.width - px] : this.angle === 270 ? [r.height - py, px] : [px, py];
  }
}
