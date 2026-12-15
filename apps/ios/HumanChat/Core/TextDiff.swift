import Foundation

/// One streamed edit, in UTF-16 code units so offsets match the browser's `String` indices and
/// the Worker's `applyEdit`/`rebuild` (see `docs/API.md`, WebSocket `edit` frames).
struct EditDiff: Equatable {
    let at: Int
    let del: Int
    let ins: String

    var isEmpty: Bool { del == 0 && ins.isEmpty }
}

enum TextDiff {
    /// Same result as `diffOf(oldText, newText)` in `public/app.js`.
    static func diff(old: String, new: String) -> EditDiff {
        let a = Array(old.utf16)
        let b = Array(new.utf16)
        let oldLen = a.count
        let newLen = b.count

        var start = 0
        while start < oldLen && start < newLen && a[start] == b[start] { start += 1 }

        var oldEnd = oldLen
        var newEnd = newLen
        while oldEnd > start && newEnd > start && a[oldEnd - 1] == b[newEnd - 1] {
            oldEnd -= 1
            newEnd -= 1
        }

        let inserted = Array(b[start..<newEnd])
        let ins = String(utf16CodeUnits: inserted, count: inserted.count)
        return EditDiff(at: start, del: oldEnd - start, ins: ins)
    }

    /// Applies an edit the way the server rebuilds a draft. Returns nil when the range is invalid.
    static func apply(_ diff: EditDiff, to text: String) -> String? {
        let units = Array(text.utf16)
        guard diff.at >= 0, diff.del >= 0, diff.at + diff.del <= units.count else { return nil }
        let insUnits = Array(diff.ins.utf16)
        let next = Array(units[0..<diff.at]) + insUnits + Array(units[(diff.at + diff.del)...])
        return String(utf16CodeUnits: next, count: next.count)
    }
}
