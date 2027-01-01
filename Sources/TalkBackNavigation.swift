import Foundation

// Only explicit requests from the owning emulator stream reach this worker.
// Opening verifies the target but doesn't inject a gesture or change a setting.
enum TalkBackNavigation {
    enum Action: String, CaseIterable { case open, previous, next, increase, decrease, activate }
    enum Failure: Error {
        case accessibility, verification, display, target, dispatch
        var message: String {
            switch self {
            case .accessibility: return "Check that TalkBack and touch exploration are on, then reopen navigation."
            case .verification: return "Could not verify the current Android user’s accessibility state. Reopen navigation to try again."
            case .display: return "Could not verify the emulator display. Reopen navigation after rotation finishes."
            case .target: return "Could not verify this emulator’s connection. Reconnect and reopen navigation."
            case .dispatch: return "Gesture delivery wasn’t confirmed. Check the emulator before trying again."
            }
        }
    }

    struct Display {
        let width: Int, height: Int, rotation: Int
        func gesture(_ action: Action) -> [EmulatorTouch.Sample] {
            // Android reports the current surface rotation. The emulator's
            // TouchEvent takes natural, physical coordinates, not video pixels.
            func sample(_ u: Double, _ v: Double, _ ms: Int) -> EmulatorTouch.Sample {
                let x: Double, y: Double
                switch rotation {
                case 1: (x, y) = (1 - v, u)
                case 2: (x, y) = (1 - u, 1 - v)
                case 3: (x, y) = (v, 1 - u)
                default: (x, y) = (u, v)
                }
                return .init(x: Int((x * Double(width)).rounded()), y: Int((y * Double(height)).rounded()), down: true, ms: ms)
            }
            if action == .open { return [] }
            if action == .activate {
                return [sample(0.5, 0.5, 0), sample(0.5, 0.5, 30).release,
                        sample(0.5, 0.5, 110), sample(0.5, 0.5, 140).release]
            }
            let horizontal = action == .previous || action == .next
            let direction = action == .previous || action == .increase ? -1.0 : 1.0
            var swipe = (0...12).map { i in
                let t = direction * (Double(i) / 12 - 0.5)
                return sample(0.5 + (horizontal ? 0.5 * t : 0), 0.5 + (horizontal ? 0 : 0.4 * t), i * 10)
            }
            swipe.append(swipe[12].release)
            return swipe
        }
    }

    // One read-only shell on the selected serial. Pin both settings to the same
    // numeric user and check again after the dumps in case the user switched.
    static let probe = """
        user=$(am get-current-user) && echo "$user" && \
        settings --user "$user" get secure enabled_accessibility_services && \
        settings --user "$user" get secure accessibility_enabled && \
        dumpsys accessibility | grep -E '^[[:space:]]*(User state\\[[[:space:]]*)?attributes:' && \
        wm size && dumpsys display | grep -E 'mOverrideDisplayInfo=.*displayId[ =]0,' && \
        am get-current-user
        """

    // Android 16 puts attributes on their own line and omits currentUser.
    // Never use a different profile's touch exploration or trust settings alone.
    private static func touchExploration(_ records: ArraySlice<String>, user: Int32) throws -> Bool {
        var enabled: Bool?
        for record in records {
            guard let prefix = record.range(of: #"^(?:User state\[\s*)?attributes:\s*\{"#, options: .regularExpression),
                  record.hasSuffix("}") else { throw Failure.verification }
            // Ignore nested maps such as magnificationModes when reading top-level flags.
            let fields = String(record[prefix.upperBound...].dropLast())
                .replacingOccurrences(of: #"\{[^{}]*\}"#, with: "", options: .regularExpression)
                .split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
            let ids = fields.filter { $0.hasPrefix("id=") }
            guard ids.count == 1 else { throw Failure.verification }
            let matches = ids[0] == "id=\(user)"
            let current = fields.filter { $0.hasPrefix("currentUser=") }
            guard current.isEmpty || current == ["currentUser=\(matches)"] else { throw Failure.verification }
            guard matches else { continue }
            let flags = fields.filter { $0.hasPrefix("touchExplorationEnabled=") }
            guard enabled == nil, flags.count == 1,
                  let value = Bool(String(flags[0].dropFirst("touchExplorationEnabled=".count))) else {
                throw Failure.verification
            }
            enabled = value
        }
        guard let enabled else { throw Failure.verification }
        return enabled
    }

    static func display(_ result: CommandResult) throws -> Display {
        guard result.status == 0, result.error.isEmpty, result.output.count <= 32768,
              let text = String(data: result.output, encoding: .utf8) else { throw Failure.verification }
        let lines = text.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }
        guard lines.count >= 7, let user = Int32(lines[0]), user >= 0, String(user) == lines[0],
              lines.last == lines[0], lines[2] == "1" || lines[2] == "0" else { throw Failure.verification }
        guard AndroidAccessibility.hasTalkBack(lines[1]), lines[2] == "1" else { throw Failure.accessibility }
        let records = lines.dropFirst(3).prefix { $0.contains("attributes:") }
        guard try touchExploration(records, user: user) else { throw Failure.accessibility }

        let layout = Array(lines.dropFirst(3 + records.count).dropLast())
        guard (layout.count == 2 || (layout.count == 3 && layout[1].hasPrefix("Override size: "))),
              layout[0].hasPrefix("Physical size: "), let info = layout.last,
              info.range(of: #"mOverrideDisplayInfo=.*displayId[ =]0,"#, options: .regularExpression) != nil,
              let range = info.range(of: #"\brotation [0-3]\b"#, options: .regularExpression),
              let rotation = info[range].last?.wholeNumberValue else { throw Failure.display }
        let size = layout[0].dropFirst("Physical size: ".count).split(separator: "x", omittingEmptySubsequences: false)
        guard size.count == 2, let w = Int(size[0]), let h = Int(size[1]),
              (100...8192).contains(w), (100...8192).contains(h) else { throw Failure.display }
        return Display(width: w, height: h, rotation: rotation)
    }

    typealias Sender = ([EmulatorTouch.Sample], EmulatorRawEndpoint, () -> Bool) throws -> Void

    // Owned by one open toolbar, not by a global device/port cache. A gesture
    // gets an immutable snapshot and has no discovery or ADB dependency.
    struct Session {
        let serial: String
        let endpoint: EmulatorRawEndpoint
        let display: Display

        func perform(_ action: Action, serial: String, active: () -> Bool,
                     send: @escaping Sender = EmulatorTouch.send) throws {
            guard action != .open, serial == self.serial, active() else { throw Failure.target }
            do { try send(display.gesture(action), endpoint, active) }
            catch { throw Failure.dispatch }
        }
    }

    static func open(serial: String, adb: String, discover: AndroidRawSession.Discovery,
                     run: AndroidAccessibility.Runner, active: () -> Bool) throws -> Session {
        guard DeviceControl.validID(serial, platform: "android"), active(),
              let endpoint = try? discover(serial), endpoint.pid > 0 else { throw Failure.target }
        guard let state = try? run(adb, ["-s", serial, "shell", probe], 2) else { throw Failure.verification }
        let screen = try display(state)
        // Bracket the slow opening probe: don't pin a replacement emulator.
        guard active(), (try? discover(serial)) == endpoint, active() else { throw Failure.target }
        return Session(serial: serial, endpoint: endpoint, display: screen)
    }
}
