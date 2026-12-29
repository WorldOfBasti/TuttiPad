# TuttiPad auf dem Mango

GL-MT300N-V2 · 4.3.28 am Gerät, 4.3.31 in der Emulation getestet · Haupt-WLAN · SSH als root

**Offline** · ZIP entpacken. Den Ordner `TuttiPad-USB` auf einen exFAT- oder FAT32-Stick kopieren. Einstecken, auf die USB-Erkennung warten und im Terminal ausführen. Das kann einige Minuten dauern.

```sh
ssh root@192.168.8.1 'set -e; f=$(mktemp); trap "rm -f $f" EXIT; cp /mnt/*/TuttiPad-USB/install.sh "$f"; echo "b8ea0d1c06ae664d665f505e8e620e6d1e3ed1dfce11ee56a48cbb6e5fb0a127  $f" | sha256sum -c -; sh "$f" /mnt/*/TuttiPad-USB'
```

**Online** · Erst nach Veröffentlichung auf tuttipad.de. Im Terminal ausführen.

```sh
ssh root@192.168.8.1 'set -e; f=$(mktemp); trap "rm -f $f" EXIT; wget -O "$f" https://tuttipad.de/mango/4.3/mipsel_24kc/install.sh; echo "b8ea0d1c06ae664d665f505e8e620e6d1e3ed1dfce11ee56a48cbb6e5fb0a127  $f" | sha256sum -c -; sh "$f"'
```

**Probe** · Nur PDFs in `Noten/` ablegen. Unterordner gehen auch. Im Haupt-WLAN [Noten öffnen](http://192.168.8.1:18473/Noten/). Alle im Hauptnetz können über unverschlüsseltes HTTP mitlesen. Stick vor dem Abziehen auswerfen.

**Update** · Den Befehl der neuen Version verwenden.

**Entfernen** · `ssh root@192.168.8.1 'opkg --autoremove remove tuttipad-config'`
