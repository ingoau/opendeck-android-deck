# Android Deck for OpenDeck

Turn an Android device into a stream controller for [OpenDeck](https://github.com/nekename/OpenDeck), connected over USB.

- **No browser, no camera, no pairing.** A small native app shows the key grid. It reaches your computer through `adb reverse` over the USB cable.
- **Works on old hardware.** The app runs on Android 5.0 (API 21) and newer, on any CPU. It's a 17 KB APK with no dependencies.
- **Plug and play.** The OpenDeck plugin sets up `adb reverse` for every connected device. The device appears in OpenDeck when the app connects and disappears when it's unplugged. The app opens on boot.

The grid is 5 × 3 keys in landscape.

## How it works

```
 Android app ──USB (adb reverse tcp:28660)──▶ OpenDeck plugin (Node) ──WebSocket──▶ OpenDeck
   draws key images                            registers an "AD-…" device
   sends key down/up                           relays images, brightness and key presses
```

The plugin is an OpenDeck *device plugin* with the `AD` device namespace. OpenDeck renders each key to a 144 × 144 JPEG and sends it to the plugin. The plugin forwards it to the app as newline-delimited JSON over TCP on `127.0.0.1:28660`. Touches go back the same way as `keyDown`/`keyUp`.

## Requirements

- OpenDeck 2.x
- Node.js 22 or newer, on the `PATH` that OpenDeck sees
- `adb` (Android platform-tools) on the same `PATH`
- USB debugging enabled on the Android device, with this computer authorised

## Install

1. **Plugin:** download `io.github.ingoau.androiddeck.sdPlugin.zip` from the [latest release](../../releases/latest). In OpenDeck, open **Plugins → Install from file** and pick the zip. Or copy the `plugin/io.github.ingoau.androiddeck.sdPlugin` folder into OpenDeck's plugins directory and restart OpenDeck:
   - macOS: `~/Library/Application Support/opendeck/plugins/`
   - Linux: `~/.config/opendeck/plugins/`
   - Windows: `%APPDATA%\opendeck\plugins\`
2. **App:** download `android-deck.apk` from the same release and install it:
   ```sh
   adb install -r android-deck.apk
   ```
3. Plug the device in and open **Android Deck** on it. It shows up in OpenDeck as "Android Deck (*model*)", ready for actions.

## Configuration

These environment variables apply to the plugin process:

| Variable | Default | Meaning |
| --- | --- | --- |
| `ANDROID_DECK_PORT` | `28660` | TCP port. The app currently has it hard-coded, so change both if you change it. |
| `ANDROID_DECK_ADB` | `adb` | Path to `adb`. |
| `ANDROID_DECK_DEBUG` | unset | Log every key press to the plugin log. |

The plugin logs to OpenDeck's log directory as `plugins/io.github.ingoau.androiddeck.sdPlugin.log` (on macOS, `~/Library/Logs/opendeck/`).

## Security

The plugin only listens on `127.0.0.1`. Nothing on your network can connect to it. It runs `adb reverse` for the plugin's port on every authorised adb device. That only lets apps on those devices reach the plugin, which accepts key presses and nothing else.

## Building from source

```sh
cd android
./gradlew assembleRelease   # needs JDK 17 and the Android SDK (platform 35)
# → app/build/outputs/apk/release/app-release.apk (signed with the debug key)
```

The plugin is plain JavaScript and needs no build step. `scripts/package-plugin.sh` zips it for release.

## License

MIT
