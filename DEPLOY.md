# Guntur E-Paper Monitor — Production Deployment Guide

Target host: Hostinger Linux VPS at `https://news.bhashyamramakrishna.in`

---

## 1. Prerequisites on the VPS

Install Docker Engine + Compose plugin and Caddy (for automatic Let's Encrypt HTTPS):

```bash
sudo apt-get update && sudo apt-get install -y ca-certificates curl sqlite3
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"
```

Install Caddy (Ubuntu/Debian):

```bash
sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt-get update && sudo apt-get install -y caddy
```

Configure `/etc/caddy/Caddyfile` to proxy `https://news.bhashyamramakrishna.in` to `127.0.0.1:3080`:

```caddyfile
news.bhashyamramakrishna.in {
    reverse_proxy 127.0.0.1:3080
}
```

Reload Caddy:

```bash
sudo systemctl reload caddy
```

> **Security**: `compose.yaml` binds port `3080` to `127.0.0.1` only (`127.0.0.1:3080:3080`). App-level Basic Auth (`APP_AUTH_USER` and `APP_AUTH_PASS` in `.env`) protects the entire dashboard and all `/api/*` endpoints behind HTTPS.

---

## 2. Clone Repository & Configure `.env`

On the VPS:

```bash
git clone <YOUR_REPO_URL> ~/epaper-monitor
cd ~/epaper-monitor
cp .env.example .env
chmod 600 .env
nano .env
```

During initial cutover, keep:
- `APP_AUTH_USER` / `APP_AUTH_PASS` set to strong credentials
- `ENABLE_DAILY_SCHEDULE=false`
- `TELEGRAM_LIVE_DELIVERY=false`
- `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` set for the test digest check

Create persistent data directories owned by UID/GID `1000` (`node` inside the container):

```bash
mkdir -p data/auth data/cache data/clippings data/digests data/uploads
sudo chown -R 1000:1000 data
```

---

## 3. Migrate Existing SQLite Data, Clippings & Sessions from Mac

On your **Mac** (create a consistent SQLite snapshot first — never copy a live `.db` file without `.backup`):

```bash
cd "/Users/venkatavivek/Epaper Reading"
mkdir -p /tmp/epaper-migration
sqlite3 data/monitor.db ".backup '/tmp/epaper-migration/monitor.db'"
tar -czf /tmp/epaper-migration/media.tar.gz -C data clippings auth digests uploads
```

Copy to the VPS and extract into `~/epaper-monitor/data/`:

```bash
scp /tmp/epaper-migration/monitor.db /tmp/epaper-migration/media.tar.gz user@YOUR_VPS_IP:~/
```

On the **VPS**:

```bash
cd ~/epaper-monitor
mv ~/monitor.db data/monitor.db
tar -xzf ~/media.tar.gz -C data/
rm -f ~/media.tar.gz
chmod 600 data/auth/*-auth.json 2>/dev/null || true
sudo chown -R 1000:1000 data
```

---

## 4. Build & Start the Container

On the **VPS**:

```bash
cd ~/epaper-monitor
docker compose build
docker compose up -d
docker compose logs -f
```

Verify health:

```bash
docker compose ps
curl -s -o /dev/null -w '%{http_code}\n' -u "$APP_AUTH_USER:$APP_AUTH_PASS" http://127.0.0.1:3080/api/publications
```

---

## 5. Headless VPS Sakshi Sign-In & Reconnect

Because the VPS is headless (no GUI browser), complete Sakshi sign-in on your Mac and transfer the Playwright session file (`data/auth/sakshi-auth.json`), or import it via API:

1. On your **Mac**, sign in to Sakshi in the local monitor UI (**Publications → Sign in to Sakshi → Check connection**), which writes `data/auth/sakshi-auth.json`.
2. Copy the session file securely to the VPS:
   ```bash
   scp "/Users/venkatavivek/Epaper Reading/data/auth/sakshi-auth.json" user@YOUR_VPS_IP:~/epaper-monitor/data/auth/sakshi-auth.json
   ssh user@YOUR_VPS_IP 'chmod 600 ~/epaper-monitor/data/auth/sakshi-auth.json && sudo chown 1000:1000 ~/epaper-monitor/data/auth/sakshi-auth.json'
   ```
   *(Alternatively, POST the JSON file to `https://news.bhashyamramakrishna.in/api/publications/<SAKSHI_ID>/import-auth`.)*
3. In the VPS dashboard (**Publications → Sakshi → Check connection**), confirm status changes to **Connected / OK**.
4. If the session later expires (`Sign-in required`), repeat steps 1–3 to reconnect.

---

## 6. Cutover Verification Checklist (Before Enabling Schedule & Live Telegram)

Run these checks on the VPS while `ENABLE_DAILY_SCHEDULE=false` and `TELEGRAM_LIVE_DELIVERY=false`:

1. **Linux scan & clipping generation**:
   Trigger a single-edition test scan (e.g. Eenadu `id=1` for `2026-11-29`) and confirm clipping generation:
   ```bash
   curl -s -u "$APP_AUTH_USER:$APP_AUTH_PASS" -X POST \
     -H "Content-Type: application/json" \
     -d '{"issueDate":"2026-11-29"}' \
     http://127.0.0.1:3080/api/publications/1/test-scan
   ```
   Open `https://news.bhashyamramakrishna.in/?date=2026-11-29`, sign in, and verify the story cards and clipping previews load.

2. **Container restart persistence**:
   ```bash
   docker compose restart
   curl -s -u "$APP_AUTH_USER:$APP_AUTH_PASS" "http://127.0.0.1:3080/api/dashboard?date=2026-11-29" | head -c 300
   ```
   Confirm mentions, clippings, and publications persist across the restart.

3. **Test Telegram digest**:
   ```bash
   curl -s -u "$APP_AUTH_USER:$APP_AUTH_PASS" -X POST \
     -H "Content-Type: application/json" \
     -d '{"date":"2026-11-29"}' \
     http://127.0.0.1:3080/api/digest/test
   ```
   Confirm the `[TEST DIGEST]` message arrives in your Telegram chat with grouped mentions and direct publisher links.

4. **Enable production schedule & live Telegram delivery**:
   Edit `.env` on the VPS:
   ```env
   ENABLE_DAILY_SCHEDULE=true
   TELEGRAM_LIVE_DELIVERY=true
   ```
   Recreate the container:
   ```bash
   docker compose up -d
   docker compose logs --tail=20
   ```
   Confirm logs show `Daily schedule: 0 4 * * * Asia/Kolkata`. Telegram deliveries are deduplicated per `issue_date` in SQLite (`telegram_deliveries`) across restarts.

---

## 7. Backup & Restore

### Backup (run on VPS, e.g., via host cron)

```bash
BACKUP_DIR=~/backups/epaper-$(date +%F)
mkdir -p "$BACKUP_DIR"
sqlite3 ~/epaper-monitor/data/monitor.db ".backup '$BACKUP_DIR/monitor.db'"
tar -czf "$BACKUP_DIR/data-files.tar.gz" -C ~/epaper-monitor/data clippings auth digests uploads
```

### Restore

```bash
cd ~/epaper-monitor
docker compose down
cp "$BACKUP_DIR/monitor.db" data/monitor.db
tar -xzf "$BACKUP_DIR/data-files.tar.gz" -C data/
sudo chown -R 1000:1000 data
docker compose up -d
```
