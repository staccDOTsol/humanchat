import SwiftUI
import UIKit

/// Design tokens lifted from `public/style.css` (`:root` variables and type scale).
enum Theme {
    static let bg = Color(hex: 0x0B0F14)
    static let panel = Color(hex: 0x121923)
    static let line = Color(hex: 0x263241)
    static let text = Color(hex: 0xE8EEF5)
    static let muted = Color(hex: 0x9FB0C3)
    static let accent = Color(hex: 0x4ADE80)
    static let accentInk = Color(hex: 0x04130A)
    static let danger = Color(hex: 0xFCA5A5)
    static let focus = Color(hex: 0x93C5FD)

    static let radius: CGFloat = 14

    static let h1 = Font.system(size: 28, weight: .bold)
    static let question = Font.system(size: 24, weight: .bold)
    static let body = Font.system(size: 17)
    static let lead = Font.system(size: 17)
    static let status = Font.system(size: 16)
    static let label = Font.system(size: 15, weight: .regular)
    static let pill = Font.system(size: 14.5, weight: .regular)
    static let primaryButton = Font.system(size: 17.8, weight: .bold)
    static let secondaryButton = Font.system(size: 15.3, weight: .regular)
    static let score = Font.system(size: 32, weight: .heavy).monospacedDigit()
    static let scoreLabel = Font.system(size: 12, weight: .regular)
    static let messageName = Font.system(size: 14, weight: .semibold)
    static let flag = Font.system(size: 13.3, weight: .regular)

    static let uiBg = UIColor(hex: 0x0B0F14)
    static let uiPanel = UIColor(hex: 0x121923)
    static let uiLine = UIColor(hex: 0x263241)
    static let uiText = UIColor(hex: 0xE8EEF5)
    static let uiMuted = UIColor(hex: 0x9FB0C3)
    static let uiAccent = UIColor(hex: 0x4ADE80)
    static let uiDanger = UIColor(hex: 0xFCA5A5)
}

extension Color {
    init(hex: UInt32, alpha: Double = 1) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255.0,
            green: Double((hex >> 8) & 0xFF) / 255.0,
            blue: Double(hex & 0xFF) / 255.0,
            opacity: alpha
        )
    }
}

extension UIColor {
    convenience init(hex: UInt32, alpha: CGFloat = 1) {
        self.init(
            red: CGFloat((hex >> 16) & 0xFF) / 255.0,
            green: CGFloat((hex >> 8) & 0xFF) / 255.0,
            blue: CGFloat(hex & 0xFF) / 255.0,
            alpha: alpha
        )
    }
}
