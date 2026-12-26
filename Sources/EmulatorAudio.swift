import Foundation
import Darwin

// Sent inside the authenticated socket, never in URLs. Each video connection
// advertises its own viewer nonce. Reordered opens cannot replace a newer one.
struct EmulatorAudioRequest: Decodable {
    let id: String, viewer: String
    let revision: Int, rate: Int, bits: Int

    static func parse(_ text: String) -> Self? {
        guard text.utf8.count <= 512,
              let value = try? JSONDecoder().decode(Self.self, from: Data(text.utf8)),
              DeviceControl.validID(value.id, platform: "android"), value.revision > 0,
              [8000, 12000, 16000, 22050, 24000, 32000, 44100, 48000].contains(value.rate),
              value.bits == 8 || value.bits == 16 else { return nil }
        return value
    }

    var byteLimit: Int { rate * (bits / 8) * 120 / 1000 }

    var grpcRequest: Data {
        // AudioFormat: samplingRate, MONO, AUD_FMT_U8/AUD_FMT_S16.
        let uint = EmulatorRawWire.uint
        let body = uint(1, UInt64(rate)) + uint(2, 0) + uint(3, bits == 16 ? 1 : 0)
        return Data([0, 0, 0, 0, UInt8(body.count)]) + body
    }

    func pcm(_ message: EmulatorRawWire.Bytes) throws -> Data {
        let invalid = WispError("Invalid emulator audio packet")
        var packet = EmulatorRawWire.Reader(data: message)
        var format: EmulatorRawWire.Bytes?, timestamp: UInt64?, samples: EmulatorRawWire.Bytes?
        while packet.offset < message.count {
            let (field, wire) = try packet.key()
            switch field {
            case 1: guard wire == 2, format == nil else { throw invalid }; format = try packet.bytes()
            case 2: guard wire == 0, timestamp == nil else { throw invalid }; timestamp = try packet.varint()
            case 3: guard wire == 2, samples == nil else { throw invalid }; samples = try packet.bytes()
            default: try packet.skip(wire)
            }
        }
        guard let format, let timestamp, timestamp > 0, let samples, !samples.isEmpty,
              samples.count <= byteLimit, samples.count % (bits / 8) == 0 else { throw invalid }
        var reader = EmulatorRawWire.Reader(data: format)
        var hz: UInt64?, channels: UInt64?, encoding: UInt64?
        while reader.offset < format.count {
            let (field, wire) = try reader.key()
            switch field {
            case 1: guard wire == 0, hz == nil else { throw invalid }; hz = try reader.varint()
            case 2: guard wire == 0, channels == nil else { throw invalid }; channels = try reader.varint()
            case 3: guard wire == 0, encoding == nil else { throw invalid }; encoding = try reader.varint()
            default: try reader.skip(wire)
            }
        }
        // Proto3 can omit both zero-valued enums. Never reinterpret stereo,
        // a different sample rate, or signed PCM as the requested format.
        guard hz == UInt64(rate), (channels ?? 0) == 0, (encoding ?? 0) == (bits == 16 ? 1 : 0) else { throw invalid }
        return samples.data
    }
}

// One disposable reader. Blocking discovery, HTTP/2 reads and child reaping
// never run on the video/network queue. Closing the wake pipe interrupts even
// an indefinitely silent RPC; no timeout on the first sample, no polling timer.
final class EmulatorAudio: @unchecked Sendable {
    let client: ClientConnection
    private let network: DispatchQueue
    private let request: EmulatorAudioRequest
    private let wake = Pipe()
    private var sending = 0 // network queue only

    init(_ request: EmulatorAudioRequest, client: ClientConnection, network: DispatchQueue) {
        self.request = request; self.client = client; self.network = network
    }

    func start(discover: @escaping AndroidRawSession.Discovery, finished: @escaping () -> Void) {
        client.onMessage = { [weak client] _ in client?.close() }
        client.onClose = { [weak self] in try? self?.wake.fileHandleForWriting.close() }
        DispatchQueue.global(qos: .userInitiated).async { [self] in
            defer {
                try? wake.fileHandleForReading.close()
                network.async { [self] in client.close(); finished() }
            }
            do {
                guard !network.sync(execute: { client.isClosed }) else { return }
                let endpoint = try discover(request.id)
                guard !network.sync(execute: { client.isClosed }) else { return }
                try stream(endpoint)
            } catch {
                // No response headers, emulator credentials or transport errors
                // are forwarded. Socket closure is scoped to audio only.
            }
        }
    }

