# PackBot — Render-ready full-stack deployment

PackBot connects the React dashboard, Express API, PostgreSQL database, ESP32 Wi-Fi bridge, and STM32F411CEU6 motion controller. The STM32 remains the only controller that drives motors and servos. The ESP32 connects to the API over public HTTPS, so it can be on any Wi-Fi network with internet access.

## 1. Architecture

```text
Browser anywhere ── HTTPS ──> Render Static Site (React + Vite)
                                    │
                                    │ HTTPS / JSON + JWT
                                    ▼
                             Render Web Service (Express API)
                                    │
                                    │ Render private network
                                    ▼
                              Render PostgreSQL

ESP32 on any internet-connected Wi-Fi ── HTTPS + X-Robot-Key ──> Express API
             │
             │ USART2, 115200 baud, 8-N-1
             ▼
       STM32F411CEU6 ── GPIO / timers / SPI ──> Sensors and actuators
```

Render terminates HTTPS for its public service URL. The Node process receives HTTP behind Render's edge proxy and binds to `0.0.0.0:$PORT`. The ESP32 must use the API's public `https://...onrender.com` URL; do not use a private Render hostname, LAN IP, `localhost`, or the database URL in the ESP32.

## 2. Deploy with Render Blueprint (recommended for a fresh setup)

The repository includes `render.yaml`, which defines:

- `packbot-api`: Node/Express Web Service (root directory `backend`).
- `packbot-frontend`: React/Vite Static Site (root directory `frontend`).
- `packbot-db`: Render PostgreSQL in the same region as the API.

To use it:

1. Push the entire `PackBot_FullStack` folder to a GitHub repository. Keep `render.yaml` at the repository root.
2. In Render, choose **New → Blueprint** and connect that repository.
3. When prompted for `VITE_API_URL`, enter `https://<your-api-service>.onrender.com/api`. Use the API service URL Render will assign (the Blueprint service name is `packbot-api`, unless Render changes the slug to avoid a conflict).
4. When prompted for `CORS_ORIGIN`, enter the exact static-site origin, for example `https://packbot-frontend.onrender.com` (no trailing slash).
5. Set strong, unique initial administrator and operator passwords when prompted. Render generates `JWT_SECRET` and `ROBOT_API_KEY`; do not put those secrets in Git.
6. Deploy all resources. Once created, verify the API health endpoint at `https://<your-api-service>.onrender.com/api/health`.
7. In the API Web Service Environment page, copy `ROBOT_API_KEY` for the ESP32 sketch.

The Blueprint's API start command runs `npm run db:setup` before `npm start`. The database migration is repeatable, and the seed script only inserts missing demo records; it does not overwrite existing user passwords or package/product records on later restarts.

> If you have already created the Static Site, Web Service, and database manually, do not create a second set with the Blueprint. Use the service settings below instead.

## 3. Manual Render dashboard configuration

This monorepo is intentionally configured with service-specific root directories so each Render service receives its own project files.

### Express Web Service

| Setting | Value |
|---|---|
| Service type | Web Service |
| Runtime | Node |
| Root Directory | `backend` |
| Build Command | `npm install` |
| Start Command | `npm run db:setup && npm start` |
| Health Check Path | `/api/health` |
| Region | Same region as Render Postgres |

Add these Environment variables:

| Key | Value |
|---|---|
| `NODE_ENV` | `production` |
| `DATABASE_URL` | Render Postgres **Internal Database URL** |
| `JWT_SECRET` | Random secret at least 32 characters |
| `JWT_EXPIRES_IN` | `12h` |
| `CORS_ORIGIN` | Exact Static Site URL, without trailing slash |
| `ROBOT_ID` | `packbot-01` |
| `ROBOT_API_KEY` | Separate random secret; copy the same value to ESP32 |
| `ROBOT_ONLINE_WINDOW_SECONDS` | `30` |
| `DB_POOL_MAX` | `5` |
| `SEED_ADMIN_EMAIL` | `admin@packbot.local` or your preferred address |
| `SEED_ADMIN_PASSWORD` | Strong initial administrator password |
| `SEED_OPERATOR_EMAIL` | `operator@packbot.local` |
| `SEED_OPERATOR_PASSWORD` | Strong initial operator password |

Use the Render Postgres **Internal Database URL** for a web service in the same region. It stays on Render's private network and normally does not need `DATABASE_SSL`. Do not expose the database publicly just so the ESP32 can reach it; only the Express API needs database access.

### React Static Site

| Setting | Value |
|---|---|
| Service type | Static Site |
| Root Directory | `frontend` |
| Build Command | `npm install && npm run build` |
| Publish Directory | `dist` |

Add this Environment variable before building:

| Key | Value |
|---|---|
| `VITE_API_URL` | `https://<your-api-service>.onrender.com/api` |

`VITE_API_URL` is embedded into the frontend at build time. If you change it, trigger a new Static Site deploy. The API's `CORS_ORIGIN` must match the Static Site origin exactly, including `https://` and excluding a trailing slash. Multiple allowed origins can be comma-separated (for example, production and local development).

### If you already have a Render Postgres database

Use its **Internal Database URL** in `DATABASE_URL`; place the API and database in the same Render region. Do not create another database. For local development from outside Render, use the External Database URL only when necessary and enable `DATABASE_SSL=true` (Node verifies the TLS certificate using its trusted CA store).

## 4. ESP32 configuration for public HTTPS

Open `firmware/ESP32/PackBot_ESP32.ino`. `firmware/ESP32/render_ca_bundle.h` is in the same folder and is included automatically by Arduino IDE.

Set these values before uploading:

