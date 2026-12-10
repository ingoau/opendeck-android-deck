# Android Deck for OpenDeck

Turn an Android device into a stream controller for [OpenDeck](https://github.com/nekename/OpenDeck), connected over USB or Wi-Fi.

- **No browser, no camera, no codes to type.** A small native app shows the key grid.
- **USB or Wi-Fi.** Plug the device in once and it pairs itself. After that it also connects over Wi-Fi, finding your computer with mDNS. When both are available it uses USB.
- **Works on old hardware.** The app runs on Android 5.0 (API 21) and newer, on any CPU. It's a 20 KB APK with no dependencies.
- **Plug and play.** The OpenDeck plugin sets up `adb reverse` for every connected USB device. The device appears in OpenDeck when the app connects and disappears when it's unplugged. The app opens on boot.

The grid is 5 × 3 keys in landscape.

## How it works

```
 Android app ──USB: adb reverse tcp:28660──┐
   draws key images                         ├─▶ OpenDeck plugin (Node) ──WebSocket──▶ OpenDeck
   sends key down/up    ──Wi-Fi: LAN:28660──┘     registers an "AD-…" device,
                                                  relays images, brightness and key presses
```

The plugin is an OpenDeck *device plugin* with the `AD` device namespace. OpenDeck renders each key to a 144 × 144 JPEG and sends it to the plugin. The plugin forwards it to the app as newline-delimited JSON over TCP on port 28660. Touches go back the same way as `keyDown`/`keyUp`.

### Pairing and Wi-Fi

1. Over USB, the connection arrives at the plugin from `127.0.0.1` through `adb reverse`, so the plugin trusts it. It sends the app a random 256-bit secret (kept in OpenDeck's settings for this plugin), along with the computer's LAN addresses and name.
2. Off USB, the app looks for `_androiddeck._tcp` over mDNS. The plugin advertises it with `dns-sd` on macOS or `avahi-publish-service` on Linux. The app also tries the addresses it was given.
3. Every network connection starts with a random challenge. The app answers with `HMAC-SHA256(secret, challenge)`, so the secret never goes over the network. The plugin drops connections that answer wrongly.

### Screen lock

While your computer is locked, the app turns its screen black, sets the backlight to minimum and ignores touches. The plugin also drops key presses while you're locked, so this holds even for an older app. The plugin checks once a second: `ioreg` on macOS, `loginctl`'s `LockedHint` on Linux, and whether `LogonUI.exe` is running on Windows. Linux and Windows are untested. Set `ANDROID_DECK_LOCK=0` to turn this off.

## Requirements

- OpenDeck 2.x
- Node.js 22 or newer, on the `PATH` that OpenDeck sees
- `adb` (Android platform-tools) on the same `PATH`
- USB debugging enabled on the Android device, with this computer authorised. You need USB for the first pairing, and always if you don't use Wi-Fi.
- For Wi-Fi: the device and the computer on the same network. On macOS, allow `node` to accept incoming connections if the firewall asks.

## Install

1. **Plugin:** download `io.github.ingoau.androiddeck.sdPlugin.zip` from the [latest release](../../releases/latest). In OpenDeck, open **Plugins → Install from file** and pick the zip. Or copy the `plugin/io.github.ingoau.androiddeck.sdPlugin` folder into OpenDeck's plugins directory and restart OpenDeck:
   - macOS: `~/Library/Application Support/opendeck/plugins/`
   - Linux: `~/.config/opendeck/plugins/`
   - Windows: `%APPDATA%\opendeck\plugins\`
2. **App:** download `android-deck.apk` from the same release and install it:
   ```sh
   adb install -r android-deck.apk
   ```
3. Plug the device in and open **Android Deck** on it. It shows up in OpenDeck as "Android Deck (*model*)", ready for actions. It's now paired too: unplug it and it reconnects over Wi-Fi within a few seconds.

## Configuration

These environment variables apply to the plugin process:

| Variable | Default | Meaning |
| --- | --- | --- |
| `ANDROID_DECK_PORT` | `28660` | TCP port. The app always uses 28660 for USB, so change both if you change it. |
| `ANDROID_DECK_NETWORK` | `1` | Set to `0` for USB only: the plugin listens on `127.0.0.1` and doesn't advertise. |
| `ANDROID_DECK_LOCK` | `1` | Set to `0` to keep the deck usable while the computer is locked. |
| `ANDROID_DECK_ADB` | `adb` | Path to `adb`. |
| `ANDROID_DECK_DEBUG` | unset | Log every key press to the plugin log. |

The plugin logs to OpenDeck's log directory as `plugins/io.github.ingoau.androiddeck.sdPlugin.log` (on macOS, `~/Library/Logs/opendeck/`).

## Security

- **USB:** loopback connections are trusted, since they come from this computer or through `adb reverse` from a device you authorised for USB debugging. The plugin runs `adb reverse` for its port on every authorised adb device.
- **Network:** a client only gets in if it holds the pairing secret, which it proves by answering the challenge. Once connected, traffic isn't encrypted. Someone who can watch your LAN can see key images and presses, and someone able to tamper with traffic in flight could inject presses into an established session. That's fine for a home network. Set `ANDROID_DECK_NETWORK=0` if it isn't fine for yours.
- **Revoking access:** delete `secret` from `settings/io.github.ingoau.androiddeck.sdPlugin.json` in OpenDeck's config directory and restart OpenDeck. Devices then have to pair over USB again.

## Building from source

```sh
cd android
./gradlew assembleRelease   # needs JDK 17 and the Android SDK (platform 35)
# → app/build/outputs/apk/release/app-release.apk (signed with the debug key)
```

The plugin is plain JavaScript and needs no build step. `scripts/package-plugin.sh` zips it for release.

## License

MIT
