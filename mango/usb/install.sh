#!/bin/sh
# One-shot installer. The bootstrap pins this file before executing it.
set -eu
fail() { echo "TuttiPad: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || fail 'SSH als root erforderlich.'
[ "$#" -le 1 ] || fail 'Genau einen Installationsstick anschließen.'
case "$(cat /tmp/sysinfo/board_name)" in
    glinet,gl-mt300n-v2|gl-mt300n-v2) ;;
    *) fail 'Nur für GL-MT300N-V2.' ;;
esac
case "$(cat /etc/glversion)" in 4.3.28|4.3.31) ;; *) fail 'Firmware nicht freigegeben.' ;; esac
. /etc/openwrt_release
[ "$DISTRIB_RELEASE/$DISTRIB_TARGET/$DISTRIB_ARCH" = '22.03.4/ramips/mt76x8/mipsel_24kc' ] ||
    fail 'OpenWrt oder Prozessor passt nicht.'
grep -Fqx 'src/gz glinet_packages @VENDOR@' /etc/opkg/distfeeds.conf ||
    fail 'Andere GL.iNet-Paketquelle.'
ip -4 addr show br-lan | grep -q 'inet 192\.168\.8\.1/24 ' || fail 'Mango-Hauptnetz 192.168.8.1/24 erforderlich.'
for cmd in usign sha256sum fw4 nft opkg curl nginx; do command -v "$cmd" >/dev/null || fail "$cmd fehlt."; done
[ -f /etc/hotplug.d/block/10-mount ] && [ -f /var/run/fw4.state ] || fail 'USB-Automount oder Firewall fehlt.'
nft list table inet fw4 >/dev/null || fail 'Firewall inaktiv.'
/etc/init.d/firewall enabled || fail 'Firewall-Autostart fehlt.'
[ "$(df -k /tmp | awk 'END {print $4}')" -ge 16384 ] || fail 'Zu wenig Arbeitsspeicher.'

# Only install on an actual removable volume. Never fall back to the router's
# flash when the stick hasn't mounted yet, and don't guess between libraries.
drive=
while read -r dev path fs opts rest; do
    case "$dev:$path:$fs:$opts" in
        /dev/sd[a-z]*:/mnt/*:exfat:rw,*|/dev/sd[a-z]*:/mnt/*:vfat:rw,*) ;;
        *) continue ;;
    esac
    path=$(printf '%b' "$path")
    case "${path#/mnt/}" in ''|.|..|*/*) continue ;; esac
    if [ "$#" = 1 ] && [ "$path/TuttiPad-USB" != "$1" ] && [ ! -d "$path/Noten" ]; then continue; fi
    [ -z "$drive" ] || fail 'Nur einen Notenstick anschließen.'
    drive=$path
done < /proc/mounts
[ -n "$drive" ] && [ "${1:-$drive/TuttiPad-USB}" = "$drive/TuttiPad-USB" ] ||
    fail 'Beschreibbaren exFAT- oder FAT32-Stick prüfen.'

