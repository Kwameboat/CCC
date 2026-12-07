// Minimal WHIP client: publishes a camera/microphone MediaStream to the church streaming
// server (MediaMTX) over WebRTC. Members still watch the same stream over HLS.
// Spec: https://www.rfc-editor.org/rfc/rfc9725

export interface WhipCredentials {
  user: string;
  pass: string;
}

export interface WhipSession {
  pc: RTCPeerConnection;
  stop: () => Promise<void>;
}

export class WhipError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

/** WHIP endpoint for a stream path, e.g. https://whip.example.org + live → https://whip.example.org/live/whip */
export const whipEndpoint = (whipUrl: string, streamPath: string) =>
  `${whipUrl.replace(/\/+$/, '')}/${encodeURIComponent(streamPath || 'live')}/whip`;

const basicAuth = ({ user, pass }: WhipCredentials) => {
  const bytes = new TextEncoder().encode(`${user}:${pass}`);
  let bin = '';
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return `Basic ${btoa(bin)}`;
};

const waitForIceGathering = (pc: RTCPeerConnection, timeoutMs: number) =>
  new Promise<void>((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const done = () => {
      pc.removeEventListener('icegatheringstatechange', check);
      window.clearTimeout(timer);
      resolve();
    };
    const check = () => {
      if (pc.iceGatheringState === 'complete') done();
    };
    const timer = window.setTimeout(done, timeoutMs);
    pc.addEventListener('icegatheringstatechange', check);
  });

/** Put H.264 first so the HLS stream plays on every device (iPhones included). */
const preferH264 = (transceiver: RTCRtpTransceiver) => {
  const caps = typeof RTCRtpSender !== 'undefined' && RTCRtpSender.getCapabilities?.('video');
  if (!caps || typeof transceiver.setCodecPreferences !== 'function') return;
  const h264 = caps.codecs.filter((c) => c.mimeType.toLowerCase() === 'video/h264');
  if (!h264.length) return;
  const rest = caps.codecs.filter((c) => c.mimeType.toLowerCase() !== 'video/h264');
  try {
    transceiver.setCodecPreferences([...h264, ...rest]);
  } catch {
    /* browser refused: keep its default order */
  }
};

export async function startWhip(
  endpoint: string,
  stream: MediaStream,
  credentials: WhipCredentials,
  onConnectionState?: (state: RTCPeerConnectionState) => void,
  maxVideoBitrate = 2_500_000
): Promise<WhipSession> {
  const pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle' });
  if (onConnectionState) pc.addEventListener('connectionstatechange', () => onConnectionState(pc.connectionState));

  for (const track of stream.getTracks()) {
    const transceiver = pc.addTransceiver(track, { direction: 'sendonly', streams: [stream] });
    if (track.kind === 'video') {
      preferH264(transceiver);
      const params = transceiver.sender.getParameters();
      if (params.encodings?.length) {
        params.encodings[0].maxBitrate = maxVideoBitrate;
        transceiver.sender.setParameters(params).catch(() => undefined);
      }
    }
  }

  let resourceUrl: string | null = null;
  const auth = basicAuth(credentials);

  try {
    await pc.setLocalDescription(await pc.createOffer());
    await waitForIceGathering(pc, 3000);

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/sdp', Authorization: auth },
      body: pc.localDescription!.sdp,
    });
    if (res.status === 401 || res.status === 403) throw new WhipError('Wrong broadcast password.', res.status);
    if (!res.ok) throw new WhipError(`Streaming server refused the broadcast (HTTP ${res.status}).`, res.status);

    const location = res.headers.get('Location');
    if (location) resourceUrl = new URL(location, endpoint).toString();
    await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() });
  } catch (err) {
    pc.close();
    if (err instanceof WhipError) throw err;
    throw new WhipError(
      err instanceof TypeError
        ? 'Could not reach the streaming server. Check the Go live address and your internet connection.'
        : (err as Error).message || 'Could not start the broadcast.'
    );
  }

  const stop = async () => {
    pc.close();
    if (resourceUrl) {
      try {
        await fetch(resourceUrl, { method: 'DELETE', headers: { Authorization: auth } });
      } catch {
        /* server ends the session on its own when media stops */
      }
    }
  };

  return { pc, stop };
}
