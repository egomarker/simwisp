# Local test fixtures

Run the Make targets from the repository root on macOS with the Xcode tools and Node.js 22+.
No fixed listener ports are required for the Browser, DeviceControl, Metro, TLS,
Native or Android fixtures. Each runner starts its own loopback service and waits
for its ready message. Use the runner, not its internal Node reviewer, to start a suite.
A competing bind during Swift startup fails the run rather than using another process.

- `NODE` selects Node (default: `node` on PATH). `CHROME_BIN` selects an absolute
  Chrome or Chromium executable, not an app directory. Without it, browser tests look
  in the system and user Applications folders and use private profiles.
- `TMPDIR` selects scratch space. Use a distinct `TEST_OUTPUT` directory per concurrent run
  when retaining reports or screenshots.
- SDK-dependent checks use `ANDROID_HOME`, then `ANDROID_SDK_ROOT`, then
  `~/Library/Android/sdk`. Set an override for a custom installation. The Android
  surface check needs a JDK and Android platform 34+; it does not install anything.
- The accessibility review uses synthetic logcat by default. Only the optional
  `Tests/Browser/run.sh --real-adb` mode reads a device; it also requires an explicit
  `ANDROID_SERIAL` and SDK platform-tools. Do not share real-device logs or screenshots.

Run `node --test Tests/harness.test.mjs` to check test infrastructure without starting a browser,
Swift service or device. The accessibility, Metro and device-control JSON reviews keep
suite, revision (if available) and runtime details, and mask local paths. Raw logs and
historical files are not sanitized by the JSON writer.
