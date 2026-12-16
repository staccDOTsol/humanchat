import AVFoundation
import SwiftUI
import UIKit

/// Renders one feed part according to `MimeDecoder`. Unknown MIME types are never dropped:
/// they show the MIME label, byte size and a readable text or hex preview.
struct PostPartView: View {
    let part: PostPart

    var body: some View {
        switch MimeDecoder.decode(part) {
        case .text(let value):
            Text(value)
                .font(Theme.body)
                .foregroundStyle(Theme.text)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        case .markdown(let value):
            if let attributed = try? AttributedString(markdown: value) {
                Text(attributed)
                    .font(Theme.body)
                    .foregroundStyle(Theme.text)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                Text(value)
                    .font(Theme.body)
                    .foregroundStyle(Theme.text)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        case .json(let value):
            Text(value)
                .font(.system(size: 13, weight: .regular, design: .monospaced))
                .foregroundStyle(Theme.text)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.bg.opacity(0.6))
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.line, lineWidth: 1))
        case .imageData(let data):
            if let image = UIImage(data: data) {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .frame(maxWidth: 240, maxHeight: 240, alignment: .leading)
                    .clipShape(RoundedRectangle(cornerRadius: 10))
                    .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.line, lineWidth: 1))
            } else {
                fallbackCard(mime: MimeDecoder.normalize(part.mime), bytes: data.count, note: "Image could not be decoded")
            }
        case .imageURL(let url):
            AsyncImage(url: url) { phase in
                switch phase {
                case .success(let image):
                    image
                        .resizable()
                        .scaledToFit()
                        .frame(maxWidth: 240, maxHeight: 240, alignment: .leading)
                        .clipShape(RoundedRectangle(cornerRadius: 10))
                        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.line, lineWidth: 1))
                case .failure:
                    fallbackCard(mime: MimeDecoder.normalize(part.mime), bytes: 0, note: "Image unavailable")
                case .empty:
                    ProgressView()
                        .tint(Theme.accent)
                        .frame(minWidth: 44, minHeight: 44)
                @unknown default:
                    fallbackCard(mime: MimeDecoder.normalize(part.mime), bytes: 0, note: "Image unavailable")
                }
            }
        case .audioURL(let url):
            MediaPlaybackView(source: .url(url), kindLabel: "Audio")
        case .videoURL(let url):
            MediaPlaybackView(source: .url(url), kindLabel: "Video")
        case .audioData(let data):
            MediaPlaybackView(source: .data(data, mime: part.mime), kindLabel: "Audio")
        case .videoData(let data):
            MediaPlaybackView(source: .data(data, mime: part.mime), kindLabel: "Video")
        case .unknown(let mime, let byteCount, let preview, let isHex):
            VStack(alignment: .leading, spacing: 4) {
                Text("\(mime.isEmpty ? "unknown" : mime) · \(byteCount) bytes")
                    .font(.system(size: 12, weight: .semibold, design: .monospaced))
                    .foregroundStyle(Theme.muted)
                Text(preview)
                    .font(.system(size: 13, weight: .regular, design: isHex ? .monospaced : .default))
                    .foregroundStyle(Theme.text)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
            .padding(8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.bg.opacity(0.5))
            .clipShape(RoundedRectangle(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.line, lineWidth: 1))
        }
    }

    private func fallbackCard(mime: String, bytes: Int, note: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("\(mime.isEmpty ? "unknown" : mime) · \(bytes) bytes")
                .font(.system(size: 12, weight: .semibold, design: .monospaced))
                .foregroundStyle(Theme.muted)
            Text(note)
                .font(.system(size: 13))
                .foregroundStyle(Theme.text)
        }
        .padding(8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.bg.opacity(0.5))
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.line, lineWidth: 1))
    }
}

private enum MediaSource {
    case url(URL)
    case data(Data, mime: String)
}

/// Minimal AVPlayer play control for audio/video parts (URL or base64-written temp file).
private struct MediaPlaybackView: View {
    let source: MediaSource
    let kindLabel: String

    @State private var player: AVPlayer?
    @State private var isPlaying = false
    @State private var failed = false

    var body: some View {
        HStack(spacing: 10) {
            Button(action: toggle) {
                Text(isPlaying ? "Pause" : "Play")
                    .font(Theme.secondaryButton)
                    .foregroundStyle(Theme.text)
                    .padding(.horizontal, 14)
                    .frame(minWidth: 72, minHeight: 44)
                    .background(Theme.bg.opacity(0.6))
                    .clipShape(RoundedRectangle(cornerRadius: Theme.radius))
                    .overlay(RoundedRectangle(cornerRadius: Theme.radius).stroke(Theme.line, lineWidth: 1))
            }
            .buttonStyle(PressStyle())
            .disabled(failed)
            .accessibilityLabel(isPlaying ? "Pause" : "Play")
            .accessibilityIdentifier("part-play")
            Text(kindLabel)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(Theme.muted)
            if failed {
                Text("Could not play")
                    .font(.system(size: 12))
                    .foregroundStyle(Theme.danger)
            }
        }
    }

    private func toggle() {
        if player == nil {
            guard let url = resolveURL() else {
                failed = true
                return
            }
            player = AVPlayer(url: url)
        }
        guard let player else { return }
        if isPlaying {
            player.pause()
            isPlaying = false
        } else {
            player.play()
            isPlaying = true
        }
    }

    private func resolveURL() -> URL? {
        switch source {
        case .url(let url):
            return url
        case .data(let data, let mime):
            let ext = MimeDecoder.fileExtension(forMime: mime)
            let url = FileManager.default.temporaryDirectory
                .appendingPathComponent("humanchat-media-\(UUID().uuidString).\(ext)")
            do {
                try data.write(to: url, options: .atomic)
                return url
            } catch {
                return nil
            }
        }
    }
}
