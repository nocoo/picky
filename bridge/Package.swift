// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "PickyBridge",
    platforms: [
        .macOS(.v15),
    ],
    products: [
        .library(name: "BridgeCore", targets: ["BridgeCore"]),
        .executable(name: "PickyBridge", targets: ["PickyBridge"]),
    ],
    targets: [
        .target(
            name: "BridgeCore",
            path: "Sources/BridgeCore"
        ),
        .executableTarget(
            name: "PickyBridge",
            dependencies: ["BridgeCore"],
            path: "Sources/PickyBridge"
        ),
        .testTarget(
            name: "BridgeCoreTests",
            dependencies: ["BridgeCore"],
            path: "Tests/BridgeCoreTests"
        ),
    ]
)
