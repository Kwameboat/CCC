# Church streaming server (free)

Stream services **inside the church app** — members watch on the website (`/live`) with the
app's own player. No YouTube, Facebook or any other third-party app.

```
OBS / camera encoder / phone app ──RTMP──────▶
                                                 your server (MediaMTX)  ──HTTPS/HLS──▶  church app player
console "Go live from this device" ──WebRTC──▶
```

Everything here is free and open source: **MediaMTX** (streaming), **Caddy** (free HTTPS
certificates), running on **Oracle Cloud's Always Free** server.

---

## 1. Create a free Oracle Cloud server (once)

1. Sign up at **cloud.oracle.com** → *Start for free*. Pick a **Home Region** close to your
   members (e.g. a region in Africa or Europe). Oracle asks for a card to verify you; Always
   Free resources are not charged.
2. Menu → **Compute → Instances → Create instance**.
   - **Image:** Canonical Ubuntu 24.04 (or 22.04).
   - **Shape:** *Change shape* → **Ampere (VM.Standard.A1.Flex)**, 2 OCPUs, 12 GB memory
     (well inside the free allowance).
   - **Networking:** keep "Assign a public IPv4 address" ticked.
   - **SSH keys:** *Generate a key pair* and **download the private key**.
   - Create. If Oracle says *out of capacity*, try again later or pick another availability domain.
3. Open the ports in Oracle's network firewall:
   Instance → **Subnet** → **Default Security List** → **Add Ingress Rules**, source `0.0.0.0/0`,
   TCP, destination ports **80**, **443**, **1935** and **8189** (`80,443,1935,8189`), plus one
   **UDP** rule for port **8189** (camera broadcasts from the console).

> **Keep it free and running:** Oracle may reclaim Always Free servers that stay almost idle for
> a week. Upgrading the account to *Pay As You Go* (still free if you stay within Always Free
> limits) stops that. Set a **budget alert** of $1 in Billing so you are warned if anything
> would ever cost money.

## 2. Install the streaming server

Connect to the server (replace the key file and IP):

```bash
ssh -i ssh-key.key ubuntu@YOUR.SERVER.IP
```

Then:

```bash
git clone https://github.com/Kwameboat/CCC.git
cd CCC/streaming-server
sudo bash setup.sh
```

The script asks for:
- a **broadcast password** (12+ letters/numbers — your media team uses it in OBS), and
- a **web address**: press Enter for a free `xx-xx-xx-xx.sslip.io` address, or type your own
  like `live.yourchurch.org` after pointing its DNS **A record** at the server's IP.

At the end it prints the exact settings for the console and for OBS.

## Running it on Coolify instead

If you already have a Coolify server, skip sections 1–2 and deploy the streamer from this repo:

1. Coolify → your project → **+ New → Resource → Public Repository** →
   `https://github.com/Kwameboat/CCC`, build pack **Docker Compose**,
   base directory `/streaming-server`, compose file `/docker-compose.coolify.yml`.
2. **Environment variables:** set `PUBLISH_PASSWORD` (12+ letters/numbers). It is the
   broadcast password and is never stored in Git.
3. **Domain** for the `mediamtx` service: e.g. `https://live.yourchurch.org` (or an `sslip.io`
   address) — Coolify's proxy serves HLS over HTTPS on it, so Caddy is not needed.
4. **Second domain** for the `mediamtx` service, on port **8889**: e.g.
   `https://whip.yourchurch.org` — this is the *Go live (WebRTC) address* used by the console's
   camera broadcast. In Coolify → Domains → *Add domain*, pick service `mediamtx`, port `8889`.
5. If the server's public IP isn't `77.216.159.71`, set `WEBRTC_PUBLIC_HOST` to it.
6. Deploy. Ports **1935** (RTMP) and **8189** TCP+UDP (WebRTC media) are published on the
   server; make sure the server firewall allows them.
7. In the console set *Server web address* to the first domain, *Server RTMP address* to
   `rtmp://<server address>:1935` and *Go live (WebRTC) address* to the second domain.
   OBS settings are the same as in section 4.

Recordings live in the `recordings` Docker volume of that resource (14 days).

## 3. Connect the church app

Console → **Online Service** → **Streaming server** → enter the *Server web address*,
*Server RTMP address* and *Go live (WebRTC) address* printed by the script → **Save**.
(The Go live box appears after `supabase/migrations/011_streaming_whip.sql` has been run.)

When you schedule a service, choose **Church streaming server** as the source.

## 4. Broadcast from OBS (or vMix / ATEM / Larix)

OBS → **Settings → Stream**:

| Setting | Value |
|---|---|
| Service | Custom… |
| Server | `rtmp://YOUR-ADDRESS:1935` |
| Stream Key | `live?user=publisher&pass=YOUR-BROADCAST-PASSWORD` |

**Settings → Output** (Advanced): video bitrate **2500–3500 Kbps**, keyframe interval **1 s**,
encoder x264 (or hardware), audio 128 Kbps. **Video:** 1280×720 at 30 fps is a good default.

Start streaming in OBS, then press **Go live** in the console. Members see it on `/live` within
a few seconds.

## 5. Or go live from the console (no OBS)

Console → **Online Service** → **Go live from this device**: turn on the camera, pick the
camera, microphone and quality, type the broadcast password and press **Start broadcast**.
Works in current Chrome, Edge, Safari and Firefox on phones and computers. Keep the page open
while broadcasting. Then press **Go live** on the scheduled service as usual.

For more than one camera, switch to the **Studio (scenes & sources)** tab: an OBS-style mixer in
the browser. Build scenes from cameras, a shared screen or window (slides, lyrics), images and
logos, video files, titles and lower thirds, and colour backgrounds. Drag and resize them on the
preview, then switch scenes live (keys 1–9, cut or fade). It has an audio mixer for microphones,
screen-share and video audio. The layout is remembered on that computer (video files and screen
shares need picking again after a reload). Use Chrome or Edge on a laptop or desktop and keep the
tab in front while broadcasting.

## Capacity

- Each viewer uses roughly **1–1.5 GB per hour** at 720p.
- Oracle Always Free includes about **10 TB of outgoing data per month** — several thousand
  viewer-hours. Watch usage in Oracle → Billing → Cost analysis if your audience grows.

## Recordings

Every broadcast is saved on the server in `streaming-server/recordings/live/` and deleted after
14 days. Download one with:

```bash
scp -i ssh-key.key -r ubuntu@YOUR.SERVER.IP:CCC/streaming-server/recordings/live ./
```

## Maintenance

```bash
cd ~/CCC/streaming-server
sudo docker compose ps          # is it running?
sudo docker compose logs -f     # live logs
sudo docker compose pull && sudo docker compose up -d   # update
```

Change the broadcast password: edit `pass:` under `user: publisher` in `mediamtx.yml`, then
`sudo docker compose restart mediamtx`.
