# Set up the USB library

Mango GL-MT300N-V2 · Firmware 4.3.28 or 4.3.31 · exFAT or FAT32

1. Unzip `TuttiPad-USB.zip` and copy the `TuttiPad-USB` folder to the USB drive.
2. Create a `Noten` folder next to it and add your PDFs.
3. Plug the drive into the Mango and join its main Wi-Fi.
4. Wait a moment. Run this command in a terminal and enter the router password.

```sh
ssh root@192.168.8.1 'set -e; f=$(mktemp); trap "rm -f $f" EXIT; cp /mnt/*/TuttiPad-USB/install.sh "$f"; echo "b8ea0d1c06ae664d665f505e8e620e6d1e3ed1dfce11ee56a48cbb6e5fb0a127  $f" | sha256sum -c -; sh "$f" /mnt/*/TuttiPad-USB'
```

**[Open the library](http://192.168.8.1:18473/Noten/)** · After setup, you only need the `Noten` folder.

Anyone on the main network can read the PDFs. Eject the drive before unplugging it.

<details>
<summary>Install online (not yet available)</summary>

```sh
ssh root@192.168.8.1 'set -e; f=$(mktemp); trap "rm -f $f" EXIT; wget -O "$f" https://tuttipad.de/mango/4.3/mipsel_24kc/install.sh; echo "b8ea0d1c06ae664d665f505e8e620e6d1e3ed1dfce11ee56a48cbb6e5fb0a127  $f" | sha256sum -c -; sh "$f"'
```

</details>

<details>
<summary>Update or uninstall</summary>

To update, run the install command for the new version.

**Uninstall**

```sh
ssh root@192.168.8.1 'opkg --autoremove remove tuttipad-config'
```

</details>
