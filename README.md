# Waypoint — Live Location Sharing

A mobile-first, consent-based location-sharing web app. Requesters create a time-limited invitation; recipients choose whether to share, grant browser location permission, and can pause or stop at any time. Google Maps is the live tracking screen.

## What is included

- Express REST API backed by Cloud Firestore and a WebSocket live-update channel.
- High-entropy bearer links (tokens are kept in URL fragments, and only SHA-256 token hashes are persisted).
- Recipient consent and browser Geolocation API; validated coordinates are shared only for active sessions.
- Google Maps JavaScript API with Advanced Markers, camera follow, location detail popups, latest coordinates and an authorized recent-history view.
- Copy/share links using the system share sheet where supported, session pause/resume/stop controls, responsive light/dark UI, and reconnection while the page is open.
- Configurable session expiry and Firestore TTL fields for session and history documents.

## Prerequisites

- Node.js 22+
- A Firebase project with Cloud Firestore enabled and a service account (or deployment Application Default Credentials)
- A Google Maps JavaScript API key with Maps JavaScript API enabled, and a Google Maps Map ID (Advanced Markers require a Map ID)
- HTTPS in production. Browser geolocation requires a secure context; `localhost` is allowed for development.

## Run locally

1. `cp .env.example .env` and set `FIREBASE_PROJECT_ID`, `GOOGLE_APPLICATION_CREDENTIALS` (path to a service-account JSON file), `GOOGLE_MAPS_API_KEY`, and `GOOGLE_MAPS_MAP_ID`.
2. Keep the service-account file out of the repository. Restrict its permissions to Firestore access needed by this service.
3. Set `BASE_URL` to the exact public origin that will host the app.
4. Run `npm install`, `npm test`, and `npm start`; open `http://localhost:3000`.

The Maps key is delivered to the browser and must be restricted in Google Cloud to the production HTTP referrers and Maps JavaScript API. Do not use an unrestricted key.

## Firebase setup

- The service uses the Admin SDK, so client Security Rules cannot authorize access to session data. Keep service-account credentials private and grant them only to the backend.
- Example deny-by-default client rules are in [`firestore.rules`](firestore.rules); deploy them if any Firebase client SDK is later added.
- Enable Firestore Time-to-Live policies on the `expireAt` field for the `locationSessions` collection and the `history` collection group. Session access is denied immediately at expiry by the API; TTL asynchronously deletes persisted documents after expiry. Firestore TTL does not cascade, so configure both collection groups.
- `FIRESTORE_EMULATOR_HOST=127.0.0.1:8080` may be set for local emulator use. Use a demo project and never point production credentials at an emulator.

## Sharing and privacy notes

- The mobile-number field is descriptive contact information only. This app does not send SMS messages; share the generated invite with Copy link or the device share sheet.
- Link possession grants access to that link's role. Treat both links like passwords. Only a SHA-256 hash is stored for each link token, and the token is not sent in HTTP referrers.
- History is available only through the owner link and is limited to the latest 100 points in the API (the dashboard displays the latest 10). Location data and history are sensitive; set an appropriate TTL and restrict Firestore access.
- The app records precise location only after affirmative in-page consent and browser permission. The recipient can deny, pause, or revoke sharing. The owner can also stop the session.

## Browser and deployment limitations

This is a web application, not an Android native app. Browser geolocation is best-effort while the recipient page is running; mobile operating systems may suspend tabs or stop updates in the background. Returning to the page attempts to resume an already-authorized session without repeating the app's consent step. A web page cannot provide Android foreground-service guarantees. Do not promise continuous background tracking.

Firebase Authentication, Firebase Cloud Messaging, automated SMS delivery, native Android foreground services, multi-instance WebSocket fan-out, and operational monitoring are not wired up in this initial implementation. The bearer-link flow is intentionally account-free, but a production deployment still needs rate limiting at the edge, a process manager, TLS, backups/retention policy, abuse reporting, operational alerts, and privacy/legal review. The in-process WebSocket broadcaster is appropriate for a single server instance; use a shared pub/sub adapter before horizontally scaling.

## Tests

`npm test` runs the built-in Node test suite. Browser GPS prompts and live Google Maps behavior must additionally be tested on HTTPS in Android Chrome and desktop browsers using configured Firebase and Maps credentials.
