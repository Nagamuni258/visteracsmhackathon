# RoadBump: Play Store readiness task list

Audit date: 2026-12-04. Status: ✅ done · 🔧 in progress · ⬜ not started · 🧑 needs the owner (accounts, money, legal).

## P0: release blockers

| # | Item | Why | Status |
|---|------|-----|--------|
| 1 | Bundle Tailwind at build time (drop `cdn.tailwindcss.com`) | CDN build is not for production; UI breaks offline | ✅ |
| 2 | Bundle fonts, Material Symbols and Leaflet CSS locally | Same: no runtime CDN dependency, works offline | ✅ |
| 3 | Production API base from build config (`VITE_API_BASE`, HTTPS) | App hard-codes a LAN IP / localhost | ✅ |
| 4 | Cleartext HTTP only in debug builds | Play/Android policy; production must use HTTPS | ✅ |
| 5 | Release signing config + Android App Bundle (`bundleRelease`) | Play only accepts signed AABs | ✅ |
| 6 | R8 minify + resource shrinking, keep rules for Capacitor plugins | Size + standard release hygiene | ✅ |
| 7 | In-app account deletion + `DELETE /api/auth/me` | Play policy: apps with accounts must offer deletion | ✅ |
| 8 | Privacy policy screen + hosted policy URL | Required for location/camera/phone data | ✅ live at https://roadbump-api.onrender.com/privacy |
| 9 | Protect admin endpoints (approve, notify, export, sheets, AI, stats, network-info) | Anyone could approve pins or export data | ✅ |
| 10 | Civic (admin) screen only for admin accounts | Citizens should not see the municipal console | ✅ tab and screen hidden unless signed in as an `ADMIN_PHONES` number |
| 11 | Remove fake data: Report screen (forced "verified", 6 confirmations, Ward #104, stock photo), Civic seed data, HUD/Sensor demo values, "Synced to Phone 2 & Google Sheets" toasts | App must not show invented data | ✅ all screens use real data; Civic rebuilt as an admin console (approve, dispatched/repaired/rejected, honest AI triage, CSV); Sensor rebuilt as a live sensor check |
| 12 | Replace fake "Emergency broadcast" button | It claims to alert units but sends nothing | ✅ |
| 13 | Hide USB-tether / host override behind a developer setting | Debug tool in user UI | ✅ |

## P1: quality expected of a store app

| # | Item | Status |
|---|------|--------|
| 14 | Proper launcher icon (adaptive) and splash | ✅ |
| 15 | Permission rationale screens (location, camera, notifications) before system prompts | ✅ native check/request plugin, rationale cards, blocked → Android settings; Fix buttons on HUD/Report |
| 16 | Onboarding: what the app does, consent for location/background detection | ✅ 3-step intro (what it does, permissions, data consent stored with timestamp); replay from Settings |
| 17 | Settings screen: alerts, quiet hours, speed gate, background detection, sign out, delete account, privacy | ✅ account, delete, language, voice, night flash, quiet hours (off / 9–6 / 10–5 / 11–6), auto-report speed, background detection, crash-report opt-out, offline map, privacy, permissions |
| 18 | Backend rate limiting + CORS allow-list + helmet headers | ✅ helmet headers, CORS allow-list (CORS_ORIGINS), per-IP/per-user limits on API, OTP, reports, votes, trips; SSE connection cap; generic 500s in production |
| 19 | Backend input validation on all write routes | ✅ pins, votes, civic, notify, trips, query filters validated; unknown IDs no longer fall back to a random pin |
| 20 | Server-side pagination / bounding-box query for pins | ✅ bounding-box (lat/lng/radius) + limit (max 2000); photos served from /api/pins/:id/photo instead of inline |
| 21 | Offline map tiles / service worker | ✅ viewed tiles cached (3,000 max, 30-day refresh); 'save area' when a bulk-allowed provider is set via VITE_TILE_URL; Google tiles removed (ToS) in favour of OSM with attribution |
| 22 | Crash/error reporting (e.g. Sentry or Firebase Crashlytics) | ✅ self-hosted: POST /api/client-errors (grouped by fingerprint, coordinates/URLs scrubbed, no user ID), admin GET; global handlers + ErrorBoundary; opt-out in Settings. Swap for Sentry/Crashlytics later if wanted |
| 23 | Automated tests (backend routes, classifier parity, UI smoke) + CI | ✅ 19 backend API tests + 7 classifier tests (`npm test`); GitHub Actions: backend, frontend lint/test/build, Python parity, Android debug APK |
| 24 | Accessibility pass (labels, contrast, touch targets, font scaling) | ✅ pinch-zoom allowed, follows Android font size (≤130%), icon glyphs hidden from TalkBack, labelled map pins, 48px header targets, contrast and ≥10px text, announced messages, selected-tab state, focus ring; not yet audited with TalkBack on a device |
| 25 | Localisation (English + Telugu/Hindi) | 🔧 English/Hindi/Telugu for nav, onboarding, settings, report, map, radar headline, voice alerts; language picker (defaults to phone language). Sensor check and City console now translated too (220 strings per language). 🧑 native-speaker review of hi/te strings before release |

## P2: store listing and operations (owner)

| # | Item | Status |
|---|------|--------|
| 26 | Google Play developer account, app listing, screenshots, feature graphic | 🔧 listing texts (en/hi/te), icon, feature graphic and screenshots in `docs/store`; 🧑 developer account |
| 27 | Data safety form (location, phone number, photos, device ID) | 🧑 (draft in `docs/data-safety.md`) |
| 28 | Production backend hosting with HTTPS + MongoDB Atlas | ✅ live on Render + Atlas; 🧑 the free plan sleeps when idle (first request up to a minute) |
| 29 | Sign-in with Google; accounts in the `users` collection | ✅ built; 🧑 Google Cloud setup (DEPLOY.md, step 2), confirm on a phone. SMS codes stay optional |
| 30 | Send approved hazards to a road department's API | ✅ PDF + data, retries for about three days, status on the City screen; 🧑 needs address and key from a department |
| 30b | Help people file a complaint themselves (GHMC, NHAI, CPGRAMS) | ✅ channels in `backend/complaint-channels.json`, checked 24 Dec 2026; check again before each release |
| 31 | Train the classifier on real recorded drives | 🔧 Sensor check → 'Help improve detection' captures real bumps, user labels them, exports CSV for `node ml/train_classifier.mjs --real`; 🧑 needs labelled drives |
| 32 | Upload key + signed AAB from CI | ✅ `app-release-signed` artifact on every push; 🧑 back up the key, enrol in Play App Signing |
| 33 | Users can delete their own reports (guests too, background reports included) | ✅ |
| 34 | Reports made offline are kept until accepted, never counted twice | ✅ app and background service; 🧑 confirm on a real drive |
| 35 | Device IDs and movement logs are not reachable by other users | ✅ live feed uses a salted hash; Android cloud backup off |
| 36 | Warnings on every screen, and with the screen off (no Firebase needed) | ✅ one alert service in the app, one in the background service; 🧑 confirm on a real drive |
| 37 | Spoken warnings in the installed app | ✅ Android speech engine (WebView has none), tone when the phone has no voice for the language |
| 38 | Warnings without internet | ✅ last hazard list is kept; never says "clear" without a list |
| 39 | Finds single jolts, adapts to the road, any phone orientation and sensor rate | ✅ JS and Java checked against the same recordings; `node ml/train_classifier.mjs --report` measures it on simulated drives; 🧑 confirm on a real drive |
| 40 | Report offensive photos/notes (Play rule for user content) | ✅ two complaints hide it, admin decides |
| 41 | Votes only within 500 m; faded hazards return when seen again | ✅ |
| 42 | Complaint text + PDF to share with a road department | ✅ |
| 43 | Comments on hazards, with report, block, hide after two complaints and admin review | ✅ |
| 44 | Notifications: hazard ahead (app hidden), and confirmed / answered / repaired reports (app closed, checked about every 30 min, no Firebase) | ✅; 🧑 confirm on a phone |
| 46 | Several people reporting one hazard confirm it; worst severity, photo and note are kept; each can withdraw only their own part | ✅ |
| 47 | Confirmed hazards: "Still there?" after 60 days, fade after 90 | ✅ |
| 48 | Warnings say "Possible" until a second person confirms an automatic report | ✅ |
| 49 | Movement log ends after 30 minutes without movement; speed works without GPS speed | ✅; 🧑 confirm on a phone |
| 45 | Night flash: the phone's light blinks before a hazard when it is dark | ✅; 🧑 confirm on a phone |

## Build commands

```powershell
# web bundle (set VITE_API_BASE in frontend/.env.production first)
cd frontend; npm run build; npx cap sync android
# release bundle for Play (needs JDK 17/21; Gradle 8.14 cannot run on Java 25)
cd android; $env:JAVA_HOME="$env:USERPROFILE\.jdks\jbr-21.0.11"; .\gradlew.bat bundleRelease
```

Create the upload key once and keep it safe (losing it blocks updates unless Play App Signing is enabled):

```powershell
keytool -genkeypair -v -keystore roadbump-upload.jks -alias roadbump -keyalg RSA -keysize 2048 -validity 10000
```

Then fill `frontend/android/keystore.properties` (git-ignored) with `storeFile`, `storePassword`, `keyAlias`, `keyPassword`.
Without it, release builds are signed with the debug key: fine for testing, rejected by Play.
