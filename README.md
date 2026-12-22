# 👶 Baby Monitor

Turn an old Android phone into a baby monitor that you can watch from any phone, iPad, tablet or computer, at home or from anywhere.
Your PC runs the server. All the other devices connect when you **scan a QR code**.

## Quick start (3 steps)

**1. On your Windows PC:** double-click **`Start Baby Monitor.bat`**.
   - The first time, it installs what it needs (about 1 minute). If Windows asks, click **Allow access**.
   - Your browser opens the **setup page** with two QR codes. Keep the black window open.

**2. On the old Android phone:** scan the **"The baby phone"** QR code with the Camera app → tap the link → tap **Start** → tap **Allow**. The screen goes dark by itself after 2 minutes; monitoring keeps running.
   Put the phone near the cot and connect the charger.

**3. On your phone / iPad / tablet:** scan the **"Each parent's phone or tablet"** QR code → tap **Start watching**.
   Tap **Turn on alerts**. Add the page to your home screen (iPhone/iPad: Share → Add to Home Screen).

That is all. It works at home and away from home (on mobile data).

> To add a device later, open **http://localhost:8080/setup** on the PC and scan again.
> To watch on the PC itself, click **Watch on this PC** on the setup page.

### Good to know
- **Keep the PC on and stop it from sleeping** (Settings → System → Power → Screen and sleep → *Never* when plugged in).
- **The internet link changes when the PC or the Baby Monitor restarts.** Then open the setup page and scan the new QR codes again. For a permanent link, see [Permanent internet link](#permanent-internet-link-optional).
- **Old Android phone:** Settings → Apps → Chrome → Battery → **Unrestricted**. Keep Chrome open on the camera page. The screen stays on. Tap 🌙 for a dark screen.
- **Treat the QR codes like a password.** Anyone who scans them can watch. On the setup page, **Make new QR codes** signs out all devices.
- The video goes directly from the baby phone to your devices (peer-to-peer) where possible. The PC handles only sign-in, alerts and the link.

## Features
| | |
|---|---|
| 📷 Front or back camera | Pick at start, or switch at any time from any viewer. Detection always uses the camera that is on. |
| 👶 Movement alerts | Detects movement only inside a **baby zone**. Ignores light changes. You can set the sensitivity. |
| ⚠️ "Baby awake" alert | Alerts after continuous movement for a time you set (default 45 s). |
| 🔊 Crying / sound alerts | Alerts when the sound stays loud. It is muted while music plays or a parent talks. |
| 🎯 Baby zone | **Auto detect** (AI finds the baby, or learns from movement), **Draw** a box on the video, **Enter** values, or **Full view**. |
| 🎤 Two-way talk | Tap **Talk** to talk to the baby. Tap **Listen** to hear the baby. |
| 🎵 Songs and videos | Built-in white noise, rain, heartbeat and lullabies. Upload your own mp3/mp4 files, or play a YouTube link on the baby phone screen. |
| 🔔 Notifications | Alarm sound and banner. Push notifications even when the page is closed. Optional ntfy app. Activity log with photos. |
| 🔦 Extras | Torch, brighten view, photo, camera battery level, low-battery and camera-offline alerts, dark screen. |

## Links on the setup page
| Link type | Use it when | Notes |
|---|---|---|
| **Anywhere (internet link)** (default) | Always, if the PC has internet | Free Cloudflare link with a valid certificate. No warnings. Works on mobile data. Changes after a restart. |
| **Home Wi-Fi only** | No internet, or you want to stay local | `https://<PC-IP>:8443`. Each device shows a security warning the first time (Android: *Advanced → Proceed*). iPhone/iPad push does not work on this link. |

### Permanent internet link (optional)
1. Make a free account at [Cloudflare](https://dash.cloudflare.com) and add a domain.
2. Go to Zero Trust → Networks → Tunnels → **Create a tunnel**. Copy the **token**. Add a *public hostname* (for example `baby.yourdomain.com`) → service `http://localhost:8080`.
3. Copy `.env.example` to `.env`, then set `CLOUDFLARE_TUNNEL_TOKEN=` and `PUBLIC_URL=https://baby.yourdomain.com`.
4. Restart. The QR codes now never change.

## Settings (`.env`, optional)
| Variable | Default | Meaning |
|---|---|---|
| `MONITOR_PIN` | generated | PIN for signing in by hand (shown on the setup page) |
| `REMOTE` | `cloudflare` | `off` turns off the internet link |
| `CLOUDFLARE_TUNNEL_TOKEN` / `PUBLIC_URL` | – | Permanent internet link |
| `PORT` / `HTTPS_PORT` | 8080 / 8443 | Ports |
| `NTFY_TOPIC` | – | Also send alerts to the ntfy app |
| `TURN_URL` / `TURN_USERNAME` / `TURN_CREDENTIAL` | – | Relay for networks that block direct video |
| `MAX_UPLOAD_MB` | 300 | Maximum upload size for songs and videos |

## Troubleshooting
| Problem | Fix |
|---|---|
| Setup page does not open | Open **http://localhost:8080/setup** in the PC browser. |
| "Internet link: not available" | Check the PC internet connection. Meanwhile, select **Home Wi-Fi only** in *Link type*. |
| "This QR link is no longer valid" | Scan the new QR codes on the setup page. |
| Viewer shows **Picture mode** | The network blocks direct video. You still see pictures (without sound). To fix it, add a TURN server. |
| Too many false alerts | Make the zone smaller around the cot and decrease sensitivity. |
| Missed movement | Increase sensitivity. Use the back camera and a dim night light, or 🔦. |

## Other ways to run the server
- **Mac / Linux / Raspberry Pi:** install Node.js 18+ and run `sh scripts/start.sh`.
- **On the old Android phone itself (no PC):** install Termux from F-Droid, copy this folder, run `sh scripts/termux-setup.sh` and then `sh scripts/start.sh`. Open the setup page in Chrome on that phone.

## How it works
```
 Old Android phone (camera.html)  ── WebRTC video/audio + talk ──▶  Your devices (viewer.html)
              │                                                              │
              └─────────── WebSocket: sign-in, alerts, commands ─────────────┘
                                          │
                       PC: server.js  (+ Cloudflare link for access from anywhere)
```
- `server.js`: server, QR sign-in, automatic HTTPS, internet link, alerts (push/ntfy), media library.
- `public/camera.js`: camera, motion and sound detection, media player.
- `public/viewer.js`: live view, talk, alerts, remote control.
- `public/setup.html`: setup page with QR codes.
- `public/motion.js`: motion detection core (`npm test`).

## Safety
This is a helper, **not a medical device**. It does not monitor breathing. Always follow safe-sleep guidance.

## License
MIT
