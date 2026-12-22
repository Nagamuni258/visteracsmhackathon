# RoadBump app

The React app and its Android project. What it does and how to run it: [main README](../README.md).

| Folder | Contents |
|---|---|
| `src/screens` | HUD, Map, Report, Sensor and City screens |
| `src/services` | One GPS watch, one hazard list, warnings, bump detection, movement log, flashlight |
| `src/utils` | Rules without a screen: motion, distances, offline queue |
| `src/i18n` | English, Hindi and Telugu texts |
| `android` | Android project and the Java plugins |
| `test` | `npm test` |

`motion.js`, `geo.js` and `hazardClassifier.js` have twins in Java for the background service. Change both; the shared recording in `test/fixtures/motion.json` shows when they differ.

After adding an icon, run `python scripts/subset-icons.py` (needs `fonttools` and `brotli`).
