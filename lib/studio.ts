// Broadcast studio engine: an OBS-style compositor that runs in the browser.
// Scenes are made of items (placed copies of sources) drawn onto a 1280×720 canvas; audio from
// microphones, screen shares and video files is mixed with Web Audio. The canvas + mix are then
// published to the church streaming server over WHIP (see lib/whip.ts).

export const STUDIO_W = 1280;
export const STUDIO_H = 720;
export const STUDIO_FPS = 30;

export type SourceKind = 'camera' | 'screen' | 'image' | 'video' | 'text' | 'color';
export type FitMode = 'cover' | 'contain' | 'stretch';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface SourceBase {
  id: string;
  name: string;
}
export interface CameraSource extends SourceBase {
  kind: 'camera';
  deviceId: string;
  mirror: boolean;
  fit: FitMode;
}
export interface ScreenSource extends SourceBase {
  kind: 'screen';
  fit: FitMode;
}
export interface ImageSource extends SourceBase {
  kind: 'image';
  src: string; // data: URL so it survives reloads
  fit: FitMode;
}
export interface VideoSource extends SourceBase {
  kind: 'video';
  fileName: string;
  loop: boolean;
  fit: FitMode;
}
export interface TextSource extends SourceBase {
  kind: 'text';
  text: string;
  subtext: string;
  fontSize: number;
  color: string;
  background: string; // '' = no box behind the text
  bgOpacity: number; // 0..1
  align: 'left' | 'center' | 'right';
  bold: boolean;
}
export interface ColorSource extends SourceBase {
  kind: 'color';
  color: string;
}
export type Source = CameraSource | ScreenSource | ImageSource | VideoSource | TextSource | ColorSource;

export interface SceneItem {
  id: string;
  sourceId: string;
  rect: Rect;
  visible: boolean;
  opacity: number; // 0..1
}

export interface Scene {
  id: string;
  name: string;
  items: SceneItem[]; // index 0 = bottom
}

export interface AudioChannelConfig {
  id: string;
  kind: 'mic' | 'source';
  deviceId?: string; // mic
  sourceId?: string; // screen / video source audio
  label: string;
  volume: number; // 0..1.5
  muted: boolean;
}

export interface StudioState {
  version: 1;
  sources: Source[];
  scenes: Scene[];
  activeSceneId: string;
  transition: 'cut' | 'fade';
  transitionMs: number;
  audio: AudioChannelConfig[];
}

export const uid = () => Math.random().toString(36).slice(2, 10);

export const FULL: Rect = { x: 0, y: 0, w: STUDIO_W, h: STUDIO_H };
export const LAYOUTS: { label: string; rect: Rect }[] = [
  { label: 'Full screen', rect: FULL },
  { label: 'Lower third', rect: { x: 60, y: 540, w: 760, h: 120 } },
  { label: 'Top banner', rect: { x: 0, y: 0, w: STUDIO_W, h: 90 } },
  { label: 'Corner (top right)', rect: { x: 1060, y: 30, w: 190, h: 107 } },
  { label: 'Picture in picture', rect: { x: 880, y: 470, w: 360, h: 203 } },
  { label: 'Left half', rect: { x: 0, y: 0, w: 640, h: STUDIO_H } },
  { label: 'Right half', rect: { x: 640, y: 0, w: 640, h: STUDIO_H } },
  { label: 'Centered', rect: { x: 240, y: 135, w: 800, h: 450 } },
];

export const defaultStudio = (): StudioState => {
  const sceneId = uid();
  return {
    version: 1,
    sources: [],
    scenes: [{ id: sceneId, name: 'Main', items: [] }],
    activeSceneId: sceneId,
    transition: 'fade',
    transitionMs: 400,
    audio: [],
  };
};

const STORAGE_KEY = 'ccc-broadcast-studio-v1';

export const loadStudio = (): StudioState => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultStudio();
    const s = JSON.parse(raw) as StudioState;
    if (s.version !== 1 || !s.scenes?.length) return defaultStudio();
    if (!s.scenes.some((sc) => sc.id === s.activeSceneId)) s.activeSceneId = s.scenes[0].id;
    return s;
  } catch {
    return defaultStudio();
  }
};

