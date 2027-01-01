import Foundation

// Session state is confined to HTTPServer.queue; workers return there before mutation.
final class StreamSession: @unchecked Sendable {
    let id: String
    let client: ClientConnection
    let devices: Devices
    let input: DeviceInput
    let queue: DispatchQueue
    private let lifecycle: DispatchGroup
    private let captureLifecycle = DispatchGroup()
    private let makeCapture: (DeviceWindow) -> WindowCapture
    private let scrcpyInstallation: ScrcpySession.Installation
    private let jpegInstallation: AndroidJPEGSession.Installation
    private let rawDiscovery: AndroidRawSession.Discovery
    private let makeNative: NativeCapture.Factory
    private let makeNativeInput: NativeIOSInput.Factory
    private let headlessIOSControl: HeadlessIOSControl.Runner
    private let iosInputMode: IOSInputMode
    private var nativeIOSInput: NativeIOSInput?
    private var nativeInputRetiring=false
    private var nativeInputGeneration: UInt64 = 0
    private var iosInputFailed=false, iosInputEffective="idle"
    private var iosInputReason: String?
    private let iosCaptureMode: IOSCaptureMode
    private let nativeScale:IOSCaptureScale
    private var nativeSourceSize=(0,0)
    private var native: NativeCapture?
    private var nativeRetiring=false, nativeFailed=false
    private var lastNativeGeneration:UInt64?
    private var nativeReason:String?
    private var nativeEffective="starting"
    private var raw: AndroidRawSession?
    private var rawFinish: (() -> Void)?
    private var rawRetiring = false, rawFailed = false
    private var rawAvailable: Bool?
    private var jpeg: AndroidJPEGSession?
    private var jpegFinish: (() -> Void)?
    private var jpegRetiring = false, jpegFailed = false
    private var jpegAvailable: Bool?
    private var backendChoice: AndroidBackendChoice
    private var scrcpy: ScrcpySession?
    private var scrcpyFinish: (() -> Void)?
    private var backendResolved = false
    private var backendRetiring = false
    private var captureFallback: String?
    private var effectiveCapture = "starting", effectiveInput = "starting"
    private var backendAvailable: Bool?
    private var backendProbePending = false
    private var lastVideoSize = (0,0)
    private var inputSizeHint = (0,0)
    private var backendReason: String?
    private var backendStarted = 0.0
    private var scrcpyFPS = 0, scrcpyQuality = 0
    private var backendSettingsAt = 0.0
    private var lastSourceDescription = Data()
    private var lastScrcpyGeneration: UInt64?
    private let initialScrcpySize: ScrcpyVideoSize
    private var lastScrcpyWindowSize: ScrcpyVideoSize?
    private var pendingScrcpySize: ScrcpyVideoSize?
    private var scrcpySizeChangedAt = 0.0
    // Service replacement must join independent Android AND Native iOS sources.
    var usesScrcpy: Bool { scrcpy != nil || backendRetiring || jpeg != nil || jpegRetiring || raw != nil || rawRetiring || native != nil || nativeRetiring }
    var usesNativeCapture: Bool { iosCaptureMode == .native }
    var requiresJoinedReplacement: Bool { navigating || usesNativeCapture || iosInputMode == .native || nativeIOSInput != nil || nativeInputRetiring }
    private var independentCapture: String? { backendChoice.capture == .raw ? "raw" : backendChoice.capture == .jpeg ? "jpeg" : nil }
    private let physicalAndroid: Bool
    private let captureScale: AndroidCaptureScale
    private var isAndroid: Bool { physicalAndroid || devices.device(id)?.platform == "android" }

