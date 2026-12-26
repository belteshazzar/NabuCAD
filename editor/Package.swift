// swift-tools-version: 5.9
//
// NabuEditor — a code editor view for iOS and macOS: syntax highlighting, line numbers, inline
// diagnostics, completion with snippets, bracket handling, per-document undo and the system find bar.
// It knows nothing about NabuCAD: the app supplies the language (a JavaScript subset is built in),
// the completion entries and the diagnostics.
import PackageDescription

let package = Package(
    name: "NabuEditor",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [
        .library(name: "NabuEditor", targets: ["NabuEditor"]),
    ],
    targets: [
        .target(name: "NabuEditor"),
        .executableTarget(name: "NabuEditorDemo", dependencies: ["NabuEditor"]),
        .testTarget(name: "NabuEditorTests", dependencies: ["NabuEditor"]),
    ]
)
