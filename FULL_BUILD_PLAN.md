# RoadBump — Full Production Build Plan

**Project**: RoadBump — Community-Verified Road Hazard Mapper & Municipal Dispatch System  
**Target**: Production-grade Android app + Web Admin Dashboard + Backend Services  
**Starting Point**: React + Vite web app wrapped in Capacitor (current repo), Express + MongoDB + SSE backend, FreeLLMAPI local LLM gateway  

---

## Executive Summary

The current codebase is a **feature-complete web dashboard** (5 screens, real-time sync, PDF/CSV export, AI triage, municipal upload, Google Sheets sync) running inside a Capacitor webview APK. The hackathon master plan called for a **native Kotlin/Jetpack Compose app with on-device TFLite inference, Firebase/Firestore, FCM push, Room offline DB, CameraX photo capture** — that native app was never built.

This plan converts the working web stack into a **production system** across three delivery targets:
1. **Android Native App** (Kotlin + Compose + TFLite + Room + WorkManager + FCM) — primary field-reporter tool
2. **Web Admin Dashboard** (React + Vite, largely already done) — municipal/civic control center
3. **Backend Services** (Express → later split: Go/Node for realtime, Python for ML, Postgres + Redis) — shared API layer

Four high-value feature builds selected by the team:
- **Real ML Classifier** (4-class: pothole / speed-breaker / metal-plate / flat-road)
- **Offline Mode** (Room on Android; IndexedDB + Service Worker on Web)
- **Crossing-User Alerts** (FCM proximity push + in-app alarm/flash overlay)
- **Community Verification Loop** (3 confirms → verified, 2 rejects → flagged, 7-day fade)

---

## Architecture Overview (Target State)

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                           CLIENT LAYER                                       │
├─────────────────────────────────────────────────────────────────────────────┤
│  Android App (Kotlin/Compose)          │  Web Dashboard (React/Vite)        │
│  • CameraX + ML Kit / TFLite           │  • Hud / Map / Report / Sensor     │
│  • Accelerometer 100Hz (ForegroundSvc) │  • Civic Control Center            │
│  • Room DB (offline-first)             │  • IndexedDB + SW offline          │
│  • FCM (data + notification)           │  • SSE / WebSocket realtime        │
│  • WorkManager (sync queue)            │  • PWA installable                 │
│  • Google Maps SDK / OSM               │  • Leaflet + Google tiles (dev)    │
└────────────────────────────────────────┴────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                           API GATEWAY / BFF                                 │
│  Kong / NGINX / Cloudflare Workers — auth, rate-limit, routing, caching   │
└─────────────────────────────────────────────────────────────────────────────┘
                              │
              ┌───────────────┼───────────────┐
              ▼               ▼               ▼
┌─────────────────────┐ ┌───────────────┐ ┌──────────────────┐
│  HAZARD SERVICE     │ │  ML SERVICE   │ │  NOTIFY SERVICE  │
│  (Go / Node)        │ │  (Python)     │ │  (Node / Go)     │
│  • CRUD pins        │ │  • TFLite     │ │  • FCM send      │
│  • Geo queries      │ │  • Training   │ │  • Proximity     │
│  • Verification     │ │  • Export     │ │  • In-app WS     │
│  • Municipal sync   │ │  • A/B eval   │ │  • Quiet hours   │
└─────────────────────┘ └───────────────┘ └──────────────────┘
              │               │               │
              └───────────────┼───────────────┘
                              ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                           DATA LAYER                                         │
