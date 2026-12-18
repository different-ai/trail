import Foundation
import ScreenCaptureKit
import VideoToolbox

private func fail(_ message: String, code: Int32 = 1) -> Never {
    fputs("\(message)\n", stderr)
    exit(code)
}

private func check(_ status: OSStatus, _ operation: String) {
    if status != noErr { fail("\(operation) failed (\(status))") }
}

// Store Annex B access units, not raw pixels. Each ring slot opens with a
// decoder configuration and an IDR, so even the active slot is exportable.
private final class Ring {
    let directory: URL
    let slots: Int
    var index = 0
    var file: FileHandle?

    init(_ directory: URL, _ slots: Int) {
        self.directory = directory
        self.slots = slots
    }

    func write(_ sample: CMSampleBuffer, rotate: Bool) throws {
        guard let format = sample.formatDescription, let block = sample.dataBuffer else {
            fail("Missing H.264 sample")
        }
        var data = Data()
        let prefix: [UInt8] = [0, 0, 0, 1]
        if rotate {
            var count = 0
            var lengthSize: Int32 = 0
            check(CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, parameterSetIndex: 0,
                parameterSetPointerOut: nil, parameterSetSizeOut: nil,
                parameterSetCountOut: &count, nalUnitHeaderLengthOut: &lengthSize), "Read H.264 format")
            guard lengthSize == 4 else { fail("Unexpected H.264 length field") }
            for i in 0..<count {
                var bytes: UnsafePointer<UInt8>?
                var length = 0
                check(CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, parameterSetIndex: i,
                    parameterSetPointerOut: &bytes, parameterSetSizeOut: &length,
                    parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil), "Read H.264 parameters")
                guard let bytes else { fail("Missing H.264 parameters") }
                data.append(contentsOf: prefix)
                data.append(bytes, count: length)
            }
        }

        // VideoToolbox prefixes each NAL with its big-endian byte count.
        var offset = data.count
        let length = CMBlockBufferGetDataLength(block)
        data.count += length
        data.withUnsafeMutableBytes { (bytes: UnsafeMutableRawBufferPointer) in
            check(CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: length,
                destination: bytes.baseAddress!.advanced(by: offset)), "Read H.264 frame")
            while offset + 4 <= bytes.count {
                let n = Int(UInt32(bigEndian: bytes.loadUnaligned(fromByteOffset: offset, as: UInt32.self)))
                guard n > 0 && offset + 4 + n <= bytes.count else { fail("Invalid H.264 frame") }
                bytes.storeBytes(of: UInt32(1).bigEndian, toByteOffset: offset, as: UInt32.self)
                offset += 4 + n
            }
        }
        if rotate {
            try file?.close()
            let url = directory.appendingPathComponent(String(format: "seg-%04d.h264", index))
            try data.write(to: url, options: .atomic)
            file = try FileHandle(forWritingTo: url)
            try file?.seekToEnd()
            index = (index + 1) % slots
        } else {
            try file?.write(contentsOf: data)
        }
    }
}

private final class DisplayCapture: NSObject, SCStreamOutput, SCStreamDelegate {
    let queue = DispatchQueue(label: "trail.capture", autoreleaseFrequency: .workItem)
    let ring: Ring
    let fps: Int
    let segmentFrames: Int
    var stream: SCStream?
    var encoder: VTCompressionSession?
    var timer: DispatchSourceTimer?
    var latest: CVPixelBuffer?
    var frame = 0

    init(directory: URL, slots: Int, fps: Int, seconds: Int) {
        self.ring = Ring(directory, slots)
        self.fps = fps
        self.segmentFrames = fps * seconds
    }

