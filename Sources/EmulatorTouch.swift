import Foundation
import Darwin

// One ordered EmulatorController.streamInputEvent RPC per gesture. Each input
// carries the same TouchEvent as sendTouch, without launching a process per MOVE.
enum EmulatorTouch {
    struct Sample: Equatable {
        let x: Int, y: Int, down: Bool, ms: Int
        var release: Sample { Sample(x: x, y: y, down: false, ms: ms) }

        // The only integers here are in 0...8192, so varints have at most two
        // bytes. Main display, one contact, default (finite) expiration.
        var frame: Data {
            func integer(_ n: Int) -> [UInt8] {
                n < 128 ? [UInt8(n)] : [UInt8(n & 127) | 128, UInt8(n >> 7)]
            }
            var touch: [UInt8] = [8] // Touch.x
            touch += integer(x); touch += [16]; touch += integer(y)
            touch += [24, 1, 32]; touch += integer(down ? 1024 : 0)
            let event: [UInt8] = [10, UInt8(touch.count)] + touch // TouchEvent.touches
            let input: [UInt8] = [18, UInt8(event.count)] + event // InputEvent.touch_event
            return Data([0, 0, 0, 0, UInt8(input.count)] + input)
        }
    }

    static func play(_ samples: [Sample], active: () -> Bool, write: (Sample) throws -> Void) throws {
        var contact: Sample?
        // A cancelled gesture still releases through the original pipe. Never
        // rediscover or retry on a new connection, even if delivery is uncertain.
        defer { if let contact { try? write(contact.release) } }
        let start = monotonic()
        for sample in samples {
            let delay = start + Double(sample.ms) / 1000 - monotonic()
            if delay > 0 { Thread.sleep(forTimeInterval: delay) }
            guard active() else { throw Failure.cancelled }
            if sample.down { contact = sample }
            try write(sample)
            if !sample.down { contact = nil }
        }
    }

    enum Failure: Error { case cancelled, transport }
    static func validate(_ reply: Data) throws {
        // --include produces headers, a single uncompressed google.protobuf.Empty,
        // then the gRPC trailers. A 200 alone isn't a successful RPC.
        guard reply.count <= 16384, let split = reply.range(of: Data("\r\n\r\n".utf8)) else { throw Failure.transport }
        var headers = EmulatorRawWire.Headers()
        try headers.append(Data(reply[..<split.upperBound]))
        let body = reply[split.upperBound...]
        guard headers.ready, body.starts(with: [0, 0, 0, 0, 0]),
              let trailers = String(data: body.dropFirst(5), encoding: .utf8) else { throw Failure.transport }
        let status = trailers.components(separatedBy: .newlines).filter { $0.lowercased().hasPrefix("grpc-status:") }
        guard status.count == 1, status[0].dropFirst(12).trimmingCharacters(in: .whitespaces) == "0" else { throw Failure.transport }
    }

    static func send(_ samples: [Sample], to endpoint: EmulatorRawEndpoint, active: () -> Bool) throws {
        let input = Pipe(), auth = Pipe(), output = Pipe(), process = Process()
        defer {
            for pipe in [input, auth, output] {
                try? pipe.fileHandleForReading.close(); try? pipe.fileHandleForWriting.close()
            }
        }
        process.executableURL = URL(fileURLWithPath: "/usr/bin/curl")
        process.arguments = ["-q", "--silent", "--http2-prior-knowledge", "--no-buffer", "--include",
            "--connect-timeout", "1", "--max-time", "2", "--proto", "=http", "--max-redirs", "0",
            "--noproxy", "*", "--proxy", "", "--request", "POST", "--header", "Expect:",
            "--header", "content-type: application/grpc", "--header", "te: trailers",
            "--header", "@/dev/fd/2", "--upload-file", "-", "--url",
            "http://127.0.0.1:\(endpoint.port)/android.emulation.control.EmulatorController/streamInputEvent"]
        // stdin streams the small paced frames. Give silent curl a separate
        // read-only descriptor for the token: never argv, the environment or disk.
        process.standardInput = input; process.standardOutput = output
        process.standardError = auth.fileHandleForReading
        let sink = input.fileHandleForWriting
        guard fcntl(sink.fileDescriptor, F_SETNOSIGPIPE, 1) != -1,
              fcntl(auth.fileHandleForWriting.fileDescriptor, F_SETFL, O_NONBLOCK) != -1 else { throw Failure.transport }
        try auth.fileHandleForWriting.write(contentsOf: Data("authorization: Bearer \(endpoint.token)\n".utf8))
        try auth.fileHandleForWriting.close()
        guard active() else { throw Failure.cancelled }
        try process.run()
        defer { try? sink.close(); try? output.fileHandleForReading.close(); process.waitUntilExit() }
        try input.fileHandleForReading.close(); try output.fileHandleForWriting.close()
        try auth.fileHandleForReading.close()
        try play(samples, active: active) { try sink.write(contentsOf: $0.frame) }
        try sink.close()
        var reply = Data()
        while let chunk = try output.fileHandleForReading.read(upToCount: 4096), !chunk.isEmpty {
            guard reply.count + chunk.count <= 16384 else { throw Failure.transport }
            reply.append(chunk)
        }
        process.waitUntilExit()
        guard process.terminationStatus == 0 else { throw Failure.transport }
        try validate(reply)
    }
}
