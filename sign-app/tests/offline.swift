import Foundation
import CryptoKit

nonisolated var files: FileManager { .default }
let signer = URL(fileURLWithPath: CommandLine.arguments[1]).path
let caller = [
    "APPLE_TEAM_ID": "ABCDEFGHIJ",
    "APP_PROFILE": #"{"app":"slopwake","executable":"slopwake","identifier":"dev.uinaf.slopwake","architectures":["arm64","x86_64"],"resources":["PkgInfo","Resources/AppIcon.icns","Resources/Assets.car"],"archive":"slopwake-{version}-macos-universal.zip"}"#,
    "UNSIGNED_SHA256": String(repeating: "a", count: 64),
    "ARTIFACT_ID": "123", "RELEASE_VERSION": "1.2.3",
    "GITHUB_REPOSITORY": "uinaf/slopwake", "GITHUB_EVENT_NAME": "push",
    "GITHUB_REF": "refs/heads/main",
    "GITHUB_WORKFLOW_REF": "uinaf/slopwake/.github/workflows/release.yml@refs/heads/main",
]
let contents = "slopwake.app/Contents/"
let executable = contents + "MacOS/slopwake"
let resources = ["PkgInfo", "Resources/AppIcon.icns", "Resources/Assets.car"]
let archive = "payload/unsigned.zip"

struct Failure: Error { let reason: String }

func run(_ tool: String, _ args: [String], changing: [String: String] = [:],
         reject: String? = nil) throws {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: tool)
    process.arguments = args
    var env = caller
    if args == ["prepare"] {
        let bytes = try Data(contentsOf: URL(fileURLWithPath: archive))
        env["UNSIGNED_SHA256"] = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    }
    process.environment = env.merging(changing) { _, new in new }
    let errors = Pipe()
    process.standardError = errors
    try process.run()
    let message = String(decoding: errors.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    process.waitUntilExit()
    guard process.terminationReason == .exit, process.terminationStatus == (reject == nil ? 0 : 1),
          reject.map({ message.contains($0) }) ?? true else {
        throw Failure(reason: "\(args) \(changing): expected \(reject ?? "success"), got \(process.terminationStatus) \(message)")
    }
}

func writePlist(_ changes: [String: String] = [:]) throws {
    let info = [
        "CFBundleIdentifier": "dev.uinaf.slopwake", "CFBundleExecutable": "slopwake",
        "CFBundlePackageType": "APPL", "CFBundleShortVersionString": "1.2.3",
        "CFBundleVersion": "123",
    ].merging(changes) { _, new in new }
    try PropertyListSerialization.data(fromPropertyList: info, format: .binary, options: 0)
        .write(to: URL(fileURLWithPath: contents + "Info.plist"))
}

func duplicateEntry() throws {
    // Rename both ZIP headers without changing their lengths or the file CRC.
    let alias = contents + "PkgCopy"
    try files.copyItem(atPath: contents + "PkgInfo", toPath: alias)
    try run("/usr/bin/zip", ["-q", archive, alias])
    let url = URL(fileURLWithPath: archive)
    var bytes = try Data(contentsOf: url)
    for _ in 0..<2 {
        guard let range = bytes.range(of: Data(alias.utf8)) else { throw Failure(reason: alias) }
        bytes.replaceSubrange(range, with: (contents + "PkgInfo").utf8)
    }
    try bytes.write(to: url)
}

func prepare(_ name: String, reject: String? = nil, duplicate: Bool = false,
             changing: [String: String] = [:],
             mutate: () throws -> Void = {}) throws {
    print("prepare: \(name)")
    try files.copyItem(atPath: "original", toPath: "slopwake.app")
    try files.createDirectory(atPath: "payload", withIntermediateDirectories: false)
    try mutate()
    try run("/usr/bin/ditto", ["-c", "-k", "--keepParent", "slopwake.app", archive])
    if duplicate { try duplicateEntry() }
    try run(signer, ["prepare"], changing: changing, reject: reject)
    if reject == nil {
        let paths = try files.subpathsOfDirectory(atPath: "slopwake.app")
        guard try Set(files.subpathsOfDirectory(atPath: "stage/slopwake.app")) == Set(paths) else {
            throw Failure(reason: "Unexpected staged paths")
        }
        for path in [executable, contents + "Info.plist"] + resources.map({ contents + $0 }) {
            let staged = "stage/" + path
            let attributes = try files.attributesOfItem(atPath: staged)
            guard attributes[.type] as? FileAttributeType == .typeRegular,
                  attributes[.posixPermissions] as? Int == (path == executable ? 0o755 : 0o644),
                  try Data(contentsOf: URL(fileURLWithPath: staged)) == Data(contentsOf: URL(fileURLWithPath: path))
            else { throw Failure(reason: "Wrong type, permissions or bytes: \(path)") }
        }
    }
    for path in ["slopwake.app", "payload", "stage"] where files.fileExists(atPath: path) {
        try files.removeItem(atPath: path)
    }
}

