import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Camera,
  Copy,
  Eye,
  EyeOff,
  Film,
  Image as ImageIcon,
  Layers,
  Loader2,
  Mic,
  MicOff,
  Monitor,
  Palette,
  Pause,
  Play,
  Plus,
  Power,
  Radio,
  RotateCcw,
  Square,
  Trash2,
  Type,
  X,
} from 'lucide-react';
import { startWhip, whipEndpoint, WhipSession } from '../lib/whip';
import { showToast } from '../lib/toast';
import {
  AudioChannelConfig,
  AudioMixer,
  Compositor,
  FULL,
  LAYOUTS,
  Rect,
  Scene,
  SceneItem,
  Source,
  SourceKind,
  STUDIO_FPS,
  STUDIO_H,
  STUDIO_W,
  StudioState,
  defaultStudio,
  loadStudio,
  saveStudio,
  uid,
} from '../lib/studio';

interface BroadcastStudioProps {
  whipUrl: string;
  streamPath: string;
  liveTitle: string | null;
}

type Phase = 'idle' | 'connecting' | 'live';

const QUALITY = {
  '720p': { scale: 1, bitrate: 2_500_000, label: '720p (good internet)' },
  '480p': { scale: 1.5, bitrate: 1_200_000, label: '480p (average internet)' },
  '360p': { scale: 2, bitrate: 700_000, label: '360p (weak internet)' },
} as const;
type Quality = keyof typeof QUALITY;

const KINDS: { kind: SourceKind; label: string; hint: string; Icon: React.ComponentType<{ size?: number; className?: string }> }[] = [
  { kind: 'camera', label: 'Camera', hint: 'Webcam, USB or capture card', Icon: Camera },
  { kind: 'screen', label: 'Screen / window', hint: 'Slides, lyrics, a browser tab', Icon: Monitor },
  { kind: 'image', label: 'Image / logo', hint: 'PNG, JPG, transparent logos', Icon: ImageIcon },
  { kind: 'video', label: 'Video file', hint: 'Announcements, countdowns', Icon: Film },
  { kind: 'text', label: 'Text / lower third', hint: 'Titles, names, scriptures', Icon: Type },
  { kind: 'color', label: 'Colour background', hint: 'Solid colour fill', Icon: Palette },
];
const kindIcon = (k: SourceKind) => KINDS.find((x) => x.kind === k)!.Icon;