    private func send(_ pcm: Data) {
        // Synchronous handoff from the reader prevents unbounded async blocks.
        // Slow transport drops samples rather than building up playback delay.
        network.sync {
            guard !client.isClosed, sending + pcm.count <= request.byteLimit else { return }
            let size = pcm.count
            sending += size
            client.sendBinary(pcm) { [weak self] in self?.sending -= size }
        }
    }

    private func stream(_ endpoint: EmulatorRawEndpoint) throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("simwisp-audio-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: directory) }
        // Only the format request is stored here. Neither audio nor the token
        // goes to disk. Use system curl for unencrypted HTTP/2 on loopback.
        let file = directory.appendingPathComponent("format.bin")
        try request.grpcRequest.write(to: file)
        let input = Pipe(), output = Pipe(), response = Pipe(), process = Process()
        defer {
            for pipe in [input, output, response] {
                try? pipe.fileHandleForReading.close(); try? pipe.fileHandleForWriting.close()
            }
        }
        process.executableURL = URL(fileURLWithPath: "/usr/bin/curl")
        process.arguments = ["-q", "--http2-prior-knowledge", "--no-buffer", "--silent", "--connect-timeout", "5",
            "--proto", "=http", "--max-redirs", "0", "--noproxy", "*", "--proxy", "", "--request", "POST",
            "--header", "content-type: application/grpc", "--header", "te: trailers", "--header", "@-",
            "--dump-header", "/dev/stderr", "--data-binary", "@" + file.path,
            "--url", "http://127.0.0.1:\(endpoint.port)/android.emulation.control.EmulatorController/streamAudio"]
        process.standardInput = input; process.standardOutput = output; process.standardError = response
        _ = fcntl(input.fileHandleForWriting.fileDescriptor, F_SETFL, O_NONBLOCK)
        try input.fileHandleForWriting.write(contentsOf: Data("authorization: Bearer \(endpoint.token)\n".utf8))
        try input.fileHandleForWriting.close()
        let exited = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in exited.signal() }
        try process.run()
        defer {
            if process.isRunning {
                process.terminate()
                if exited.wait(timeout: .now() + 0.5) == .timedOut, process.isRunning {
                    Darwin.kill(process.processIdentifier, SIGKILL) // only our own curl child
                }
            }
            process.waitUntilExit()
        }
        try input.fileHandleForReading.close(); try output.fileHandleForWriting.close(); try response.fileHandleForWriting.close()
        // Acknowledge the subscription attempt, not gRPC authorization. Some
        // emulators don't even flush their headers until the first sound.
        network.sync { client.sendJSON(["type": "audio_open"]) }
        var headers = EmulatorRawWire.Headers()
        let messages = EmulatorRawWire.Messages(limit: request.byteLimit + 256)
        let buffer = UnsafeMutableRawBufferPointer.allocate(byteCount: 16384, alignment: 64)
        defer { buffer.deallocate() }
        // Do not drain even the first body byte until the independent response
        // pipe confirms HTTP/2, gRPC and content type. Both pipes are bounded.
        var fds = [response.fileHandleForReading, output.fileHandleForReading, wake.fileHandleForReading].map {
            pollfd(fd: $0.fileDescriptor, events: Int16(POLLIN), revents: 0)
        }
        while true {
            fds[1].fd = headers.ready ? output.fileHandleForReading.fileDescriptor : -1
            let count = Darwin.poll(&fds, 3, -1)
            if count < 0 && errno == EINTR { continue }
            guard count > 0, fds[2].revents == 0 else { return }
            for i in 0...1 where fds[i].revents != 0 {
                let n = Darwin.read(fds[i].fd, buffer.baseAddress!, buffer.count)
                if n < 0 && errno == EINTR { continue }
                guard n > 0 else { return }
                if i == 0 {
                    try headers.append(Data(bytes: buffer.baseAddress!, count: n))
                } else {
                    guard headers.ready else { throw WispError("Missing emulator response headers") }
                    try messages.append(UnsafeRawBufferPointer(rebasing: buffer.prefix(n))) { bytes in
                        try autoreleasepool { send(try request.pcm(bytes)) }
                    }
                }
            }
        }
    }
}
