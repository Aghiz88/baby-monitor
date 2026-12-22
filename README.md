# 👶 Baby Monitor (old Android phone)

Turn an old Android phone into a baby monitor that you can watch from any phone, iPad, tablet or computer, at home or from anywhere.

| Feature | How |
|---|---|
| Old Android phone as the camera | The phone opens `camera.html` in Chrome. The server can also run on the phone itself (Termux). |
| Front **or** back camera | Pick at start, or switch at any time from the phone or a viewer. Detection always uses the active camera. |
| Movement detection | Frame comparison on the phone inside a **baby zone**. Ignores light changes. You can adjust sensitivity. |
| "Awake" detection | Lots of movement over a time window (default 45 s) raises a "Baby may be awake" alert. |
| Sound / crying detection | Microphone level over a threshold for more than 1.5 s. It is muted while music plays or a parent talks. |
| Baby zone: automatic, manual, entered | **Auto detect** (AI person detection, or it learns from movement when no person is found), **Draw** a box on the video, **Enter** values in %, or **Full view**. |
| Two-way talk | Tap **Talk** on the viewer. Your voice plays on the baby phone. You always hear the baby with **Listen**. |
| Live monitoring | WebRTC video and audio. When a network blocks video, it changes to a picture stream (2 fps). |
| Play songs / videos on the phone | Built-in white, pink and brown noise, rain, heartbeat and 2 lullabies. You can upload your own mp3/mp4 files or paste a YouTube or file link. It shows full screen with a night-sky scene for audio. |
| Notifications | Alarm sound, banner and vibration on open viewers. **Push notifications** (HTTPS) even when the page is closed. Optional **ntfy** app alerts. Activity log with snapshots. |
| Works on any device | Browser only. No app to install (you can "Add to Home Screen"). |
| Local or remote | Home Wi-Fi, **Cloudflare Tunnel** (free public HTTPS link) or **Tailscale** (private VPN). |
| Extras | Torch / night light, brighten view, photo, camera battery level, low-battery and camera-offline alerts, dark screen on the baby phone, PIN login. |

---

## 1. Set up the old Android phone (camera + server)