func test() throws {
    let root = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try files.createDirectory(at: root, withIntermediateDirectories: false)
    let previous = files.currentDirectoryPath
    defer {
        files.changeCurrentDirectoryPath(previous)
        try? files.removeItem(at: root)
    }
    guard files.changeCurrentDirectoryPath(root.path) else { throw Failure(reason: root.path) }
    umask(0o022)
    try run(signer, ["inputs"])
    try run(signer, ["inputs"], changing: ["APPLE_TEAM_ID": "invalid"], reject: "Unexpected app profile")
    for (from, to) in [("dev.uinaf.slopwake", "invalid/id"), ("Resources/Assets.car", "../Assets.car"),
                       ("x86_64", "unknown"),
                       ("slopwake-{version}", "../slopwake-{version}")] {
        try run(signer, ["inputs"], changing: ["APP_PROFILE": caller["APP_PROFILE"]!.replacingOccurrences(of: from, with: to)],
                reject: "Unexpected app profile")
    }
    let manual = ["GITHUB_EVENT_NAME": "workflow_dispatch"]
    try run(signer, ["inputs"], changing: manual)
    for (key, value) in [("GITHUB_REPOSITORY", "uinaf/other"), ("GITHUB_EVENT_NAME", "pull_request"),
                         ("GITHUB_REF", "refs/heads/dev"), ("GITHUB_REF", "refs/tags/v1.2.3"), ("GITHUB_REF", "refs/tags/main"),
                         ("GITHUB_WORKFLOW_REF", "other.yml"),
                         ("GITHUB_WORKFLOW_REF", "uinaf/slopwake/.github/workflows/release.yml@refs/heads/dev")] {
        try run(signer, ["inputs"], changing: [key: value], reject: "Unexpected caller")
        try run(signer, ["inputs"], changing: manual.merging([key: value]) { _, new in new }, reject: "Unexpected caller")
    }
    for change in [["ARTIFACT_ID": "1,2"], ["ARTIFACT_ID": "0"], ["RELEASE_VERSION": "01.2.3"],
                   ["RELEASE_VERSION": "1.2.3-beta"]] {
        try run(signer, ["inputs"], changing: change, reject: "stable release version")
    }

    for directory in ["MacOS", "Resources"] {
        try files.createDirectory(atPath: contents + directory, withIntermediateDirectories: true)
    }
    try "int main(void) { return 0; }".write(toFile: "main.c", atomically: true, encoding: .utf8)
    try run("/usr/bin/clang", ["-arch", "arm64", "-arch", "x86_64", "main.c", "-o", executable])
    try files.setAttributes([.posixPermissions: 0o600], ofItemAtPath: executable)
    try writePlist()
    for path in resources {
        let data = path == "PkgInfo" ? Data("APPL????".utf8) : Data(path.utf8) + Data([0, 255])
        try data.write(to: URL(fileURLWithPath: contents + path))
    }
    try files.moveItem(atPath: "slopwake.app", toPath: "original")
    try prepare("universal")
    let reversed = caller["APP_PROFILE"]!.replacingOccurrences(
        of: #""arm64","x86_64""#, with: #""x86_64","arm64""#)
    guard reversed != caller["APP_PROFILE"] else { throw Failure(reason: "Expected two slices") }
    try prepare("universal, Intel first", changing: ["APP_PROFILE": reversed])
    for invalid in ["[]", #"["arm64","arm64"]"#, #"["x86_64","arm64","x86_64"]"#] {
        let profile = reversed.replacingOccurrences(of: #"["x86_64","arm64"]"#, with: invalid)
        try run(signer, ["inputs"], changing: ["APP_PROFILE": profile], reject: "Unexpected app profile")
    }
    let invalidPath = "Unexpected ZIP path"
    try prepare("link", reject: invalidPath) {
        try files.removeItem(atPath: contents + "PkgInfo")
        try files.createSymbolicLink(atPath: contents + "PkgInfo", withDestinationPath: "Info.plist")
    }
    try prepare("unexpected path", reject: invalidPath) {
        try files.copyItem(atPath: executable, toPath: contents + "MacOS/helper")
    }
    try prepare("duplicate", reject: invalidPath, duplicate: true)
    try prepare("disguised executable", reject: "Unexpected nested code") {
        try files.removeItem(atPath: contents + "Resources/Assets.car")
        try files.copyItem(atPath: executable, toPath: contents + "Resources/Assets.car")
    }
    for (key, value) in ["CFBundleIdentifier": "other", "CFBundleExecutable": "other",
                         "CFBundlePackageType": "BNDL", "CFBundleShortVersionString": "1.2.4"] {
        try prepare(key, reject: "Info.plist") { try writePlist([key: value]) }
    }
    try prepare("thin", reject: "arm64 and x86_64") {
        try run("/usr/bin/lipo", [executable, "-thin", "arm64", "-output", "thin"])
        try files.removeItem(atPath: executable)
        try files.moveItem(atPath: "thin", toPath: executable)
    }
    for path in resources {
        try prepare("missing \(path)", reject: "Incomplete app") {
            try files.removeItem(atPath: contents + path)
        }
    }
    try prepare("empty Assets.car", reject: "Empty resource") {
        try Data().write(to: URL(fileURLWithPath: contents + "Resources/Assets.car"))
    }
    let dotfiles = [
        "GITHUB_REPOSITORY": "altaywtf/dotfiles",
        "GITHUB_WORKFLOW_REF": "altaywtf/dotfiles/.github/workflows/verify.yml@refs/heads/main",
        "APP_PROFILE": #"{"app":"Dotfiles","executable":"dotfiles","identifier":"dev.uinaf.dotfiles","architectures":["arm64"],"resources":["Resources/AppIcon.icns"],"archive":"dotfiles-{version}-macos-arm64.zip"}"#,
    ]
    try run(signer, ["inputs"], changing: dotfiles)
    try files.moveItem(atPath: "original", toPath: "slopwake.app")
    try writePlist(["CFBundleIdentifier": "dev.uinaf.dotfiles", "CFBundleExecutable": "dotfiles"])
    try files.removeItem(atPath: contents + "PkgInfo")
    try files.removeItem(atPath: contents + "Resources/Assets.car")
    try run("/usr/bin/lipo", [executable, "-thin", "arm64", "-output", contents + "MacOS/dotfiles"])
    try files.removeItem(atPath: executable)
    try files.moveItem(atPath: "slopwake.app", toPath: "Dotfiles.app")
    try files.createDirectory(atPath: "payload", withIntermediateDirectories: false)
    try run("/usr/bin/ditto", ["-c", "-k", "--keepParent", "Dotfiles.app", archive])
    try run(signer, ["prepare"], changing: dotfiles.merging(["UNSIGNED_SHA256": caller["UNSIGNED_SHA256"]!]) { _, new in new },
            reject: "Artifact digest mismatch")
    try run(signer, ["prepare"], reject: invalidPath)
    try run(signer, ["prepare"], changing: dotfiles)
    try files.removeItem(atPath: "stage")
    try files.removeItem(atPath: archive)
    let other = [
        "GITHUB_REPOSITORY": "example/another",
        "GITHUB_WORKFLOW_REF": "example/another/.github/workflows/publish.yml@refs/heads/main",
        "APPLE_TEAM_ID": "OTHER12345",
        "APP_PROFILE": #"{"app":"Other App","executable":"tool","identifier":"org.example.tool","architectures":["arm64"],"resources":["Resources/en.lproj/Localizable.strings"],"archive":"other-{version}.zip","folder":{"name":"Download","files":["NOTICE"]}}"#,
    ]
    let base = "Download/Other App.app/Contents/"
    try files.createDirectory(atPath: base + "Resources/en.lproj", withIntermediateDirectories: true)
    try files.createDirectory(atPath: base + "MacOS", withIntermediateDirectories: true)
    try files.copyItem(atPath: "Dotfiles.app/Contents/MacOS/dotfiles", toPath: base + "MacOS/tool")
    let info = ["CFBundleIdentifier": "org.example.tool", "CFBundleExecutable": "tool",
                "CFBundlePackageType": "APPL", "CFBundleShortVersionString": "1.2.3"]
    try PropertyListSerialization.data(fromPropertyList: info, format: .binary, options: 0)
        .write(to: URL(fileURLWithPath: base + "Info.plist"))
    for file in ["Download/NOTICE", base + "Resources/en.lproj/Localizable.strings"] {
        try Data("text".utf8).write(to: URL(fileURLWithPath: file))
    }
    try run("/usr/bin/ditto", ["-c", "-k", "--keepParent", "Download", archive])
    try run(signer, ["prepare"], changing: other)
}

do {
    try test()
} catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
