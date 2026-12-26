import Foundation
import Darwin

// A production TLS service with no real SDK, device discovery or emulator.
let root = URL(fileURLWithPath: CommandLine.arguments[1])
let port = Int(CommandLine.arguments[2])!, grpc = Int(CommandLine.arguments[3])!
var settings = Settings()
settings.port = port; settings.shareLAN = false
settings.androidSDK = root.appendingPathComponent("sdk").path
settings.projectDirectory = root.path
settings.pairingToken = "isolated-sound-viewer"
let devices = Devices(settings: settings, discovery: {
    (["emulator-5554", "emulator-5556", "fixture-usb"].map { id in
        Device(id: id, name: id, platform: "android", width: 320, height: 640)
    }, [], [:])
})
precondition(devices.adb == settings.androidSDK + "/platform-tools/adb")
precondition(devices.emulator == settings.androidSDK + "/emulator/emulator")
let service = Service(settings: settings, pairingStateURL: root.appendingPathComponent("pairing.json"),
    tlsDirectory: root.appendingPathComponent("tls"), devices: devices,
    scrcpyInstallation: { throw WispError("No fixture scrcpy") },
    jpegInstallation: { throw WispError("No fixture JPEG") },
    rawDiscovery: { serial in
        guard ["emulator-5554", "emulator-5556"].contains(serial) else { throw WispError("Unknown fixture") }
        return try EmulatorRawEndpoint(port: grpc, token: "audio-fixture-" + serial)
    })
try service.start()
Darwin.signal(SIGTERM, SIG_IGN)
let shutdown = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
shutdown.setEventHandler { service.stop { exit(0) } }
shutdown.resume()
try Data("ready".utf8).write(to: root.appendingPathComponent("ready"))
dispatchMain()
