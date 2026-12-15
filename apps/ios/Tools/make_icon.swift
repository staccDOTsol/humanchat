#!/usr/bin/env swift
// Generates the 1024x1024 humanchat app icon. Run from the ios/ folder:
//   swift Tools/make_icon.swift HumanChat/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon.png
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let outputPath = CommandLine.arguments.count > 1
    ? CommandLine.arguments[1]
    : "HumanChat/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon.png"

let size = 1024
let space = CGColorSpace(name: CGColorSpace.sRGB)!
guard let ctx = CGContext(
    data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
    space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
) else { fatalError("no context") }

func rgb(_ hex: UInt32) -> CGColor {
    CGColor(
        red: CGFloat((hex >> 16) & 0xFF) / 255.0,
        green: CGFloat((hex >> 8) & 0xFF) / 255.0,
        blue: CGFloat(hex & 0xFF) / 255.0,
        alpha: 1.0
    )
}

let bg = rgb(0x0B0F14)
let panel = rgb(0x121923)
let line = rgb(0x263241)
let accent = rgb(0x4ADE80)
let ink = rgb(0x04130A)

// Background
ctx.setFillColor(bg)
ctx.fill(CGRect(x: 0, y: 0, width: size, height: size))

// Soft glow behind the bubble
ctx.saveGState()
let colors = [rgb(0x4ADE80).copy(alpha: 0.18)!, rgb(0x0B0F14).copy(alpha: 0.0)!] as CFArray
if let gradient = CGGradient(colorsSpace: space, colors: colors, locations: [0.0, 1.0]) {
    ctx.drawRadialGradient(
        gradient,
        startCenter: CGPoint(x: 470, y: 500), startRadius: 30,
        endCenter: CGPoint(x: 470, y: 500), endRadius: 520,
        options: []
    )
}
ctx.restoreGState()

func bubblePath(rect: CGRect, radius: CGFloat, tail: [CGPoint]) -> CGPath {
    let path = CGMutablePath()
    path.addRoundedRect(in: rect, cornerWidth: radius, cornerHeight: radius)
    path.move(to: tail[0])
    path.addLine(to: tail[1])
    path.addLine(to: tail[2])
    path.closeSubpath()
    return path
}

// Back bubble (muted)
let backRect = CGRect(x: 392, y: 548, width: 420, height: 280)
let backTail = [CGPoint(x: 700, y: 575), CGPoint(x: 790, y: 480), CGPoint(x: 630, y: 560)]
let backPath = bubblePath(rect: backRect, radius: 104, tail: backTail)
ctx.addPath(backPath)
ctx.setFillColor(panel)
ctx.fillPath()
ctx.addPath(backPath)
ctx.setStrokeColor(line)
ctx.setLineWidth(10)
ctx.setLineJoin(.round)
ctx.strokePath()

// Small dots in back bubble
ctx.setFillColor(line)
for x in [548.0, 602.0, 656.0] {
    ctx.fillEllipse(in: CGRect(x: x - 16, y: 668, width: 32, height: 32))
}

// Front bubble (accent)
let frontRect = CGRect(x: 190, y: 280, width: 560, height: 380)
let frontTail = [CGPoint(x: 300, y: 310), CGPoint(x: 220, y: 196), CGPoint(x: 420, y: 296)]
let frontPath = bubblePath(rect: frontRect, radius: 132, tail: frontTail)
ctx.addPath(frontPath)
ctx.setFillColor(accent)
ctx.fillPath()

// Two humans inside the front bubble (head + shoulders)
func person(centerX: CGFloat, headY: CGFloat, scale: CGFloat) {
    ctx.setFillColor(ink)
    let headR: CGFloat = 44 * scale
    ctx.fillEllipse(in: CGRect(x: centerX - headR, y: headY - headR, width: headR * 2, height: headR * 2))
    let bodyW: CGFloat = 132 * scale
    let bodyH: CGFloat = 96 * scale
    let bodyRect = CGRect(x: centerX - bodyW / 2, y: (headY - 44 * scale - 30 * scale) - bodyH, width: bodyW, height: bodyH)
    let body = CGPath(roundedRect: bodyRect, cornerWidth: bodyW / 2, cornerHeight: bodyW / 2, transform: nil)
    ctx.addPath(body)
    ctx.fillPath()
}

person(centerX: 380, headY: 520, scale: 1.0)
person(centerX: 560, headY: 520, scale: 1.0)

// Clip the shoulders to the bubble interior by re-drawing the bubble outline as a clean edge
ctx.saveGState()
ctx.addPath(CGPath(roundedRect: frontRect, cornerWidth: 132, cornerHeight: 132, transform: nil))
ctx.setStrokeColor(accent)
ctx.setLineWidth(14)
ctx.strokePath()
ctx.restoreGState()

guard let image = ctx.makeImage() else { fatalError("no image") }
let url = URL(fileURLWithPath: outputPath)
guard let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else {
    fatalError("no destination")
}
CGImageDestinationAddImage(dest, image, nil)
guard CGImageDestinationFinalize(dest) else { fatalError("write failed") }
print("wrote \(outputPath)")
