// STL and 3MF from built parts, written by the core (byte for byte the web app's export), no NabuCore needed.
//
//     let printable = result.parts.filter { !$0.ghost && !$0.hidden }
//     let stl = try NabuExport.stl(printable)        // one binary solid, Z up
//     let threeMF = try NabuExport.threeMF(printable) // named, coloured objects, Z up
import CNabuCore
import Foundation

public enum NabuExport {
    /// Binary STL of every part given, as one solid. Coordinates are Z up, as slicers expect.
    public static func stl(_ parts: [NabuPart]) throws -> Data { try write(parts, nabu_write_stl) }

    /// 3MF with each part a named object in its colour (what Prusa, Bambu, Orca and Cura read). Z up.
    public static func threeMF(_ parts: [NabuPart]) throws -> Data { try write(parts, nabu_write_3mf) }

    private typealias Writer = (UnsafePointer<CNabuCore.NabuPart>?, Int, UnsafeMutablePointer<Int>?, UnsafeMutablePointer<UnsafePointer<CChar>?>?) -> UnsafeMutableRawPointer?

    private static func write(_ parts: [NabuPart], _ writer: Writer) throws -> Data {
        guard !parts.isEmpty else { throw NabuArchiveError(message: "Nothing to export: no visible, non-ghost parts") }
        var error: UnsafePointer<CChar>?
        var length = 0
        let buffer: UnsafeMutableRawPointer? = withCParts(parts) { cParts in
            cParts.withUnsafeBufferPointer { writer($0.baseAddress, $0.count, &length, &error) }
        }
        guard let buffer else { throw NabuArchiveError(message: error.map { String(cString: $0) } ?? "cannot write the file") }
        defer { nabu_buffer_free(buffer) }
        return Data(bytes: buffer, count: length)
    }

    /// The C view of the parts, with every string and buffer pinned while `body` runs.
    static func withCParts<R>(_ parts: [NabuPart], _ body: ([CNabuCore.NabuPart]) -> R) -> R {
        let names = parts.map { strdup($0.name)! }, colors = parts.map { strdup($0.color)! }
        defer { names.forEach { free($0) }; colors.forEach { free($0) } }
        func recurse(_ i: Int, _ acc: [CNabuCore.NabuPart]) -> R {
            if i == parts.count { return body(acc) }
            let p = parts[i]
            return p.positions.withUnsafeBufferPointer { pos in
                p.indices.withUnsafeBufferPointer { idx in
                    recurse(i + 1, acc + [CNabuCore.NabuPart(
                        name: UnsafePointer(names[i]), named: p.named ? 1 : 0, color: UnsafePointer(colors[i]),
                        ghost: p.ghost ? 1 : 0, hidden: p.hidden ? 1 : 0,
                        positions: pos.baseAddress, n_verts: p.positions.count / 3,
                        indices: idx.baseAddress, n_tris: p.indices.count / 3, volume: p.volume)])
                }
            }
        }
        return recurse(0, [])
    }
}
