import React, { useEffect, useRef, useState } from 'react';
import { Camera, CameraOff, Loader2, Radio, Square, Video, AlertTriangle } from 'lucide-react';
import { startWhip, whipEndpoint, WhipSession } from '../lib/whip';
import { showToast } from '../lib/toast';

interface GoLivePanelProps {
  /** https address of the streaming server's WebRTC (WHIP) side; empty = not set up */
  whipUrl: string;
  streamPath: string;
  /** Title of the service currently marked live in the console, if any */
  liveTitle: string | null;
}

type Phase = 'off' | 'preview' | 'connecting' | 'live';

const QUALITY = {
  '720p': { width: 1280, height: 720, bitrate: 2_500_000 },
  '480p': { width: 854, height: 480, bitrate: 1_200_000 },
  '360p': { width: 640, height: 360, bitrate: 700_000 },
} as const;
type Quality = keyof typeof QUALITY;

const fmtElapsed = (s: number) => {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
};

const GoLivePanel: React.FC<GoLivePanelProps> = ({ whipUrl, streamPath, liveTitle }) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const sessionRef = useRef<WhipSession | null>(null);

  const [phase, setPhase] = useState<Phase>('off');
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([]);
  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  const [cameraId, setCameraId] = useState('');
  const [micId, setMicId] = useState('');
  const [quality, setQuality] = useState<Quality>('720p');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [connState, setConnState] = useState<RTCPeerConnectionState | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());

  const supported = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && typeof RTCPeerConnection !== 'undefined';

  const stopTracks = () => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
  };

  const openCamera = async (camId = cameraId, mId = micId, q: Quality = quality) => {
    setError(null);
    const { width, height } = QUALITY[q];
    try {
      const media = await navigator.mediaDevices.getUserMedia({
        video: {
          ...(camId ? { deviceId: { exact: camId } } : { facingMode: 'environment' }),
          width: { ideal: width },
          height: { ideal: height },
          frameRate: { ideal: 30, max: 30 },
        },
        audio: {
          ...(mId ? { deviceId: { exact: mId } } : {}),
          echoCancellation: true,
          noiseSuppression: true,
        },
      });
      stopTracks();
      streamRef.current = media;
      if (videoRef.current) videoRef.current.srcObject = media;
      const devices = await navigator.mediaDevices.enumerateDevices();
      setCameras(devices.filter((d) => d.kind === 'videoinput'));
      setMics(devices.filter((d) => d.kind === 'audioinput'));
      setCameraId(media.getVideoTracks()[0]?.getSettings().deviceId || camId);
      setMicId(media.getAudioTracks()[0]?.getSettings().deviceId || mId);
      setPhase((p) => (p === 'off' ? 'preview' : p));
      return media;
    } catch (err) {
      const name = (err as DOMException).name;
      setError(
        name === 'NotAllowedError'
          ? 'Camera or microphone permission was blocked. Allow it in the browser’s address bar, then try again.'
          : name === 'NotFoundError'
            ? 'No camera or microphone was found on this device.'
            : name === 'NotReadableError'
              ? 'The camera is busy in another app (Zoom, OBS, etc.). Close it and try again.'
              : (err as Error).message || 'Could not open the camera.'
      );
      return null;
    }
  };

  const closeCamera = () => {
    stopTracks();
    setPhase('off');
  };

  /** Switching camera/mic/quality: while live, swap the track in place so viewers never drop. */
  const changeDevices = async (camId: string, mId: string, q: Quality) => {
    setCameraId(camId);
    setMicId(mId);
    setQuality(q);
    if (phase === 'off') return;
    const old = streamRef.current;
    const media = await openCamera(camId, mId, q);
    const pc = sessionRef.current?.pc;
    if (!media || !pc) return;
    for (const sender of pc.getSenders()) {
      const next = media.getTracks().find((t) => t.kind === sender.track?.kind);
      if (next) await sender.replaceTrack(next).catch(() => undefined);
      if (sender.track?.kind === 'video') {
        const params = sender.getParameters();
        if (params.encodings?.length) {
          params.encodings[0].maxBitrate = QUALITY[q].bitrate;
          sender.setParameters(params).catch(() => undefined);
        }
      }
    }
    old?.getTracks().forEach((t) => t.stop());
  };

  const startBroadcast = async () => {
    if (!password.trim()) {
      setError('Enter the broadcast password.');
      return;
    }
    const media = streamRef.current || (await openCamera());
    if (!media) return;
    setError(null);
    setPhase('connecting');
    try {
      sessionRef.current = await startWhip(
        whipEndpoint(whipUrl, streamPath),
        media,
        { user: 'publisher', pass: password.trim() },
        (state) => {
          setConnState(state);
          if (state === 'connected') {
            setPhase('live');
            setStartedAt((t) => t ?? Date.now());
          }
          if (state === 'failed') {
            setError('The connection to the streaming server dropped. Press Start broadcast to reconnect.');
            sessionRef.current?.stop();
            sessionRef.current = null;
            setStartedAt(null);
            setPhase(streamRef.current ? 'preview' : 'off');
          }
        },
        QUALITY[quality].bitrate
      );
    } catch (err) {
      setError((err as Error).message);
      setPhase('preview');
    }
  };

  const stopBroadcast = async () => {
    const s = sessionRef.current;
    sessionRef.current = null;
    setStartedAt(null);
    setConnState(null);
    setPhase(streamRef.current ? 'preview' : 'off');
    await s?.stop();
    showToast('Broadcast stopped.', 'success');
  };

  // Tick the timer while live
  useEffect(() => {
    if (phase !== 'live') return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [phase]);

  // Warn before closing the tab mid-broadcast
  useEffect(() => {
    if (phase !== 'live' && phase !== 'connecting') return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [phase]);

  // Clean up when leaving the page
  useEffect(
    () => () => {
      sessionRef.current?.stop();
      streamRef.current?.getTracks().forEach((t) => t.stop());
    },
    []
  );

  if (!whipUrl) {
    return (
      <div className="bg-white rounded-3xl border border-slate-200 shadow-sm p-5 flex items-start gap-3 text-sm text-slate-500">
        <Camera size={20} className="text-slate-400 shrink-0 mt-0.5" />
        <div>
          <div className="text-xs font-black uppercase tracking-widest text-slate-600">Go live from this device</div>
          Add the server’s <b>Go live (WebRTC) address</b> under Streaming server to broadcast straight from a camera in the
          console.
        </div>
      </div>
    );
  }

  const isLive = phase === 'live';
  const busy = phase === 'connecting';

  return (
    <div className="bg-white rounded-3xl border border-slate-200 shadow-sm overflow-hidden">
      <div className="px-5 py-4 flex items-center justify-between gap-3 border-b border-slate-100">
        <div className="flex items-center gap-3 min-w-0">
          <Video size={20} className={isLive ? 'text-rose-600' : 'text-gold-600'} />
          <div className="min-w-0">
            <div className="text-xs font-black uppercase tracking-widest text-slate-600">Go live from this device</div>
            <div className="text-xs text-slate-500 truncate">
              Use this phone or computer’s camera — no OBS needed. Members watch at /live.
            </div>
          </div>
        </div>
        {isLive && (
          <span className="shrink-0 flex items-center gap-2 px-3 py-1 rounded-full bg-rose-600 text-white text-[11px] font-black uppercase tracking-widest">
            <Radio size={12} className="animate-pulse" /> On air {startedAt ? fmtElapsed(Math.floor((now - startedAt) / 1000)) : ''}
          </span>
        )}
      </div>

      {!supported ? (
        <div className="p-5 text-sm text-slate-500">This browser can’t broadcast. Use a current Chrome, Edge, Safari or Firefox.</div>
      ) : (
        <div className="p-5 grid gap-5 lg:grid-cols-2">
          <div className="relative aspect-video rounded-2xl bg-slate-950 overflow-hidden">
            <video ref={videoRef} autoPlay muted playsInline className="w-full h-full object-contain" />
            {phase === 'off' && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-slate-400 text-sm">
                <CameraOff size={32} />
                Camera is off
              </div>
            )}
            {busy && (
              <div className="absolute inset-0 flex items-center justify-center bg-black/50 text-white text-sm gap-2">
                <Loader2 size={18} className="animate-spin" /> Connecting to the streaming server…
              </div>
            )}
          </div>

          <div className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block">
                <span className="block text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1">Camera</span>
                <select
                  className="w-full px-3 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm disabled:opacity-60"
                  value={cameraId}
                  disabled={phase === 'off' || busy}
                  onChange={(e) => changeDevices(e.target.value, micId, quality)}
                >
                  {cameras.length === 0 && <option value="">Turn on the camera first</option>}
                  {cameras.map((c, i) => (
                    <option key={c.deviceId} value={c.deviceId}>
                      {c.label || `Camera ${i + 1}`}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block">
                <span className="block text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1">Microphone</span>
                <select
                  className="w-full px-3 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm disabled:opacity-60"
                  value={micId}
                  disabled={phase === 'off' || busy}
                  onChange={(e) => changeDevices(cameraId, e.target.value, quality)}
                >
                  {mics.length === 0 && <option value="">Turn on the camera first</option>}
                  {mics.map((m, i) => (
                    <option key={m.deviceId} value={m.deviceId}>
                      {m.label || `Microphone ${i + 1}`}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block">
                <span className="block text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1">Quality</span>
                <select
                  className="w-full px-3 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm disabled:opacity-60"
                  value={quality}
                  disabled={busy}
                  onChange={(e) => changeDevices(cameraId, micId, e.target.value as Quality)}
                >
                  <option value="720p">720p (good internet)</option>
                  <option value="480p">480p (average internet)</option>
                  <option value="360p">360p (weak internet)</option>
                </select>
              </label>
              <label className="block">
                <span className="block text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1">Broadcast password</span>
                <input
                  type="password"
                  autoComplete="off"
                  className="w-full px-3 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm outline-none disabled:opacity-60"
                  placeholder="Same as in OBS"
                  value={password}
                  disabled={isLive || busy}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </label>
            </div>

            {error && (
              <div className="flex items-start gap-2 p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-medium">
                <AlertTriangle size={14} className="shrink-0 mt-0.5" /> {error}
              </div>
            )}

            <div className="flex flex-wrap gap-2">
              {phase === 'off' && (
                <button
                  type="button"
                  onClick={() => openCamera()}
                  className="flex items-center gap-2 px-4 py-2 bg-slate-900 text-white rounded-xl text-xs font-black uppercase tracking-widest"
                >
                  <Camera size={14} /> Turn on camera
                </button>
              )}
              {(phase === 'preview' || busy) && (
                <button
                  type="button"
                  onClick={startBroadcast}
                  disabled={busy}
                  className="flex items-center gap-2 px-4 py-2 bg-rose-600 text-white rounded-xl text-xs font-black uppercase tracking-widest disabled:opacity-60"
                >
                  {busy ? <Loader2 size={14} className="animate-spin" /> : <Radio size={14} />} Start broadcast
                </button>
              )}
              {isLive && (
                <button
                  type="button"
                  onClick={stopBroadcast}
                  className="flex items-center gap-2 px-4 py-2 bg-slate-900 text-white rounded-xl text-xs font-black uppercase tracking-widest"
                >
                  <Square size={14} /> Stop broadcast
                </button>
              )}
              {phase === 'preview' && (
                <button
                  type="button"
                  onClick={closeCamera}
                  className="flex items-center gap-2 px-4 py-2 bg-white border border-slate-200 text-slate-700 rounded-xl text-xs font-black uppercase tracking-widest"
                >
                  <CameraOff size={14} /> Turn off camera
                </button>
              )}
            </div>

            <p className="text-[11px] text-slate-500">
              {isLive
                ? liveTitle
                  ? `Members watching “${liveTitle}” at /live now see this camera.`
                  : 'The camera is on the server. Schedule a service with source “Church streaming server” and press Go live so members can watch at /live.'
                : connState === 'connecting'
                  ? 'Connecting…'
                  : 'Keep this page open while you broadcast. Plug the device in and use Wi-Fi or a strong mobile signal.'}
            </p>
          </div>
        </div>
      )}
    </div>
  );
};

export default GoLivePanel;