const fmtElapsed = (s: number) => {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`;
};

const labelCls = 'block text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1';
const inputCls = 'w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-sm outline-none disabled:opacity-60';
const btnCls =
  'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-black uppercase tracking-widest border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-50';
const iconBtn = 'p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-30';

/** Reads an image file as a data: URL, scaled down so layouts still fit in browser storage. */
const readImage = (file: File) =>
  new Promise<{ src: string; w: number; h: number }>((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, STUDIO_W / img.naturalWidth, STUDIO_H / img.naturalHeight);
      const w = Math.max(1, Math.round(img.naturalWidth * scale));
      const h = Math.max(1, Math.round(img.naturalHeight * scale));
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      c.getContext('2d')!.drawImage(img, 0, 0, w, h);
      URL.revokeObjectURL(url);
      const png = file.type === 'image/png' || file.type === 'image/gif' || file.type === 'image/svg+xml' || file.type === 'image/webp';
      resolve({ src: png ? c.toDataURL('image/png') : c.toDataURL('image/jpeg', 0.88), w, h });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('That file is not an image this browser can open.'));
    };
    img.src = url;
  });

const pickFile = (accept: string) =>
  new Promise<File | null>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.onchange = () => resolve(input.files?.[0] || null);
    input.click();
  });

const centered = (w: number, h: number): Rect => ({ x: Math.round((STUDIO_W - w) / 2), y: Math.round((STUDIO_H - h) / 2), w, h });

const BroadcastStudio: React.FC<BroadcastStudioProps> = ({ whipUrl, streamPath, liveTitle }) => {
  const [studio, setStudio] = useState<StudioState>(loadStudio);
  const studioRef = useRef(studio);
  studioRef.current = studio;
  const compRef = useRef<Compositor | null>(null);
  const mixerRef = useRef<AudioMixer | null>(null);
  const previewHostRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const openedKeys = useRef(new Map<string, string>());
  const pendingMics = useRef(new Set<string>());
  const meterRefs = useRef(new Map<string, HTMLDivElement>());
  const saveWarned = useRef(false);

  const [powered, setPowered] = useState(false);
  const [mediaTick, setMediaTick] = useState(0);
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([]);
  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  const [audioError, setAudioError] = useState<string | null>(null);

  const sessionRef = useRef<WhipSession | null>(null);
  const outVideoRef = useRef<MediaStreamTrack | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [password, setPassword] = useState('');
  const [quality, setQuality] = useState<Quality>('720p');
  const [error, setError] = useState<string | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());

  const supported =
    typeof navigator !== 'undefined' &&
    !!navigator.mediaDevices?.getUserMedia &&
    typeof RTCPeerConnection !== 'undefined' &&
    typeof HTMLCanvasElement !== 'undefined' &&
    'captureStream' in HTMLCanvasElement.prototype;
  const canShareScreen = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getDisplayMedia;

  // ------------------------------------------------------------------ state helpers
  const update = useCallback((fn: (s: StudioState) => StudioState) => setStudio((prev) => fn(prev)), []);
  const scene = studio.scenes.find((s) => s.id === studio.activeSceneId) || studio.scenes[0];
  const sourceOf = (id: string) => studio.sources.find((s) => s.id === id);
  const selectedItem = scene.items.find((i) => i.id === selectedItemId) || null;
  const selectedSource = selectedItem ? sourceOf(selectedItem.sourceId) || null : null;

  const updateScene = (fn: (sc: Scene) => Scene) =>
    update((s) => ({ ...s, scenes: s.scenes.map((sc) => (sc.id === s.activeSceneId ? fn(sc) : sc)) }));
  const updateItem = (itemId: string, patch: Partial<SceneItem>) =>
    updateScene((sc) => ({ ...sc, items: sc.items.map((i) => (i.id === itemId ? { ...i, ...patch } : i)) }));
  const updateSource = useCallback(
    (id: string, patch: Partial<Source>) =>
      update((s) => ({ ...s, sources: s.sources.map((x) => (x.id === id ? ({ ...x, ...patch } as Source) : x)) })),
    [update]
  );
  const updateChannel = (id: string, patch: Partial<AudioChannelConfig>) =>
    update((s) => ({ ...s, audio: s.audio.map((a) => (a.id === id ? { ...a, ...patch } : a)) }));

  // Keep the compositor in step with the layout, and remember the layout in this browser
  useEffect(() => {
    compRef.current?.setState(studio);
    const t = window.setTimeout(() => {
      if (!saveStudio(studio) && !saveWarned.current) {
        saveWarned.current = true;
        showToast('The studio layout is too big to remember in this browser (try smaller images).', 'error');
      }
    }, 400);
    return () => window.clearTimeout(t);
  }, [studio]);

  const refreshDevices = useCallback(async () => {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setCameras(devices.filter((d) => d.kind === 'videoinput'));
      setMics(devices.filter((d) => d.kind === 'audioinput'));
    } catch {
      /* ignore */
    }
  }, []);

  // ------------------------------------------------------------------ power
  const powerOn = () => {
    const comp = new Compositor(studioRef.current);
    comp.onMediaChange = () => setMediaTick((t) => t + 1);
    comp.start();
    compRef.current = comp;
    const mixer = new AudioMixer();
    mixer.resume();
    mixerRef.current = mixer;
    if (!studioRef.current.sources.length) {
      // First visit: start with the camera full screen and a microphone
      const camId = uid();
      const itemId = uid();
      update((s) => ({
        ...s,
        sources: [{ id: camId, kind: 'camera', name: 'Camera 1', deviceId: '', mirror: false, fit: 'cover' }],
        scenes: s.scenes.map((sc) =>
          sc.id === s.activeSceneId ? { ...sc, items: [{ id: itemId, sourceId: camId, rect: FULL, visible: true, opacity: 1 }] } : sc
        ),
        audio: s.audio.some((a) => a.kind === 'mic')
          ? s.audio
          : [...s.audio, { id: uid(), kind: 'mic', deviceId: '', label: 'Microphone', volume: 1, muted: false }],
      }));
    }
    setPowered(true);
    refreshDevices();
  };

  const powerOff = () => {
    if (phase !== 'idle') return;
    compRef.current?.dispose();
    mixerRef.current?.dispose();
    compRef.current?.canvas.remove();
    compRef.current = null;
    mixerRef.current = null;
    openedKeys.current.clear();
    pendingMics.current.clear();
    setPowered(false);
  };

  // Put the program canvas on the page
  useEffect(() => {
    const comp = compRef.current;
    const host = previewHostRef.current;
    if (powered && comp && host && comp.canvas.parentElement !== host) {
      comp.canvas.className = 'block w-full h-full';
      host.appendChild(comp.canvas);
    }
  }, [powered]);

  useEffect(() => {
    if (!powered || !navigator.mediaDevices?.addEventListener) return;
    navigator.mediaDevices.addEventListener('devicechange', refreshDevices);
    return () => navigator.mediaDevices.removeEventListener('devicechange', refreshDevices);
  }, [powered, refreshDevices]);

  // Open cameras and images (screen shares and video files wait for a click)
  useEffect(() => {
    const comp = compRef.current;
    if (!powered || !comp) return;
    for (const src of studio.sources) {
      if (src.kind === 'text' || src.kind === 'color') continue;
      if (src.kind === 'video') {
        const el = comp.element(src.id);
        if (el instanceof HTMLVideoElement) el.loop = src.loop;
      }
      const key =
        src.kind === 'camera' ? `cam:${src.deviceId}` : src.kind === 'image' ? `img:${src.src.length}:${src.src.slice(-40)}` : src.kind;
      const prev = openedKeys.current.get(src.id);
      if (prev === key) continue;
      openedKeys.current.set(src.id, key);
      if (prev && (src.kind === 'camera' || src.kind === 'image')) comp.release(src.id);
      void comp.open(src).then(() => {
        if (src.kind !== 'camera') return;
        refreshDevices();
        if (!src.deviceId) {
          const actual = comp.stream(src.id)?.getVideoTracks()[0]?.getSettings().deviceId;
          if (actual) {
            openedKeys.current.set(src.id, `cam:${actual}`);
            updateSource(src.id, { deviceId: actual });
          }
        }
      });
    }
    for (const id of [...openedKeys.current.keys()]) if (!studio.sources.some((s) => s.id === id)) openedKeys.current.delete(id);
  }, [studio.sources, powered, refreshDevices, updateSource]);

  // Audio mixer: connect microphones, screen-share audio and video-file audio
  useEffect(() => {
    const mixer = mixerRef.current;
    const comp = compRef.current;
    if (!powered || !mixer || !comp) return;
    for (const ch of studio.audio) {
      if (ch.kind === 'mic') {
        const key = `mic:${ch.deviceId || ''}`;
        const pendingKey = `${ch.id}|${key}`;
        if (!mixer.has(ch.id, key) && !pendingMics.current.has(pendingKey)) {
          pendingMics.current.add(pendingKey);
          mixer
            .addMic(ch.id, ch.deviceId)
            .then(() => {
              setAudioError(null);
              const cur = studioRef.current.audio.find((a) => a.id === ch.id);
              if (!cur) mixer.remove(ch.id);
              else mixer.set(ch.id, cur.volume, cur.muted);
              refreshDevices();
            })
            .catch((err) => {
              const name = (err as DOMException)?.name;
              setAudioError(
                name === 'NotAllowedError'
                  ? 'Microphone permission was blocked. Allow it in the address bar.'
                  : name === 'NotFoundError' || name === 'OverconstrainedError'
                    ? 'That microphone is not connected.'
                    : 'Could not open the microphone.'
              );
            })
            .finally(() => pendingMics.current.delete(pendingKey));
        }
      } else if (ch.sourceId) {
        const src = studio.sources.find((s) => s.id === ch.sourceId);
        const rt = comp.status(ch.sourceId);
        if (src?.kind === 'screen' && rt.status === 'ready' && rt.stream) {
          const key = `screen:${rt.stream.id}`;
          if (!mixer.has(ch.id, key) && !mixer.addStream(ch.id, rt.stream, key)) mixer.remove(ch.id);
        } else if (src?.kind === 'video' && rt.el instanceof HTMLVideoElement && rt.objectUrl) {
          const key = `video:${rt.objectUrl}`;
          if (!mixer.has(ch.id, key)) mixer.addElement(ch.id, rt.el, key);
        } else {
          mixer.remove(ch.id);
        }
      }
      mixer.set(ch.id, ch.volume, ch.muted);
    }
    for (const id of mixer.ids()) if (!studio.audio.some((a) => a.id === id)) mixer.remove(id);
  }, [studio.audio, studio.sources, mediaTick, powered, refreshDevices]);

  // Level meters
  useEffect(() => {
    if (!powered) return;
    let raf = 0;
    const loop = () => {
      const m = mixerRef.current;
      if (m)
        for (const [id, el] of meterRefs.current) {
          const l = m.level(id);
          el.style.width = `${Math.round(Math.sqrt(l) * 100)}%`;
          el.style.background = l > 0.9 ? '#e11d48' : l > 0.45 ? '#f59e0b' : '#10b981';
        }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [powered]);

  // ------------------------------------------------------------------ sources
  const addSource = (source: Source, rect: Rect) => {
    const itemId = uid();
    update((s) => ({
      ...s,
      sources: [...s.sources, source],
      scenes: s.scenes.map((sc) =>
        sc.id === s.activeSceneId ? { ...sc, items: [...sc.items, { id: itemId, sourceId: source.id, rect, visible: true, opacity: 1 }] } : sc
      ),
      audio:
        source.kind === 'screen' || source.kind === 'video'
          ? [...s.audio, { id: uid(), kind: 'source', sourceId: source.id, label: source.name, volume: 1, muted: false }]
          : s.audio,
    }));
    setSelectedItemId(itemId);
    setAddOpen(false);
  };

  const addExisting = (sourceId: string) => {
    const other = studio.scenes.flatMap((sc) => sc.items).find((i) => i.sourceId === sourceId);
    const itemId = uid();
    updateScene((sc) => ({
      ...sc,
      items: [...sc.items, { id: itemId, sourceId, rect: other?.rect || FULL, visible: true, opacity: other?.opacity ?? 1 }],
    }));
    setSelectedItemId(itemId);
    setAddOpen(false);
  };

  const newSource = async (kind: SourceKind) => {
    const n = studio.sources.filter((s) => s.kind === kind).length + 1;
    const id = uid();
    const comp = compRef.current;
    if (kind === 'camera') {
      addSource({ id, kind, name: `Camera ${n}`, deviceId: '', mirror: false, fit: 'cover' }, FULL);
    } else if (kind === 'screen') {
      const source = { id, kind, name: `Screen ${n}`, fit: 'contain' } as const;
      comp?.shareScreen(source); // must run inside the click
      addSource(source, FULL);
    } else if (kind === 'image') {
      setAddOpen(false);
      const file = await pickFile('image/*');
      if (!file) return;
      try {
        const img = await readImage(file);
        const big = img.w >= STUDIO_W * 0.9 || img.h >= STUDIO_H * 0.9;
        addSource({ id, kind, name: file.name.replace(/\.[^.]+$/, '') || `Image ${n}`, src: img.src, fit: 'contain' }, big ? FULL : centered(img.w, img.h));
      } catch (err) {
        showToast((err as Error).message, 'error');
      }
    } else if (kind === 'video') {
      setAddOpen(false);
      const file = await pickFile('video/*');
      if (!file) return;
      const source = { id, kind, name: file.name.replace(/\.[^.]+$/, '') || `Video ${n}`, fileName: file.name, loop: false, fit: 'contain' } as const;
      comp?.loadVideoFile(source, file);
      addSource(source, FULL);
    } else if (kind === 'text') {
      addSource(
        {
          id,
          kind,
          name: `Title ${n}`,
          text: 'Charis Christian Center',
          subtext: 'Sunday Service',
          fontSize: 44,
          color: '#ffffff',
          background: '#0f172a',
          bgOpacity: 0.85,
          align: 'left',
          bold: true,
        },
        LAYOUTS[1].rect
      );
    } else {
      addSource({ id, kind, name: `Colour ${n}`, color: '#0f172a' }, FULL);
    }
  };

  const moveItem = (itemId: string, dir: 1 | -1) =>
    updateScene((sc) => {
      const i = sc.items.findIndex((x) => x.id === itemId);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= sc.items.length) return sc;
      const items = [...sc.items];
      [items[i], items[j]] = [items[j], items[i]];
      return { ...sc, items };
    });

  const removeItem = (itemId: string) => {
    update((s) => {
      const item = s.scenes.flatMap((sc) => sc.items).find((i) => i.id === itemId);
      if (!item) return s;
      const scenes = s.scenes.map((sc) => ({ ...sc, items: sc.items.filter((i) => i.id !== itemId) }));
      const used = scenes.some((sc) => sc.items.some((i) => i.sourceId === item.sourceId));
      return used
        ? { ...s, scenes }
        : { ...s, scenes, sources: s.sources.filter((x) => x.id !== item.sourceId), audio: s.audio.filter((a) => a.sourceId !== item.sourceId) };
    });
    if (selectedItemId === itemId) setSelectedItemId(null);
  };

  const replaceImage = async (sourceId: string) => {
    const file = await pickFile('image/*');
    if (!file) return;
    try {
      const img = await readImage(file);
      updateSource(sourceId, { src: img.src });
    } catch (err) {
      showToast((err as Error).message, 'error');
    }
  };

  const replaceVideo = async (sourceId: string) => {
    const file = await pickFile('video/*');
    const src = studioRef.current.sources.find((s) => s.id === sourceId);
    if (!file || src?.kind !== 'video') return;
    updateSource(sourceId, { fileName: file.name });
    compRef.current?.loadVideoFile({ ...src, fileName: file.name }, file);
  };

  // ------------------------------------------------------------------ scenes
  const switchScene = (id: string) => {
    if (id === studio.activeSceneId) return;
    setSelectedItemId(null);
    update((s) => ({ ...s, activeSceneId: id }));
  };
  const addScene = (copyOf?: Scene) => {
    const name = window.prompt('Scene name', copyOf ? `${copyOf.name} copy` : `Scene ${studio.scenes.length + 1}`);
    if (!name?.trim()) return;
    const sc: Scene = {
      id: uid(),
      name: name.trim(),
      items: copyOf ? copyOf.items.map((i) => ({ ...i, id: uid() })) : [],
    };
    setSelectedItemId(null);
    update((s) => ({ ...s, scenes: [...s.scenes, sc], activeSceneId: sc.id }));
  };
  const renameScene = (sc: Scene) => {
    const name = window.prompt('Rename scene', sc.name);
    if (name?.trim()) update((s) => ({ ...s, scenes: s.scenes.map((x) => (x.id === sc.id ? { ...x, name: name.trim() } : x)) }));
  };
  const deleteScene = (sc: Scene) => {
    if (studio.scenes.length < 2 || !window.confirm(`Delete the scene “${sc.name}”?`)) return;
    update((s) => {
      const scenes = s.scenes.filter((x) => x.id !== sc.id);
      const used = new Set(scenes.flatMap((x) => x.items.map((i) => i.sourceId)));
      return {
        ...s,
        scenes,
        activeSceneId: s.activeSceneId === sc.id ? scenes[0].id : s.activeSceneId,
        sources: s.sources.filter((x) => used.has(x.id)),
        audio: s.audio.filter((a) => !a.sourceId || used.has(a.sourceId)),
      };
    });
    setSelectedItemId(null);
  };

  // Number keys 1–9 switch scenes (when not typing)
  useEffect(() => {
    if (!powered) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable) return;
      const n = Number(e.key);
      const sc = n >= 1 && n <= 9 ? studioRef.current.scenes[n - 1] : undefined;
      if (sc) {
        setSelectedItemId(null);
        update((s) => ({ ...s, activeSceneId: sc.id }));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [powered, update]);

  // ------------------------------------------------------------------ drag & resize on the preview
  const dragRef = useRef<{ itemId: string; mode: 'move' | 'resize'; sx: number; sy: number; r0: Rect; scale: number; keepAspect: boolean } | null>(null);

  const onBoxDown = (e: React.PointerEvent, item: SceneItem, mode: 'move' | 'resize') => {
    e.stopPropagation();
    e.preventDefault();
    setSelectedItemId(item.id);
    const box = overlayRef.current!.getBoundingClientRect();
    const src = sourceOf(item.sourceId);
    dragRef.current = {
      itemId: item.id,
      mode,
      sx: e.clientX,
      sy: e.clientY,
      r0: item.rect,
      scale: STUDIO_W / box.width,
      keepAspect: !!src && src.kind !== 'text' && src.kind !== 'color',
    };
    overlayRef.current!.setPointerCapture(e.pointerId);
  };

  const onOverlayMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d) return;
    const dx = (e.clientX - d.sx) * d.scale;
    const dy = (e.clientY - d.sy) * d.scale;
    const S = e.altKey ? 0 : 12;
    const snap = (v: number, targets: number[]) => targets.find((t) => Math.abs(v - t) < S) ?? v;
    let r: Rect;
    if (d.mode === 'move') {
      const x = d.r0.x + dx;
      const y = d.r0.y + dy;
      r = {
        ...d.r0,
        x: snap(x, [0, STUDIO_W - d.r0.w, (STUDIO_W - d.r0.w) / 2]),
        y: snap(y, [0, STUDIO_H - d.r0.h, (STUDIO_H - d.r0.h) / 2]),
      };
    } else {
      let w = Math.max(24, d.r0.w + dx);
      let h = Math.max(16, d.r0.h + dy);
      if (d.keepAspect && !e.shiftKey) {
        w = snap(d.r0.x + w, [STUDIO_W]) - d.r0.x;
        h = (w * d.r0.h) / d.r0.w;
      } else {
        w = snap(d.r0.x + w, [STUDIO_W]) - d.r0.x;
        h = snap(d.r0.y + h, [STUDIO_H]) - d.r0.y;
      }
      r = { ...d.r0, w, h };
    }
    updateItem(d.itemId, { rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) } });
  };

  const onOverlayUp = (e: React.PointerEvent) => {
    dragRef.current = null;
    if (overlayRef.current?.hasPointerCapture(e.pointerId)) overlayRef.current.releasePointerCapture(e.pointerId);
  };

  const onOverlayKey = (e: React.KeyboardEvent) => {
    if (!selectedItem || !e.key.startsWith('Arrow')) return;
    e.preventDefault();
    const step = e.shiftKey ? 10 : 1;
    const r = selectedItem.rect;
    const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
    const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
    updateItem(selectedItem.id, { rect: { ...r, x: r.x + dx, y: r.y + dy } });
  };

  // ------------------------------------------------------------------ broadcast
  const applyQuality = (pc: RTCPeerConnection, q: Quality) => {
    for (const sender of pc.getSenders()) {
      if (sender.track?.kind !== 'video') continue;
      const params = sender.getParameters();
      if (!params.encodings?.length) continue;
      params.encodings[0].maxBitrate = QUALITY[q].bitrate;
      params.encodings[0].scaleResolutionDownBy = QUALITY[q].scale;
      sender.setParameters(params).catch(() => undefined);
    }
  };

  const endSession = () => {
    const s = sessionRef.current;
    sessionRef.current = null;
    outVideoRef.current?.stop();
    outVideoRef.current = null;
    setStartedAt(null);
    setPhase('idle');
    return s?.stop();
  };

  const startBroadcast = async () => {
    const comp = compRef.current;
    const mixer = mixerRef.current;
    if (!comp || !mixer) return;
    if (!password.trim()) {
      setError('Enter the broadcast password.');
      return;
    }
    setError(null);
    mixer.resume();
    const video = comp.canvas.captureStream(STUDIO_FPS).getVideoTracks()[0];
    const audio = mixer.output.stream.getAudioTracks()[0];
    outVideoRef.current = video;
    const out = new MediaStream(audio ? [video, audio] : [video]);
    setPhase('connecting');
    try {
      const session = await startWhip(
        whipEndpoint(whipUrl, streamPath),
        out,
        { user: 'publisher', pass: password.trim() },
        (state) => {
          if (state === 'connected') {
            setPhase('live');
            setStartedAt((t) => t ?? Date.now());
          }
          if (state === 'failed') {
            setError('The connection to the streaming server dropped. Press Start broadcast to reconnect.');
            endSession();
          }
        },
        QUALITY[quality].bitrate
      );
      sessionRef.current = session;
      applyQuality(session.pc, quality);
    } catch (err) {
      video.stop();
      outVideoRef.current = null;
      setError((err as Error).message);
      setPhase('idle');
    }
  };

  const stopBroadcast = async () => {
    await endSession();
    showToast('Broadcast stopped.', 'success');
  };

  const changeQuality = (q: Quality) => {
    setQuality(q);
    if (sessionRef.current) applyQuality(sessionRef.current.pc, q);
  };

  useEffect(() => {
    if (phase !== 'live') return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [phase]);

  useEffect(() => {
    if (phase === 'idle') return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [phase]);

  useEffect(
    () => () => {
      sessionRef.current?.stop();
      outVideoRef.current?.stop();
      compRef.current?.dispose();
      mixerRef.current?.dispose();
    },
    []
  );

  // ------------------------------------------------------------------ render
  if (!supported) {
    return (
      <div className="bg-white rounded-3xl border border-slate-200 shadow-sm p-5 text-sm text-slate-500">
        This browser can’t run the broadcast studio. Use a current Chrome or Edge on a computer.
      </div>
    );
  }

  const isLive = phase === 'live';
  const busy = phase === 'connecting';
  const items = scene.items;
  const notInScene = studio.sources.filter((s) => !items.some((i) => i.sourceId === s.id));
  const attention = items
    .map((i) => ({ item: i, src: sourceOf(i.sourceId), rt: compRef.current?.status(i.sourceId) }))
    .filter((x) => x.src && x.rt && (x.rt.status === 'needs-action' || x.rt.status === 'error'));

  return (
    <div className="bg-white rounded-3xl border border-slate-200 shadow-sm overflow-hidden">
      <div className="px-5 py-4 flex flex-wrap items-center justify-between gap-3 border-b border-slate-100">
        <div className="flex items-center gap-3 min-w-0">
          <Layers size={20} className={isLive ? 'text-rose-600' : 'text-gold-600'} />
          <div className="min-w-0">
            <div className="text-xs font-black uppercase tracking-widest text-slate-600">Broadcast studio</div>
            <div className="text-xs text-slate-500">
              Mix cameras, screen shares, slides, logos, videos and titles into scenes — like OBS, in the browser.
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {isLive && (
            <span className="flex items-center gap-2 px-3 py-1 rounded-full bg-rose-600 text-white text-[11px] font-black uppercase tracking-widest">
              <Radio size={12} className="animate-pulse" /> On air {startedAt ? fmtElapsed(Math.floor((now - startedAt) / 1000)) : ''}
            </span>
          )}
          {powered && phase === 'idle' && (
            <button type="button" onClick={powerOff} className={btnCls} title="Turn off cameras and microphones">
              <Power size={12} /> Close studio
            </button>
          )}
        </div>
      </div>

      {!powered ? (
        <div className="p-8 flex flex-col items-center text-center gap-4">
          <div className="text-sm text-slate-500 max-w-lg">
            Build scenes from your cameras, a shared screen (slides, lyrics), images, video files and on-screen titles, then switch
            between them during the service. Your layout is remembered on this computer.
          </div>
          <button
            type="button"
            onClick={powerOn}
            className="flex items-center gap-2 px-5 py-2.5 bg-slate-900 text-white rounded-xl text-xs font-black uppercase tracking-widest"
          >
            <Power size={14} /> Open studio
          </button>
          <div className="text-[11px] text-slate-400">Works best in Chrome or Edge on a laptop or desktop.</div>
        </div>
      ) : (
        <div className="p-4 space-y-4">
          {/* Scenes */}
          <div className="flex flex-wrap items-center gap-2">
            <span className={labelCls + ' mb-0 mr-1'}>Scenes</span>
            {studio.scenes.map((sc, i) => (
              <button
                key={sc.id}
                type="button"
                onClick={() => switchScene(sc.id)}
                onDoubleClick={() => renameScene(sc)}
                title={`Key ${i + 1} · double-click to rename`}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold border ${
                  sc.id === studio.activeSceneId
                    ? isLive
                      ? 'bg-rose-600 border-rose-600 text-white'
                      : 'bg-slate-900 border-slate-900 text-white'
                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                }`}
              >
                <span className="opacity-50 mr-1">{i + 1}</span>
                {sc.name}
              </button>
            ))}
            <button type="button" className={iconBtn} title="New scene" onClick={() => addScene()}>
              <Plus size={16} />
            </button>
            <button type="button" className={iconBtn} title="Duplicate this scene" onClick={() => addScene(scene)}>
              <Copy size={14} />
            </button>
            <button
              type="button"
              className={iconBtn}
              title="Delete this scene"
              disabled={studio.scenes.length < 2}
              onClick={() => deleteScene(scene)}
            >
              <Trash2 size={14} />
            </button>
            <div className="ml-auto flex items-center gap-2">
              <span className={labelCls + ' mb-0'}>Transition</span>
              <select
                className="px-2 py-1 bg-slate-50 border border-slate-200 rounded-lg text-xs"
                value={studio.transition}
                onChange={(e) => update((s) => ({ ...s, transition: e.target.value as 'cut' | 'fade' }))}
              >
                <option value="cut">Cut</option>
                <option value="fade">Fade</option>
              </select>
              {studio.transition === 'fade' && (
                <select
                  className="px-2 py-1 bg-slate-50 border border-slate-200 rounded-lg text-xs"
                  value={studio.transitionMs}
                  onChange={(e) => update((s) => ({ ...s, transitionMs: Number(e.target.value) }))}
                >
                  {[250, 400, 700, 1000, 1500].map((ms) => (
                    <option key={ms} value={ms}>
                      {ms} ms
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>

          <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_320px]">
            {/* Program preview */}
            <div className="space-y-2 min-w-0">
              <div className={`relative aspect-video rounded-2xl bg-black overflow-hidden ring-2 ${isLive ? 'ring-rose-600' : 'ring-transparent'}`}>
                <div ref={previewHostRef} className="absolute inset-0" />
                <div
                  ref={overlayRef}
                  tabIndex={0}
                  className="absolute inset-0 outline-none touch-none select-none"
                  onPointerDown={() => setSelectedItemId(null)}
                  onPointerMove={onOverlayMove}
                  onPointerUp={onOverlayUp}
                  onPointerCancel={onOverlayUp}
                  onKeyDown={onOverlayKey}
                >
                  {items.map((item) => {
                    if (!item.visible) return null;
                    const sel = item.id === selectedItemId;
                    return (
                      <div
                        key={item.id}
                        onPointerDown={(e) => onBoxDown(e, item, 'move')}
                        className={`absolute cursor-move ${sel ? 'outline outline-2 outline-amber-400' : 'hover:outline hover:outline-1 hover:outline-white/40'}`}
                        style={{
                          left: `${(item.rect.x / STUDIO_W) * 100}%`,
                          top: `${(item.rect.y / STUDIO_H) * 100}%`,
                          width: `${(item.rect.w / STUDIO_W) * 100}%`,
                          height: `${(item.rect.h / STUDIO_H) * 100}%`,
                        }}
                      >
                        {sel && (
                          <div
                            onPointerDown={(e) => onBoxDown(e, item, 'resize')}
                            className="absolute -right-2 -bottom-2 w-4 h-4 bg-amber-400 border-2 border-white rounded-sm cursor-nwse-resize"
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
                {busy && (
                  <div className="absolute inset-0 flex items-center justify-center bg-black/50 text-white text-sm gap-2 pointer-events-none">
                    <Loader2 size={18} className="animate-spin" /> Connecting to the streaming server…
                  </div>
                )}
              </div>
              <div className="text-[11px] text-slate-400">
                Drag to move · drag the corner to resize (Shift = free resize, Alt = no snapping) · arrow keys nudge · keys 1–9 switch
                scenes. The yellow outline is only shown here, not to viewers.
              </div>
              {attention.map(({ item, src, rt }) => (
                <div
                  key={item.id}
                  className="flex flex-wrap items-center gap-2 p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs"
                >
                  <AlertTriangle size={14} className="shrink-0" />
                  <b>{src!.name}:</b> {rt!.message}
                  {src!.kind === 'screen' && canShareScreen && (
                    <button type="button" className={btnCls + ' ml-auto'} onClick={() => compRef.current?.shareScreen(src as never)}>
                      <Monitor size={12} /> Share screen
                    </button>
                  )}
                  {src!.kind === 'video' && (
                    <button type="button" className={btnCls + ' ml-auto'} onClick={() => replaceVideo(src!.id)}>
                      <Film size={12} /> Choose file
                    </button>
                  )}
                  {src!.kind === 'camera' && (
                    <button
                      type="button"
                      className={btnCls + ' ml-auto'}
                      onClick={() => {
                        openedKeys.current.delete(src!.id);
                        compRef.current?.release(src!.id);
                        update((s) => ({ ...s, sources: [...s.sources] }));
                      }}
                    >
                      <RotateCcw size={12} /> Retry
                    </button>
                  )}
                </div>
              ))}
            </div>

            {/* Sources */}
            <div className="space-y-3">
              <div className="rounded-2xl border border-slate-200">
                <div className="flex items-center justify-between px-3 py-2 border-b border-slate-100">
                  <span className={labelCls + ' mb-0'}>Sources in “{scene.name}”</span>
                  <button type="button" className={btnCls} onClick={() => setAddOpen((o) => !o)}>
                    {addOpen ? <X size={12} /> : <Plus size={12} />} Add
                  </button>
                </div>
                {addOpen && (
                  <div className="p-2 border-b border-slate-100 bg-slate-50 space-y-1">
                    {KINDS.filter((k) => k.kind !== 'screen' || canShareScreen).map(({ kind, label, hint, Icon }) => (
                      <button
                        key={kind}
                        type="button"
                        onClick={() => newSource(kind)}
                        className="w-full flex items-center gap-3 px-2 py-1.5 rounded-lg hover:bg-white text-left"
                      >
                        <Icon size={16} className="text-slate-500" />
                        <span className="text-sm font-semibold text-slate-800">{label}</span>
                        <span className="text-[11px] text-slate-400 truncate">{hint}</span>
                      </button>
                    ))}
                    {notInScene.length > 0 && (
                      <>
                        <div className={labelCls + ' px-2 pt-2'}>From other scenes</div>
                        {notInScene.map((s) => {
                          const Icon = kindIcon(s.kind);
                          return (
                            <button
                              key={s.id}
                              type="button"
                              onClick={() => addExisting(s.id)}
                              className="w-full flex items-center gap-3 px-2 py-1.5 rounded-lg hover:bg-white text-left"
                            >
                              <Icon size={16} className="text-slate-400" />
                              <span className="text-sm text-slate-700 truncate">{s.name}</span>
                            </button>
                          );
                        })}
                      </>
                    )}
                  </div>
                )}
                <div className="max-h-64 overflow-y-auto">
                  {items.length === 0 && <div className="p-4 text-xs text-slate-400 text-center">Empty scene — add a source.</div>}
                  {[...items].reverse().map((item, ri) => {
                    const src = sourceOf(item.sourceId);
                    if (!src) return null;
                    const Icon = kindIcon(src.kind);
                    const st = compRef.current?.status(src.id).status;
                    const idx = items.length - 1 - ri;
                    return (
                      <div
                        key={item.id}
                        onClick={() => setSelectedItemId(item.id)}
                        className={`flex items-center gap-1 px-2 py-1.5 cursor-pointer border-l-2 ${
                          item.id === selectedItemId ? 'bg-amber-50 border-amber-400' : 'border-transparent hover:bg-slate-50'
                        }`}
                      >
                        <Icon size={14} className="text-slate-500 shrink-0 ml-1" />
                        <span className={`flex-1 truncate text-sm ${item.visible ? 'text-slate-800' : 'text-slate-400 line-through'}`}>
                          {src.name}
                        </span>
                        {(st === 'needs-action' || st === 'error') && <AlertTriangle size={12} className="text-amber-500 shrink-0" />}
                        {st === 'loading' && <Loader2 size={12} className="animate-spin text-slate-400 shrink-0" />}
                        <button
                          type="button"
                          className={iconBtn}
                          title={item.visible ? 'Hide' : 'Show'}
                          onClick={(e) => {
                            e.stopPropagation();
                            updateItem(item.id, { visible: !item.visible });
                          }}
                        >
                          {item.visible ? <Eye size={14} /> : <EyeOff size={14} />}
                        </button>
                        <button
                          type="button"
                          className={iconBtn}
                          title="Move up (in front)"
                          disabled={idx === items.length - 1}
                          onClick={(e) => {
                            e.stopPropagation();
                            moveItem(item.id, 1);
                          }}
                        >
                          <ArrowUp size={14} />
                        </button>
                        <button
                          type="button"
                          className={iconBtn}
                          title="Move down (behind)"
                          disabled={idx === 0}
                          onClick={(e) => {
                            e.stopPropagation();
                            moveItem(item.id, -1);
                          }}
                        >
                          <ArrowDown size={14} />
                        </button>
                        <button
                          type="button"
                          className={iconBtn}
                          title="Remove from scene"
                          onClick={(e) => {
                            e.stopPropagation();
                            removeItem(item.id);
                          }}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Properties */}
              {selectedItem && selectedSource && (
                <SourceProperties
                  item={selectedItem}
                  source={selectedSource}
                  cameras={cameras}
                  canShareScreen={canShareScreen}
                  onItem={(patch) => updateItem(selectedItem.id, patch)}
                  onSource={(patch) => updateSource(selectedSource.id, patch)}
                  onShareScreen={() => selectedSource.kind === 'screen' && compRef.current?.shareScreen(selectedSource)}
                  onReplaceImage={() => replaceImage(selectedSource.id)}
                  onReplaceVideo={() => replaceVideo(selectedSource.id)}
                  onVideo={(a) =>
                    selectedSource.kind === 'video' && compRef.current?.videoControl(selectedSource.id, a, selectedSource.loop)
                  }
                />
              )}
            </div>
          </div>

          {/* Audio mixer */}
          <div className="rounded-2xl border border-slate-200">
            <div className="flex items-center justify-between px-3 py-2 border-b border-slate-100">
              <span className={labelCls + ' mb-0'}>Audio mixer</span>
              <button
                type="button"
                className={btnCls}
                onClick={() =>
                  update((s) => ({
                    ...s,
                    audio: [
                      ...s.audio,
                      { id: uid(), kind: 'mic', deviceId: '', label: `Microphone ${s.audio.filter((a) => a.kind === 'mic').length + 1}`, volume: 1, muted: false },
                    ],
                  }))
                }
              >
                <Plus size={12} /> Microphone
              </button>
            </div>
            {audioError && (
              <div className="mx-3 mt-2 flex items-center gap-2 p-2 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-xs">
                <AlertTriangle size={12} /> {audioError}
              </div>
            )}
            {studio.audio.length === 0 && <div className="p-4 text-xs text-slate-400 text-center">No audio — add a microphone.</div>}
            <div className="divide-y divide-slate-100">
              {studio.audio.map((ch) => {
                const src = ch.sourceId ? sourceOf(ch.sourceId) : undefined;
                return (
                  <div key={ch.id} className="px-3 py-2 grid gap-2 items-center sm:grid-cols-[200px_minmax(0,1fr)_auto]">
                    <div className="min-w-0">
                      {ch.kind === 'mic' ? (
                        <select
                          className="w-full px-2 py-1 bg-slate-50 border border-slate-200 rounded-lg text-xs"
                          value={ch.deviceId || ''}
                          onChange={(e) => updateChannel(ch.id, { deviceId: e.target.value })}
                        >
                          <option value="">Default microphone</option>
                          {mics
                            .filter((m) => m.deviceId && m.deviceId !== 'default' && m.deviceId !== 'communications')
                            .map((m, i) => (
                              <option key={m.deviceId} value={m.deviceId}>
                                {m.label || `Microphone ${i + 1}`}
                              </option>
                            ))}
                        </select>
                      ) : (
                        <div className="text-xs font-semibold text-slate-700 truncate flex items-center gap-1.5">
                          {src && React.createElement(kindIcon(src.kind), { size: 12, className: 'text-slate-400' })}
                          {src?.name || ch.label}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-2 min-w-0">
                      <div className="relative h-2 flex-1 rounded-full bg-slate-100 overflow-hidden">
                        <div
                          ref={(el) => {
                            if (el) meterRefs.current.set(ch.id, el);
                            else meterRefs.current.delete(ch.id);
                          }}
                          className="absolute inset-y-0 left-0 transition-[width] duration-75"
                          style={{ width: 0 }}
                        />
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={1.5}
                        step={0.01}
                        value={ch.volume}
                        onChange={(e) => updateChannel(ch.id, { volume: Number(e.target.value) })}
                        className="w-28 accent-slate-900"
                        title={`Volume ${Math.round(ch.volume * 100)}%`}
                      />
                      <span className="w-10 text-right text-[11px] tabular-nums text-slate-500">{Math.round(ch.volume * 100)}%</span>
                    </div>
                    <div className="flex items-center gap-1 justify-end">
                      <button
                        type="button"
                        className={`p-1.5 rounded-lg ${ch.muted ? 'bg-rose-100 text-rose-700' : 'text-slate-500 hover:bg-slate-100'}`}
                        title={ch.muted ? 'Unmute' : 'Mute'}
                        onClick={() => updateChannel(ch.id, { muted: !ch.muted })}
                      >
                        {ch.muted ? <MicOff size={14} /> : <Mic size={14} />}
                      </button>
                      {ch.kind === 'mic' && (
                        <button
                          type="button"
                          className={iconBtn}
                          title="Remove microphone"
                          onClick={() => update((s) => ({ ...s, audio: s.audio.filter((a) => a.id !== ch.id) }))}
                        >
                          <Trash2 size={14} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Broadcast */}
          <div className="rounded-2xl border border-slate-200 p-3 space-y-3">
            <div className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] items-end">
              <label className="block">
                <span className={labelCls}>Quality</span>
                <select className={inputCls} value={quality} disabled={busy} onChange={(e) => changeQuality(e.target.value as Quality)}>
                  {(Object.keys(QUALITY) as Quality[]).map((q) => (
                    <option key={q} value={q}>
                      {QUALITY[q].label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block">
                <span className={labelCls}>Broadcast password</span>
                <input
                  type="password"
                  autoComplete="off"
                  className={inputCls}
                  placeholder="Same as in OBS"
                  value={password}
                  disabled={isLive || busy}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </label>
              {isLive ? (
                <button
                  type="button"
                  onClick={stopBroadcast}
                  className="flex items-center justify-center gap-2 px-4 py-2.5 bg-slate-900 text-white rounded-xl text-xs font-black uppercase tracking-widest"
                >
                  <Square size={14} /> Stop broadcast
                </button>
              ) : (
                <button
                  type="button"
                  onClick={startBroadcast}
                  disabled={busy}
                  className="flex items-center justify-center gap-2 px-4 py-2.5 bg-rose-600 text-white rounded-xl text-xs font-black uppercase tracking-widest disabled:opacity-60"
                >
                  {busy ? <Loader2 size={14} className="animate-spin" /> : <Radio size={14} />} Start broadcast
                </button>
              )}
            </div>
            {error && (
              <div className="flex items-start gap-2 p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-medium">
                <AlertTriangle size={14} className="shrink-0 mt-0.5" /> {error}
              </div>
            )}
            <p className="text-[11px] text-slate-500">
              {isLive
                ? liveTitle
                  ? `Members watching “${liveTitle}” at /live now see the studio output. Switch scenes any time.`
                  : 'The studio is on the server. Schedule a service with source “Church streaming server” and press Go live so members can watch at /live.'
                : 'Keep this tab open and in front while you broadcast — browsers slow down background tabs. Plug the computer in and use a wired or strong Wi-Fi connection.'}
            </p>
            {phase === 'idle' && (
              <button
                type="button"
                className="text-[11px] text-slate-400 hover:text-rose-600 underline"
                onClick={() => {
                  if (!window.confirm('Remove all scenes and sources and start again?')) return;
                  setSelectedItemId(null);
                  const fresh = defaultStudio();
                  update(() => fresh);
                }}
              >
                Reset studio layout
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------------------------

interface SourcePropertiesProps {
  item: SceneItem;
  source: Source;
  cameras: MediaDeviceInfo[];
  canShareScreen: boolean;
  onItem: (patch: Partial<SceneItem>) => void;
  onSource: (patch: Partial<Source>) => void;
  onShareScreen: () => void;
  onReplaceImage: () => void;
  onReplaceVideo: () => void;
  onVideo: (action: 'play' | 'pause' | 'restart') => void;
}

const SourceProperties: React.FC<SourcePropertiesProps> = ({
  item,
  source,
  cameras,
  canShareScreen,
  onItem,
  onSource,
  onShareScreen,
  onReplaceImage,
  onReplaceVideo,
  onVideo,
}) => {
  const r = item.rect;
  const num = (v: string) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : 0);
  const fitSelect = 'fit' in source && (
    <label className="block">
      <span className={labelCls}>Fit</span>
      <select className={inputCls} value={source.fit} onChange={(e) => onSource({ fit: e.target.value as never })}>
        <option value="cover">Fill (crop edges)</option>
        <option value="contain">Fit (show all)</option>
        <option value="stretch">Stretch</option>
      </select>
    </label>
  );

  return (
    <div className="rounded-2xl border border-slate-200 p-3 space-y-3">
      <input
        className={inputCls + ' font-semibold'}
        value={source.name}
        onChange={(e) => onSource({ name: e.target.value })}
        aria-label="Source name"
      />

      {source.kind === 'camera' && (
        <div className="grid grid-cols-2 gap-2">
          <label className="block col-span-2">
            <span className={labelCls}>Camera</span>
            <select className={inputCls} value={source.deviceId} onChange={(e) => onSource({ deviceId: e.target.value })}>
              {!cameras.some((c) => c.deviceId === source.deviceId) && <option value={source.deviceId}>Default camera</option>}
              {cameras.map((c, i) => (
                <option key={c.deviceId} value={c.deviceId}>
                  {c.label || `Camera ${i + 1}`}
                </option>
              ))}
            </select>
          </label>
          {fitSelect}
          <label className="flex items-center gap-2 text-xs text-slate-600 mt-5">
            <input type="checkbox" checked={source.mirror} onChange={(e) => onSource({ mirror: e.target.checked })} /> Mirror
          </label>
        </div>
      )}

      {source.kind === 'screen' && (
        <div className="grid grid-cols-2 gap-2 items-end">
          {fitSelect}
          {canShareScreen && (
            <button type="button" className={btnCls + ' justify-center py-2'} onClick={onShareScreen}>
              <Monitor size={12} /> Change screen
            </button>
          )}
        </div>
      )}

      {source.kind === 'image' && (
        <div className="grid grid-cols-2 gap-2 items-end">
          {fitSelect}
          <button type="button" className={btnCls + ' justify-center py-2'} onClick={onReplaceImage}>
            <ImageIcon size={12} /> Replace image
          </button>
        </div>
      )}

      {source.kind === 'video' && (
        <div className="space-y-2">
          <div className="text-[11px] text-slate-500 truncate">{source.fileName || 'No file chosen'}</div>
          <div className="flex flex-wrap gap-1.5">
            <button type="button" className={btnCls} onClick={() => onVideo('play')}>
              <Play size={12} /> Play
            </button>
            <button type="button" className={btnCls} onClick={() => onVideo('pause')}>
              <Pause size={12} /> Pause
            </button>
            <button type="button" className={btnCls} onClick={() => onVideo('restart')}>
              <RotateCcw size={12} /> Restart
            </button>
            <button type="button" className={btnCls} onClick={onReplaceVideo}>
              <Film size={12} /> File
            </button>
          </div>
          <div className="grid grid-cols-2 gap-2 items-end">
            {fitSelect}
            <label className="flex items-center gap-2 text-xs text-slate-600 pb-2">
              <input type="checkbox" checked={source.loop} onChange={(e) => onSource({ loop: e.target.checked })} /> Loop
            </label>
          </div>
        </div>
      )}

      {source.kind === 'text' && (
        <div className="space-y-2">
          <label className="block">
            <span className={labelCls}>Text</span>
            <textarea
              rows={2}
              className={inputCls + ' resize-y'}
              value={source.text}
              onChange={(e) => onSource({ text: e.target.value })}
            />
          </label>
          <label className="block">
            <span className={labelCls}>Second line (optional)</span>
            <input className={inputCls} value={source.subtext} onChange={(e) => onSource({ subtext: e.target.value })} />
          </label>
          <div className="grid grid-cols-3 gap-2">
            <label className="block">
              <span className={labelCls}>Size</span>
              <input
                type="number"
                min={12}
                max={200}
                className={inputCls}
                value={source.fontSize}
                onChange={(e) => onSource({ fontSize: Math.max(12, Math.min(200, num(e.target.value))) })}
              />
            </label>
            <label className="block">
              <span className={labelCls}>Colour</span>
              <input type="color" className="w-full h-9 rounded-xl border border-slate-200" value={source.color} onChange={(e) => onSource({ color: e.target.value })} />
            </label>
            <label className="block">
              <span className={labelCls}>Align</span>
              <select className={inputCls} value={source.align} onChange={(e) => onSource({ align: e.target.value as 'left' | 'center' | 'right' })}>
                <option value="left">Left</option>
                <option value="center">Centre</option>
                <option value="right">Right</option>
              </select>
            </label>
          </div>
          <div className="grid grid-cols-[auto_1fr_1fr] gap-2 items-center">
            <label className="flex items-center gap-2 text-xs text-slate-600">
              <input type="checkbox" checked={!!source.background} onChange={(e) => onSource({ background: e.target.checked ? '#0f172a' : '' })} /> Box
            </label>
            <input
              type="color"
              disabled={!source.background}
              className="w-full h-8 rounded-lg border border-slate-200 disabled:opacity-40"
              value={source.background || '#0f172a'}
              onChange={(e) => onSource({ background: e.target.value })}
            />
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              disabled={!source.background}
              value={source.bgOpacity}
              onChange={(e) => onSource({ bgOpacity: Number(e.target.value) })}
              className="accent-slate-900"
              title="Box opacity"
            />
          </div>
          <label className="flex items-center gap-2 text-xs text-slate-600">
            <input type="checkbox" checked={source.bold} onChange={(e) => onSource({ bold: e.target.checked })} /> Bold
          </label>
        </div>
      )}

      {source.kind === 'color' && (
        <label className="block">
          <span className={labelCls}>Colour</span>
          <input type="color" className="w-full h-9 rounded-xl border border-slate-200" value={source.color} onChange={(e) => onSource({ color: e.target.value })} />
        </label>
      )}

      <div>
        <span className={labelCls}>Position</span>
        <select
          className={inputCls}
          value=""
          onChange={(e) => {
            const l = LAYOUTS[Number(e.target.value)];
            if (l) onItem({ rect: { ...l.rect } });
          }}
        >
          <option value="">Choose a layout…</option>
          {LAYOUTS.map((l, i) => (
            <option key={l.label} value={i}>
              {l.label}
            </option>
          ))}
        </select>
        <div className="grid grid-cols-4 gap-1.5 mt-2">
          {(['x', 'y', 'w', 'h'] as const).map((k) => (
            <label key={k} className="block">
              <span className="block text-[10px] text-slate-400 uppercase text-center">{k}</span>
              <input
                type="number"
                className="w-full px-1.5 py-1 bg-slate-50 border border-slate-200 rounded-lg text-xs text-center tabular-nums"
                value={r[k]}
                onChange={(e) => onItem({ rect: { ...r, [k]: k === 'w' || k === 'h' ? Math.max(8, num(e.target.value)) : num(e.target.value) } })}
              />
            </label>
          ))}
        </div>
      </div>

      <label className="block">
        <span className={labelCls}>Opacity {Math.round(item.opacity * 100)}%</span>
        <input
          type="range"
          min={0}
          max={1}
          step={0.05}
          value={item.opacity}
          onChange={(e) => onItem({ opacity: Number(e.target.value) })}
          className="w-full accent-slate-900"
        />
      </label>
    </div>
  );
};

export default BroadcastStudio;