```cpp
static const char *WIFI_SSID = "YOUR_WIFI_SSID";
static const char *WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";
static const char *API_BASE_URL = "https://packbot-api.onrender.com";
static const char *ROBOT_API_KEY = "COPY_THE_VALUE_FROM_RENDER";
```

Replace the example API hostname with the actual public Web Service hostname shown by Render. Do not add `/api` to `API_BASE_URL`; the sketch appends the API paths itself. Do not add a trailing slash.

Install ArduinoJson 6.21.x, select your ESP32 board, and upload. The sketch now:

- Uses `WiFiClientSecure` and validates the server certificate against the bundled Let's Encrypt and Google Trust Services root certificates. It does **not** call `setInsecure()`.
- Synchronizes the ESP32 clock using NTP before the first HTTPS request; TLS date validation fails if the clock is not set.
- Polls for commands every 2 seconds, posts RFID classification, and reports STM32 status/battery events.
- Requires only internet access from the ESP32's Wi-Fi network; it does not require the same Wi-Fi/LAN as the browser.

The fallback CA bundle contains public root trust anchors, not private keys or credentials. Review/update it periodically because public CA root programs change over time. If a TLS handshake fails after a Render certificate-chain change, inspect the live certificate chain and update the trust bundle with the appropriate root CA; do not solve this by disabling certificate verification.

### ESP32 ↔ STM32 UART wiring

| ESP32 | STM32F411CEU6 | Function |
|---|---|---|
| GPIO16 (RX2) | PA2 (USART2_TX) | STM32 → ESP32 |
| GPIO17 (TX2) | PA3 (USART2_RX) | ESP32 → STM32 |
| GND | GND | Common reference |

Keep 3.3 V UART logic, cross TX/RX, and share ground.

## 5. API contract used by the ESP32

The sketch uses the API key in `X-Robot-Key` and robot ID in `X-Robot-Id`:

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/robot/commands/next?robotId=packbot-01` | Poll queued START/STOP commands |
| `POST` | `/api/robot/classify` | Resolve an RFID UID to OFFICE/BOOKS/TOYS |
| `POST` | `/api/robot/events` | Send STM32 state and battery telemetry |

All calls use HTTPS. Browser CORS restrictions do not apply to the ESP32; CORS is configured for the Static Site browser origin only. The robot key is a shared device credential: keep it secret and rotate it in Render and the firmware if it is exposed.

## 6. Local development

Use the root-level `docker-compose.yml` for local PostgreSQL.

```bash
docker compose up -d postgres

cd backend
cp .env.example .env
npm install
npm run db:setup
npm run dev
```

In another terminal:

```bash
cd frontend
cp .env.example .env
npm install
npm run dev
```

Local API: `http://localhost:3000/api`. Local frontend: `http://localhost:5173`. For ESP32 local HTTP bench testing only, set `PACKBOT_ALLOW_INSECURE_LOCAL_HTTP` to `1` in the sketch and use a reachable LAN API URL. Never use that option for the public Render URL.

## 7. Database bootstrap accounts and demo RFID packages

On a new database, the seed creates the admin/operator accounts and six sample products plus four RFID packages. In local development the defaults are:

| Role | Email | Password |
|---|---|---|
| Administrator | `admin@packbot.local` | `PackBotAdmin!2026` |
| Operator | `operator@packbot.local` | `PackBotOperator!2026` |

On Render, set the `SEED_*_PASSWORD` environment variables to your own strong values before first startup. Seed uses `ON CONFLICT DO NOTHING`, so later restarts/deploys will not reset changed passwords or overwrite existing demo data.

| RFID UID | Category |
|---|---|
| `A1B2C3D4` | OFFICE |
| `11223344` | BOOKS |
| `DEADBEEF` | TOYS |
| `C0FFEE21` | BOOKS |

The physical RC522 tag UIDs must match the database values exactly (case-insensitive hexadecimal). Update the package records to match the actual tags.

## 8. Render free-plan considerations

Render Free Web Services spin down after 15 minutes without inbound traffic and can take about a minute to wake. The ESP32's 2-second command polling normally counts as inbound traffic and keeps an active robot's API awake, but it also generates many requests. For reliable robot operation, use a paid always-on API service and a paid PostgreSQL database. Render Free Postgres databases expire after 30 days and do not include backups; do not use a free database for long-term process history.

For this prototype, the 2-second polling interval favors responsiveness over request volume. If you later need lower traffic, the next improvement is a long-polling or WebSocket command channel rather than very frequent GET requests.

## 9. First physical test

1. Verify `/api/health` returns `status: ok`.
2. Open the Static Site, sign in, and confirm Products/Packages load from PostgreSQL.
3. Flash the ESP32 with the Render HTTPS URL and the exact `ROBOT_API_KEY`; confirm Serial Monitor reports Wi-Fi connected, NTP synchronized, and successful HTTP calls.
4. Power the STM32 and verify ESP32 posts `IDLE` and `BATTERY` events. The Robot Control page should show the ESP32 online.
5. Keep the wheels lifted or the robot mechanically supported. Verify the physical emergency stop independently.
6. Start a process from Robot Control and confirm the command is received over the internet and forwarded over USART2.
7. Test an RFID tag and verify the classification event appears in the dashboard.

The heartbeat confirms that status messages have recently reached the API. It does not prove that wheels are clear, sensors are calibrated, battery voltage is safe, or the motion path is unobstructed. Use a physical emergency stop that interrupts motor power; do not rely on a browser STOP button as the only safety device.

## 10. Validation status

Source changes are checked for JavaScript syntax, YAML structure, certificate PEM parsing, and ZIP integrity. A live Render deploy, cloud database connection, Arduino compilation, STM32CubeIDE build, and physical robot test must still be performed in your environment.
