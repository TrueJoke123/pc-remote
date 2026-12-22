// camera.js — видео и звук с компьютера. Идут напрямую (WebRTC), а если прямой связи нет — снимками через сервер.
const START_MS = 7000;    // сколько ждать, пока компьютер включит трансляцию (потом просим ещё раз)
const DIRECT_MS = 9000;    // сколько ждать прямую связь

export class CameraView {
  constructor({ video, image, send, onText }) {
    Object.assign(this, { video, image, send, onText });
    this.id = 0;
    this.cam = this.mic = false;
    this.texts = { live: "", mic: "Слушаю микрофон компьютера", relay: "Прямой связи нет: показываю снимки, без звука",
      old: "Компьютер не включил камеру. Попробуйте ещё раз." };
  }

  startEvent() { return ["v", this.cam ? 1 : 0, this.mic ? 1 : 0, this.id]; }

  // Включить или выключить. Вернёт false, если связи с компьютером ещё нет.
  set(cam, mic) {
    this.drop();
    const on = cam || mic;
    this.id = on ? Date.now() : 0;
    this.cam = cam;
    this.mic = mic;
    const sent = this.send(on ? this.startEvent() : ["v", 0, 0, 0]);
    if (on && !sent) {
      this.reset();
      return false;
    }
    if (on) this.waitOffer(1);
    this.onText(on ? "Включаю на компьютере…" : "");
    return true;
  }

  // Сообщение могло потеряться, а окно на компьютере — зависнуть: просим ещё раз, потом сдаёмся
  waitOffer(tries) {
    this.timer = setTimeout(() => {
      if (tries) {
        this.id = Date.now();
        this.send(this.startEvent());
        return this.waitOffer(tries - 1);
      }
      this.send(["v", 0, 0, 0]);
      this.reset(this.texts.old);
    }, START_MS * (tries ? 1 : 1.5));
  }

  drop() {
    clearTimeout(this.timer);
    if (this.pc) this.pc.close();
    this.pc = null;
    this.video.srcObject = null;
    this.video.hidden = this.image.hidden = true;
    this.image.removeAttribute("src");
  }

  // Связь с компьютером пропала: там всё выключится само
  reset(text = "") {
    this.drop();
    this.cam = this.mic = false;
    this.id = 0;
    this.onText(text);
  }

  receive(m) {
    if (m.t === "err" || m.t === "end") return this.id && this.reset(m.msg);
    if (!this.id || m.id !== this.id) return;
    if (m.t === "offer") this.answer(m.sdp).catch(() => this.relay());
    else if (m.t === "jpg" && /^[A-Za-z0-9+/=]+$/.test(m.d)) {
      this.image.src = "data:image/jpeg;base64," + m.d;
      this.image.hidden = false;
    }
  }

  async answer(sdp) {
    const id = this.id;
    clearTimeout(this.timer);
    const pc = (this.pc = new RTCPeerConnection({
      iceServers: [{ urls: ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] }] }));
    this.timer = setTimeout(() => this.relay(), DIRECT_MS);
    pc.ontrack = (e) => { this.video.srcObject = e.streams[0]; };
    pc.onconnectionstatechange = () => {
      if (pc !== this.pc) return;
      if (pc.connectionState === "connected") {
        clearTimeout(this.timer);
        this.video.hidden = !this.cam;
        this.video.play().catch(() => {});
        this.onText(this.cam ? this.texts.live : this.texts.mic);
      } else if (pc.connectionState === "failed") this.relay();
    };
    await pc.setRemoteDescription({ type: "offer", sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await new Promise((ok) => {
      const done = () => pc.iceGatheringState === "complete" && ok();
      pc.onicegatheringstatechange = done;
      done();
      setTimeout(ok, 2000);
    });
    if (id === this.id && pc === this.pc) this.send(["va", id, pc.localDescription.sdp]);
  }

  relay() {
    if (!this.id) return;
    clearTimeout(this.timer);
    if (this.pc) this.pc.close();
    this.pc = null;
    this.video.hidden = true;
    if (this.cam) this.send(["vr", this.id]);
    this.onText(this.cam ? this.texts.relay : "Прямой связи нет, звук в этой сети не проходит");
  }
}
