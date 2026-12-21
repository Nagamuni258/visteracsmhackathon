# Google Play Data safety form: draft answers

Source of truth for what the app actually does: `backend/public/privacy.html`, `frontend/src/api.js`, `frontend/src/services/*`.

| Data type (Play category) | Collected | Shared | Optional? | Purpose | Notes |
|---|---|---|---|---|---|
| Location → Precise location | Yes | Yes (hazard pins are public; may be sent to municipal road departments) | Required for core features | App functionality | Reports and movement log |
| Personal info → Phone number | Yes | No | Optional (sign-in) | Account management, fraud prevention | Stored only as a one-way ID on records |
| Photos and videos → Photos | Yes | Yes (photo on a public hazard report) | Optional | App functionality | Only photos the user takes in Report |
| App activity → Other user-generated content | Yes (hazard reports, votes) | Yes (public map) | Optional | App functionality | |
| Device or other IDs | Yes (random app-generated device ID) | No | Required | Fraud prevention (one vote per device) | Not the Android advertising ID |

- Data encrypted in transit: **Yes** once the production API is HTTPS (release builds block plain HTTP except to the device itself).
- Users can request deletion: **Yes**: in-app Map → Delete my report (`DELETE /api/pins/:id`, guests included), Settings → Delete account (`DELETE /api/auth/me`), plus email.
- Ads: **No**. Data sold: **No**.

Permissions to justify in the listing:
- `ACCESS_FINE_LOCATION`: hazard positions, proximity alerts.
- `FOREGROUND_SERVICE_LOCATION`: optional background detection, user-started, persistent notification. Play requires a declaration video for foreground-service location; record the toggle in Settings and the notification.
- `CAMERA`: hazard photos.
- `POST_NOTIFICATIONS`: background detection notification.
