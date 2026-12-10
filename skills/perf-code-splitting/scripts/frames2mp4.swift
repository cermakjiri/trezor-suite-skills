// Encodes the JPEG frames cdp-evidence.mjs streamed (Chromium without Page.startScreenRecording, e.g. Electron 44)
// into an H.264 mp4 with AVFoundation, each frame shown until the next one arrived: no ffmpeg on this Mac.
//   frames2mp4 <dir>/frames.txt <out.mp4>
// frames.txt lines are `<epoch seconds> <file>` in arrival order, ending with `<epoch seconds> END`.
// evidence.sh compiles it once per OUT; run it with the sandbox off (VideoToolbox is blocked inside).
import AVFoundation
import Foundation
import ImageIO

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(("FATAL: " + message + "\n").data(using: .utf8)!)
    exit(1)
}

let args = CommandLine.arguments
guard args.count == 3 else { fail("usage: frames2mp4 <frames.txt> <out.mp4>") }
let listURL = URL(fileURLWithPath: args[1])
let dir = listURL.deletingLastPathComponent()
let outURL = URL(fileURLWithPath: args[2])

guard let text = try? String(contentsOf: listURL, encoding: .utf8) else { fail("cannot read \(listURL.path)") }
var frames: [(at: Double, name: String)] = []
var end: Double?
for line in text.split(separator: "\n") {
    let parts = line.split(separator: " ", maxSplits: 1)
    guard parts.count == 2, let at = Double(parts[0]) else { continue }
    if parts[1] == "END" { end = at } else { frames.append((at, String(parts[1]))) }
}
guard let first = frames.first else { fail("no frames: the page never painted (window hidden or minimised?)") }

func load(_ name: String) -> CGImage? {
    guard let source = CGImageSourceCreateWithURL(dir.appendingPathComponent(name) as CFURL, nil) else { return nil }
    return CGImageSourceCreateImageAtIndex(source, 0, nil)
}
guard let firstImage = load(first.name) else { fail("cannot decode \(first.name)") }
// H.264 needs even dimensions.
let width = firstImage.width & ~1
let height = firstImage.height & ~1

try? FileManager.default.removeItem(at: outURL)
guard let writer = try? AVAssetWriter(outputURL: outURL, fileType: .mp4) else { fail("cannot create \(outURL.path)") }
let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
    AVVideoCodecKey: AVVideoCodecType.h264,
    AVVideoWidthKey: width,
    AVVideoHeightKey: height,
])
input.expectsMediaDataInRealTime = false
let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
    kCVPixelBufferWidthKey as String: width,
    kCVPixelBufferHeightKey as String: height,
])
writer.add(input)
guard writer.startWriting() else { fail("writer: \(writer.error?.localizedDescription ?? "unknown error")") }
writer.startSession(atSourceTime: .zero)

let timescale: CMTimeScale = 600
var lastTick: Int64 = -1
func append(_ image: CGImage, at seconds: Double) {
    // Presentation times must strictly increase.
    let tick = max(Int64((seconds * Double(timescale)).rounded()), lastTick + 1)
    while !input.isReadyForMoreMediaData { usleep(2_000) }
    var buffer: CVPixelBuffer?
    guard let pool = adaptor.pixelBufferPool,
          CVPixelBufferPoolCreatePixelBuffer(nil, pool, &buffer) == kCVReturnSuccess,
          let pixels = buffer else { fail("no pixel buffer") }
    CVPixelBufferLockBaseAddress(pixels, [])
    let context = CGContext(
        data: CVPixelBufferGetBaseAddress(pixels),
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: CVPixelBufferGetBytesPerRow(pixels),
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
    )
    context?.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    CVPixelBufferUnlockBaseAddress(pixels, [])
    guard adaptor.append(pixels, withPresentationTime: CMTime(value: tick, timescale: timescale)) else {
        fail("append: \(writer.error?.localizedDescription ?? "unknown error")")
    }
    lastTick = tick
}

var lastImage = firstImage
for frame in frames {
    guard let image = frame.name == first.name ? firstImage : load(frame.name) else { continue }
    append(image, at: frame.at - first.at)
    lastImage = image
}
// Hold the last frame until the recording stopped, so the final state stays on screen.
let stop = max(end ?? frames.last!.at, frames.last!.at + 1) - first.at
append(lastImage, at: stop)

input.markAsFinished()
let done = DispatchSemaphore(value: 0)
writer.finishWriting { done.signal() }
done.wait()
guard writer.status == .completed else { fail("finish: \(writer.error?.localizedDescription ?? "unknown error")") }
print(String(format: "%d frames, %.1f s, %dx%d", frames.count, stop, width, height))