    func start(_ display: SCDisplay, maxWidth: Int) async throws {
        try FileManager.default.createDirectory(at: ring.directory, withIntermediateDirectories: true)
        let filter = SCContentFilter(display: display, excludingWindows: [])
        let config = SCStreamConfiguration()
        let pixels = CGDisplayCopyDisplayMode(display.displayID)?.pixelWidth ?? display.width
        config.width = min(maxWidth, pixels) & ~1
        config.height = max(2, Int((Double(config.width * display.height) / Double(display.width * 2)).rounded()) * 2)
        config.minimumFrameInterval = CMTime(value: 1, timescale: Int32(fps))
        config.queueDepth = 3
        config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        config.showsCursor = true
        config.capturesAudio = false

        let spec = [kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true] as CFDictionary
        check(VTCompressionSessionCreate(allocator: nil, width: Int32(config.width), height: Int32(config.height),
            codecType: kCMVideoCodecType_H264, encoderSpecification: spec, imageBufferAttributes: nil,
            compressedDataAllocator: nil, outputCallback: nil, refcon: nil,
            compressionSessionOut: &encoder), "Create hardware H.264 encoder")
        guard let encoder else { fail("No hardware encoder") }
        let settings: [CFString: Any] = [
            kVTCompressionPropertyKey_RealTime: true,
            kVTCompressionPropertyKey_AllowFrameReordering: false,
            kVTCompressionPropertyKey_ExpectedFrameRate: fps,
            kVTCompressionPropertyKey_MaxKeyFrameInterval: 2 * fps,
            kVTCompressionPropertyKey_Quality: 0.55,
        ]
        check(VTSessionSetProperties(encoder, propertyDictionary: settings as CFDictionary), "Configure H.264")
        check(VTCompressionSessionPrepareToEncodeFrames(encoder), "Prepare H.264")
        let capture = SCStream(filter: filter, configuration: config, delegate: self)
        self.stream = capture
        try capture.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        try await capture.startCapture()

        // ScreenCaptureKit is change-driven. Sample the newest surface on a
        // steady clock so a quiet desktop still has a real-time timeline.
        let clock = DispatchSource.makeTimerSource(queue: queue)
        clock.schedule(deadline: .now(), repeating: .nanoseconds(1_000_000_000 / fps))
        clock.setEventHandler { [weak self] in self?.encode() }
        self.timer = clock
        clock.resume()
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sample.isValid,
              let info = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
                as? [[SCStreamFrameInfo: Any]],
              let raw = info.first?[.status] as? Int, let status = SCFrameStatus(rawValue: raw) else { return }
        switch status {
        case .complete, .started: latest = sample.imageBuffer
        case .idle: break
        default: latest = nil
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        fail(error.localizedDescription, code: 75)
    }

    func encode() {
        guard let latest, let encoder else { return }
        let rotate = frame % segmentFrames == 0
        let options = rotate ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary : nil
        let pts = CMTime(value: Int64(frame), timescale: Int32(fps))
        let duration = CMTime(value: 1, timescale: Int32(fps))
        let status = VTCompressionSessionEncodeFrame(encoder, imageBuffer: latest,
            presentationTimeStamp: pts, duration: duration, frameProperties: options,
            infoFlagsOut: nil) { [ring] result, flags, sample in
                check(result, "Encode H.264")
                guard let sample, !flags.contains(.frameDropped) else { fail("Encoder dropped a frame", code: 75) }
                do { try ring.write(sample, rotate: rotate) }
                catch { fail("Write recording: \(error.localizedDescription)") }
            }
        check(status, "Submit H.264 frame")
        frame += 1
    }
}

private func topology() -> [String] {
    var ids = [CGDirectDisplayID](repeating: 0, count: 32)
    var count: UInt32 = 0
    guard CGGetActiveDisplayList(UInt32(ids.count), &ids, &count) == .success else { return [] }
    return ids.prefix(Int(count)).map { "\($0):\(CGDisplayPixelsWide($0))x\(CGDisplayPixelsHigh($0))" }
}

@main
private struct Recorder {
    static func main() async {
        let args = CommandLine.arguments
        guard args.count == 7, let fps = Int(args[2]), fps > 0, let width = Int(args[3]), width >= 2,
              let seconds = Int(args[4]), seconds > 0, let slots = Int(args[5]), slots > 0 else {
            fail("Expected: directory fps width seconds slots screen")
        }
        let parent = getppid()
        do {
            let initial = topology()
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            let displays = content.displays.sorted { a, b in
                let main = CGMainDisplayID()
                if a.displayID == main || b.displayID == main { return a.displayID == main && b.displayID != main }
                return a.displayID < b.displayID
            }
            let selected = displays.indices.filter { args[6] == "all" || args[6] == String($0) }
            guard !selected.isEmpty else { fail("Screen \(args[6]) not found (\(displays.count) available)") }
            var captures: [DisplayCapture] = []
            for index in selected {
                let directory = URL(fileURLWithPath: args[1]).appendingPathComponent("screen-\(index)")
                let capture = DisplayCapture(directory: directory, slots: slots, fps: fps, seconds: seconds)
                try await capture.start(displays[index], maxWidth: width)
                captures.append(capture)
            }
            print(selected)
            fflush(stdout)
            while getppid() == parent {
                try await Task.sleep(nanoseconds: 5_000_000_000)
                if topology() != initial { exit(75) }
                withExtendedLifetime(captures) {}
            }
        } catch {
            fail(error.localizedDescription)
        }
    }
}