/** Returns false when the browser refused (usually large images over the storage quota). */
export const saveStudio = (s: StudioState): boolean => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
    return true;
  } catch {
    return false;
  }
};

// ---------------------------------------------------------------------------------------------
// Live media behind each source

export type MediaStatus = 'idle' | 'loading' | 'ready' | 'needs-action' | 'error';

export interface MediaRuntime {
  status: MediaStatus;
  message?: string;
  el?: HTMLVideoElement | HTMLImageElement;
  stream?: MediaStream;
  objectUrl?: string;
}

const makeVideoEl = () => {
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.autoplay = true;
  return v;
};

// A timer in a worker keeps drawing at full rate even when the tab is in the background
// (requestAnimationFrame stops there, which would freeze the broadcast).
const makeTicker = (onTick: () => void) => {
  const code = 'let t;onmessage=e=>{clearInterval(t);if(e.data>0)t=setInterval(()=>postMessage(0),e.data)}';
  const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  const worker = new Worker(url);
  worker.onmessage = onTick;
  return {
    start: (ms: number) => worker.postMessage(ms),
    stop: () => {
      worker.postMessage(0);
      worker.terminate();
      URL.revokeObjectURL(url);
    },
  };
};

const drawFit = (
  ctx: CanvasRenderingContext2D,
  el: CanvasImageSource,
  sw: number,
  sh: number,
  r: Rect,
  fit: FitMode,
  mirror = false
) => {
  if (!sw || !sh) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(r.x, r.y, r.w, r.h);
  ctx.clip();
  let dx = r.x,
    dy = r.y,
    dw = r.w,
    dh = r.h;
  if (fit !== 'stretch') {
    const scale = fit === 'cover' ? Math.max(r.w / sw, r.h / sh) : Math.min(r.w / sw, r.h / sh);
    dw = sw * scale;
    dh = sh * scale;
    dx = r.x + (r.w - dw) / 2;
    dy = r.y + (r.h - dh) / 2;
  }
  if (mirror) {
    ctx.translate(dx + dw, dy);
    ctx.scale(-1, 1);
    ctx.drawImage(el, 0, 0, dw, dh);
  } else {
    ctx.drawImage(el, dx, dy, dw, dh);
  }
  ctx.restore();
};

const wrapLines = (ctx: CanvasRenderingContext2D, text: string, maxWidth: number) => {
  const lines: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/)) {
      const test = line ? `${line} ${word}` : word;
      if (ctx.measureText(test).width > maxWidth && line) {
        lines.push(line);
        line = word;
      } else line = test;
    }
    lines.push(line);
  }
  return lines;
};

const drawText = (ctx: CanvasRenderingContext2D, s: TextSource, r: Rect) => {
  ctx.save();
  ctx.beginPath();
  ctx.rect(r.x, r.y, r.w, r.h);
  ctx.clip();
  if (s.background) {
    const a = ctx.globalAlpha;
    ctx.globalAlpha = a * (s.bgOpacity ?? 1);
    ctx.fillStyle = s.background;
    ctx.fillRect(r.x, r.y, r.w, r.h);
    ctx.globalAlpha = a;
  }
  const pad = Math.max(12, s.fontSize * 0.45);
  const subSize = Math.round(s.fontSize * 0.55);
  ctx.textBaseline = 'top';
  ctx.textAlign = s.align;
  const tx = s.align === 'left' ? r.x + pad : s.align === 'right' ? r.x + r.w - pad : r.x + r.w / 2;

  ctx.font = `${s.bold ? 800 : 500} ${s.fontSize}px Inter, "Segoe UI", Arial, sans-serif`;
  const main = wrapLines(ctx, s.text, r.w - pad * 2);
  ctx.font = `500 ${subSize}px Inter, "Segoe UI", Arial, sans-serif`;
  const sub = s.subtext ? wrapLines(ctx, s.subtext, r.w - pad * 2) : [];
  const total = main.length * s.fontSize * 1.15 + (sub.length ? 6 + sub.length * subSize * 1.2 : 0);
  let y = r.y + Math.max(pad * 0.6, (r.h - total) / 2);

  ctx.shadowColor = s.background ? 'transparent' : 'rgba(0,0,0,0.6)';
  ctx.shadowBlur = s.background ? 0 : 8;
  ctx.fillStyle = s.color;
  ctx.font = `${s.bold ? 800 : 500} ${s.fontSize}px Inter, "Segoe UI", Arial, sans-serif`;
  for (const l of main) {
    ctx.fillText(l, tx, y);
    y += s.fontSize * 1.15;
  }
  if (sub.length) {
    y += 6;
    ctx.globalAlpha *= 0.85;
    ctx.font = `500 ${subSize}px Inter, "Segoe UI", Arial, sans-serif`;
    for (const l of sub) {
      ctx.fillText(l, tx, y);
      y += subSize * 1.2;
    }
  }
  ctx.restore();
};

