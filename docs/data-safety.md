# Google Play Data safety form: draft answers

Source of truth for what the app actually does: `backend/public/privacy.html`, `frontend/src/api.js`, `frontend/src/services/*`.

| Data type (Play category) | Collected | Shared | Optional? | Purpose | Notes |
|---|---|---|---|---|---|
| Location → Precise location | Yes | Yes (hazard pins are public; may be sent to municipal road departments) | Required | App functionality | Reports, and a movement log uploaded while the HUD is open, also for guests |
| Personal info → Email address, Name | Yes | No | Optional (sign-in with Google) | Account management, fraud prevention | Stored in the `users` collection, linked to reports, votes, comments and trips; deleted with the account |
| Personal info → Phone number | Yes | No | Optional (sign-in by SMS, if switched on) | Account management, fraud prevention | Records keep only a one-way ID |
| Photos and videos → Photos | Yes | Yes (public hazard report) | Optional | App functionality | Only photos the user takes or chooses in Report |
| App activity → Other user-generated content | Yes (reports, notes, comments, votes) | Yes (public map) | Optional | App functionality | |
| App info and performance → Crash logs | Yes | No | Optional (Settings → Send crash reports) | Analytics | Own server; coordinates removed, no user ID |
| Device or other IDs | Yes (random ID made by the app) | No | Required | App functionality, fraud prevention | Not the Android advertising ID |

- Encrypted in transit: **Yes** (release builds use HTTPS only).
- Users can request deletion: **Yes**. Map → Delete my report, Delete next to a comment, and Settings → Delete movement logs (guests included), Settings → Delete account, or email.
- Account deletion URL: https://roadbump-api.onrender.com/privacy (section "Deleting your data").
- Ads: **No**. Data sold: **No**.
- Map images come from OpenStreetMap, whose servers see the phone's IP address and the map area viewed.

Permissions to justify:
- `ACCESS_FINE_LOCATION`: hazard positions, proximity alerts.
- `FOREGROUND_SERVICE_LOCATION`: optional background detection and warnings, started by the user, with a persistent notification. Play asks for a video: record turning it on in Settings and the notification.
- `CAMERA`: hazard photos.
- `POST_NOTIFICATIONS`: hazard ahead, news about the user's own reports, background detection notification.
- `RECEIVE_BOOT_COMPLETED`: keeps the half-hourly check for news after a restart. Nothing starts by itself at boot.

Content rating form: the app has user-generated text and photos, visible to everybody. Users can report and block; two complaints hide the content; the operator reviews it in the City console.