│  PostgreSQL (primary) + PostGIS (geo) • Redis (cache + pub/sub)            │
│  • Firestore (legacy, migration target) • S3 / MinIO (photos, PDFs)        │
└─────────────────────────────────────────────────────────────────────────────┘
```

---

## Phase 0 — Foundation & Cleanup (Week 1–2)

**Goal**: Stabilize current repo, extract shared contracts, set up mono-repo tooling.

| Task | Owner | Effort | Deliverable |
|------|-------|--------|-------------|
| 0.1 Create `packages/` mono-repo (npm workspaces or Turborepo): `apps/android`, `apps/web`, `apps/backend`, `packages/shared-types`, `packages/api-client` | 1 dev | 2 days | Buildable mono-repo |
| 0.2 Extract OpenAPI spec from `backend/index.js` → `packages/shared-types/openapi.yaml` | 1 dev | 1 day | Type-safe contracts for all 3 clients |
| 0.3 Add `.env.example` with ALL vars (Mongo, Google Maps, FCM, Government API, FreeLLMAPI, Sheets, JWT secret) | 1 dev | 0.5 day | Complete env template |
| 0.4 Fix 7-day cron timezone (IST), port 80 binding, Google Maps ToS tile usage (add API key + attribution or swap to OSM/MapLibre) | 1 dev | 1 day | Production-safe backend |
| 0.5 Add backend unit/integration tests (Jest + Supertest) for pins CRUD, feedback, PDF, AI triage | 1 dev | 2 days | CI passing |
| 0.6 Migrate `backend/` from in-memory fallback default → require MongoDB; add health endpoint that fails if DB down | 1 dev | 0.5 day | Honest health checks |
| 0.7 Document Capacitor build steps; add GitHub Actions workflow for APK (debug + release) | 1 dev | 1 day | Automated APK artifact |

**Exit criteria**: `npm run build:all` produces signed debug APK + web dist + backend Docker image; all tests green.

---

## Phase 1 — Real ML Classifier (Week 2–5)

**Goal**: Replace rule-based heuristics with a quantized 4-class TFLite model running on-device (Android) and server-side (Python), with training pipeline.

### 1.1 Data Collection & Curation (Week 2)
- Source datasets: **Kaggle "Pothole Detection"**, **Mapillary Vistas**, **Indian Roads Dataset (IIIT-H)**, **BDD100K** (speed-breaker, metal-plate classes)
- Target: **≥2,000 labeled images per class** (pothole, speed-breaker, metal-plate, flat-road)
- Augmentation: rotation ±15°, brightness ±30%, Gaussian noise, cutout, mixup
- Split: 70/15/15 train/val/test; stratify by class

### 1.2 Model Training (Week 3)
- Architecture: **MobileNetV3-Small** (0.75× width) → **~1.2M params** → quantized INT8 TFLite **~1.1 MB**
- Framework: TensorFlow 2.x + TFLite Model Maker / Keras → export `.tflite` + metadata (labels, input normalization)
- Metrics target: **Precision > 85%, Recall > 80% per class**; **F1 > 0.82 macro**; latency < 30 ms on Snapdragon 778G
- Export artifacts: `model.tflite`, `labels.txt`, `metadata.json` → versioned in `packages/ml-models/v1/`

### 1.3 Android Integration (Week 4)
- Add `org.tensorflow:tensorflow-lite:2.16.1` + `org.tensorflow:tensorflow-lite-support:0.4.4`
- `HazardClassifier` wrapper: `ImageProcessor` (resize 224×224, normalize), `TensorBuffer` I/O, async inference via `Executor`
- Wire into `HazardDetectionService` (foreground service, 100Hz accel gate → capture frame → classify → severity score)
- Confidence threshold: **≥0.75** for auto-confirm; 0.5–0.75 → show preview for manual confirm; <0.5 → discard

### 1.4 Python ML Service (Week 4–5)
- FastAPI service: `POST /classify` (multipart image) → returns `{class, confidence, severity}`
- Batch endpoint for re-labeling / active learning
- Model versioning: `/models` lists available; `/models/{version}/metrics` returns eval results
- Dockerfile + Helm chart for K8s deployment

### 1.5 Web Fallback (Week 5)
- TF.js conversion of same model (`tensorflowjs_converter`) → `model_web/` 
- `HazardClassifierWeb` in `packages/shared-ml/` — runs in Web Worker, same API surface
- Progressive enhancement: if TF.js loads, use it; else fall back to rule-based heuristic

**Deliverables**: 
- `packages/ml-models/v1/model.tflite` + `model_web/`
- Android `HazardDetector` class with unit tests (Robolectric + real device)
- Python ML service Docker image
- Web TF.js module + benchmark page

---

## Phase 2 — Offline Mode (Week 4–7, parallel with Phase 1)

**Goal**: Full offline-first operation — capture, classify, queue, sync on reconnect.

### 2.1 Android: Room Database (Week 4–5)
```
@Entity(tableName = "hazards")
data class HazardEntity(
    @PrimaryKey val id: String,           // ULID
    val type: HazardType,
    val latitude: Double,
    val longitude: Double,
    val timestamp: Long,
    val severity: Severity,
    val gForce: Double?,
    val speedKmh: Double?,
    val photoUri: String?,                // content:// URI
    val classificationConfidence: Float?,
    val status: PinStatus,                // pending | approved | verified | flagged
    val confirmations: Int,
    val rejections: Int,
    val synced: Boolean,                  // true = pushed to server
    val serverId: String?                 // set after successful sync
)

