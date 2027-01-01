<p align="center"><img src="docs/store/icon-512.png" width="96" alt=""></p>
<h1 align="center">RoadBump</h1>
<p align="center">Warns you about potholes, speed breakers and loose metal plates before you reach them.<br>An Android app with its own server, in English, Hindi and Telugu.</p>
<p align="center">
  <a href="https://github.com/Nagamuni258/visteracsmhackathon/actions/workflows/ci.yml"><img src="https://github.com/Nagamuni258/visteracsmhackathon/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://roadbump-api.onrender.com/api/health">Live server</a> ·
  <a href="https://roadbump-api.onrender.com/privacy">Privacy policy</a> ·
  <a href="PLAYSTORE_READINESS.md">Release status</a>
</p>

| Warning ahead | At night | Map | Votes and comments | Bump detection |
|---|---|---|---|---|
| ![Yellow road sign: pothole in 163 m](docs/images/hud.png) | ![The same warning in the dark look](docs/images/hud-night.png) | ![Map with hazard signs](docs/images/map.png) | ![A hazard with its comments](docs/images/comments.png) | ![Sensor screen naming a pothole](docs/images/sensor.png) |

<sub>The real app with sample hazards. Map © OpenStreetMap contributors.</sub>

> **Status:** version 1.7.0, not on Google Play yet. Bump detection has been trained and measured on simulated drives only; it still has to prove itself on real roads.

## What it does

**Warns while you drive**
- Voice, sound and vibration 50 to 200 m ahead, earlier the faster you go. Only for hazards on your side and in front of you.
- At night the phone's light blinks too.
- Light and dark look: switch it on the HUD, or let it follow the phone.
- Also with the screen off or in another app, if you turn on background detection.
- Keeps working from a saved list without internet, and says "Possible pothole" until a second person confirms an automatic report.

**Collects reports**
- Shake the phone and pick a type, or take a photo. Above 10 km/h the motion sensor can report bumps by itself.
- Reports made offline are kept on the phone and sent later, never twice.
- Several reports of one hazard become one, and each person counts as a confirmation.

**Keeps the map honest**
- Three confirmations verify a hazard, two disputes take it out of the warnings. Votes count only within 500 m.
- Unconfirmed hazards fade after 7 days. For confirmed ones the app asks "Still there?" after 60 days, and they fade after 90.
- Photos, notes and comments can be reported. Two complaints hide them until an admin decides.

**Respects your privacy**
- Works as a guest, without an account. Signing in with Google is optional. You can delete your own reports, comments and movement logs.
- Motion data stays on the phone. Device IDs and reporter IDs are never shown to others.

**Helps get it repaired**
- File an official complaint: the app opens the right website, app or phone line with the text ready to paste, and keeps your complaint number.
- Once a road department provides access, approved hazards can be sent to its API automatically. None is connected yet.
- Get a notification when your report is confirmed, answered or repaired.
- Admins get a City screen to approve, dispatch and close hazards.

## How it works

```mermaid
flowchart LR
  subgraph Phone
    UI["App screens<br>React in Capacitor"]
    BG["Background service<br>Java"]
  end
  UI <-->|"HTTPS + live events"| API["Server<br>Express on Render"]
  BG -->|"reports"| API
  API --> DB[("MongoDB Atlas")]
```

| Part | Built with | Where |
|---|---|---|
| App | React 19, Vite, Tailwind, Leaflet, Capacitor 8 | `frontend/src` |
| Android parts: background service, notifications, speech, night flash | Java | `frontend/android/app/src/main/java/com/roadbump/app` |
| Server | Node.js, Express 5, MongoDB, server-sent events | `backend` |
| Bump classifier: training and drive simulator | Plain JavaScript | `ml` |

**Bump detection.** The app looks for single jolts that stand out from how the road and engine shake anyway. A small neural network then names the bump: pothole, speed breaker, metal plate or just the road. The app and the background service run the same model, and a test checks that both give the same answers.

On simulated drives at normal sensitivity:

| Hazard | Found | Named correctly when found |
|---|---|---|
| Pothole | 88% | 97% |
| Speed breaker | 62% | 98% |
| Metal plate | 43% | 90% |

Run `node ml/train_classifier.mjs --report` to measure it yourself. Drivers can label real bumps on the Sensor screen; `--real bumps.csv` adds them to the training.

## Run it on your computer

You need Node.js 22.12 or newer. MongoDB is optional: without it the server keeps everything in memory until it stops.

```bash
git clone https://github.com/Nagamuni258/visteracsmhackathon.git
cd visteracsmhackathon/backend
npm install
npm run dev          # server on http://localhost:5000
```

In a second terminal:

```bash
cd visteracsmhackathon/frontend
npm install
npm run dev          # app on http://localhost:3000
```

In the browser you sign in with a code that the local server prints; the Android app uses Google sign-in once it is set up ([DEPLOY.md](DEPLOY.md)). All settings are described in [`backend/.env.example`](backend/.env.example).

**Android app:** [download the newest APK](https://github.com/Nagamuni258/visteracsmhackathon/releases/latest) and open it on your phone. For work in progress, every push to `main` builds an APK; see the *Artifacts* of a [CI run](https://github.com/Nagamuni258/visteracsmhackathon/actions/workflows/ci.yml) (needs a GitHub login). Building it yourself is described in [PLAYSTORE_READINESS.md](PLAYSTORE_READINESS.md#build-commands).

## Tests

```bash
cd backend  && npm test   # API
cd frontend && npm test   # detection, warnings, offline queue, translations
```

The Android unit tests need the Android SDK: `./gradlew :app:testDebugUnitTest` in `frontend/android`. CI runs all of them on every push.

## More documents

- [DEPLOY.md](DEPLOY.md): put the server online with Render and MongoDB Atlas, and set up the signing key
- [PLAYSTORE_READINESS.md](PLAYSTORE_READINESS.md): what is done and what is missing for Google Play
- [docs/data-safety.md](docs/data-safety.md): answers for Google Play's data safety form
- [docs/store](docs/store): store texts and graphics

RoadBump began as the hackathon prototype *PotholeWatch*.

## Good to know

- RoadBump is not run by, or connected to, any government or municipal body.
- It does not know every hazard. Always watch the road, and do not use the phone while driving.
- You are welcome to use, modify and fork the code.
