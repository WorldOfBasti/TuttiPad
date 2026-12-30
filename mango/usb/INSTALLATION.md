# Set up TuttiPad on the Mango

Mango GL-MT300N-V2 · Firmware 4.3.28 or 4.3.31 · exFAT or FAT32

Unzip `TuttiPad-USB.zip` on your computer and open **Start.html**. It works offline and includes the command for your build.

1. Copy `TuttiPad-USB` and `Noten` to the top level of the drive. Keep any existing `Noten` folder and add your PDFs there.
2. Plug the drive into the Mango and join its main Wi-Fi.
3. Wait for the drive to mount. Paste the command in a terminal and enter the router password.

```sh
ssh root@192.168.8.1 'set -e; f=$(mktemp); trap "rm -f $f" EXIT; cp /mnt/*/TuttiPad-USB/install.sh "$f"; echo "6a1cf92aebe0a22f613df768a5f775c98a86189754bac3c2de23a379708215ac  $f" | sha256sum -c -; sh "$f" /mnt/*/TuttiPad-USB'
```

**[Open the rehearsal](http://192.168.8.1:4173/)** → **Probe leiten** → **USB-Noten**.

Keep `TuttiPad` and `Noten` on the drive. The server starts automatically. Anyone on the main network can read the PDFs over HTTP. Eject the drive before unplugging it.

<details>
<summary>Install online (not yet available)</summary>

```sh
ssh root@192.168.8.1 'set -e; f=$(mktemp); trap "rm -f $f" EXIT; wget -O "$f" https://tuttipad.de/mango/4.3/mipsel_24kc/install.sh; echo "6a1cf92aebe0a22f613df768a5f775c98a86189754bac3c2de23a379708215ac  $f" | sha256sum -c -; sh "$f"'
```

</details>

<details>
<summary>Update or uninstall</summary>

End the rehearsal, copy only the new `TuttiPad-USB` folder and use the new command. Uninstalling removes both services and keeps your files.

**Uninstall**

```sh
ssh root@192.168.8.1 'opkg --autoremove remove tuttipad-config'
```

</details>
