# 👶 Baby Monitor

Turn an old Android phone into a baby monitor that you can watch from any phone, iPad, tablet or computer, at home or from anywhere.
The old phone does everything by itself: it is the camera **and** the server. Parents **scan a QR code once**.
No PC and no monthly cost.

## Quick start

**One time: turn on the fixed address (GitHub Pages).**
On GitHub, open this repo → **Settings → Pages** → *Branch*: **main**, folder **/docs** → **Save**.
After a minute, `https://aghiz88.github.io/baby-monitor/` shows the Baby Monitor page.

**1. On the old Android phone (the baby phone):**
1. Open this repo's **Releases** page on the phone and tap **BabyMonitor.apk**.
2. When asked, allow your browser to install apps, then tap **Install**.
3. Open **Baby Monitor**. Tap **Allow** for the camera and microphone, and **Allow** to run in the background.
4. Tap **Start**. Put the phone near the cot, plugged into the charger and on Wi-Fi.
   The screen goes dark by itself after 2 minutes. Monitoring keeps running.

**2. On each parent's phone, iPad, tablet or computer:**
1. On the baby phone, tap the ⚙ settings button → **Show parent QR codes**.
2. Scan **"Each parent's phone or tablet"** with the parent's device.
3. Tap **Turn on alerts**. On iPhone/iPad, first tap **Share → Add to Home Screen**, open Baby Monitor from the home screen, then turn on alerts there.
4. Then tap **Watch the baby**. Next time, just open the page (or the home-screen icon): it finds the baby phone by itself.

That is all. It works at home and away from home (on mobile data), and you never need to scan again,
even after the baby phone restarts.

### Good to know
- **Keep the app open on the baby phone.** If you press Home or open another app, the camera stops (the server and alerts keep running). After the phone restarts, the camera opens by itself, or a "Tap to start the camera" alert appears.
- **Battery:** keep the baby phone on the charger. If your phone has its own battery saver (Xiaomi, Oppo, Huawei, Samsung), set Baby Monitor to *No restrictions* / *Allow background activity*.
- **Treat the QR codes like a password.** Anyone who scans them can watch. **Make new codes** (on the QR-code page) signs out every device.
- Video goes directly from the baby phone to your devices where possible. On some mobile networks a direct connection is not possible: you then get **picture mode** (a few photos per second, no sound) until you are back on Wi-Fi.
- The fixed-address page only finds the baby phone's current link (posted to a secret topic on the free ntfy.sh service). Video, sign-in and alerts go to the baby phone itself.

### Option: use a PC as the server instead
The PC version still works: double-click **`Start Baby Monitor.bat`** on Windows. The setup page opens with two QR codes:
scan **"The baby phone"** on the old phone (it opens the camera in Chrome) and **"Each parent's phone or tablet"** on your devices.
Keep the PC on and the black window open. To watch on the PC itself, click **Watch on this PC**.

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
| **Anywhere (fixed address)** (default) | Always | The GitHub Pages address. Never changes. Shown once Pages is turned on. |
| **Anywhere (internet link)** | If the fixed address is not set up | Free Cloudflare link with a valid certificate. Works on mobile data. Changes after a restart. |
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
| `DOOR_URL` | – (set in the app) | Fixed-address page; the server posts its current link for it |

## Troubleshooting
| Problem | Fix |
|---|---|
| Parent page says "Baby phone is offline" | Check that the baby phone is on Wi-Fi and the Baby Monitor app is open. It retries by itself. |
| "Fixed address is not published yet" on the QR page | Turn on GitHub Pages (see Quick start). The baby phone checks again every 30 minutes, or restart the app. |
| App stops after a while | Turn off battery saving for Baby Monitor in the phone settings, and keep it charging. |
| Setup page does not open (PC version) | Open **http://localhost:8080/setup** in the PC browser. |
| "Internet link: not available" | Check the PC internet connection. Meanwhile, select **Home Wi-Fi only** in *Link type*. |
| "This QR link is no longer valid" | Scan the new QR codes on the setup page. |
| Viewer shows **Picture mode** | The network blocks direct video. You still see pictures (without sound). To fix it, add a TURN server. |
| Too many false alerts | Make the zone smaller around the cot and decrease sensitivity. |
| Missed movement | Increase sensitivity. Use the back camera and a dim night light, or 🔦. |

## Other ways to run the server
- **Mac / Linux / Raspberry Pi:** install Node.js 18+ and run `sh scripts/start.sh`.
- **Termux on Android:** install Termux from F-Droid, copy this folder, run `sh scripts/termux-setup.sh` and then `sh scripts/start.sh`.

## Building the Android app
GitHub builds it on every push (see *Actions*) and puts **BabyMonitor.apk** on the *Releases* page.
To build it on a PC: install JDK 17 and the Android SDK (platform 34, build-tools 34, NDK 26.3.11579264, CMake 3.22.1), then:
```
npm install --omit=dev
python android/tools/fetch_deps.py      # Node.js for Android + cloudflared (checksums checked)
cd android && ./gradlew assembleRelease # -> app/build/outputs/apk/release/app-release.apk
```
The app (`android/`) runs `server.js` with [nodejs-mobile](https://github.com/nodejs-mobile/nodejs-mobile) in a background service
and shows `camera.html` in a full-screen WebView. Builds are signed with the shared key `android/app/debug.keystore`,
so an APK from GitHub can update one built on the PC (fine for family use; do not publish the app this way).

## How it works
```
 Baby phone: Baby Monitor app                                  Parents' devices (browser)
   camera.html  ── WebRTC video/audio + talk ─────────────────▶  viewer.html
   server.js    ◀── WebSocket: sign-in, alerts, commands ──────  (via Cloudflare link)
       │  posts its current link                                        ▲
       ▼                                                                 │ finds the link
   ntfy.sh secret topic  ──────────────────────────────▶  docs/ fixed address (GitHub Pages)
```
- `server.js`: server, QR sign-in, automatic HTTPS, internet link, alerts (push/ntfy), media library.
- `public/camera.js`: camera, motion and sound detection, media player.
- `public/viewer.js`: live view, talk, alerts, remote control.
- `public/setup.html`: setup page with QR codes.
- `public/motion.js`: motion detection core (`npm test`).
- `docs/`: fixed-address page for parents (GitHub Pages) and its alert service worker.
- `android/`: the Android app.

## Safety
This is a helper, **not a medical device**. It does not monitor breathing. Always follow safe-sleep guidance.

## License
MIT