export class Compositor {
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private ticker: ReturnType<typeof makeTicker> | null = null;
  private media = new Map<string, MediaRuntime>();
  private state: StudioState;
  private shownSceneId: string;
  private transition: { from: string; start: number; ms: number } | null = null;
  /** Called whenever a source's media status changes. */
  onMediaChange: () => void = () => undefined;

  constructor(state: StudioState) {
    this.state = state;
    this.shownSceneId = state.activeSceneId;
    this.canvas = document.createElement('canvas');
    this.canvas.width = STUDIO_W;
    this.canvas.height = STUDIO_H;
    this.ctx = this.canvas.getContext('2d')!;
  }

  start() {
    if (this.ticker) return;
    this.ticker = makeTicker(() => this.draw());
    this.ticker.start(Math.round(1000 / STUDIO_FPS));
  }

  dispose() {
    this.ticker?.stop();
    this.ticker = null;
    for (const id of [...this.media.keys()]) this.release(id);
  }

  setState(next: StudioState) {
    if (next.activeSceneId !== this.shownSceneId) {
      this.transition =
        next.transition === 'fade' && next.transitionMs > 0
          ? { from: this.shownSceneId, start: performance.now(), ms: next.transitionMs }
          : null;
      this.shownSceneId = next.activeSceneId;
    }
    this.state = next;
    // Drop media for deleted sources
    for (const id of [...this.media.keys()]) if (!next.sources.some((s) => s.id === id)) this.release(id);
  }

  status(sourceId: string): MediaRuntime {
    return this.media.get(sourceId) || { status: 'idle' };
  }

  /** The live stream of a source (for the audio mixer). */
  stream(sourceId: string) {
    return this.media.get(sourceId)?.stream;
  }
  element(sourceId: string) {
    return this.media.get(sourceId)?.el;
  }

  private set(id: string, rt: MediaRuntime) {
    this.media.set(id, rt);
    this.onMediaChange();
  }

  release(id: string) {
    const rt = this.media.get(id);
    if (!rt) return;
    rt.stream?.getTracks().forEach((t) => t.stop());
    if (rt.el instanceof HTMLVideoElement) {
      rt.el.pause();
      rt.el.srcObject = null;
      rt.el.removeAttribute('src');
    }
    if (rt.objectUrl) URL.revokeObjectURL(rt.objectUrl);
    this.media.delete(id);
    this.onMediaChange();
  }

