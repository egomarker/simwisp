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
        let replaced = FileManager.default.fileExists(atPath: root.appendingPathComponent("replaced").path)
        let avd = ["emulator-5554": replaced ? "Replacement" : "Alpha", "emulator-5556": "Beta"][id]
        return Device(id: id, name: id, platform: "android", width: 320, height: 640, avd: avd)
    }, [], [:])
})
precondition(devices.adb == settings.androidSDK + "/platform-tools/adb")
precondition(devices.emulator == settings.androidSDK + "/emulator/emulator")
let service = Service(settings: settings, pairingStateURL: root.appendingPathComponent("pairing.json"),
    tlsDirectory: root.appendingPathComponent("tls"), devices: devices,
    metroEndpoint: URL(string: "http://127.0.0.1:\(CommandLine.arguments[4])/json/list")!,
    scrcpyInstallation: { throw WispError("No fixture scrcpy") },
    jpegInstallation: { throw WispError("No fixture JPEG") },
    rawDiscovery: { serial in
        guard ["emulator-5554", "emulator-5556"].contains(serial) else { throw WispError("Unknown fixture") }
        return try EmulatorRawEndpoint(port: grpc, token: "audio-fixture-" + serial, pid: 120000097)
    }, androidAccessibilityRun: { path, args, _ in
        guard path == root.appendingPathComponent("sdk/platform-tools/adb").path,
              args.prefix(3) == ["-s", "emulator-5554", "shell"] else { throw WispError("Unexpected target") }
        let value: String
        if args.count == 4 && args.last == TalkBackNavigation.probe {
            try Data().write(to: root.appendingPathComponent("probe-" + UUID().uuidString))
            let enabled = !FileManager.default.fileExists(atPath: root.appendingPathComponent("disabled").path)
            value = "0\n" + AndroidAccessibility.talkBackService + "\n1\nattributes:{id=0, touchExplorationEnabled=\(enabled), other=false}\nPhysical size: 1080x2400\nmOverrideDisplayInfo=DisplayInfo{displayId 0, real 1080 x 2400, rotation 0, type INTERNAL}\n0\n"
        } else {
            guard args.count == 7, args[3] == "settings", args[4] == "get" else { throw WispError("No writes") }
            switch args[6] {
            case "enabled_accessibility_services": value = AndroidAccessibility.talkBackService
            case "accessibility_enabled", "font_scale": value = "1"
            default: value = "0"
            }
        }
        return CommandResult(status: 0, output: Data(value.utf8), error: Data())
    })
try service.start()
Darwin.signal(SIGTERM, SIG_IGN)
let shutdown = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
shutdown.setEventHandler { service.stop { exit(0) } }
shutdown.resume()
try Data("ready".utf8).write(to: root.appendingPathComponent("ready"))
dispatchMain()
