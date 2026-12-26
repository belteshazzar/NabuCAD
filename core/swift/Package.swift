// swift-tools-version: 5.9
//
// NabuCAD — the modelling core (lamassu-js + Manifold + the NabuCAD API) for Swift on macOS and iOS.
//
// The C library arrives as NabuCore.xcframework, built from the CMake project one level up by
// ./build-xcframework.sh (macOS arm64, iOS arm64, iOS simulator arm64). The Swift target wraps the C
// API in include/nabucad.h: build a project, read back parts as mesh buffers, messages with their
// script lines, annotations and the printer profile.
import PackageDescription

let package = Package(
    name: "NabuCAD",
    platforms: [.macOS(.v13), .iOS(.v16)],
    products: [
        .library(name: "NabuCAD", targets: ["NabuCAD"]),
    ],
    targets: [
        .binaryTarget(name: "CNabuCore", path: "NabuCore.xcframework"),
        .target(name: "NabuCAD", dependencies: ["CNabuCore"], linkerSettings: [.linkedLibrary("c++")]),
        .testTarget(name: "NabuCADTests", dependencies: ["NabuCAD"]),
    ],
    cxxLanguageStandard: .cxx17
)