  /** Opens the media for a camera or image source (no user gesture needed after permission). */
  async open(source: Source) {
    if (source.kind === 'camera') {
      this.set(source.id, { status: 'loading' });
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            ...(source.deviceId ? { deviceId: { exact: source.deviceId } } : {}),
            width: { ideal: 1280 },
            height: { ideal: 720 },
            frameRate: { ideal: 30, max: 30 },
          },
          audio: false,
        });
        const el = makeVideoEl();
        el.srcObject = stream;
        await el.play().catch(() => undefined);
        stream.getVideoTracks()[0]?.addEventListener('ended', () =>
          this.set(source.id, { status: 'needs-action', message: 'Camera disconnected' })
        );
        this.set(source.id, { status: 'ready', el, stream });
      } catch (err) {
        this.set(source.id, { status: 'error', message: mediaError(err, 'camera') });
      }
    } else if (source.kind === 'image') {
      this.set(source.id, { status: 'loading' });
      const img = new Image();
      img.onload = () => this.set(source.id, { status: 'ready', el: img });
      img.onerror = () => this.set(source.id, { status: 'error', message: 'Could not load the image' });
      img.src = source.src;
    } else if (source.kind === 'screen') {
      if (!this.media.has(source.id)) this.set(source.id, { status: 'needs-action', message: 'Click “Share screen” to choose what to show' });
    } else if (source.kind === 'video') {
      if (!this.media.has(source.id)) this.set(source.id, { status: 'needs-action', message: 'Choose the video file again' });
    }
  }

  /** Must be called from a click: browsers only allow screen capture after a user gesture. */
  async shareScreen(source: ScreenSource) {
    this.release(source.id);
    this.set(source.id, { status: 'loading' });
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 30, max: 30 } },
        audio: true,
      });
      const el = makeVideoEl();
      el.srcObject = stream;
      await el.play().catch(() => undefined);
      stream.getVideoTracks()[0]?.addEventListener('ended', () =>
        this.set(source.id, { status: 'needs-action', message: 'Screen sharing stopped — click “Share screen”' })
      );
      this.set(source.id, { status: 'ready', el, stream });
    } catch (err) {
      this.set(source.id, { status: 'needs-action', message: mediaError(err, 'screen') });
    }
  }

  async loadVideoFile(source: VideoSource, file: File) {
    this.release(source.id);
    const objectUrl = URL.createObjectURL(file);
    const el = document.createElement('video');
    el.playsInline = true;
    el.loop = source.loop;
    el.src = objectUrl;
    el.crossOrigin = 'anonymous';
    this.set(source.id, { status: 'loading', el, objectUrl });
    el.onloadeddata = () => this.set(source.id, { status: 'ready', el, objectUrl });
    el.onerror = () => this.set(source.id, { status: 'error', message: 'This video format is not supported', objectUrl });
  }

  videoControl(sourceId: string, action: 'play' | 'pause' | 'restart', loop?: boolean) {
    const el = this.media.get(sourceId)?.el;
    if (!(el instanceof HTMLVideoElement)) return;
    if (loop !== undefined) el.loop = loop;
    if (action === 'restart') el.currentTime = 0;
    if (action === 'pause') el.pause();
    else el.play().catch(() => undefined);
  }

  private drawScene(sceneId: string, alpha: number) {
    const scene = this.state.scenes.find((s) => s.id === sceneId);
    if (!scene) return;
    const ctx = this.ctx;
    for (const item of scene.items) {
      if (!item.visible || item.opacity <= 0) continue;
      const source = this.state.sources.find((s) => s.id === item.sourceId);
      if (!source) continue;
      ctx.globalAlpha = alpha * item.opacity;
      const r = item.rect;
      if (source.kind === 'color') {
        ctx.fillStyle = source.color;
        ctx.fillRect(r.x, r.y, r.w, r.h);
      } else if (source.kind === 'text') {
        drawText(ctx, source, r);
      } else {
        const rt = this.media.get(source.id);
        if (rt?.status !== 'ready' || !rt.el) continue;
        if (rt.el instanceof HTMLVideoElement) {
          if (rt.el.readyState < 2) continue;
          drawFit(ctx, rt.el, rt.el.videoWidth, rt.el.videoHeight, r, source.fit, source.kind === 'camera' && source.mirror);
        } else {
          drawFit(ctx, rt.el, rt.el.naturalWidth, rt.el.naturalHeight, r, source.fit);
        }
      }
    }
    ctx.globalAlpha = 1;
  }

  draw() {
    const ctx = this.ctx;
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, STUDIO_W, STUDIO_H);
    const t = this.transition;
    if (t) {
      const p = Math.min(1, (performance.now() - t.start) / t.ms);
      this.drawScene(t.from, 1 - p);
      this.drawScene(this.shownSceneId, p);
      if (p >= 1) this.transition = null;
    } else {
      this.drawScene(this.shownSceneId, 1);
    }
  }
}

