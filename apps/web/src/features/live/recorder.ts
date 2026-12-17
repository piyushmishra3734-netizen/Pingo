/**
 * Recording a live on the host's own computer.
 *
 * What a meeting app records: the stage as everyone sees it (the shared
 * screen with the host in the corner, or the faces in a grid) and every voice
 * mixed together. It is drawn onto a canvas and encoded in the browser, so it
 * costs no server and nothing leaves the computer until the host saves it.
 */

export interface RecordSources {
  screen?: MediaStream | undefined;
  faces: { stream?: MediaStream | undefined; mirror?: boolean; name: string; video: boolean }[];
  /** Every voice and sound to mix: the host's mic, the screen's sound, guests. */
  audio: (MediaStream | undefined)[];
}

const W = 1280;
const H = 720;
const FPS = 24;

function pickType(): string | undefined {
  const types = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'];
  return types.find((type) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(type));
}

export function canRecordLive(): boolean {
  return typeof MediaRecorder !== 'undefined' && typeof HTMLCanvasElement.prototype.captureStream === 'function' && Boolean(pickType());
}

export class LiveRecorder {
  readonly #sources: () => RecordSources;
  readonly #canvas = document.createElement('canvas');
  readonly #videos = new Map<string, HTMLVideoElement>();
  /*
   * The decoding <video>s live in the page, off to the side: a detached one
   * may never produce a frame, and the recording came out black.
   */
  readonly #shelf = Object.assign(document.createElement('div'), { ariaHidden: 'true' });
  readonly #audio = new AudioContext();
  readonly #mix = this.#audio.createMediaStreamDestination();
  readonly #connected = new Map<string, MediaStreamAudioSourceNode>();
  #recorder: MediaRecorder | undefined;
  #chunks: Blob[] = [];
  #timer: number | undefined;
  readonly type: string;

  constructor(sources: () => RecordSources) {
    this.#sources = sources;
    this.#canvas.width = W;
    this.#canvas.height = H;
    this.type = pickType() ?? 'video/webm';
  }

