import XCTest
@testable import HumanChat

final class EditDiffTests: XCTestCase {
    func testFirstCharacter() {
        XCTAssertEqual(TextDiff.diff(old: "", new: "h"), EditDiff(at: 0, del: 0, ins: "h"))
    }

    func testAppend() {
        XCTAssertEqual(TextDiff.diff(old: "hel", new: "hello"), EditDiff(at: 3, del: 0, ins: "lo"))
    }

    func testDeleteCharacter() {
        XCTAssertEqual(TextDiff.diff(old: "hello", new: "helo"), EditDiff(at: 3, del: 1, ins: ""))
    }

    func testReplaceSelection() {
        XCTAssertEqual(TextDiff.diff(old: "hello world", new: "hello there"), EditDiff(at: 6, del: 5, ins: "there"))
    }

    func testPrepend() {
        XCTAssertEqual(TextDiff.diff(old: "world", new: "hello world"), EditDiff(at: 0, del: 0, ins: "hello "))
    }

    func testNoChange() {
        let diff = TextDiff.diff(old: "same", new: "same")
        XCTAssertTrue(diff.isEmpty)
        XCTAssertEqual(TextDiff.apply(diff, to: "same"), "same")
    }

    func testUTF16OffsetsForEmoji() {
        // "a😀b" is 4 UTF-16 units: a(1) + 😀(2) + b(1).
        let diff = TextDiff.diff(old: "a😀b", new: "a😀c")
        XCTAssertEqual(diff, EditDiff(at: 3, del: 1, ins: "c"))
        XCTAssertEqual(TextDiff.apply(diff, to: "a😀b"), "a😀c")
    }

    func testInsertEmojiAfterAscii() {
        let diff = TextDiff.diff(old: "hi", new: "hi😀")
        XCTAssertEqual(diff, EditDiff(at: 2, del: 0, ins: "😀"))
        XCTAssertEqual(TextDiff.apply(diff, to: "hi"), "hi😀")
    }

    func testRoundTripTypingAndEditing() {
        var draft = ""
        var previous = ""
        let keystrokes = ["H", "He", "Hel", "Hell", "Hello", "Hello ", "Hello w", "Hello wo", "Hello wor", "Hello worl", "Hello world"]
        for next in keystrokes {
            let diff = TextDiff.diff(old: previous, new: next)
            draft = TextDiff.apply(diff, to: draft) ?? "<invalid>"
            XCTAssertEqual(draft, next)
            previous = next
        }
        for next in ["Hello word", "Hello world!", "Hallo world!", "Hallo world", "Hallo"] {
            let diff = TextDiff.diff(old: previous, new: next)
            draft = TextDiff.apply(diff, to: draft) ?? "<invalid>"
            XCTAssertEqual(draft, next)
            previous = next
        }
    }

    func testApplyRejectsInvalidRange() {
        XCTAssertNil(TextDiff.apply(EditDiff(at: 99, del: 1, ins: "x"), to: "short"))
        XCTAssertNil(TextDiff.apply(EditDiff(at: -1, del: 0, ins: "x"), to: "short"))
    }
}

final class Base64URLTests: XCTestCase {
    func testRoundTrip() {
        let samples = ["", "a", "ab", "abc", "abcd", "hello world", "{\"challenge\":\"abc+/=\"}"]
        for sample in samples {
            let data = Data(sample.utf8)
            let encoded = Base64URL.encode(data)
            XCTAssertFalse(encoded.contains("+"))
            XCTAssertFalse(encoded.contains("/"))
            XCTAssertFalse(encoded.contains("="))
            XCTAssertEqual(Base64URL.decode(encoded), data)
        }
    }

    func testDecodeAcceptsPaddedAndUnpadded() {
        XCTAssertEqual(Base64URL.decode("YQ"), Data("a".utf8))
        XCTAssertEqual(Base64URL.decode("YQ=="), Data("a".utf8))
        XCTAssertEqual(Base64URL.decode("YWI"), Data("ab".utf8))
        XCTAssertNil(Base64URL.decode("!!!not base64!!!"))
    }

    func testKnownVector() {
        XCTAssertEqual(Base64URL.encode(Data([0xFB, 0xFF, 0xFE])), "-__-")
        XCTAssertEqual(Base64URL.decode("-__-"), Data([0xFB, 0xFF, 0xFE]))
    }
}

final class WireTests: XCTestCase {
    func testEditFrameEncodingMatchesWorkerContract() throws {
        let encoded = try XCTUnwrap(Wire.encode(EditFrame(at: 2, del: 1, ins: "x")))
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(encoded.utf8)) as? [String: Any])
        XCTAssertEqual(object["type"] as? String, "edit")
        XCTAssertEqual(object["at"] as? Int, 2)
        XCTAssertEqual(object["del"] as? Int, 1)
        XCTAssertEqual(object["ins"] as? String, "x")
    }

    func testSendAndFinalFrames() throws {
        let send = try XCTUnwrap(Wire.encode(SendFrame(text: "hi")))
        let sendObject = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(send.utf8)) as? [String: Any])
        XCTAssertEqual(sendObject.count, 2)
        XCTAssertEqual(sendObject["type"] as? String, "send")
        XCTAssertEqual(sendObject["text"] as? String, "hi")
        let final = try XCTUnwrap(Wire.encode(FinalFrame(text: "done")))
        let finalObject = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(final.utf8)) as? [String: Any])
        XCTAssertEqual(finalObject.count, 2)
        XCTAssertEqual(finalObject["type"] as? String, "final")
        XCTAssertEqual(finalObject["text"] as? String, "done")
    }

    func testDecodesChatReadyFrame() throws {
        let json = """
        {"type":"ready","mode":"chat","room":"lounge","you":{"id":"h1","name":"Calm Otter 123","status":"proven","standing":25,"freshUntil":9999999999000,"fresh":true},"messages":[{"id":1,"room":"lounge","author":"h2","name":"Brave Fox 321","text":"hello","at":1767225300000}]}
        """
        let frame = try XCTUnwrap(Wire.decode(WSFrame.self, from: json))
        XCTAssertEqual(frame.type, "ready")
        XCTAssertEqual(frame.room, "lounge")
        XCTAssertEqual(frame.you?.id, "h1")
        XCTAssertEqual(frame.you?.standing, 25)
        XCTAssertEqual(frame.messages?.count, 1)
        XCTAssertEqual(frame.messages?.first?.text, "hello")
    }

    func testDecodesInterviewDoneAndErrorFrames() throws {
        let done = try XCTUnwrap(Wire.decode(WSFrame.self, from: #"{"type":"done","admitted":false,"reason":"busy","busy":true}"#))
        XCTAssertEqual(done.admitted, false)
        XCTAssertEqual(done.reason, "busy")
        XCTAssertEqual(done.busy, true)
        let error = try XCTUnwrap(Wire.decode(WSFrame.self, from: #"{"type":"error","code":"fresh_required"}"#))
        XCTAssertEqual(error.code, "fresh_required")
    }
}