1. Install **Termux** from [F-Droid](https://f-droid.org/packages/com.termux/). The Play Store version is outdated.
2. In Termux:
   ```sh
   pkg install -y git
   git clone https://github.com/<your-user>/baby-monitor.git
   cd baby-monitor
   sh scripts/termux-setup.sh
   ```
3. Optional: set your own PIN:
   ```sh
   cp .env.example .env
   nano .env        # set MONITOR_PIN=your-pin
   ```
4. Start:
   ```sh
   sh scripts/start.sh
   ```
   The server shows the PIN (when you did not set one) and the addresses, for example `http://192.168.1.23:8080`.
5. Open **Chrome** on the same phone and go to **`http://localhost:8080/camera.html`**. Sign in with the PIN, select **Back** or **Front** camera, then tap **Start monitoring**. Allow the camera and the microphone.
   > Use `localhost` on the phone. Chrome lets a page use the camera only on `localhost` or `https://`.
6. Put the phone near the cot. Keep it **plugged into a charger**. Keep Chrome on this page. The screen stays on. Tap 🌙 to make it dark.

**Android settings that keep it reliable**
- Settings → Apps → Termux → Battery → **Unrestricted** (do the same for Chrome).
- Keep the Termux notification ("wake lock held"). `start.sh` acquires it.
- Turn off auto-updates and lock-screen timeouts if you can.

> **No Termux?** You can run the server on any PC, laptop or Raspberry Pi (`npm install && npm start`). The phone then opens the **https** address (see section 3), because the camera needs HTTPS when the address is not localhost.

## 2. Watch from any device

On the same Wi-Fi, open `http://<phone-ip>:8080` on a phone, iPad, tablet or PC. Sign in and select **Watch baby**. Tap **Start watching** so the page can play sound.

- 🔊 **Listen**: hear the baby.
- 🎤 **Talk**: talk to the baby (needs an **https** link).
- 🔄 **Camera**: switch between front and back.
- 🔦 **Light**: turn the torch on or off.
- 📸 **Photo**: save a full-resolution photo.
- 🌙 **Brighten**: brighten a dark picture.
- ✏️ **Draw zone**: set the detection zone.
- **Alerts** tab: activity log with thumbnails, **Enable notifications**, test alarm.
- **Detection** tab: zone (Auto / Draw / Enter / Full), sensitivity, sound level, awake time, which alerts to send and the time between alerts.
- **Music** tab: built-in sounds, your uploaded songs and videos, YouTube or file links, volume, show on the phone screen, dark screen.

**iPhone / iPad push notifications:** open the HTTPS link in Safari → Share → **Add to Home Screen**. Open the app from the home screen, then tap **Enable notifications** (iOS 16.4 or later).

## 3. Access from anywhere (public network)

Talk and push notifications need **HTTPS**. Use one of these options:

### Option A: Cloudflare Tunnel (easiest, free, no account)
On the phone, in `.env`, set `REMOTE=cloudflare` and restart `sh scripts/start.sh`. A link like `https://something-random.trycloudflare.com` is printed. Open it from anywhere. The link changes on each restart. For a permanent address, create a free Cloudflare account and a [named tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/).
Anybody with the link sees the login page, so **use a strong PIN** (8 or more characters). Wrong PINs are rate-limited.

### Option B: Tailscale (private, only your devices)
Install the [Tailscale](https://tailscale.com) app on the baby phone and on each viewing device, and sign in with the same account. Open `http://<phone-tailscale-ip>:8080` (100.x.x.x) from anywhere. The traffic is encrypted. To use Talk and push here too, put HTTPS in front of the server (for example `tailscale serve` on a PC, or option A).

### Option C: HTTPS on home Wi-Fi only
```sh
sh scripts/gen-cert.sh          # self-signed certificate for the phone's IP
```
Restart the server and open `https://<phone-ip>:8080`. Accept the browser warning once on each device. (iOS does not allow push with self-signed certificates.)

### If video does not connect remotely
Strict mobile networks can block direct video. The viewer then changes to **picture mode** automatically. For full video everywhere, add a TURN server in `.env` (`TURN_URL`, `TURN_USERNAME`, `TURN_CREDENTIAL`). You can use a free or low-cost TURN service, or your own coturn.

## 4. Extra phone alerts with ntfy (optional)
Install the **ntfy** app (Android/iOS) and subscribe to a long, random topic name. Set the same name as `NTFY_TOPIC=` in `.env`. Every alert then also goes to the ntfy app, even when the browser is closed.

## 5. Tuning detection
- Start with **Auto detect baby**. When the baby is not recognised (dark room, covered by a blanket), it watches movement for 20 s and sets the zone. **Draw zone** is the most precise option.
- **False alerts** (curtains, fan, shadows): put the zone only around the cot and decrease sensitivity.
- **Missed movement**: increase sensitivity, use the back camera (better quality) and a dim night light or 🔦.
- **Awake**: the time the baby must keep moving before the "awake" alert. **Wait between alerts** stops repeat alerts.
- Auto detect downloads a small AI model (TensorFlow.js COCO-SSD) from jsDelivr on first use. The phone needs internet for this.

## Configuration (`.env`)
| Variable | Default | Meaning |
|---|---|---|
| `MONITOR_PIN` | generated | Login PIN (minimum 4 characters) |
| `PORT` | 8080 | Server port |
| `REMOTE` | – | `cloudflare` starts a public HTTPS tunnel |
| `NTFY_TOPIC` / `NTFY_SERVER` | – / ntfy.sh | ntfy alerts |
| `TURN_URL` / `TURN_USERNAME` / `TURN_CREDENTIAL` | – | TURN relay for difficult networks |
| `STUN_URLS` | Google + Cloudflare | STUN servers (comma separated) |
| `HTTPS_CERT` / `HTTPS_KEY` | `data/cert.pem` / `data/key.pem` | Use HTTPS when present (`HTTPS=0` turns it off) |
| `MAX_UPLOAD_MB` | 300 | Maximum upload size for songs and videos |
| `DATA_DIR` | `./data` | Sessions, events, uploaded media, push keys |

## How it works
```
 Old Android phone                                     Any device (browser)
┌───────────────────────────┐   WebRTC video+audio  ┌──────────────────────┐
│ Chrome: camera.html       │◀────── talk ─────────│ viewer.html          │
│  camera/mic, motion &     │──────────────────────▶│  live view, alerts,  │
│  sound detection, player  │                       │  talk, controls      │
└────────────┬──────────────┘                       └──────────┬───────────┘
             │ WebSocket (signalling, commands, events)         │
             ▼                                                  │
     Node.js server (server.js) ◀───────────────────────────────┘
     PIN login · alerts (push / ntfy) · media library · event log
```
- `server.js`: HTTP(S) server, login, WebSocket signalling, Web Push, ntfy, media uploads.
- `public/camera.js`: camera, WebRTC sender, motion and sound detection, media player.
- `public/viewer.js`: viewer, WebRTC receiver, talk, alerts, remote control.
- `public/motion.js`: motion detection core (unit tested: `npm test`).
- `public/sounds.js`: generated white noise and lullabies (no audio files needed).

## Privacy and safety
- The video goes directly between devices (peer-to-peer) when possible. Nothing goes to a cloud service except the optional tunnel, TURN, ntfy and push relays that you turn on.
- Everything needs the PIN. Sessions last 30 days. Change the PIN to sign out all devices.
- This is a helper, **not a medical device**. It does not monitor breathing. Always follow safe-sleep guidance.

## License
MIT