umask 077
stage=$(mktemp -d /tmp/tuttipad.XXXXXX)
pending=
cleanup() {
    if [ "$?" != 0 ]; then tail -n 6 "$stage/log" >&3; fi
    rm -rf "$stage"
    if [ -n "$pending" ]; then rm -f "$pending"; fi
}
echo 'TuttiPad wird eingerichtet …'
exec 3>&1 >"$stage/log" 2>&1
trap cleanup EXIT
cd "$stage"
origin=${1:-@URL@}
fetch() {
    if [ "$origin" = '@URL@' ]; then
        wget -q -O "$1" "$origin/$1" || fail "Download fehlgeschlagen: $1"
    else
        cp "$origin/$1" "$1" || fail "Datei fehlt: $1"
    fi
}
cat > feed.pub <<'KEY'
@PUBLIC@
KEY
fetch Packages.gz
fetch Packages.sig
echo '@INDEX@  Packages.gz' | sha256sum -c - || fail 'Falsche Paketliste.'
gzip -dc Packages.gz > Packages
usign -V -m Packages -p feed.pub -x Packages.sig || fail 'Paketliste ungültig.'
# Only this verified feed is visible to opkg. No permanent system trust changes.
export OPKG_CONF_DIR="$stage"
mkdir lists
cat > tuttipad-feed <<CFG
dest root /
lists_dir ext $stage/lists
option overlay_root /overlay
src/gz tuttipad file:$stage
CFG
pkg() { opkg -f "$stage/tuttipad-feed" "$@"; }
pkg list-installed > installed
current=$(awk '$1 == "tuttipad-config" {print $3}' installed)
service=/etc/init.d/tuttipad
pin=/etc/tuttipad.sha256
previous=$(cat "$pin" 2>/dev/null || :)
url=http://192.168.8.1:4173/
status() { curl -fsS --noproxy '*' -m 3 "${url}api/status" 2>/dev/null; }
local_url=http://tuttipad.local/
local_ready() {
    "$service" running mdns && netstat -lnu | grep -q ':5353 ' &&
        [ "$(curl --noproxy '*' -sS -m 3 --resolve tuttipad.local:80:192.168.8.1 \
            -o /dev/null -w '%{redirect_url}' "$local_url")" = "$url" ]
}
# Only migrate the old project launcher. Never execute or overwrite an
# unrelated init script, even if it happens to have the same name.
if [ -e "$service" ] && ! pkg files tuttipad-config | grep -Fxq "$service"; then
    legacy=$(sed -E 's/[0-9a-f]{64}/@SHA256@/g' "$service" | sha256sum)
    [ "${legacy%% *}" = 25d88168b30abb89b4d2090a4139b2263ab58b7747736079dedb9fd60bfa84e5 ] ||
        fail 'Ein anderes Startskript ist schon installiert.'
    cp -p "$service" legacy
fi
check_idle() {
    netstat -lnt | grep -q ':4173 .*LISTEN' || return 0
    [ -x "$service" ] && "$service" running || fail 'Port 4173 belegt.'
    status | grep -Fq '"readyForTest":true' || fail 'Probe noch aktiv. TuttiPad schließen und ggf. Mango vor dem Update neu starten.'
}
check_idle
if [ -z "$current" ]; then
    [ ! -e /etc/lighttpd/lighttpd.conf ] && [ ! -e /etc/init.d/lighttpd ] && ! grep -q '^lighttpd' installed || fail 'Vorhandenes lighttpd bleibt unverändert.'
    ! netstat -lnt | grep -q ':18473 .*LISTEN' || fail 'Port 18473 belegt.'
    for file in /etc/nftables.d/tuttipad.nft /etc/hotplug.d/block/09-tuttipad /etc/hotplug.d/block/99-tuttipad; do
        [ ! -e "$file" ] || fail "$file existiert bereits."
    done
elif pkg compare-versions "$current" '>>' '@VERSION@'; then
    fail 'Eine neuere Version ist installiert.'
fi
# Only add a named host alongside the stock GL.iNet admin site.
/etc/init.d/nginx running && grep -Fq '/etc/nginx/conf.d/*.conf;' /etc/nginx/nginx.conf &&
    grep -Eq 'listen +80;' /etc/nginx/conf.d/gl.conf && nginx -t || fail 'Mango-Weboberfläche auf Port 80 prüfen.'
if ! pkg files tuttipad-config | grep -Fxq /etc/tuttipad-avahi.conf; then
    for file in /etc/nginx/conf.d/tuttipad.conf /etc/tuttipad-avahi.conf /etc/init.d/avahi-daemon /etc/avahi/avahi-daemon.conf; do
        [ ! -e "$file" ] || fail "$file existiert bereits."
    done
    ! netstat -lnu | grep -q ':5353 ' || fail 'Ein mDNS-Dienst ist bereits aktiv.'
fi
# Check all downloads before opkg can write anything. Base libraries stay on the ROM.
awk '/^Filename: / {file=$2} /^SHA256sum: / {print $2, file}' Packages > checks
while read -r checksum file; do
    fetch "$file"
    echo "$checksum  $file" | sha256sum -c - || fail "Prüfsumme falsch: $file"