    private let nativeInputWorker: DispatchQueue
    private let worker: DispatchQueue
    private var timer: DispatchSourceTimer?
    private var capture: WindowCapture?
    private var geometry: DeviceWindow?
    private var configuring = false
    private var encoding = false
    private var closed = false
    private var sending = false
    private var sendStarted: Double?
    private var flow: StreamFlow
    private var paused = false
    private var resumedAt = -Double.infinity
    private var dataSaver = false
    private var fps: Int { flow.fps }
    private var quality: Int { flow.quality }
    private var nextFrame: Double = 0
    private var lastStats = monotonic()
    private var lastStatsFrames = 0
    private var sentFPS = 0.0
    private var lastHeartbeat: Double = 0
    private var videoReady = false
    private var audioViewer: String?
    private var audioRevision = 0
    private var audio: EmulatorAudio?
    private var nextAudio: (EmulatorAudioRequest, ClientConnection)?
    private var videoEpoch: UInt32 = 1
    private var wireFrameID: UInt32 = 0
    private var forceKeyframe = true
    private var frameCount = 0
    private var lastError: String?
    private var lastEncodeMS: Double = 0
    private var pendingInput: [[String: Any]] = []
    private var inputBusy = false
    private var captureHasFrame = false
    private let accessibility: AccessibilitySession
    private let accessibilityRun: AndroidAccessibility.Runner
    private let initialAVD: String?
    private var navigationSession: TalkBackNavigation.Session?
    private var navigationEpoch = 0
    private var navigating = false
    private var pointerDown = false
    private var started = monotonic()
    var onClose: (() -> Void)?
    init(id: String, client: ClientConnection, request: HTTPRequest, settings: Settings, devices: Devices, input: DeviceInput, queue: DispatchQueue, lifecycle: DispatchGroup, scrcpyInstallation: @escaping ScrcpySession.Installation = ScrcpyInstallation.find, jpegInstallation: @escaping AndroidJPEGSession.Installation = AndroidJPEGSession.bundledJar, rawDiscovery: @escaping AndroidRawSession.Discovery = EmulatorRawEndpoint.discover, accessibilityRun: @escaping AndroidAccessibility.Runner = { try command($0, $1, timeout: $2) }, makeNative: @escaping NativeCapture.Factory = { NativeCapture(udid:$0) }, makeNativeInput: @escaping NativeIOSInput.Factory = { try NativeHIDTransport(udid:$0) }, headlessIOSControl: @escaping HeadlessIOSControl.Runner = { try HeadlessIOSControl.perform($0,id:$1,geometry:$2,admission:$3) }, makeCapture: @escaping (DeviceWindow) -> WindowCapture = { WindowCapture(target: $0) }) {
        self.accessibilityRun = accessibilityRun
        self.initialAVD = devices.device(id)?.avd
        self.makeCapture = makeCapture; self.scrcpyInstallation = scrcpyInstallation; self.jpegInstallation = jpegInstallation; self.rawDiscovery = rawDiscovery; self.makeNative = makeNative; self.makeNativeInput = makeNativeInput; self.headlessIOSControl = headlessIOSControl
        iosInputMode = .selected(request.query["input_backend"],platform:devices.device(id)?.platform ?? "")
        iosCaptureMode = .selected(request.query["capture_backend"],platform:devices.device(id)?.platform ?? "")
        nativeScale = iosCaptureMode == .native ? .normalized(request.query["native_scale"]) : .full
        physicalAndroid = devices.device(id)?.physicalAndroid == true
        // Preserve the wire key; emulator scaling is admitted only for scrcpy/Auto.
        let requestedBackend = AndroidBackendChoice(capture: request.query["capture_backend"], input: request.query["input_backend"])
        captureScale = physicalAndroid || [AndroidCaptureMode.auto, .scrcpy].contains(requestedBackend.capture) ? .normalized(request.query["jpeg_scale"]) : .full
        backendChoice = requestedBackend
        if physicalAndroid {
            if backendChoice.capture == .auto { backendChoice.capture = .jpeg }
            if backendChoice.input == .auto { backendChoice.input = .scrcpy }
        }
        initialScrcpySize = ScrcpyVideoSize(width:Int(request.query["w"] ?? "") ?? 0,height:Int(request.query["h"] ?? "") ?? 0) ?? .headless
        if let w=Int(request.query["w"] ?? ""), let h=Int(request.query["h"] ?? ""), (1...8192).contains(w), (1...8192).contains(h) { inputSizeHint=(w,h) }
        self.id = id; self.client = client; self.devices = devices; self.input = input; self.queue = queue; self.lifecycle = lifecycle
        flow = StreamFlow(fps: Int(request.query["fps"] ?? "") ?? settings.fps, quality: Int(request.query["quality"] ?? "") ?? settings.quality)
        dataSaver = request.query["data_saver"] == "1"
        nativeInputWorker = DispatchQueue(label: "Simwisp.scrcpy-input.\(id)", qos: .userInteractive)
        worker = DispatchQueue(label: "Simwisp.encode.\(id)", qos: .userInitiated)
        accessibility = AccessibilitySession(serial: id, platform: devices.device(id)?.platform ?? "ios", executable: devices.adb, queue: queue, lifecycle: lifecycle) { [weak client] value, completion in client?.sendJSON(value, completion: completion) }
    }
    private var accessibilityStreamReady: Bool {
        !closed && !paused && captureHasFrame && lastError == nil && ((isAndroid && effectiveCapture == "scrcpy" && scrcpy?.state.ready == true && scrcpy?.state.error == nil) || (isAndroid && effectiveCapture == "jpeg" && jpeg?.state.ready == true && jpeg?.state.error == nil) || (isAndroid && effectiveCapture == "raw" && raw?.state.ready == true && raw?.state.error == nil) || (capture != nil && capture?.failure == nil && capture?.hasFrame == true && devices.window(id) != nil))
    }
    private func reconcileAccessibility() {
        // Avoid capture/discovery locks when no pane is requested. No new timer.
        accessibility.update(streamActive: accessibility.requested && accessibilityStreamReady)
    }
    func start() {
        guard !closed else { return }
        client.onMessage = { [weak self] text in self?.message(dictionary(Data(text.utf8))) }
        client.onClose = { [weak self] in self?.stop() }
        var capabilities: [String: Any] = ["type": "input_capabilities", "live_touch": true, "video_flow": "paced-v1"]
        if supportsEmulatorControls {
            audioViewer = UUID().uuidString
            capabilities["audio_viewer"] = audioViewer
            // A serial alone can be reused by a different AVD between page loads.
            if let avd = initialAVD, !avd.isEmpty, avd != id { capabilities["emulator_avd"] = avd }
            capabilities["talkback_navigation"] = devices.adb != nil
        }
        client.sendJSON(capabilities)
        if !isAndroid { publishIOSCapture() }
        if let window = devices.window(id) { client.sendJSON(["type": "rotated", "landscape": window.landscape]) }
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now(), leeway: .microseconds(100))
        timer.setEventHandler { [weak self] in self?.tick() }; timer.resume(); self.timer = timer
    }
    var snapshot: [String: Any] {
        ["id": id, "name": devices.device(id)?.name ?? id, "platform": devices.device(id)?.platform ?? "ios", "peer": client.peer, "fps": fps, "quality": quality, "data_saver": dataSaver, "frames": frameCount, "state": lastError ?? (paused ? "Paused" : (captureHasFrame ? "Streaming" : "Starting")), "uptime": Int(monotonic() - started), "ios_capture": isAndroid ? [:] : iosCaptureSnapshot, "capture_counters": iosCaptureMode == .native ? (native?.diagnostics ?? [:]) : effectiveCapture == "scrcpy" ? (scrcpy?.diagnostics ?? [:]) : effectiveCapture == "jpeg" ? (jpeg?.diagnostics ?? [:]) : effectiveCapture == "raw" ? (raw?.diagnostics ?? [:]) : (capture?.counters ?? [:]), "input_counters": effectiveInput == "scrcpy" ? (scrcpy?.inputDiagnostics ?? [:]) : [:], "sent_fps": sentFPS, "target_fps": flow.targetFPS, "last_encode_ms": lastEncodeMS, "unreceived_frames": flow.count, "unreceived_bytes": flow.bytes, "receiver_pending_frames": flow.receiverPending, "receiver_decode_queue": flow.receiverQueue, "receiver_oldest_ms": flow.receiverOldestMS, "accessibility": accessibility.snapshot, "android_backends": isAndroid ? backendSnapshot : [:]]
    }
    // One-shot deadlines avoid quantizing 16.67 ms frames onto 16 ms polling
    // ticks. Local encode/write completions wake it; receiver RTT never gates
    // each frame. Cumulative feedback only enforces a finite transport budget.
    private func reschedule() {
        guard !closed else { return }
        let now = monotonic()
        var deadline = now + 0.25
        if videoReady && !paused && !configuring && !encoding && !sending && flow.hasCapacity && !(iosCaptureMode == .native && (nativeFailed || nativeRetiring)) {
            if effectiveCapture == "scrcpy" && backendResolved {
                // scrcpy pushes already encoded AUs; do not pace them twice.
                if scrcpy?.hasFrame == true { deadline = now }
            } else if effectiveCapture == "jpeg" && backendResolved {
                // JPEG source updates are event-driven; the Mac encoder has
                // its own cadence, just like Mac-window capture. Data saver
                // can sleep until new pixels or an explicit IDR are needed.
                if jpeg?.canEncode(dataSaver:dataSaver,forceKeyframe:forceKeyframe) == true {
                    deadline = min(deadline, max(now, flow.nextFrame))
                }
            } else if effectiveCapture == "raw" && backendResolved {
                if raw?.canEncode(dataSaver:dataSaver,forceKeyframe:forceKeyframe) == true { deadline=min(deadline,max(now,flow.nextFrame)) }
            } else { deadline = min(deadline, max(now, max(nextFrame, flow.nextFrame))) }
        }
        timer?.schedule(deadline: .now() + max(0.0001, deadline - now), leeway: .microseconds(100))
    }
    private var supportsEmulatorControls: Bool {
        !physicalAndroid && DeviceControl.validID(id, platform: "android") && devices.device(id)?.platform == "android"
    }

    func attachAudio(_ request: EmulatorAudioRequest, to socket: ClientConnection) {
        guard !closed, !client.isClosed, !paused, videoReady, supportsEmulatorControls,
              devices.device(id)?.avd == initialAVD, request.id == id,
              request.viewer == audioViewer, request.revision > audioRevision else {
            socket.close(); return
        }
        audioRevision = request.revision
        stopAudio()
        nextAudio = (request, socket)
        socket.onClose = { [weak self] in self?.nextAudio = nil }
        startPendingAudio()
    }

    // Coalesce rapid quality changes. Retire the old child before opening the
    // latest request, without delaying video, input, or another device.
    private func startPendingAudio() {
        guard audio == nil, let (request, socket) = nextAudio else { return }
        nextAudio = nil
        guard !closed, !paused, !socket.isClosed, supportsEmulatorControls else { socket.close(); return }
        let source = EmulatorAudio(request, client: socket, network: queue)
        audio = source
        let done = beginCaptureWork()
        source.start(discover: rawDiscovery) { [weak self] in
            self?.audio = nil
            self?.startPendingAudio()
            done()
        }
    }

    private func stopAudio() {
        nextAudio?.1.close(); nextAudio = nil
        audio?.client.close()
    }

    private func tick() {
        guard !closed else { return }
        defer { publishStats(); reconcileAccessibility(); reschedule() }
        let now = monotonic()
        if now - lastHeartbeat > 8 {
            client.sendJSON(["type": "frame_heartbeat"]); client.ping(); lastHeartbeat = now
            if let audio {
                if supportsEmulatorControls { audio.client.ping() } else { stopAudio() }
            }
        }
        guard videoReady else { nextFrame = now + 0.25; return }
        // A frozen tab may still owe receipts from the previous epoch.
        // Keep the byte/frame limits, but don't count hidden time as a stall.
        if !paused && now - resumedAt > StreamFlow.receiptTimeout && (flow.unresponsive(now: now) || sendStarted.map({ now - $0 > StreamFlow.receiptTimeout }) == true) {
            // TCP cannot retract old bytes. Reconnect rather than retain seconds
            // of stale video or an indefinitely blocked local write.
            client.close(); return
        }
        if physicalAndroid && devices.device(id) == nil {
            if effectiveCapture != "unavailable" || effectiveInput != "unavailable" {
                releaseAndroid(); releaseJPEG(); captureHasFrame=false; jpegFailed=true; backendResolved=true
                effectiveCapture="unavailable"; effectiveInput="unavailable"
                backendReason="Android device disconnected, offline or unauthorized; reconnect and reopen this view"
                publishBackends()
            }
            notifyError(backendReason ?? "Android device unavailable"); return
        }
        if isAndroid {
            if paused { return }
            guard prepareAndroid() else { nextFrame = now + 0.25; return }
            if backendChoice.capture == .jpeg { guard prepareJPEG() else { return } }
            if backendChoice.capture == .raw { guard prepareRaw() else { return } }
            if effectiveCapture == "unavailable" { notifyError(backendReason ?? "Android capture unavailable");nextFrame=now+0.5;return }
            if effectiveCapture == "jpeg" { encodeJPEG();return }
            if effectiveCapture == "raw" { encodeRaw();return }
            if effectiveCapture == "scrcpy" {
                guard !sending else { return }
                guard flow.hasCapacity else { flow.congested(now:now);scrcpy?.requestKeyframe();return }
                guard let video=scrcpy?.takeVideoFrame() else { return }
                let frame=video.frame
                // A natural IDR is not a new decoder. Only a source/session/
                // reference-chain discontinuity advances the browser epoch.
                if lastScrcpyGeneration != video.generation || lastSourceDescription != frame.description {
                    guard frame.keyframe else { requestKeyframe();return }
                    videoEpoch &+= 1;forceKeyframe=true
                    lastScrcpyGeneration=video.generation;lastSourceDescription=frame.description
                }
                deliver(frame, epoch:videoEpoch)
                return
            }
        }
        if iosCaptureMode == .native {
            if !paused { encodeNative() }; return
        }
        guard let window = devices.window(id) else {
            if capture != nil { releaseCapture() }
            notifyError("Device window unavailable"); nextFrame = now + 0.5; return
        }
        if capture?.failure != nil { notifyError(capture!.failure!); releaseCapture(); nextFrame = now + 2 }
        let needsConfiguration = geometry?.id != window.id || geometry?.bounds.size != window.bounds.size || geometry?.crop != window.crop
        if needsConfiguration && !configuring {
            guard now >= nextFrame else { return }
            configure(window); return
        }
        guard !paused, !configuring, !encoding, !sending, let capture, now >= nextFrame else { return }
        if !flow.hasCapacity { flow.congested(now: now); return }
        // Match JPEG/RAW: small timer delays must not accumulate into FPS loss.
        // Larger stalls still rebase once, without replaying missed work.
        guard flow.beginFrame(now: now, maintainCadence: true) else { return }
        encoding = true
        let requestedQuality = quality, requestedFPS = fps, requestedKey = forceKeyframe, requestedSaver = dataSaver, epoch = videoEpoch
        worker.async { [weak self] in
            let encodeStart = monotonic()
            let result = Result { try capture.h264(quality: requestedQuality, fps: requestedFPS, forceKeyframe: requestedKey, dataSaver: requestedSaver) }
            let encodeMS = (monotonic() - encodeStart) * 1000
            guard let self else { return }
            self.queue.async {
                self.encoding = false; self.lastEncodeMS = encodeMS
                defer { self.reconcileAccessibility(); self.reschedule() }
                guard !self.closed, !self.paused, self.capture === capture, self.videoEpoch == epoch else { return }
                switch result {
                case .success(let frame):
                    if let frame {
                        self.deliver(frame, epoch:epoch)
                    } else if !capture.hasFrame && monotonic() - self.started > 10 { self.notifyError("No complete frame; check Screen Recording permission") }
                case .failure(let error):
                    self.notifyError(error.localizedDescription); self.releaseCapture(); self.nextFrame = monotonic() + 2
                }
            }
        }
    }
    private func deliver(_ frame: H264Frame, epoch: UInt32) {
        if isAndroid && (effectiveCapture == "scrcpy" || effectiveCapture == "jpeg" || effectiveCapture == "raw") && (lastVideoSize.0 != frame.width || lastVideoSize.1 != frame.height) {
            if (effectiveCapture == "jpeg" || effectiveCapture == "raw") && lastVideoSize.0>0 { scrcpy?.invalidatePhysicalSize() }
            lastVideoSize=(frame.width,frame.height);client.sendJSON(["type":"rotated","landscape":frame.width>frame.height])
        }
        if iosCaptureMode == .native && lastVideoSize != (frame.width,frame.height) {
            input.cancel(id) // end an old-orientation gesture before mapping new pixels
            lastVideoSize=(frame.width,frame.height);client.sendJSON(["type":"rotated","landscape":frame.width>frame.height])
        }
        if !isAndroid && iosCaptureMode == .window && nativeEffective != "current" {
            nativeEffective="current";publishIOSCapture()
        }
        let packetBytes = frame.payload.count + 24
        guard flow.canSend(bytes: packetBytes) else {
            flow.deferSend(bytes: packetBytes, now: monotonic())
            // An encoded-but-unsent P frame changes the encoder's
            // references. Force an IDR before transmitting again.
            requestKeyframe(); return
        }
        // Configuration precedes every IDR. Epochs reject stale
        // decoder recovery and adaptation, not per-frame ACKs.
        if frame.keyframe { client.sendJSON(frame.configuration(epoch: epoch)); forceKeyframe = false }
        else if forceKeyframe { return }
        wireFrameID &+= 1
        let sentAt = monotonic()
        guard flow.recordSend(epoch: epoch, id: wireFrameID, bytes: packetBytes, now: sentAt) else { return }
        sending = true; sendStarted = sentAt; frameCount += 1; lastError = nil; captureHasFrame = true
        client.sendBinary(frame.packet(epoch: epoch, id: wireFrameID)) { [weak self] in
            guard let self, !self.closed else { return }
            self.sending = false; self.sendStarted = nil
            if monotonic() - sentAt > 0.1 { self.flow.congested(now: monotonic()) }
            self.reschedule()
        }
    }
    private func publishStats() {
        let now=monotonic(), elapsed=now-lastStats
        guard elapsed >= 1 else { return }
        sentFPS=Double(frameCount-lastStatsFrames)/elapsed
        lastStats=now;lastStatsFrames=frameCount
        client.sendJSON(["type":"server_stats","codec":"h264","fps":fps,"target_fps":flow.targetFPS,"sent_fps":sentFPS,"quality":quality,"frame_id":frameCount])
    }
    // An IDR refreshes references inside the SAME encoder/decoder. Advance
    // the epoch only for a real source discontinuity or decoder recovery.
    private func requestKeyframe(newEpoch: Bool = false) {
        if newEpoch { videoEpoch &+= 1 }
        forceKeyframe = true
        scrcpy?.requestKeyframe()
        // Never erase outstanding transport debt on reset; delayed feedback
        // from an older epoch can still retire already-delivered bytes.
    }
    private func beginCaptureWork() -> () -> Void {
        let lifecycle = self.lifecycle, captures = captureLifecycle
        lifecycle.enter(); captures.enter()
        return { lifecycle.leave(); captures.leave() }
    }
    private func configure(_ window: DeviceWindow) {
        releaseIOSInput()
        configuring = true; requestKeyframe(newEpoch: true)
        let old = capture; capture = nil; geometry = nil; captureHasFrame = false; reconcileAccessibility()
        let new = makeCapture(window), finish = beginCaptureWork()
        Task { @MainActor [weak self] in
            if let old { await old.stop() }
            do {
                try await new.start()
                guard let self else { await new.stop(); finish(); return }
                self.queue.async {
                    self.configuring = false
                    if self.closed { Task { @MainActor in await new.stop(); finish() }; return }
                    self.capture = new; self.geometry = window; self.lastError = nil
                    finish(); self.reconcileAccessibility(); self.reschedule()
                }
            } catch {
                guard let self else { finish(); return }
                self.queue.async { self.configuring = false; self.nextFrame = monotonic() + 3; if !self.closed { self.notifyError(error.localizedDescription); self.reschedule() }; finish() }
            }
        }
    }
    private func releaseCapture() {
        releaseIOSInput()
        let old = capture; capture = nil; geometry = nil; captureHasFrame = false; requestKeyframe(newEpoch: true)
        reconcileAccessibility()
        if let old {
            let finish = beginCaptureWork()
            Task { @MainActor in await old.stop(); finish() }
        }
    }
    private var backendSnapshot: [String: Any] {
        var value: [String: Any] = ["type":"android_backends","headless":devices.device(id)?.headless as Any? ?? NSNull(),"capture":backendChoice.capture.rawValue,"input":backendChoice.input.rawValue,
         "effective_capture":effectiveCapture,"effective_input":effectiveInput,"available":backendAvailable as Any? ?? NSNull(),
         "reason":backendReason as Any? ?? NSNull(),"version":ScrcpyWire.version,"physical":physicalAndroid,"jpeg_scale":captureScale.rawValue,
         "jpeg_available":jpegAvailable as Any? ?? NSNull(),"jpeg_quality":AndroidJPEGWire.quality,"raw_available":rawAvailable as Any? ?? NSNull()]
        if !physicalAndroid && [AndroidCaptureMode.auto, .scrcpy].contains(backendChoice.capture) {
            // This is the unscaled native budget, never rounded decoder feedback.
            let base = lastScrcpyWindowSize ?? initialScrcpySize
            value["scrcpy_base_width"] = base.width; value["scrcpy_base_height"] = base.height
        }
        return value
    }
    private func publishBackends() { client.sendJSON(backendSnapshot) }
    private func releaseAndroid(completion: @escaping () -> Void = {}) {
        guard let old=scrcpy else {completion();return}
        if old.video { captureHasFrame=false }
        scrcpy=nil;let finish=scrcpyFinish;scrcpyFinish=nil;backendRetiring=true
        old.stop { [weak self] in finish?();self?.backendRetiring=false;completion();self?.reschedule() }
    }
    private func resetAndroidCapture() {
        pointerDown = false
        releaseJPEG();jpegFailed=false;jpegAvailable=nil
        releaseRaw();rawFailed=false;rawAvailable=nil
        pendingInput.removeAll();input.cancel(id);backendResolved=false;captureHasFrame=false;captureFallback=nil;backendReason=nil
        effectiveCapture="starting";effectiveInput="starting";releaseAndroid();publishBackends()
    }
    private func desiredScrcpySize() -> ScrcpyVideoSize {
        if physicalAndroid {
            let size = devices.device(id).flatMap { ScrcpyVideoSize(width: $0.width, height: $0.height) } ?? initialScrcpySize
            return backendChoice.capture == .scrcpy ? captureScale.scrcpySize(size) : size
        }
        // Use authoritative host crop geometry, not dev_w/dev_h decoder-size
        // feedback (which would feed codec alignment back into the next budget).
        if let crop=devices.window(id)?.crop,
           crop.width.isFinite, crop.height.isFinite,
           crop.width >= 8, crop.height >= 8, crop.width <= 8192, crop.height <= 8192,
           let size=ScrcpyVideoSize(width:Int(crop.width.rounded()),height:Int(crop.height.rounded())) {
            lastScrcpyWindowSize=size
        }
        // Cache only the unscaled host budget; scale it once for video, never for
        // JPEG/Raw/Mac capture or control-only Auto fallback.
        let base = lastScrcpyWindowSize ?? initialScrcpySize
        return [AndroidCaptureMode.auto, .scrcpy].contains(backendChoice.capture) && captureFallback == nil ? captureScale.scrcpySize(base) : base
    }
    private func prepareAndroid() -> Bool {
        // Native capability boundary: hiding browser radios is not enough.
        if physicalAndroid && (![AndroidCaptureMode.jpeg, .scrcpy].contains(backendChoice.capture) || backendChoice.input != .scrcpy) {
            if !backendResolved {
                backendReason="Physical Android devices require JPEG or scrcpy capture and scrcpy input"
                effectiveCapture="unavailable";effectiveInput="unavailable";backendResolved=true
                publishBackends();notifyError(backendReason!)
            }
            return false
        }
        if backendRetiring || jpegRetiring || rawRetiring { return false }
        if let source=scrcpy {
            let s=source.state
            backendAvailable=s.installed
            if let error=s.error {
                let retryControl = captureFallback == nil && backendChoice.capture == .auto && backendChoice.input != .current && s.connected
                if retryControl {
                    captureFallback=error;backendReason="Capture: "+error;backendResolved=false;releaseAndroid();return false
                }
                backendReason=(captureFallback.map { "Capture: "+$0+"; " } ?? "")+error
                effectiveCapture=independentCapture ?? (backendChoice.capture == .scrcpy ? "unavailable":"current")
                effectiveInput=backendChoice.input == .scrcpy ? "unavailable":"current"
                backendResolved=true;releaseAndroid();publishBackends();return true
            }
            if !s.ready || (source.video && s.size.0==0) {
                if monotonic()-backendStarted>12 { backendReason="scrcpy startup timed out";effectiveCapture=independentCapture ?? (backendChoice.capture == .scrcpy ? "unavailable":"current");effectiveInput=backendChoice.input == .scrcpy ? "unavailable":"current";backendResolved=true;releaseAndroid();publishBackends();return true }
                return false
            }
            if !backendResolved {
                effectiveCapture=source.video ? "scrcpy" : independentCapture ?? "current";effectiveInput=backendChoice.input == .current ? "current":"scrcpy"
                backendResolved=true;backendReason=captureFallback.map{"Capture fell back: "+$0};publishBackends()
            }
            if source.video {
                let desired=desiredScrcpySize(), now=monotonic()
                if desired == source.videoSize { pendingScrcpySize=nil }
                else if desired != pendingScrcpySize { pendingScrcpySize=desired;scrcpySizeChangedAt=now }
                let resized=pendingScrcpySize != nil && now-scrcpySizeChangedAt >= 0.35
                if resized || (backendSettingsAt>0 && now>=backendSettingsAt) || (now-backendStarted>5 && (scrcpyFPS != flow.fps || scrcpyQuality != flow.quality)) {
                    pendingScrcpySize=nil;backendSettingsAt=0;backendResolved=false;releaseAndroid();return false
                }
            }
            return true
        }
        if backendResolved { return true }
        if (backendChoice.capture == .current || independentCapture != nil) && backendChoice.input == .current {
            effectiveCapture=independentCapture ?? "current";effectiveInput="current";backendResolved=true;publishBackends()
            if !backendProbePending {
                backendProbePending=true;lifecycle.enter();let done=lifecycle
                worker.async { [weak self] in
                    guard let self else {done.leave();return};let result=Result{try self.scrcpyInstallation()}
                    self.queue.async {self.backendProbePending=false;if !self.closed {self.backendAvailable=(try? result.get().version)==ScrcpyWire.version;self.publishBackends()};done.leave()}
                }
            }
            return true
        }
        guard let adb=devices.adb else {
            backendReason="Android SDK adb is unavailable";effectiveCapture=(backendChoice.capture == .scrcpy || independentCapture != nil) ? "unavailable":"current";effectiveInput=backendChoice.input == .scrcpy ? "unavailable":"current";backendResolved=true;publishBackends();return true
        }
        if capture != nil { releaseCapture() }
        scrcpyFPS=flow.fps;scrcpyQuality=flow.quality;backendStarted=monotonic();lastScrcpyGeneration=nil
        let source=ScrcpySession(adb:adb,serial:id,video:backendChoice.capture != .current && independentCapture == nil && captureFallback == nil,controls:backendChoice.input != .current,fps:scrcpyFPS,quality:scrcpyQuality,videoSize:desiredScrcpySize(),network:queue,lifecycle:lifecycle,installation:scrcpyInstallation)
        scrcpy=source;scrcpyFinish=beginCaptureWork()
        source.onChange={ [weak self,weak source] in guard let self,let source,!self.closed,self.scrcpy === source else{return};self.nextFrame=monotonic();self.tick() }
        source.start();publishBackends();return false
    }
    private func releaseJPEG() {
        guard let old=jpeg else { return }
        jpeg=nil;captureHasFrame=false;jpegRetiring=true
        let finish=jpegFinish;jpegFinish=nil
        old.stop { [weak self] in finish?();self?.jpegRetiring=false;self?.reschedule() }
    }
    private func desiredJPEGMaxSize() -> Int {
        let nativeEdge = desiredScrcpySize().maxSize
        return physicalAndroid ? captureScale.maxSize(nativeEdge: nativeEdge) : min(AndroidJPEGWire.maxEdge, nativeEdge)
    }
    private func prepareJPEG() -> Bool {
        if jpegRetiring { return false }
        if jpegFailed { effectiveCapture="unavailable";return true }
        if let source=jpeg {
            if let error=source.state.error {
                jpegAvailable=false;jpegFailed=true;effectiveCapture="unavailable"
                backendReason=error;releaseJPEG();publishBackends();return true
            }
            let desired=desiredScrcpySize(),now=monotonic()
            if desiredJPEGMaxSize()==source.maxSize { pendingScrcpySize=nil }
            else if pendingScrcpySize != desired { pendingScrcpySize=desired;scrcpySizeChangedAt=now }
            let resized=pendingScrcpySize != nil && now-scrcpySizeChangedAt>=0.35
            // Keep the producer at the USER cap. Network adaptation only changes
            // local encode pacing/bitrate, never the persistent mirror/cache.
            let requestedFPSChanged=source.fps != flow.targetFPS && backendSettingsAt>0 && now>=backendSettingsAt
            if resized || requestedFPSChanged {
                pendingScrcpySize=nil;backendSettingsAt=0;requestKeyframe(newEpoch: true);releaseJPEG();return false
            }
            guard source.state.ready else { return false }
            if jpegAvailable != true { jpegAvailable=true;effectiveCapture="jpeg";publishBackends() }
            return true
        }
        guard let adb=devices.adb else {
            jpegAvailable=false;jpegFailed=true;effectiveCapture="unavailable"
            backendReason="Android SDK adb is unavailable";publishBackends();return true
        }
        if capture != nil { releaseCapture() }
        backendStarted=monotonic();jpegAvailable=nil;requestKeyframe(newEpoch: true)
        let source=AndroidJPEGSession(adb:adb,serial:id,fps:flow.targetFPS,maxSize:desiredJPEGMaxSize(),network:queue,lifecycle:lifecycle,installation:jpegInstallation)
        jpeg=source;jpegFinish=beginCaptureWork()
        source.onChange={ [weak self,weak source] in guard let self,let source,!self.closed,self.jpeg === source else { return };self.tick() }
        source.start();publishBackends();return false
    }
    private func encodeJPEG() {
        guard !encoding,!sending,!paused,let source=jpeg,source.canEncode(dataSaver:dataSaver,forceKeyframe:forceKeyframe) else { return }
        let now=monotonic()
        guard flow.hasCapacity else { flow.congested(now:now);return }
        // Admit only real encode work, before consuming the latest source slot.
        // No arrival can bypass this cadence or cause an empty catch-up burst.
        guard flow.beginFrame(now:now,maintainCadence:true) else { return }
        encoding=true
        let q=quality,f=fps,key=forceKeyframe,saver=dataSaver,epoch=videoEpoch
        worker.async { [weak self] in
            let start=monotonic(),result=Result{try source.h264(quality:q,fps:f,forceKeyframe:key,dataSaver:saver)}
            guard let self else { return }
            self.queue.async {
                self.encoding=false;self.lastEncodeMS=(monotonic()-start)*1000
                defer { self.reconcileAccessibility();self.reschedule() }
                guard !self.closed,!self.paused,self.jpeg === source,self.videoEpoch==epoch else { return }
                switch result {
                case .success(let frame):
                    guard let frame else { return }
                    if self.lastVideoSize != (frame.width,frame.height) { self.videoEpoch &+= 1;self.forceKeyframe=true }
                    self.deliver(frame,epoch:self.videoEpoch)
                case .failure(let error):
                    self.jpegFailed=true;self.jpegAvailable=false;self.effectiveCapture="unavailable"
                    self.backendReason=error.localizedDescription;self.notifyError(error.localizedDescription)
                    self.releaseJPEG();self.publishBackends()
                }
            }
        }
    }
    private func releaseRaw() {
        guard let old=raw else{return};raw=nil;captureHasFrame=false;rawRetiring=true
        let finish=rawFinish;rawFinish=nil
        old.stop{[weak self] in finish?();self?.rawRetiring=false;self?.reschedule()}
    }
    private func prepareRaw()->Bool {
        if rawRetiring{return false}
        if rawFailed{effectiveCapture="unavailable";return true}
        if let source=raw {
            let state=source.state
            if let error=state.error {
                rawFailed=true;rawAvailable=false;effectiveCapture="unavailable";backendReason=error
                releaseRaw();publishBackends();return true
            }
            let desired=desiredScrcpySize(),now=monotonic()
            if min(EmulatorRawWire.maxEdge,desired.maxSize)==source.maxSize{pendingScrcpySize=nil}
            else if pendingScrcpySize != desired{pendingScrcpySize=desired;scrcpySizeChangedAt=now}
            if pendingScrcpySize != nil && now-scrcpySizeChangedAt>=0.35 {
                pendingScrcpySize=nil;requestKeyframe(newEpoch:true);releaseRaw();return false
            }
            // FPS/quality changes affect only local encoding, not raw capture.
            guard state.ready else{captureHasFrame=false;return false}
            if rawAvailable != true{rawAvailable=true;effectiveCapture="raw";publishBackends()}
            return true
        }
        if capture != nil{releaseCapture()}
        rawAvailable=nil;requestKeyframe(newEpoch:true)
        let source=AndroidRawSession(serial:id,maxSize:desiredScrcpySize().maxSize,network:queue,lifecycle:lifecycle,discovery:rawDiscovery)
        raw=source;rawFinish=beginCaptureWork()
        source.onChange={ [weak self,weak source] in guard let self,let source,!self.closed,self.raw === source else{return};self.tick() }
        source.start();publishBackends();return false
    }
    private func encodeRaw() {
        guard !encoding,!sending,!paused,let source=raw,source.canEncode(dataSaver:dataSaver,forceKeyframe:forceKeyframe) else{return}
        let now=monotonic();guard flow.hasCapacity else{flow.congested(now:now);return}
        guard flow.beginFrame(now:now,maintainCadence:true) else{return};encoding=true
        let q=quality,f=fps,key=forceKeyframe,saver=dataSaver,epoch=videoEpoch
        worker.async{[weak self] in
            let start=monotonic(),result=Result{try source.h264(quality:q,fps:f,forceKeyframe:key,dataSaver:saver)}
            guard let self else{return}
            self.queue.async{
                self.encoding=false;self.lastEncodeMS=(monotonic()-start)*1000
                defer{self.reconcileAccessibility();self.reschedule()}
                guard !self.closed,!self.paused,self.raw === source,self.videoEpoch==epoch else{return}
                switch result {
                case .success(let frame):
                    guard let frame else{return}
                    if self.lastVideoSize != (frame.width,frame.height){self.videoEpoch &+= 1;self.forceKeyframe=true}
                    self.deliver(frame,epoch:self.videoEpoch)
                case .failure(let error):
                    self.rawFailed=true;self.rawAvailable=false;self.effectiveCapture="unavailable";self.backendReason=error.localizedDescription
                    self.notifyError(error.localizedDescription);self.releaseRaw();self.publishBackends()
                }
            }
        }
    }
    private var iosCaptureSnapshot:[String:Any] {
        ["type":"ios_capture","headless":devices.device(id)?.headless as Any? ?? NSNull(),"capture":iosCaptureMode.rawValue,"effective_capture":nativeFailed ? "unavailable":nativeEffective,"reason":nativeReason as Any? ?? NSNull(),"input":iosInputMode.rawValue,"effective_input":iosInputMode == .quartz ? "current":iosInputEffective,"input_reason":iosInputReason as Any? ?? NSNull(),"native_scale":nativeScale.rawValue]
    }
    private func publishIOSCapture() { client.sendJSON(iosCaptureSnapshot) }
    private func releaseNative() {
        releaseIOSInput()
        guard let old=native else{return}
        native=nil;nativeRetiring=true;captureHasFrame=false;nativeSourceSize=(0,0);old.cancel()
        let finish=beginCaptureWork()
        worker.async { [self] in
            old.stop()
            queue.async { self.nativeRetiring=false;finish();self.reschedule() }
        }
    }
    private func encodeNative() {
        guard !nativeFailed,!nativeRetiring,!encoding,!sending,!paused else{return}
        // Never start/reconnect for a device no longer present in inventory.
        guard devices.device(id)?.platform == "ios" else {
            nativeFailed=true;nativeReason="Selected iOS Simulator is unavailable";releaseNative();publishIOSCapture();notifyError(nativeReason!);return
        }
        guard flow.hasCapacity else{flow.congested(now:monotonic());return}
        let admitted=monotonic()
        guard flow.beginFrame(now:admitted,maintainCadence:true) else{return}
        if native==nil { native=makeNative(id);lastNativeGeneration=nil }
        guard let source=native else{return};encoding=true
        let q=quality,f=fps,key=forceKeyframe,saver=dataSaver,epoch=videoEpoch,finish=beginCaptureWork()
        worker.async { [self] in
            let start=monotonic()
            let result=Result{try source.h264(quality:q,fps:f,forceKeyframe:key,dataSaver:saver,scaling:self.nativeScale)}
            queue.async {
                self.encoding=false;self.lastEncodeMS=(monotonic()-start)*1000
                defer{finish();self.reschedule()}
                guard !self.closed,!self.paused,self.native === source,self.videoEpoch==epoch else{return}
                switch result {
                case .success(let video):
                    guard let video else {
                        if source.diagnostics["cached_image_available"] as? Bool != true {self.releaseIOSInput();self.captureHasFrame=false;if self.nativeEffective != "starting" {self.nativeEffective="starting";self.publishIOSCapture()}};return
                    }
                    if self.nativeSourceSize != (video.sourceWidth,video.sourceHeight) {
                        self.releaseIOSInput();self.input.cancel(self.id);self.nativeSourceSize=(video.sourceWidth,video.sourceHeight)
                    }
                    if self.lastNativeGeneration != video.generation {self.requestKeyframe(newEpoch:true);self.lastNativeGeneration=video.generation}
                    if self.nativeEffective != "native" {self.nativeEffective="native";self.publishIOSCapture()}
                    self.deliver(video.frame,epoch:self.videoEpoch)
                case .failure(let error):
                    self.nativeFailed=true;self.nativeReason=error.localizedDescription;self.notifyError(error.localizedDescription);self.releaseNative();self.publishIOSCapture()
                }
            }
        }
    }
    private func notifyError(_ message: String) {
        if lastError != message { lastError = message; client.sendJSON(["type": "capture_error", "message": message]); log("\(id): \(message)") }
    }
    private var canOpenNavigation: Bool {
        !client.isClosed && videoReady && accessibilityStreamReady && supportsEmulatorControls &&
            devices.device(id)?.avd == initialAVD
    }
    private func cancelNavigation() {
        navigationEpoch &+= 1
        navigationSession = nil
    }
    private func navigate(_ data: [String: Any]) {
        if data["action"] as? String == "close" { cancelNavigation(); return }
        guard let request = data["request"] as? Int, (1...Int(Int32.max)).contains(request) else { return }
        func reply(_ error: String?) {
            var value: [String: Any] = ["type": "talkback_result", "request": request, "ok": error == nil]
            if let error { value["message"] = error }
            client.sendJSON(value)
        }
        // Never enqueue a gesture for a future device/frame, or interleave it
        // with a pointer. Ordinary input waits only for the current gesture.
        guard !paused, data.count == 3, let action = TalkBackNavigation.Action(rawValue: data["action"] as? String ?? ""),
              action == .open ? canOpenNavigation : navigationSession != nil else {
            reply("TalkBack navigation requires an active Android emulator. Reopen navigation."); return
        }
        guard !inputBusy, pendingInput.isEmpty, !pointerDown else {
            reply("Finish the current input before using TalkBack navigation."); return
        }
        if action == .open { cancelNavigation() }
        inputBusy = true; navigating = true
        // Never start a delayed touch after the browser gives up (6s). Leave
        // room for the transport's 2s limit and release on cancellation.
        let deadline = monotonic() + 3.5
        let epoch = navigationEpoch, session = navigationSession, finish = beginCaptureWork()
        nativeInputWorker.async { [self] in
            // While sending, only honor cancellation and the deadline. The
            // toolbar owns its original endpoint and coordinates until closed.
            func active() -> Bool {
                queue.sync { navigationEpoch == epoch && !client.isClosed && monotonic() < deadline }
            }
            let result = Result { () -> TalkBackNavigation.Session in
                if let session {
                    try session.perform(action, serial: id, active: active)
                    return session
                }
                guard action == .open, let adb = devices.adb else { throw TalkBackNavigation.Failure.target }
                return try TalkBackNavigation.open(serial: id, adb: adb, discover: rawDiscovery,
                                                   run: accessibilityRun, active: active)
            }
            queue.async { [self] in
                navigating = false; inputBusy = false
                defer { finish(); drainInput() }
                guard !closed, navigationEpoch == epoch else { return }
                switch result {
                case .success(let verified) where action != .open || canOpenNavigation:
                    navigationSession = verified; reply(nil)
                case .failure(let error as TalkBackNavigation.Failure):
                    cancelNavigation(); reply(error.message)
                default:
                    cancelNavigation(); reply(TalkBackNavigation.Failure.target.message)
                }
            }
        }
    }
    private func message(_ data: [String: Any]) {
        guard !closed, let type = data["type"] as? String else { return }
        defer { reconcileAccessibility(); reschedule() }
        if type == "talkback" {
            navigate(data)
        } else if type == "video_ready" {
            guard data["flow"] as? String == "paced-v1" else {
                notifyError("Streaming protocol updated; reload the browser page."); return
            }
            videoReady = true
        } else if type == "video_keyframe" {
            if let epoch = data["epoch"] as? NSNumber, epoch.doubleValue != Double(videoEpoch) { return }
            if data["overloaded"] as? Bool == true { flow.congested(now: monotonic()) }
            // The browser has already discarded its decoder and awaits a NEW
            // epoch. Routine server-side IDRs must not enter this hard path.
            requestKeyframe(newEpoch: true)
        } else if type == "video_feedback" {
            guard let feedback = StreamFeedback(data) else { return }
            _ = flow.feedback(feedback, currentEpoch: videoEpoch, now: monotonic())
        } else if type == "settings" {
            // Browser/capture dimensions are a change hint, never Android's touch
            // space. Replayed settings/decoder notifications must not query ADB.
            if let w=(data["dev_w"] as? NSNumber)?.doubleValue, let h=(data["dev_h"] as? NSNumber)?.doubleValue,
               w.isFinite, h.isFinite, w.rounded()==w, h.rounded()==h, (1...8192).contains(w), (1...8192).contains(h) {
                let next=(Int(w),Int(h))
                if next != inputSizeHint {
                    let known=inputSizeHint.0>0;inputSizeHint=next
                    if known { scrcpy?.invalidatePhysicalSize() }
                }
            }
            let f = (data["fps"] as? NSNumber).flatMap { $0.doubleValue.isFinite ? Int(clamp($0.doubleValue, 1, 60)) : nil }
            let q = (data["quality"] as? NSNumber).flatMap { $0.doubleValue.isFinite ? Int(clamp($0.doubleValue, 1, 95)) : nil }
            if f != nil || q != nil {
                let changed = (f != nil && f != flow.targetFPS) || (q != nil && q != flow.targetQuality)
                flow.settings(fps: f, quality: q, now: monotonic())
                if changed { backendSettingsAt = monotonic() + 0.35 }
            }
            if let value = data["data_saver"] as? Bool, value != dataSaver { dataSaver = value; requestKeyframe() }
            if let value = data["stream_paused"] as? Bool, value != paused {
                paused = value
                if paused {
                    stopAudio()
                    // Cancel in-flight input, not a verified toolbar's target.
                    if data["tab_hidden"] as? Bool == true { navigationEpoch &+= 1 }
                    else { cancelNavigation() }
                } else { resumedAt = monotonic() }
                releaseIOSInput()
                if iosInputMode == .native { if !value {iosInputFailed=false;iosInputReason=nil};iosInputEffective=iosInputFailed ? "unavailable":(value ? "paused":"idle");publishIOSCapture() }
                requestKeyframe(newEpoch: true)
                if isAndroid { resetAndroidCapture() }
                if iosCaptureMode == .native { releaseNative();nativeFailed=false;nativeReason=nil;nativeEffective="starting";publishIOSCapture() }
            }
            if !paused, videoReady, audioViewer != nil, data["stream_paused"] as? Bool == false,
               let revision = data["audio_resume"] as? Int, revision > audioRevision {
                // Reject late opens sent before the pause, even on another socket.
                audioRevision = revision
                client.sendJSON(["type": "audio_ready", "revision": revision])
            }
            if let value = data["accessibility_enabled"] as? Bool { accessibility.update(paneOpen: value, streamActive: value && accessibilityStreamReady, subscription: data["accessibility_subscription"] as? Int) }
        } else {
            guard DeviceInput.supportedTypes.contains(type) else { return }
            if type == "touch_down" { pointerDown = true }
            if type == "touch_up" { pointerDown = false }
            if type == "touch_move", pendingInput.last?["type"] as? String == "touch_move" { pendingInput[pendingInput.count - 1] = data }
            else if pendingInput.count < 128 { pendingInput.append(data) }
            else { client.close(); return }
            drainInput()
        }
    }
    private func releaseIOSInput() {
        // No idle generation churn; only owned/queued input needs invalidation.
        guard nativeIOSInput != nil || (iosInputMode == .native && !pendingInput.isEmpty) else { return }
        pendingInput.removeAll();nativeInputGeneration &+= 1
        guard let old=nativeIOSInput else { return };nativeIOSInput=nil;nativeInputRetiring=true;old.invalidate()
        if !iosInputFailed { iosInputEffective=paused ? "paused":"idle";if !closed {publishIOSCapture()} }
        let finish=beginCaptureWork()
        nativeInputWorker.async {
            let error=old.close()
            self.queue.async {
                defer {self.nativeInputRetiring=false;finish()}
                if let error {
                    log("Native input cleanup: \(error)")
                    if !self.closed {
                        self.iosInputFailed=true;self.iosInputEffective="unavailable";self.iosInputReason=error;self.publishIOSCapture()
                    }
                }
            }
        }
    }
    private func drainInput() {
        guard !inputBusy, !pendingInput.isEmpty, !closed else { return }
        inputBusy = true; let data = pendingInput.removeFirst()
        let completion: ([String: Any]?) -> Void = { [weak self] response in
            guard let self else { return }
            self.queue.async {
                self.inputBusy = false
                if let response, !self.closed { self.client.sendJSON(response) }
                self.drainInput()
            }
        }
        if physicalAndroid && (devices.device(id) == nil || !["touch_down","touch_move","touch_up","tap","drag","accessibility_swipe","key","text","home","back","menu","app_switcher"].contains(data["type"] as? String ?? "")) {
            completion(["type":"input_error","message":"Device unavailable or control unsupported on physical Android"]);return
        }
        let action=data["type"] as? String ?? ""
        // Dispatch from authoritative mode, never from a missing on-screen
        // window. Discovery recovers headless state before stream admission.
        let headlessAction=devices.device(id)?.platform == "ios" && devices.device(id)?.headless == true
            && ["rotate","shake"].contains(action)
        if iosInputMode == .native || headlessAction {
            guard !paused,videoReady,captureHasFrame,lastError==nil,!iosInputFailed,!nativeInputRetiring,devices.device(id)?.platform == "ios" else {
                releaseIOSInput();completion(["type":"input_error","message":iosInputReason ?? (nativeInputRetiring ? "Native input is finishing previous cleanup" : "Native input requires an active, ready iOS stream")]);return
            }
            // Preserve windowed actions exactly. Headless actions use their own
            // device-scoped route on this stream input worker, never host focus.
            if !headlessAction && ["appearance","rotate","shake"].contains(action) {
                guard data["type"] as? String == "appearance" || devices.window(id) != nil else { completion(["type":"input_error","message":"Rotate and Shake require a visible Simulator window"]);return }
                releaseIOSInput();input.perform(data,id:id,completion:completion);return
            }
            let size: NativeInputGeometry?
            if iosCaptureMode == .native { size=NativeInputGeometry(nativeSourceSize.0,nativeSourceSize.1) }
            else if let geometry,let current=devices.window(id),current.id==geometry.id,current.crop==geometry.crop,current.bounds.size==geometry.bounds.size {
                size=NativeInputGeometry(Int(geometry.crop.width),Int(geometry.crop.height))
            } else { size=nil }
            guard let size else { releaseIOSInput();completion(["type":"input_error","message":"Native input is waiting for current display geometry"]);return }
            let source: NativeIOSInput
            if let active=nativeIOSInput { source=active }
            else { source=NativeIOSInput(id:id,makeTransport:makeNativeInput);nativeIOSInput=source }
            let generation=nativeInputGeneration,finish=beginCaptureWork()
            nativeInputWorker.async {
                let result=Result {
                    if headlessAction { try source.performAction { try self.headlessIOSControl(action,self.id,size,$0) } }
                    else { try source.perform(data,geometry:size) }
                },failure=source.failure,connected=source.connected
                self.queue.async {
                    defer { finish() }
                    guard !self.closed,self.nativeIOSInput === source,self.nativeInputGeneration==generation else { completion(nil);return }
                    if let failure {
                        self.iosInputFailed=true;self.iosInputEffective="unavailable";self.iosInputReason=failure
                        self.releaseIOSInput();self.publishIOSCapture()
                    } else if connected,self.iosInputEffective != "native" { self.iosInputEffective="native";self.publishIOSCapture() }
                    switch result { case .success:completion(nil);case .failure(let error):completion(["type":"input_error","message":error.localizedDescription]) }
                }
            };return
        }
        if iosCaptureMode == .native && ["touch_down","touch_move","touch_up","tap","drag","accessibility_swipe"].contains(data["type"] as? String ?? "") {
            guard !paused,captureHasFrame,lastError==nil,let window=devices.window(id),nativeSourceSize.0>0,nativeSourceSize.1>0,
                  window.landscape == (nativeSourceSize.0>nativeSourceSize.1),
                  abs(window.crop.width/window.crop.height-Double(nativeSourceSize.0)/Double(nativeSourceSize.1))<0.08 else {
                input.cancel(id);completion(["type":"input_error","message":"Native video needs a matching visible Simulator window for touch input"]);return
            }
        }
        if isAndroid {
            guard !paused, backendResolved, effectiveInput != "unavailable", captureHasFrame, lastError == nil else { completion(["type":"input_error","message":backendReason ?? "Android stream is not ready"]);return }
            if effectiveInput == "scrcpy", data["type"] as? String != "appearance", !(data["type"] as? String == "rotate" && effectiveCapture == "current"), let source=scrcpy {
                nativeInputWorker.async { [weak self] in
                    do {
                        if try source.perform(data) { completion(nil) }
                        else if self?.physicalAndroid == true { completion(["type":"input_error","message":"Unsupported physical-device control"]) }
                        else { self?.input.perform(data,id:self?.id ?? "",completion:completion) }
                    } catch {completion(["type":"input_error","message":error.localizedDescription])}
                };return
            }
        }
        if data["type"] as? String == "rotate", let source=scrcpy {
            // The emulator-skin command is asynchronous: query only AFTER it
            // completes, not before rotation has actually changed the display.
            let legacyInput=input, deviceID=id
            nativeInputWorker.async {
                source.cancelGesture()
                legacyInput.perform(data, id:deviceID) { response in
                    source.invalidatePhysicalSize(); completion(response)
                }
            };return
        }
        guard !physicalAndroid else { completion(["type":"input_error","message":"Physical Android input connection unavailable"]);return }
        input.perform(data, id:id, completion:completion)
    }
    func stop(completion: @escaping () -> Void = {}) {
        if !closed {
            closed = true; cancelNavigation(); stopAudio(); accessibility.stop()
            timer?.cancel(); timer = nil; pendingInput.removeAll(); releaseIOSInput(); input.cancel(id); releaseAndroid(); releaseJPEG(); releaseRaw(); releaseNative(); releaseCapture(); onClose?(); onClose = nil
        }
        // Await only this device's capture work, including an in-flight configure.
        // Other simulator captures do not delay or get stopped by this request.
        captureLifecycle.notify(queue: queue, execute: completion)
    }
}
