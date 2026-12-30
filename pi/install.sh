#!/bin/bash
# Installerer Vask på en Raspberry Pi. Kjør fra mappen med koden:
#   sudo bash pi/install.sh                  (pluggen på 192.168.87.200)
#   sudo bash pi/install.sh 192.168.87.123   (en annen adresse)
# Trygt å kjøre flere ganger. Rører ikke andre programmer på Pi-en.
set -euo pipefail

SHELLY="${1:-192.168.87.200}"
PORT="${VASK_PORT:-8787}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"

[ "$(id -u)" = 0 ] || { echo "Kjør med sudo: sudo bash pi/install.sh"; exit 1; }
[[ "$SHELLY" =~ ^[0-9.]+$ && "$PORT" =~ ^[0-9]+$ ]] || { echo "Adressen eller porten ser ikke riktig ut"; exit 1; }

# Node må finnes. En Node som alt er der, blir aldri byttet, for andre programmer kan være avhengige av den.
if ! command -v node >/dev/null; then
  if [ "${VASK_INSTALL_NODE:-}" = 1 ]; then apt-get update && apt-get install -y --no-install-recommends nodejs
  else echo "Fant ikke Node. Kjør på nytt slik for å installere det: sudo VASK_INSTALL_NODE=1 bash pi/install.sh"; exit 1; fi
fi
NODE="$(readlink -f "$(command -v node)")"
MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]')"
[ "$MAJOR" -ge 18 ] || { echo "Node er for gammel ($("$NODE" -v)). Vask trenger 18 eller nyere. Ingenting er endret."; exit 1; }
case "$NODE" in /home/*|/root/*) echo "Node ligger i en hjemmemappe ($NODE), og tjenesten får ikke lese den der. Ingenting er endret."; exit 1;; esac

# Er porten opptatt av noe annet enn Vask?
if ! systemctl is-active --quiet vask && ss -Hltn "sport = :$PORT" | grep -q .; then
  echo "Port $PORT er i bruk av et annet program. Velg en annen: sudo VASK_PORT=8788 bash pi/install.sh"; exit 1
fi

VERSION="$("$NODE" -p "require('$HERE/package.json').version")"
APP=/var/lib/vask/app
id vask >/dev/null 2>&1 || useradd --system --home-dir /var/lib/vask --shell /usr/sbin/nologin vask
systemctl stop vask 2>/dev/null || true

install -d -m 755 /opt/vask
install -m 644 "$HERE/src/pi/run.js" /opt/vask/run.js
install -d -m 700 -o vask -g vask /var/lib/vask "$APP"
rm -rf "${APP:?}/$VERSION"
install -d "$APP/$VERSION"
cp -r "$HERE/src" "$HERE/package.json" "$APP/$VERSION/"
echo "{\"version\":\"$VERSION\",\"prev\":null,\"ok\":true,\"tries\":0}" > "$APP/current.json"
chown -R vask:vask /var/lib/vask

cat > /etc/systemd/system/vask.service <<UNIT
[Unit]
Description=Vask - sier fra naar vaskemaskinen er ferdig
Wants=network-online.target
After=network-online.target

[Service]
User=vask
ExecStart=$NODE /opt/vask/run.js
Environment=TZ=Europe/Oslo VASK_DATA=/var/lib/vask VASK_APP=$APP VASK_PORT=$PORT VASK_SHELLY=$SHELLY
Restart=always
RestartSec=5
StateDirectory=vask
StateDirectoryMode=0700
MemoryMax=250M
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --quiet vask
systemctl restart vask

echo
echo "Vask $VERSION er installert og starter av seg selv."
echo "Åpne http://$(hostname -I | cut -d" " -f1):$PORT/ i nettleseren for å sette opp."
echo "Se hva som skjer: journalctl -u vask -f"
