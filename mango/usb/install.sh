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
for cmd in usign sha256sum fw4 nft opkg; do command -v "$cmd" >/dev/null || fail "$cmd fehlt."; done
[ -f /etc/hotplug.d/block/10-mount ] && [ -f /var/run/fw4.state ] || fail 'USB-Automount oder Firewall fehlt.'
nft list table inet fw4 >/dev/null || fail 'Firewall inaktiv.'
/etc/init.d/firewall enabled || fail 'Firewall-Autostart fehlt.'
[ "$(df -k /tmp | awk 'END {print $4}')" -ge 4096 ] || fail 'Zu wenig Arbeitsspeicher.'

umask 077
stage=$(mktemp -d /tmp/tuttipad.XXXXXX)
trap 'rm -rf "$stage"' EXIT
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
if [ -z "$current" ]; then
    [ ! -e /etc/lighttpd/lighttpd.conf ] && [ ! -e /etc/init.d/lighttpd ] && ! grep -q '^lighttpd' installed || fail 'Vorhandenes lighttpd bleibt unverändert.'
    ! netstat -lnt | grep -q ':18473 .*LISTEN' || fail 'Port 18473 belegt.'
    for file in /etc/nftables.d/tuttipad.nft /etc/hotplug.d/block/09-tuttipad /etc/hotplug.d/block/99-tuttipad; do
        [ ! -e "$file" ] || fail "$file existiert bereits."
    done
elif pkg compare-versions "$current" '>>' '@VERSION@'; then
    fail 'Eine neuere Version ist installiert.'
fi
# Check all downloads before opkg can write anything. Base libraries stay on the ROM.
awk '/^Filename: / {file=$2} /^SHA256sum: / {print $2, file}' Packages > checks
while read -r hash file; do
    fetch "$file"
    echo "$hash  $file" | sha256sum -c - || fail "Prüfsumme falsch: $file"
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
# Suppress the upstream /www:80 first start. Our package enables the stock
# init service only once the restricted configuration and firewall are active.
umask 022
export IPKG_NO_SCRIPT=1
if ! pkg install tuttipad-config; then
    if [ -z "$current" ]; then pkg --autoremove remove tuttipad-config || :; fi
    fail 'Installation fehlgeschlagen.'
fi
pkg list-installed tuttipad-config | grep -Fqx 'tuttipad-config - @VERSION@' || fail 'Version prüfen.'
if [ "$current" = '@VERSION@' ]; then
    /etc/init.d/lighttpd enabled && /etc/init.d/lighttpd running &&
        netstat -lnt | grep -q '0\.0\.0\.0:18473 .*LISTEN' &&
        [ "$(nft list chain inet fw4 tuttipad_input | grep -c 'drop')" = 3 ] ||
        sh /usr/lib/opkg/info/tuttipad-config.postinst
fi
echo 'TuttiPad: http://192.168.8.1:18473/Noten/'
df -k /overlay