export const mediaError = (err: unknown, what: 'camera' | 'screen' | 'microphone') => {
  const name = (err as DOMException)?.name;
  if (name === 'NotAllowedError')
    return what === 'screen' ? 'Screen sharing was cancelled' : `${what === 'camera' ? 'Camera' : 'Microphone'} permission was blocked`;
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return `That ${what} is not connected`;
  if (name === 'NotReadableError') return `The ${what} is busy in another app`;
  return (err as Error)?.message || `Could not open the ${what}`;
};

// ---------------------------------------------------------------------------------------------
// Audio mixer

interface Channel {
  input: AudioNode;
  gain: GainNode;
  analyser: AnalyserNode;
  stream?: MediaStream; // owned (mics)
  key: string; // what the input is bound to, to know when to rebuild
}

export class AudioMixer {
  readonly ctx: AudioContext;
  readonly output: MediaStreamAudioDestinationNode;
  private channels = new Map<string, Channel>();
  private elementSources = new WeakMap<HTMLMediaElement, MediaElementAudioSourceNode>();
  private buf = new Float32Array(1024);

  constructor() {
    this.ctx = new AudioContext();
    this.output = this.ctx.createMediaStreamDestination();
  }

  resume() {
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => undefined);
  }

  private attach(id: string, input: AudioNode, key: string, stream?: MediaStream) {
    this.remove(id);
    const gain = this.ctx.createGain();
    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = 1024;
    input.connect(gain);
    gain.connect(analyser);
    gain.connect(this.output);
    this.channels.set(id, { input, gain, analyser, stream, key });
  }

  ids() {
    return [...this.channels.keys()];
  }

  has(id: string, key: string) {
    return this.channels.get(id)?.key === key;
  }

  async addMic(id: string, deviceId?: string) {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
    this.attach(id, this.ctx.createMediaStreamSource(stream), `mic:${deviceId || ''}`, stream);
    return stream.getAudioTracks()[0]?.getSettings().deviceId || deviceId || '';
  }

  addStream(id: string, stream: MediaStream, key: string) {
    if (!stream.getAudioTracks().length) return false;
    this.attach(id, this.ctx.createMediaStreamSource(stream), key);
    return true;
  }

  addElement(id: string, el: HTMLMediaElement, key: string) {
    let node = this.elementSources.get(el);
    if (!node) {
      node = this.ctx.createMediaElementSource(el);
      this.elementSources.set(el, node);
    }
    el.muted = false;
    this.attach(id, node, key);
  }

  set(id: string, volume: number, muted: boolean) {
    const ch = this.channels.get(id);
    if (ch) ch.gain.gain.setTargetAtTime(muted ? 0 : volume, this.ctx.currentTime, 0.02);
  }

  /** 0..1 peak level after the fader */
  level(id: string) {
    const ch = this.channels.get(id);
    if (!ch) return 0;
    ch.analyser.getFloatTimeDomainData(this.buf);
    let peak = 0;
    for (let i = 0; i < this.buf.length; i++) peak = Math.max(peak, Math.abs(this.buf[i]));
    return Math.min(1, peak);
  }

  remove(id: string) {
    const ch = this.channels.get(id);
    if (!ch) return;
    try {
      ch.input.disconnect();
    } catch {
      /* already disconnected */
    }
    ch.gain.disconnect();
    ch.stream?.getTracks().forEach((t) => t.stop());
    this.channels.delete(id);
  }

  dispose() {
    for (const id of [...this.channels.keys()]) this.remove(id);
    this.ctx.close().catch(() => undefined);
  }
}
