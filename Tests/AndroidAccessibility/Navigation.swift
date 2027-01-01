import Foundation

// No host discovery, live service, SDK tool, or device. The supplied HTTP/2
// endpoint belongs to the parent test process (touch.mjs).
@main struct NavigationTests {
    typealias Nav = TalkBackNavigation
    static var checks = 0
    static func check(_ condition: Bool, _ label: String) throws {
        guard condition else { throw WispError("FAIL \(label)") }
        checks += 1
    }
    static func main() {
        do { try run() }
        catch { print("Navigation fixture failed: \(error)"); exit(1) }
    }
    // Exercise the actual on-device filter, not just its expected output. Android
    // also dumps a Window attributes: section that must not reach the parser.
    static func checkProbe() throws {
        let shell = #"""
            am() { [[ "$*" == get-current-user ]] && echo 10; }
            settings() {
                case "$*" in
                    "--user 10 get secure enabled_accessibility_services") echo '\#(AndroidAccessibility.talkBackService)' ;;
                    "--user 10 get secure accessibility_enabled") echo 1 ;;
                    *) return 1 ;;
                esac
            }
            dumpsys() {
                case "$1" in
                    accessibility) printf '%s\n' 'User state[attributes:{id=0, currentUser=false, touchExplorationEnabled=false}' \
                        'User state[' '    attributes:{id=10, touchExplorationEnabled=true, magnificationModes={0=1}}' \
                        'Window attributes: {id=10, touchExplorationEnabled=false}' ;;
                    display) echo 'mOverrideDisplayInfo=DisplayInfo{displayId 0, rotation 1, type INTERNAL}' ;;
                    *) return 1 ;;
                esac
            }
            wm() { [[ "$*" == size ]] && echo 'Physical size: 720x1280'; }
            \#(Nav.probe)
            """#
        let result = try command("/bin/bash", ["--noprofile", "--norc", "-c", shell], timeout: 2)
        let text = String(decoding: result.output, as: UTF8.self)
        try check(!text.contains("Window attributes:") && text.contains("currentUser=false"), "Only user records from dumpsys")
        let display = try Nav.display(result)
        try check(display.width == 720 && display.height == 1280 && display.rotation == 1, "Full shell probe on split user state")
    }

    static func run() throws {
        try checkProbe()
        guard CommandLine.arguments.count == 2, let port = Int(CommandLine.arguments[1]) else { throw WispError("Expected fixture port") }
        let target = try EmulatorRawEndpoint(port: port, token: "fixture", pid: 42)
        let other = try EmulatorRawEndpoint(port: port, token: "fixture", pid: 43)
        let serial = "emulator-5560"
        // As returned by the filtered API 36 dump: no currentUser marker and
        // the User state[ header lives on a separate (filtered-out) line.
        let owner = "    attributes:{id=0, touchExplorationEnabled=true, serviceHandlesDoubleTap=true, magnificationModes={0=1}}"
        let profile = "attributes:{id=10, touchExplorationEnabled=false}"
        func snapshotFor(_ records: String, user: String = "0", endUser: String? = nil) -> String {
            """
            \(user)
            \(AndroidAccessibility.talkBackService)
            1
            \(records)
            Physical size: 1080x2400
            mOverrideDisplayInfo=DisplayInfo{"Built-in Screen", displayId 0, real 1080 x 2400, rotation 0, type INTERNAL}
            \(endUser ?? user)
            """
        }
        let snapshot = snapshotFor(owner)
        func state(_ text: String) -> CommandResult { .init(status: 0, output: Data(text.utf8), error: Data()) }
        let display = try Nav.display(state(snapshot))
        try check(display.width == 1080 && display.height == 2400 && display.rotation == 0, "API 36 user 0 without marker")
        let legacy = "User state[attributes:{id=0, currentUser=true, touchExplorationEnabled=true, other=false}"
        try check((try? Nav.display(state(snapshotFor(legacy)))) != nil, "Legacy inline user attributes")
        let users = profile + "\n" + owner
        try check((try? Nav.display(state(snapshotFor(users)))) != nil, "Match exact ID, not first profile")
        let second = snapshotFor(owner + "\n" + profile.replacingOccurrences(of: "false", with: "true"), user: "10")
        try check((try? Nav.display(state(second))) != nil, "Nonzero current user")
        let overridden = snapshot.replacingOccurrences(of: "mOverrideDisplayInfo", with: "Override size: 720x1600\nmOverrideDisplayInfo")
        try check((try? Nav.display(state(overridden)))?.width == 1080, "Preserve physical size with override")
        func failure(_ text: String) -> Nav.Failure? {
            do { _ = try Nav.display(state(text)); return nil }
            catch { return error as? Nav.Failure }
        }
        try check(failure(snapshotFor(users, user: "10")) == .accessibility, "Other user's true flag cannot enable navigation")
        try check(failure(snapshotFor(owner, user: "10")) == .verification, "Missing current profile is unknown")
        try check(failure(snapshotFor(owner, endUser: "10")) == .verification, "User changed during probe")
        try check(failure(snapshotFor(owner + "\n" + owner)) == .verification, "Ambiguous duplicate profile")
        try check(failure(snapshotFor(legacy.replacingOccurrences(of: "currentUser=true", with: "currentUser=false"))) == .verification,
                  "Contradictory legacy marker")
        for invalid in ["-1", "+0", "00", "unknown", "2147483648"] {
            try check(failure(snapshotFor(owner, user: invalid)) == .verification, "Invalid user: \(invalid)")
        }
        for bad in ["uid=0, touchExplorationEnabled=true", "id=0, id=1, touchExplorationEnabled=true",
                    "id=0, touchExplorationEnabled=false, touchExplorationEnabled=true", "id=0, touchExplorationEnabled=trueish",
                    "id=0, other={a=1, touchExplorationEnabled=true, b=0}"] {
            try check(failure(snapshotFor("attributes:{\(bad)}")) == .verification, "Invalid attributes: \(bad)")
        }
        try check(display.gesture(.open).isEmpty, "Opening is read only")
        try check(display.gesture(.activate).map(\.ms) == [0, 30, 110, 140], "Tap hold and gap")
        for action in [Nav.Action.next, .previous, .increase, .decrease] {
            let events = display.gesture(action)
            try check(events.map(\.ms) == (0...12).map { $0 * 10 } + [120], "Paced \(action)")
            try check(events.dropLast().allSatisfy(\.down) && events.last == events[12].release, "Release \(action)")
        }
        for rotation in 0...3 {
            let screen = try Nav.display(state(snapshot.replacingOccurrences(of: "rotation 0", with: "rotation \(rotation)")))
            let next = screen.gesture(.next), up = screen.gesture(.increase)
            try check(next[12].x - next[0].x == [540, 0, -540, 0][rotation] && next[12].y - next[0].y == [0, 1200, 0, -1200][rotation], "Rotated next \(rotation)")
            try check(up[12].x - up[0].x == [0, 432, 0, -432][rotation] && up[12].y - up[0].y == [-960, 0, 960, 0][rotation], "Rotated up \(rotation)")
        }
        for (find, replace) in [("touchExplorationEnabled=true", "touchExplorationEnabled=false"),
                                ("touchExplorationEnabled", "missing"), ("TalkBackService", "OtherService"), ("\n1\n", "\n0\n"),
                                ("1080x", "0x"), ("2400", "9999"), ("displayId 0", "displayId 1"), ("rotation 0", "rotation 4")] {
            try check((try? Nav.display(state(snapshot.replacingOccurrences(of: find, with: replace)))) == nil, "Rejected \(find)")
        }
        var reads = 0, discoveries = 0, sends = 0
        func run(_ adb: String, _ args: [String], _ timeout: Double) throws -> CommandResult {
            guard adb == "inert", args == ["-s", serial, "shell", Nav.probe], timeout == 2,
                  !Nav.probe.contains("input "), !Nav.probe.contains(" put ") else { throw WispError("Unexpected probe") }
            reads += 1; return state(snapshot)
        }
        func discover(_ name: String) throws -> EmulatorRawEndpoint {
            guard name == serial else { throw WispError("Unexpected target") }
            discoveries += 1; return target
        }
        func count(_ samples: [EmulatorTouch.Sample], _ endpoint: EmulatorRawEndpoint, _ active: () -> Bool) throws { sends += 1 }
        let pin = try Nav.open(serial: serial, adb: "inert", discover: discover, run: run, active: { true })
        try check(sends == 0 && reads == 1 && discoveries == 2 && pin.endpoint == target && pin.serial == serial,
                  "Verified one open without input")
        for (id, live) in [("usb", true), (serial, false)] {
            try check((try? Nav.open(serial: id, adb: "inert", discover: discover, run: run, active: { live })) == nil,
                      "Reject invalid or inactive open")
        }
        for (id, action, live) in [("usb", Nav.Action.activate, true), ("emulator-5554", .next, true),
                                   (serial, .next, false), (serial, .open, true)] {
            try check((try? pin.perform(action, serial: id, active: { live }, send: count)) == nil, "Unsafe route")
        }
        try check(sends == 0 && reads == 1 && discoveries == 2, "No input, discovery or ADB on rejected route")
        var calls = 0
        let changed = try? Nav.open(serial: serial, adb: "inert", discover: { _ in
            calls += 1; return calls == 1 ? target : other
        }, run: { _, _, _ in state(snapshot) }, active: { true })
        try check(changed == nil && calls == 2, "Replacement during open cannot be pinned")
        for text in ["", snapshotFor(users, user: "10"), snapshotFor(owner, endUser: "10")] {
            let session = try? Nav.open(serial: serial, adb: "inert", discover: { _ in target },
                                        run: { _, _, _ in state(text) }, active: { true })
            try check(session == nil, "Failed or switched-user open cannot create a usable session")
        }
        let landscape = snapshot.replacingOccurrences(of: "rotation 0", with: "rotation 1")
        let reopened = try Nav.open(serial: serial, adb: "inert", discover: { _ in other },
                                    run: { _, _, _ in state(landscape) }, active: { true })
        try reopened.perform(.next, serial: serial, active: { true }) { points, endpoint, active in
            try check(endpoint == other && active() && points[0].x == 540 && points[0].y == 600 && points[12].y == 1800,
                      "Reopening picks up a new endpoint and orientation")
        }
        try pin.perform(.next, serial: serial, active: { true }) { points, endpoint, active in
            try check(endpoint == target && active() && points == display.gesture(.next),
                      "An independent open does not retarget an existing session")
        }
        do {
            try pin.perform(.activate, serial: serial, active: { true }) { _,_,_ in
                sends += 1; throw EmulatorTouch.Failure.transport
            }
            throw WispError("Unconfirmed dispatch accepted")
        } catch Nav.Failure.dispatch { }
        try check(sends == 1, "No automatic retry after uncertain delivery")
        var emitted = [EmulatorTouch.Sample]()
        do {
            try EmulatorTouch.play(display.gesture(.next), active: { emitted.count < 2 }, write: { emitted.append($0) })
            throw WispError("Continued after cancellation")
        } catch EmulatorTouch.Failure.cancelled { }
        try check(emitted.count == 3 && emitted.last == emitted[1].release, "Release after cancellation")
        for status in ["", "grpc-status: 7\r\n", "grpc-status: 0\r\ngrpc-status: 0\r\n"] {
            let response = Data("HTTP/2 200\r\ncontent-type: application/grpc\r\n\r\n".utf8) + Data(count: 5) + Data(status.utf8)
            try check((try? EmulatorTouch.validate(response)) == nil, "Malformed or missing trailers")
        }
        for action in [Nav.Action.previous, .next, .increase, .decrease, .activate] {
            try pin.perform(action, serial: serial, active: { true })
        }
        try check(reads == 1 && discoveries == 2, "Five gestures without another probe or lookup")
        print("TalkBack navigation: \(checks) Swift checks PASS")
    }
}
