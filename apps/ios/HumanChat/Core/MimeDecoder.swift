import Foundation

/// The rendered kind chosen for a feed part from its MIME type and content.
enum DecodedPart: Equatable {
    case text(String)
    case markdown(String)
    case json(String)
    case imageData(Data)
    case imageURL(URL)
    case audioData(Data)
    case audioURL(URL)
    case videoData(Data)
    case videoURL(URL)
    case unknown(mime: String, byteCount: Int, preview: String, isHex: Bool)
}

/// Pure MIME dispatch and preview decoding shared by `PostPartView` and unit tests.
enum MimeDecoder {
    static func normalize(_ rawMime: String) -> String {
        let trimmed = rawMime.trimmingCharacters(in: .whitespacesAndNewlines)
        let base = trimmed.split(separator: ";", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? trimmed
        return base.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    static func decode(_ part: PostPart) -> DecodedPart {
        decode(mime: part.mime, content: part.content)
    }

    static func decode(mime rawMime: String, content: String) -> DecodedPart {
        let mime = normalize(rawMime)
        let trimmed = content.trimmingCharacters(in: .whitespacesAndNewlines)

        if mime.hasPrefix("text/") {
            if mime == "text/markdown" || mime == "text/x-markdown" {
                return .markdown(content)
            }
            return .text(content)
        }

        if mime == "application/json" || mime.hasSuffix("+json") {
            return .json(prettyJSON(content))
        }

        if mime.hasPrefix("image/") {
            if let url = httpURL(trimmed) { return .imageURL(url) }
            if let data = decodeContentData(content) { return .imageData(data) }
            return unknownKind(mime: mime, content: content)
        }

        if mime.hasPrefix("audio/") {
            if let url = httpURL(trimmed) { return .audioURL(url) }
            if let data = decodeContentData(content) { return .audioData(data) }
            return unknownKind(mime: mime, content: content)
        }

        if mime.hasPrefix("video/") {
            if let url = httpURL(trimmed) { return .videoURL(url) }
            if let data = decodeContentData(content) { return .videoData(data) }
            return unknownKind(mime: mime, content: content)
        }

        return unknownKind(mime: mime, content: content)
    }

    // MARK: - Helpers

    private static func httpURL(_ value: String) -> URL? {
        guard let url = URL(string: value),
              let scheme = url.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"),
              url.host != nil else { return nil }
        return url
    }

    /// Accepts raw base64 (standard or URL-safe, whitespace tolerated) and `data:` URLs.
    static func decodeContentData(_ content: String) -> Data? {
        let trimmed = content.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.lowercased().hasPrefix("data:") {
            guard let comma = trimmed.firstIndex(of: ",") else { return nil }
            let afterScheme = trimmed.index(trimmed.startIndex, offsetBy: 5)
            guard afterScheme <= comma else { return nil }
            let header = String(trimmed[afterScheme..<comma]).lowercased()
            let payload = String(trimmed[trimmed.index(after: comma)...])
            if header.contains(";base64") {
                return decodeBase64(payload)
            }
            let decoded = payload.removingPercentEncoding ?? payload
            return decoded.data(using: .utf8)
        }
        return decodeBase64(trimmed)
    }

    private static func decodeBase64(_ raw: String) -> Data? {
        var cleaned = raw.filter { !$0.isWhitespace }
        guard !cleaned.isEmpty else { return nil }
        cleaned = cleaned
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let remainder = cleaned.count % 4
        if remainder > 0 {
            cleaned += String(repeating: "=", count: 4 - remainder)
        }
        return Data(base64Encoded: cleaned)
    }

    private static func prettyJSON(_ content: String) -> String {
        let data = Data(content.utf8)
        guard let object = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) else {
            return content
        }
        guard let pretty = try? JSONSerialization.data(
            withJSONObject: object,
            options: [.prettyPrinted, .sortedKeys]
        ), let text = String(data: pretty, encoding: .utf8) else {
            return content
        }
        return text
    }

    static func hexPreview(_ data: Data, limit: Int = 32) -> String {
        data.prefix(limit).map { String(format: "%02x", $0) }.joined(separator: " ")
    }

    private static func unknownKind(mime: String, content: String) -> DecodedPart {
        let decoded = decodeContentData(content)
        let data = decoded ?? Data(content.utf8)
        if let decoded, let text = String(data: decoded, encoding: .utf8) {
            return .unknown(mime: mime, byteCount: data.count, preview: text, isHex: false)
        }
        return .unknown(mime: mime, byteCount: data.count, preview: hexPreview(data), isHex: true)
    }

    /// File extension used when a media part is written to a temporary file for `AVPlayer`.
    static func fileExtension(forMime rawMime: String) -> String {
        let mime = normalize(rawMime)
        switch mime {
        case "audio/mpeg", "audio/mp3": return "mp3"
        case "audio/mp4", "audio/aac", "audio/m4a": return "m4a"
        case "audio/wav", "audio/x-wav": return "wav"
        case "audio/ogg": return "ogg"
        case "video/mp4": return "mp4"
        case "video/quicktime": return "mov"
        case "video/webm": return "webm"
        default:
            let subtype = mime.split(separator: "/").last.map(String.init) ?? "dat"
            let safe = subtype.filter { $0.isLetter || $0.isNumber }
            return safe.isEmpty ? "dat" : safe.lowercased()
        }
    }
}