done < checks
# Budget uncompressed payloads for all missing packages plus overlay headroom.
need=512
while read -r name version kib; do
    old=$(awk -v name="$name" '$1 == name {print $3}' installed)
    if [ "$name" != tuttipad-config ] && [ -n "$old" ] && [ "$old" != "$version" ]; then
        fail "Abweichende Version von $name."
    fi
    if [ "$old" != "$version" ]; then need=$((need+kib)); fi
done <<'SIZES'
@SIZES@
SIZES
free=$(df -k /overlay | awk 'END {print $4}')
[ "$free" -ge "$need" ] || fail "Flash: $free KiB frei, $need KiB benötigt."
pkg update
pkg --noaction install tuttipad-config

# Stage the application next to the library, never inside the served folder.
# Keep the previous executable available until the new server responds.
base="$drive/TuttiPad"
hash=@SERVER@
app="$base/tuttipad-$hash"
valid() { [ -f "$1" ] && echo "$hash  $1" | sha256sum -c - >/dev/null; }
mkdir -p "$drive/Noten" "$base/session" || fail 'USB-Stick ist nicht beschreibbar.'
if ! valid "$app"; then
    [ ! -d "$app" ] || fail 'Programmdatei prüfen.'
    # BusyBox df cannot resolve GL.iNet mounts whose labels contain spaces.
    pending=$(mktemp "$base/.install.XXXXXX") || fail 'Speicherplatz auf dem Stick prüfen.'
    if [ "$#" = 1 ]; then
        head -c 12582912 "$origin/tuttipad" > "$pending" || fail 'Installationsordner und Speicherplatz prüfen.'
    else
        wget -q -O "$pending" "$origin/tuttipad" || fail 'Programm konnte nicht geladen werden.'
    fi
    valid "$pending" || fail 'Prüfsumme der TuttiPad-App falsch.'
    mv -f "$pending" "$app"
    pending=
fi
# Suppress the upstream /www:80 first start. Our package enables the stock
# init service only once the restricted configuration and firewall are active.
umask 022
export IPKG_NO_SCRIPT=1
if ! pkg install tuttipad-config; then
    if [ -z "$current" ]; then pkg --autoremove remove tuttipad-config || :; fi
    if [ -f legacy ]; then cp -p legacy "$service"; fi
    fail 'Installation fehlgeschlagen.'
fi
pkg list-installed tuttipad-config | grep -Fqx 'tuttipad-config - @VERSION@' || fail 'Version prüfen.'
if [ "$current" = '@VERSION@' ]; then
    [ "$(readlink /tmp/run/tuttipad-drive)" = "$drive" ] &&
        /etc/init.d/lighttpd enabled && /etc/init.d/lighttpd running &&
        netstat -lnt | grep -q '0\.0\.0\.0:18473 .*LISTEN' &&
        [ "$(nft list chain inet fw4 tuttipad_input | grep -c 'drop')" = 3 ] ||
        sh /usr/lib/opkg/info/tuttipad-config.postinst
fi
[ "$(readlink /tmp/run/tuttipad-drive)" = "$drive" ] || fail 'Notenordner nicht verfügbar.'
if [ "$previous" != "$hash" ] || [ "$current" != '@VERSION@' ] || ! status >/dev/null || ! local_ready; then
    check_idle
    echo "$hash" > "$pin.new"
    mv "$pin.new" "$pin"
    if "$service" running; then "$service" stop; fi
    "$service" start
fi
for i in $(seq 1 45); do
    if "$service" running && status | grep -Fq '"clients":'; then
        "$service" enable
        if local_ready; then
            echo "TuttiPad: $local_url" >&3
        else
            echo "Lokaler Name nicht verfügbar. Bitte IP-Adresse verwenden." >&3
        fi
        echo "IP: $url" >&3
        exit 0
    fi
    sleep 1
done
"$service" stop || :
if [ -f legacy ]; then
    rm -f "$pin"
    cp -p legacy "$service"
    "$service" start
elif [ -n "$previous" ]; then
    echo "$previous" > "$pin"
    "$service" start
else
    rm -f "$pin"
fi
fail 'Probenserver konnte nicht starten. USB-Stick prüfen.'