@Entity(tableName = "sync_queue")
data class SyncQueueEntity(
    @PrimaryKey(autoGenerate = true) val id: Int,
    val operation: String,                // CREATE | UPDATE | FEEDBACK
    val payloadJson: String,              // full entity JSON
    val createdAt: Long,
    val retryCount: Int
)
```
- DAOs: `HazardDao` (geo queries via raw SQL + bounding box), `SyncQueueDao`
- Repository: `HazardRepository` (suspend + Flow) — `observeNearby(lat, lng, radiusM)` returns `Flow<List<Hazard>>`
- TypeConverters for enums, `Instant`, `List<String>`

### 2.2 Android: WorkManager Sync (Week 5)
- `SyncWorker` (CoroutineWorker): drains `sync_queue` FIFO, exponential backoff (1m, 5m, 30m, 2h, 12h)
- Network constraint: `NetworkType.CONNECTED`
- Battery constraint: `BatteryNotLow`
- On success: mark `synced=true`, set `serverId`, delete queue entry
- On 409 (conflict): fetch server version, merge (server wins for status, client wins for local notes), re-queue
- Foreground sync trigger: `WorkManager.enqueueUniquePeriodicWork("hazard-sync", PeriodicWorkRequest(15 min))`

### 2.3 Android: Background Detection Service (Week 5–6)
- `HazardDetectionService` : `ForegroundService` with `foregroundServiceType="location"`
- `AccelerometerManager`: registers `SensorEventListener` at `SENSOR_DELAY_FASTEST` (~100Hz)
- High-pass filter (α=0.9) → RMS over 50-sample window (0.5s)
- Trigger: `deltaG ≥ 0.22g` AND `speedKmh > 5` AND debounce 1.2s
- On trigger: capture camera frame (CameraX `ImageAnalysis` use case) → classify → create `HazardEntity(status=pending)` → insert Room + enqueue sync
- Consensus logic: require **2 of last 3 windows** to exceed threshold before confirming (reduces false positives from braking/turning)

### 2.4 Web: IndexedDB + Service Worker (Week 6–7)
- `idb` wrapper: `hazards` objectStore (keyPath: `id`), `syncQueue` objectStore (autoIncrement)
- `SyncEngine` (singleton): `registerSW()`, `queueOperation(op, payload)`, `processQueue()`
- Service Worker (`sw.js`): 
  - `install` → cache shell + MapLibre tiles (offline map via `maplibre-gl` + `pmtiles` vector tiles for Hyderabad bbox)
  - `fetch` → network-first for API, cache-first for tiles
  - `sync` event (Background Sync API) → `processQueue()`
  - `push` event → show notification, focus map
- UI indicators: top banner "Offline — N pending", sync spinner, conflict toast

### 2.5 Backend: Idempotent Sync Endpoints (Week 5)
- `POST /api/sync/hazards` — accepts array of client operations with client-generated ULIDs
- Returns `{accepted: string[], conflicts: {clientId, serverVersion}[]}`
- `GET /api/sync/changes?since=timestamp` — incremental pull for clients
- Optimistic locking on `hazards` (`version` column)

**Deliverables**: 
- Android Room schema + DAO + Repository + WorkManager sync (tested with network toggle)
- Web IndexedDB + SW + Background Sync (tested offline→online)
- Backend sync endpoints + conflict resolution

---

## Phase 3 — Crossing-User Alerts (Week 6–9)

**Goal**: Real-time proximity alerts to nearby users when a hazard is approved — FCM push + in-app alarm/flash overlay with quiet-hours + adaptive brightness.

### 3.1 FCM Setup (Week 6)
- Firebase project per environment (dev/staging/prod)
- Android: `google-services.json` → `com.roadbump.app`; token refresh handled in `FirebaseMessagingService`
- Web: `firebase-messaging-sw.js` + VAPID key in manifest
- Topics: `hazards_near_{geohash5}` — user subscribes to geohash of current location (updated every 500m or 5 min)

### 3.2 Proximity Engine (Backend) (Week 7)
- On hazard `status=approved`: 
  1. Compute geohash-5 (~4.8km×4.8km) of pin
  2. Query Redis sorted set `users:geohash:{geohash}` (score = lastSeenTimestamp) for users active in last 10 min
  3. Filter to distance ≤ 500m (Haversine)
  4. For each: send FCM **data message** (not notification) → `{type: "hazard_alert", hazardId, lat, lng, severity, type, heading, distanceM, etaSeconds}`
  5. Also publish to Redis channel `alerts:{userId}` for WebSocket fallback

- FCM payload (data-only, high priority):
```json
{
  "message": {
    "token": "<fcm-token>",
    "data": { "type": "hazard_alert", "hazardId": "h_123", "lat": "12.9716", "lng": "77.5946", "severity": "moderate", "hazardType": "pothole", "distanceM": "180", "etaSeconds": "12" },
    "android": { "priority": "high", "ttl": "30s" },
    "apns": { "headers": { "apns-priority": "10" } },
    "webpush": { "headers": { "Urgency": "high" } }
  }
}
```

### 3.3 Android Alert Overlay (Week 7–8)
- `HazardAlertReceiver` : `BroadcastReceiver` (FCM data message) → starts `AlertOverlayService`
- `AlertOverlayService` : `ForegroundService` with `TYPE_APPLICATION_OVERLAY` permission (requested at first run)
- Overlay UI: full-screen `FrameLayout` with:
  - **Severity color bar** (top 8dp): green/yellow/orange/red
  - **Voice**: `TextToSpeech.speak("Pothole ahead, ${distanceM} meters", QUEUE_FLUSH)`
  - **Haptic**: `VibrationEffect.createWaveform(pattern, -1)` per severity (Minor: 1 short; Moderate: 2 short; Severe: 3 long; Critical: continuous 2s)
  - **Flash** (night mode only): if `isNightMode()` AND `screenBrightness < 0.2` → overlay alpha 0.15 white for 2s (fade in 200ms, hold 1.6s, fade out 200ms)
  - **Dismiss**: swipe down or auto-dismiss after `etaSeconds + 5s`
- Quiet hours (22:00–05:00 IST): vibration only, no voice, no flash — configurable in Settings

### 3.4 Web In-App Alert (Week 8)
- WebSocket connection to `/ws/alerts` (auth via JWT)
- On `hazard_alert` message: 
  - If tab visible → toast + optional voice (Web Speech API) + screen flash (CSS overlay)
  - If tab hidden → `Notification API` (requires permission) with `tag: "hazard_${hazardId}"` (replaces duplicates)
- Service Worker `push` handler for when app closed

### 3.5 Heading-Aware Filtering (Week 9)
- Client sends `heading` (degrees, from `SensorManager.getOrientation` or `DeviceOrientationEvent`)
- Backend filters: only alert if `abs(bearingToHazard - heading) < 45°` OR `distanceM < 50` (imminent)
- Reduces opposite-lane noise

**Deliverables**: 
- FCM topics + proximity dispatch (load-tested 10k concurrent)
- Android overlay service + TTS + haptics + night flash (tested on 3 device tiers)
- Web WebSocket + Notification API fallback
- Heading filter + quiet hours config

---

## Phase 4 — Community Verification Loop (Week 8–11)

**Goal**: Transparent, tamper-resistant crowdsourced verification with auto-status transitions and 7-day fade.

### 4.1 Data Model Extensions (Week 8)
```sql
-- hazards table additions
ALTER TABLE hazards ADD COLUMN verification_score INT DEFAULT 0;  -- confirms - rejects
ALTER TABLE hazards ADD COLUMN last_verification_at TIMESTAMPTZ;
ALTER TABLE hazards ADD COLUMN fade_at TIMESTAMPTZ;               -- created_at + 7 days if unverified

