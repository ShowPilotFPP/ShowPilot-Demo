#!/usr/bin/env bash
# ============================================================
# ShowPilot Demo — install the demo songs + Stage Lights template
# (also brings the reset scripts up to date and sets the hourly reset)
# ============================================================
# Downloads the current fake plugin, its MP3s and the Stage Lights
# viewer template from GitHub, restarts the fake plugin so ShowPilot
# gets the new songs, makes Stage Lights the active viewer page, and
# snapshots the result as the new seed (so resets keep it).
#
# The 10-minute reset cron is paused while this runs, otherwise a
# reset could wipe the changes before the snapshot.
#
# Run as root on the demo LXC:
#   curl -fsSL https://raw.githubusercontent.com/ShowPilotFPP/showpilot-demo/main/scripts/update-songs.sh | sudo bash
# ============================================================
set -euo pipefail

RAW="https://raw.githubusercontent.com/ShowPilotFPP/showpilot-demo/main"
FP_DIR="/opt/showpilot-demo-fakeplugin"
DB="/opt/showpilot-demo/data/showpilot.db"
CRON="/etc/cron.d/showpilot-demo"
TMP="$(mktemp -d)"
SONGS="the_final_bell ominous_swing sleigh_bell_lift sleigh_bells_galore sparkling_top"

log() { echo "[update-songs] $*"; }

[ "$(id -u)" = "0" ] || { echo "Run as root (sudo)."; exit 1; }
command -v sqlite3 >/dev/null || { echo "sqlite3 is missing (apt install sqlite3)."; exit 1; }

# Pause the reset cron; put it back however this script ends.
[ -f "$CRON" ] && mv "$CRON" "$TMP/cron.bak"
trap '[ -f "$TMP/cron.bak" ] && mv "$TMP/cron.bak" "$CRON" && echo "[update-songs] reset cron back on"; rm -rf "$TMP"' EXIT
log "reset cron paused"

log "downloading fake plugin, songs and template..."
curl -fsSL "$RAW/fakeplugin/fake-plugin.js" -o "$TMP/fake-plugin.js"
node --check "$TMP/fake-plugin.js"
mkdir -p "$TMP/audio"
for s in $SONGS; do
  curl -fsSL "$RAW/fakeplugin/audio/$s.mp3" -o "$TMP/audio/$s.mp3"
done
curl -fsSL "$RAW/templates/stage-lights.html" -o "$TMP/stage-lights.html"
curl -fsSL "$RAW/scripts/reset.sh" -o "$TMP/reset.sh"
curl -fsSL "$RAW/scripts/build-seed.sh" -o "$TMP/build-seed.sh"
bash -n "$TMP/reset.sh" && bash -n "$TMP/build-seed.sh"
grep -q '{PLAYLISTS}' "$TMP/stage-lights.html" || { echo "Template download looks wrong."; exit 1; }

log "installing into $FP_DIR..."
cp -f "$TMP/fake-plugin.js" "$FP_DIR/fake-plugin.js"
mkdir -p "$FP_DIR/audio"
rm -f "$FP_DIR/audio/"*.mp3
cp -f "$TMP/audio/"*.mp3 "$FP_DIR/audio/"
chmod 644 "$FP_DIR/audio/"*.mp3

log "updating reset scripts and switching to an hourly reset..."
cp -f "$TMP/reset.sh" "$TMP/build-seed.sh" /opt/showpilot-demo/scripts/
chmod +x /opt/showpilot-demo/scripts/reset.sh /opt/showpilot-demo/scripts/build-seed.sh
# The banner's countdown reads this from config.js (ShowPilot restarts during the snapshot).
sed -i -E 's/demoResetIntervalMinutes: *[0-9]+/demoResetIntervalMinutes: 60/' /opt/showpilot-demo/config.js
# New cron entry. Written where the trap restores from, so it goes live
# when this script ends (and the reset stays paused until then).
cat > "$TMP/cron.bak" <<'CRONEOF'
# ShowPilot Demo — reset every hour
# Managed by /opt/showpilot-demo/scripts/setup.sh — do not edit by hand.
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
0 * * * * root /opt/showpilot-demo/scripts/reset.sh
CRONEOF
chmod 644 "$TMP/cron.bak"

log "restarting the fake plugin..."
pm2 restart showpilot-demo-fakeplugin >/dev/null

log "waiting for ShowPilot to get the songs (up to 2 min)..."
ok=0
for i in $(seq 1 40); do
  n="$(sqlite3 "$DB" "SELECT COUNT(*) FROM sequences WHERE name IN ('The_Final_Bell','Ominous_Swing','Sleigh_Bell_Lift','Sleigh_Bells_Galore','Sparkling_Top') AND audio_hash IS NOT NULL AND audio_hash != '';" 2>/dev/null || echo 0)"
  if [ "$n" = "5" ]; then ok=1; break; fi
  sleep 3
done
if [ "$ok" != "1" ]; then
  log "ERROR: the songs didn't show up. Fake plugin log:"
  pm2 logs showpilot-demo-fakeplugin --lines 30 --nostream || true
  exit 1
fi
log "all 5 songs are in ShowPilot with audio"

# The fake plugin also stands in for the FPP audio daemon (ws on
# 127.0.0.1:8090), which is how phones get FPP's exact position on a real
# show. Point ShowPilot at it; it reconnects within 10 s.
code="$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8090/ || true)"
[ "$code" = "426" ] || { log "ERROR: the fake plugin's daemon isn't answering on port 8090 (got '$code')"; pm2 logs showpilot-demo-fakeplugin --lines 20 --nostream || true; exit 1; }
sqlite3 -cmd ".timeout 5000" "$DB" "UPDATE config SET plugin_fpp_host = '127.0.0.1', audio_daemon_port = 8090;" 2>/dev/null \
  || sqlite3 -cmd ".timeout 5000" "$DB" "UPDATE config SET plugin_fpp_host = '127.0.0.1';"
log "position feed: ShowPilot -> fake daemon on 127.0.0.1:8090"

log "making Stage Lights the active viewer page..."
sqlite3 -cmd ".timeout 5000" "$DB" <<EOF
DELETE FROM viewer_page_templates WHERE name = 'Stage Lights' AND is_builtin = 0;
UPDATE viewer_page_templates SET is_active = 0;
INSERT INTO viewer_page_templates (name, html, is_active, is_builtin)
  VALUES ('Stage Lights', CAST(readfile('$TMP/stage-lights.html') AS TEXT), 1, 0);
EOF

# The template must be stored as TEXT (readfile() returns a BLOB, which
# ShowPilot can't render). Check before it goes into the seed.
t="$(sqlite3 "$DB" "SELECT typeof(html) FROM viewer_page_templates WHERE name = 'Stage Lights' AND is_active = 1;")"
[ "$t" = "text" ] || { log "ERROR: template stored as '$t', not text"; exit 1; }
code="$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3100/ || true)"
[ "$code" = "200" ] || { log "ERROR: viewer page answers HTTP $code; not saving the seed"; exit 1; }

log "saving this as the new seed..."
/opt/showpilot-demo/scripts/build-seed.sh snapshot

log "done. Open https://demo.showpilot.dev to check. The demo now resets every hour, on the hour."
sqlite3 "$DB" "SELECT display_name FROM sequences ORDER BY sort_order;" | sed 's/^/  song: /'
