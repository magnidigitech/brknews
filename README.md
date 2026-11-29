# Guntur E-Paper Monitor — Sri Bhashyam Ramakrishna, MP

Monitors Guntur editions of **Eenadu**, **ABN Andhra Jyothy**, and **Sakshi** every morning at **7:30 a.m. Asia/Kolkata** for mentions of Rajya Sabha MP **Sri Bhashyam Ramakrishna** (`భాష్యం రామకృష్ణ` / `Bhashyam Ramakrishna`).

## Prerequisites (macOS)

- Node.js 22+ (tested on v25.2.1 with built-in `node:sqlite`)
- Google Chrome (`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`)
- Tesseract OCR + Telugu traineddata + Poppler (`pdftoppm`):
  ```sh
  brew install tesseract poppler
  mkdir -p /opt/homebrew/share/tessdata
  curl -sL "https://github.com/tesseract-ocr/tessdata_best/raw/main/tel.traineddata" -o /opt/homebrew/share/tessdata/tel.traineddata
  ```
- Install Node dependencies:
  ```sh
  npm install
  ```

## Running the Web App & 7:30 AM IST Scheduler

Start the server (which serves the dashboard on `http://localhost:3080` and runs the daily `30 7 * * *` `Asia/Kolkata` cron job):

```sh
npm start
```

### Persistent Background Service (macOS `launchd`)

To keep the web app and 7:30 a.m. IST scheduler running across logins and restarts:

```sh
cp deploy/com.guntur.epaper-monitor.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/com.guntur.epaper-monitor.plist
```

To stop/unload:
```sh
launchctl unload ~/Library/LaunchAgents/com.guntur.epaper-monitor.plist
```

### One-off CLI Scan / Pilot

```sh
npm run pilot                 # Run Phase 1 pilot for 2026-11-28
npm run scan -- 2026-11-29    # Scan a specific date (defaults to today IST)
npm test                      # Run unit tests
```

## Enabling Sakshi (Access Required)

Sakshi (`https://epaper.sakshi.com/Guntur?eid=32&edate=...`) redirects unauthenticated requests to `/login/loginpage`. To enable automated Sakshi scanning:

1. **Option A — Playwright storage state (`data/sakshi-auth.json`)**:
   Log in to `https://epaper.sakshi.com` in Chrome/Playwright and save the authenticated storage state to `data/sakshi-auth.json`. The Sakshi adapter automatically loads `data/sakshi-auth.json` when present.
2. **Option B — Session cookie (`SAKSHI_COOKIE`)**:
   Set the `SAKSHI_COOKIE` environment variable (e.g., `ASP.NET_SessionId=...; .ASPXAUTH=...`) in your shell or `launchd` plist before starting `src/server.js`.
3. **Option C — Manual Upload**:
   Use the **Manual PDF / Image Upload** form in the **Scan Status & Upload** tab to scan downloaded Sakshi pages or PDFs immediately.