CREATE TABLE hazard_votes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hazard_id UUID REFERENCES hazards(id) ON DELETE CASCADE,
    user_id UUID REFERENCES users(id),
    vote_type VARCHAR(10) CHECK (vote_type IN ('confirm', 'reject')),
    created_at TIMESTAMPTZ DEFAULT now(),
    device_hash VARCHAR(64),       -- perceptual hash of photo if attached
    UNIQUE (hazard_id, user_id)    -- one vote per user per hazard
);
```

### 4.2 Verification Rules (Backend) (Week 9)
- **Auto-verified**: `verification_score ≥ 3` AND `confirms ≥ 3` → `status=verified`, `fade_at=NULL`
- **Auto-flagged**: `verification_score ≤ -2` AND `rejects ≥ 2` → `status=flagged`, notify admin
- **Fade job** (daily 02:00 IST): 
  - `status IN ('pending','approved') AND fade_at < now()` → `status=faded`, `verification_score=0`
  - Faded pins hidden from map default view; accessible via "Show Faded" filter
- **Perceptual hash deduplication**: on photo upload, compute `pHash` (dct, 64-bit); if existing pin within 50m has hamming distance < 8 → merge (increment confirmations, attach photo as alt)
- **Rate limit**: 5 votes/hour per user (Redis sliding window)

### 4.3 Admin Review Queue (Week 9–10)
- `CivicScreen` already has approve/reject — extend with:
  - "Flagged" tab (auto-flagged pins)
  - "Faded" tab (pins needing re-verification)
  - Bulk actions: verify / dismiss / extend fade
  - AI triage button calls ML service for severity re-assessment

### 4.4 Android Verification UI (Week 10)
- Map pin tap → bottom sheet with:
  - Photo carousel (reporter + community photos)
  - Vote buttons: **"There is a hazard"** / **"No hazard here"**
  - Live counters: `✅ 4  ❌ 1` → updates via SSE/WebSocket
  - Status badge: `PENDING` → `VERIFIED ✓` (green) / `FLAGGED ⚠` (orange) / `FADED` (grey)
- Offline vote → queued in Room `votes` table → synced by WorkManager

### 4.5 Web Verification UI (Week 10–11)
- MapScreen already has vote buttons — wire to real `POST /api/pins/:id/feedback` + SSE subscription for live counter updates
- Add `PinStatus` filter chips: `All | Verified | Flagged | Faded`
- Admin "Verified" badge styling (green checkmark) matches mobile

### 4.6 Trust & Reputation (Week 11)
- User reputation score: `reputation = confirms_that_led_to_verified * 2 - rejects_that_led_to_flagged`
- High-rep users (≥50): votes count as 2×; low-rep (<5): votes require 2× threshold
- Anti-sybil: device fingerprint (Android ID + app install time) + phone OTP verification for first vote

**Deliverables**: 
- Backend verification engine + fade cron + perceptual hash dedup
- Android + Web verification UI with live counters
- Reputation system + anti-sybil basics

---

## Phase 5 — Android Native App Polish (Week 10–14)

**Goal**: Production-ready Kotlin/Compose app — CameraX, Maps, Settings, Permissions, Build pipeline.

| Component | Key Files | Notes |
|-----------|-----------|-------|
| **App Module** | `apps/android/app/` | `minSdk 24`, `targetSdk 35`, `compileSdk 35` |
| **Navigation** | `NavHost` + bottom bar (HUD, Map, Report, Settings) | Compose Navigation + `rememberSaveable` |
| **HUD Screen** | `HudScreen.kt` | Speed, GPS accuracy, accel RMS live chart (Canvas), quick actions |
| **Map Screen** | `MapScreen.kt` | Google Maps SDK (Compose `GoogleMap`); clustering via `maps-compose` utils; offline vector tiles (MapLibre + pmtiles) as fallback |
| **Report Screen** | `ReportScreen.kt` | CameraX `Preview` + `ImageCapture` + `ImageAnalysis` (ML); GPS stamp via ExifInterface; hazard type chips; severity slider; notes |
| **Sensor Screen** | `SensorScreen.kt` | 100Hz oscilloscope (Canvas + `MutableStateFlow`); DSP config; simulation buttons |
| **Settings** | `SettingsScreen.kt` | FCM token, quiet hours, night flash toggle, auto-sync interval, data export, logs |
| **Permissions** | `PermissionsUtil.kt` | Runtime: CAMERA, ACCESS_FINE_LOCATION, FOREGROUND_SERVICE, POST_NOTIFICATIONS (Android 13+), SYSTEM_ALERT_WINDOW (overlay) |
| **DI** | `AppModule.kt` (Hilt/Koin) | Room, Retrofit, WorkManager, Firebase, ML classifier |
| **Build** | `build.gradle.kts` + `signingConfigs` | `release` signing via CI secrets; `bundle` + `apk` outputs |

**Milestones**:
- W10: Scaffold + DI + Room + Network layer (Retrofit + Moshi)
- W11: HUD + Map (Google Maps SDK) + clustering
- W12: Report (CameraX + TFLite classifier) + photo GPS stamp
- W13: Sensor screen + background detection service + WorkManager sync
- W14: Settings + Permissions flow + Overlay alert + Signed release build + Play Console internal test

---

## Phase 6 — Backend Hardening & Scale (Week 12–16)

| Area | Tasks |
|------|-------|
| **Auth** | JWT (RS256) + refresh tokens; Android: `Google Sign-In` + `Phone Auth (Firebase)`; Web: `NextAuth` or custom; Roles: `reporter`, `admin`, `municipal` |
| **Rate Limiting** | Kong/NGINX: 100 req/min per IP; 20 votes/hour per user; 10 reports/hour per device |
| **Observability** | OpenTelemetry → Grafana Tempo (traces), Loki (logs), Prometheus (metrics); SLO: p99 < 500ms for `/api/pins` |
| **Geo Performance** | PostGIS + BRIN index on `created_at`; `ST_DWithin` for radius queries; materialized view for cluster centroids |
| **Municipal Integration** | Webhook retry with exponential backoff + dead-letter queue; PDF signed with PAdES (iText7); audit log per submission |
| **Multi-city** | `cities` table + `city_id` on hazards; geofence config per city; i18n for UI strings |
| **Disaster Recovery** | Daily PG dump to S3; point-in-time recovery tested monthly; cross-region read replica |

---

## Phase 7 — Documentation, Demo Assets & Launch (Week 15–16)

| Deliverable | Format |
|-------------|--------|
| **Architecture Decision Records (ADRs)** | `docs/adr/*.md` (one per major choice) |
| **API Reference** | Redocly from OpenAPI spec → `https://api.roadbump.dev/docs` |
| **Android User Guide** | Markdown + screenshots → GitBook / Notion |
| **Admin Dashboard Guide** | Same |
| **Municipal Integration Guide** | PDF + Postman collection |
| **Demo Video (3 min)** | Screen-recorded: detection → alert → verification → municipal PDF |
| **Pitch Deck (10 slides)** | Problem → Solution → Tech → Traction → Roadmap |
| **Play Store Listing** | Graphics, description, privacy policy URL |
| **Launch Checklist** | `LAUNCH_CHECKLIST.md` with sign-offs |

---

## Resource & Timeline Summary

| Phase | Weeks | Devs (Parallel) | Key Dependency |
|-------|-------|-----------------|----------------|
| 0: Foundation | 1–2 | 1 | — |
| 1: ML Classifier | 2–5 | 2 (1 data, 1 mobile/ML) | Phase 0.2 (contracts) |
| 2: Offline Mode | 4–7 | 2 (1 Android, 1 Web) | Phase 0 (mono-repo), Phase 1.3 (classifier API) |
| 3: Crossing Alerts | 6–9 | 2 (1 Backend, 1 Android) | Phase 2.2 (sync), FCM project |
| 4: Verification Loop | 8–11 | 2 (1 Backend, 1 Frontend) | Phase 2.5 (sync endpoints) |
| 5: Android Polish | 10–14 | 2 (Android) | Phase 1.3, 2.3, 3.3 |
| 6: Backend Hardening | 12–16 | 1 (Backend) | Phase 0, 4.2 |
| 7: Launch Prep | 15–16 | 1 (PM/Tech Writer) | All phases |

**Critical Path**: Phase 0 → Phase 1 → Phase 5 (Android)  
**Estimated Calendar**: ~16 weeks (4 months) with 3–4 engineers

---

## Risk Register

| Risk | Likelihood | Impact | Mitigation |
|------|------------|--------|------------|
| TFLite model accuracy < target on Indian road variety | Medium | High | Collect 500+ local images early (Week 2); active learning loop in ML service |
| FCM quota / delivery latency in India | Low | Medium | Test with 100 devices; fallback WebSocket always-on |
| Google Maps SDK cost at scale | Medium | Medium | Default to MapLibre + OSM/MapTiler; Google Maps only for paid tier |
| Capacitor webview APK rejected by Play Store (not "native enough") | Low | High | Phase 5 is full native — Capacitor APK is only interim demo |
| Municipal API changes / no response | High | Low | Build for "generate PDF + manual share" as primary; auto-upload as bonus |
| Team bandwidth (hackathon alumni now working) | High | High | Scope Phase 1–4 to 2 devs max; defer Phase 6 hardening to post-launch |

---

## Definition of Done (Per Phase)

- **Code**: PR reviewed, unit tests ≥80% coverage on new code, lint clean
- **Integration**: Staging deploy (GitHub Actions → `staging.roadbump.dev` + Play Internal Test)
- **E2E**: Cypress (Web) + Espresso (Android) for critical flows
- **Docs**: ADR + API spec updated
- **Observability**: Dashboards + alerts for new services

---

## Immediate Next Actions (This Week)

1. **Initialize mono-repo** (`turbo init` or `npm workspaces`) — move `frontend/`, `backend/`, create `packages/shared-types`, `packages/api-client`
2. **Extract OpenAPI** from `backend/index.js` → generate TS/Kotlin types
3. **Create Firebase project** (dev) + add `google-services.json` to `.gitignore` + document in `SETUP.md`
4. **Kick off data collection** for ML: script to download Kaggle/Mapillary + label 500 local photos (recruit 2 volunteers)
5. **Fix backend stale items** (timezone, port 80, Google Maps ToS, missing env vars) — deploy staging

---

*This plan supersedes `roadbump-masterplan.md` and `FEATURE_GAP_ANALYSIS.md`. Both are archived as `docs/archive/`. The living spec is this document plus the OpenAPI contract in `packages/shared-types/`.*