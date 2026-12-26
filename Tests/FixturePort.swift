import Foundation

// Supplied by the test runner, never by the application's persisted settings.
func fixturePort(_ key: String = "SIMWISP_TEST_PORT") -> Int {
    guard let value = ProcessInfo.processInfo.environment[key],
          let port = UInt16(value), port > 1023, String(port) == value else {
        fputs("Missing or invalid \(key); use the fixture runner.\n", stderr)
        exit(2)
    }
    return Int(port)
}