  #video(stream: MediaStream): HTMLVideoElement {
    let element = this.#videos.get(stream.id);
    if (!element) {
      element = document.createElement('video');
      element.muted = true;
      element.playsInline = true;
      element.srcObject = stream;
      element.width = 320;
      element.height = 180;
      this.#shelf.append(element);
      void element.play().catch(() => undefined);
      this.#videos.set(stream.id, element);
    }
    return element;
  }

  /** Keeps the mix in step with who is in the room right now. */
  #syncAudio(streams: (MediaStream | undefined)[]) {
    const wanted = new Map<string, MediaStreamTrack>();
    for (const stream of streams) for (const track of stream?.getAudioTracks() ?? []) wanted.set(track.id, track);
    for (const [id, node] of this.#connected) {
      if (!wanted.has(id)) {
        node.disconnect();
        this.#connected.delete(id);
      }
    }
    for (const [id, track] of wanted) {
      if (this.#connected.has(id) || track.readyState !== 'live') continue;
      const node = this.#audio.createMediaStreamSource(new MediaStream([track]));
      node.connect(this.#mix);
      this.#connected.set(id, node);
    }
  }

  #draw() {
    const g = this.#canvas.getContext('2d');
    if (!g) return;
    const { screen, faces, audio } = this.#sources();
    this.#syncAudio(audio);
    g.fillStyle = '#000';
    g.fillRect(0, 0, W, H);

    const fit = (element: HTMLVideoElement, x: number, y: number, w: number, h: number, mode: 'contain' | 'cover', mirror = false) => {
      const vw = element.videoWidth;
      const vh = element.videoHeight;
      if (!vw || !vh) return;
      const scale = mode === 'contain' ? Math.min(w / vw, h / vh) : Math.max(w / vw, h / vh);
      const dw = vw * scale;
      const dh = vh * scale;
      g.save();
      g.beginPath();
      g.rect(x, y, w, h);
      g.clip();
      if (mirror) {
        g.translate(x + w, y);
        g.scale(-1, 1);
        g.drawImage(element, (w - dw) / 2, (h - dh) / 2, dw, dh);
      } else {
        g.drawImage(element, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
      }
      g.restore();
    };
    const still = (name: string, x: number, y: number, w: number, h: number) => {
      g.fillStyle = '#16171c';
      g.fillRect(x, y, w, h);
      g.fillStyle = 'rgba(255,255,255,0.85)';
      g.font = `600 ${Math.max(14, Math.round(h / 14))}px system-ui, sans-serif`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(name, x + w / 2, y + h / 2);
    };
    const face = (index: number, x: number, y: number, w: number, h: number) => {
      const person = faces[index];
      if (!person) return;
      if (person.stream && person.video) fit(this.#video(person.stream), x, y, w, h, 'cover', person.mirror);
      else still(person.name, x, y, w, h);
    };

    if (screen) {
      fit(this.#video(screen), 0, 0, W, H, 'contain');
      // The people in a column on the right, as viewers see them.
      const tw = 192;
      const th = 144;
      faces.slice(0, 4).forEach((_, index) => {
        const x = W - tw - 16;
        const y = 16 + index * (th + 10);
        face(index, x, y, tw, th);
      });
      return;
    }
    const count = Math.min(4, faces.length);
    if (count <= 1) face(0, 0, 0, W, H);
    else if (count === 2) {
      face(0, 0, 0, W / 2 - 1, H);
      face(1, W / 2 + 1, 0, W / 2 - 1, H);
    } else {
      for (let index = 0; index < count; index++) {
        const col = index % 2;
        const row = Math.floor(index / 2);
        face(index, col * (W / 2 + 1), row * (H / 2 + 1), W / 2 - 1, H / 2 - 1);
      }
    }
  }

  start(): void {
    this.#shelf.style.cssText = 'position:fixed;left:-10000px;top:0;width:320px;height:180px;overflow:hidden;opacity:0;pointer-events:none';
    document.body.append(this.#shelf);
    void this.#audio.resume().catch(() => undefined);
    this.#draw();
    const video = this.#canvas.captureStream(FPS).getVideoTracks()[0]!;
    const stream = new MediaStream([video, ...this.#mix.stream.getAudioTracks()]);
    this.#recorder = new MediaRecorder(stream, { mimeType: this.type, videoBitsPerSecond: 2_500_000, audioBitsPerSecond: 128_000 });
    this.#chunks = [];
    this.#recorder.ondataavailable = (event) => {
      if (event.data.size > 0) this.#chunks.push(event.data);
    };
    this.#recorder.start(1000);
    // A timer, not animation frames: those stop when the tab is in the background.
    this.#timer = window.setInterval(() => this.#draw(), 1000 / FPS);
  }

  /** Stops and hands back the whole recording. */
  async stop(): Promise<Blob> {
    window.clearInterval(this.#timer);
    const recorder = this.#recorder;
    if (recorder && recorder.state !== 'inactive') {
      await new Promise<void>((resolve) => {
        recorder.onstop = () => resolve();
        recorder.stop();
      });
    }
    for (const track of recorder?.stream.getTracks() ?? []) track.stop();
    for (const element of this.#videos.values()) element.srcObject = null;
    this.#videos.clear();
    this.#shelf.remove();
    for (const node of this.#connected.values()) node.disconnect();
    this.#connected.clear();
    void this.#audio.close().catch(() => undefined);
    return new Blob(this.#chunks, { type: this.type.split(';')[0] });
  }
}

/** Hands the file to the browser to save, named for when it was made. */
export function saveRecording(blob: Blob, startedAt: number): void {
  const at = new Date(startedAt);
  const two = (n: number) => String(n).padStart(2, '0');
  const ext = blob.type.includes('mp4') ? 'mp4' : 'webm';
  const name = `PINGO live ${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}.${two(at.getMinutes())}.${ext}`;
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
