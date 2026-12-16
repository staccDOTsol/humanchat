import XCTest
@testable import HumanChat

final class MimeDecoderTests: XCTestCase {
    func testTextAndMarkdownParts() {
        XCTAssertEqual(
            MimeDecoder.decode(mime: "text/plain; charset=utf-8", content: "hello"),
            .text("hello")
        )
        XCTAssertEqual(
            MimeDecoder.decode(mime: "TEXT/MARKDOWN", content: "**bold**"),
            .markdown("**bold**")
        )
        XCTAssertEqual(
            MimeDecoder.decode(mime: "text/csv", content: "a,b\n1,2"),
            .text("a,b\n1,2")
        )
    }

    func testJSONAndPlusJSONArePrettyPrinted() {
        guard case .json(let pretty) = MimeDecoder.decode(mime: "application/json", content: #"{"b":2,"a":1}"#) else {
            return XCTFail("expected json kind")
        }
        XCTAssertTrue(pretty.contains("\n"), "pretty JSON should have line breaks: \(pretty)")
        XCTAssertTrue(pretty.contains("\"a\""))
        XCTAssertTrue(pretty.contains("\"b\""))

        guard case .json(let plusPretty) = MimeDecoder.decode(mime: "application/activity+json", content: #"{"x":true}"#) else {
            return XCTFail("expected +json kind")
        }
        XCTAssertTrue(plusPretty.contains("\"x\""))
    }

    func testImageBase64DataURLAndURL() {
        let bytes = Data([0x89, 0x50, 0x4E, 0x47])
        let base64 = bytes.base64EncodedString()
        XCTAssertEqual(
            MimeDecoder.decode(mime: "image/png", content: base64),
            .imageData(bytes)
        )
        XCTAssertEqual(
            MimeDecoder.decode(mime: "image/png", content: "data:image/png;base64,\(base64)"),
            .imageData(bytes)
        )
        XCTAssertEqual(
            MimeDecoder.decode(mime: "image/jpeg", content: "https://example.com/a.jpg"),
            .imageURL(URL(string: "https://example.com/a.jpg")!)
        )
    }

    func testAudioAndVideoKinds() {
        let bytes = Data("sound".utf8)
        let base64 = bytes.base64EncodedString()
        XCTAssertEqual(
            MimeDecoder.decode(mime: "audio/mpeg", content: "https://example.com/a.mp3"),
            .audioURL(URL(string: "https://example.com/a.mp3")!)
        )
        XCTAssertEqual(
            MimeDecoder.decode(mime: "audio/mpeg", content: base64),
            .audioData(bytes)
        )
        XCTAssertEqual(
            MimeDecoder.decode(mime: "video/mp4", content: "http://example.com/a.mp4"),
            .videoURL(URL(string: "http://example.com/a.mp4")!)
        )
        XCTAssertEqual(
            MimeDecoder.decode(mime: "video/mp4", content: base64),
            .videoData(bytes)
        )
    }

    func testUnknownMimeShowsReadableTextOrHexPreview() {
        let text = "secret hello"
        let textBase64 = Data(text.utf8).base64EncodedString()
        let decodedText = MimeDecoder.decode(mime: "application/x-custom; vendor=1", content: textBase64)
        XCTAssertEqual(
            decodedText,
            .unknown(
                mime: "application/x-custom",
                byteCount: Data(text.utf8).count,
                preview: text,
                isHex: false
            )
        )

        let binary = Data([0xDE, 0xAD, 0xBE, 0xEF])
        let decodedBinary = MimeDecoder.decode(mime: "application/octet-stream", content: binary.base64EncodedString())
        guard case .unknown(let mime, let byteCount, let preview, let isHex) = decodedBinary else {
            return XCTFail("expected unknown kind")
        }
        XCTAssertEqual(mime, "application/octet-stream")
        XCTAssertEqual(byteCount, 4)
        XCTAssertTrue(isHex)
        XCTAssertEqual(preview, "de ad be ef")
    }

    func testUnknownMimeWithoutBase64FallsBackToHexOfRawBytes() {
        let decoded = MimeDecoder.decode(mime: "x-thing", content: "not base64!")
        guard case .unknown(let mime, let byteCount, let preview, let isHex) = decoded else {
            return XCTFail("expected unknown kind")
        }
        XCTAssertEqual(mime, "x-thing")
        XCTAssertEqual(byteCount, Data("not base64!".utf8).count)
        XCTAssertTrue(isHex)
        XCTAssertTrue(preview.hasPrefix("6e 6f 74"))
    }
}
