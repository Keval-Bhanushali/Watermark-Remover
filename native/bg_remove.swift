import Foundation
import Vision
import CoreImage
import AppKit

guard CommandLine.arguments.count >= 3 else {
    fputs("Usage: bg-remove <input> <output.png>\n", stderr)
    exit(1)
}

let inUrl = URL(fileURLWithPath: CommandLine.arguments[1])
let outUrl = URL(fileURLWithPath: CommandLine.arguments[2])

guard let ciInput = CIImage(contentsOf: inUrl) else {
    fputs("Failed to read input image\n", stderr)
    exit(2)
}

let handler = VNImageRequestHandler(ciImage: ciInput, options: [:])
let request = VNGenerateForegroundInstanceMaskRequest()

do {
    try handler.perform([request])
    guard let result = request.results?.first else {
        fputs("No foreground subject detected\n", stderr)
        exit(3)
    }

    let maskBuffer = try result.generateScaledMaskForImage(forInstances: result.allInstances, from: handler)
    let maskImage = CIImage(cvPixelBuffer: maskBuffer)
    let clearBg = CIImage(color: CIColor(red: 0, green: 0, blue: 0, alpha: 0)).cropped(to: ciInput.extent)

    guard let blend = CIFilter(name: "CIBlendWithMask", parameters: [
        kCIInputImageKey: ciInput,
        kCIInputBackgroundImageKey: clearBg,
        kCIInputMaskImageKey: maskImage
    ]), let output = blend.outputImage else {
        fputs("Failed to apply alpha mask\n", stderr)
        exit(4)
    }

    let ctx = CIContext()
    guard let cgOut = ctx.createCGImage(output, from: ciInput.extent) else {
        fputs("Failed to render CGImage\n", stderr)
        exit(5)
    }

    let rep = NSBitmapImageRep(cgImage: cgOut)
    guard let pngData = rep.representation(using: .png, properties: [:]) else {
        fputs("Failed to encode PNG\n", stderr)
        exit(6)
    }

    try pngData.write(to: outUrl)
} catch {
    fputs("Vision error: \(error.localizedDescription)\n", stderr)
    exit(7)
}
