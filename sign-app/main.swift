import CryptoKit
import Foundation

struct Failure: Error {
    let message: String
    init(_ message: String) { self.message = message }
}

func required(_ name: String) throws -> String {
    guard let value = ProcessInfo.processInfo.environment[name], !value.isEmpty else {
        throw Failure("Missing \(name)")
    }
    return value
}

@discardableResult
func run(_ tool: String, _ arguments: [String], stderr: Bool = false, limit: Int = 1 << 20) throws -> Data {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: tool)
    process.arguments = arguments
    process.environment = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LC_ALL": "C"]
    process.environment?["DEVELOPER_DIR"] = ProcessInfo.processInfo.environment["DEVELOPER_DIR"]
    process.standardInput = FileHandle.nullDevice
    let pipe = Pipe()
    process.standardOutput = pipe
    process.standardError = stderr ? pipe : FileHandle.nullDevice
    try process.run()
    var output = Data()
    while let chunk = try pipe.fileHandleForReading.read(upToCount: 65536), !chunk.isEmpty {
        guard chunk.count <= limit - output.count else {
            try pipe.fileHandleForReading.close()
            if process.isRunning { process.terminate() }
            process.waitUntilExit()
            throw Failure("Command exceeded output limit")
        }
        output.append(chunk)
    }
    process.waitUntilExit()
    guard process.terminationStatus == 0 else {
        throw Failure("\(URL(fileURLWithPath: tool).lastPathComponent) failed (\(process.terminationStatus))")
    }
    return output
}

func digest(_ file: String) throws -> String {
    let data = try Data(contentsOf: URL(fileURLWithPath: file), options: .mappedIfSafe)
    return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

nonisolated let profile: Profile = {
    do { return try Profile.load() }
    catch {
        let message = (error as? Failure)?.message ?? "Invalid app profile"
        FileHandle.standardError.write(Data("\(message)\n".utf8))
        exit(1)
    }
}()
nonisolated var app: String { "stage/" + profile.path }
nonisolated let distribution = "apple-codesign-0.29.0-macos-universal"

func installSigner() throws {
    let archive = "stage/tool.tar.gz"
    for attempt in 0...3 {
        let status = try run("/usr/bin/curl", [
            "-q", "--location", "--proto", "=https", "--retry", "2", "--silent",
            "--max-time", "60", "--retry-max-time", "90", "--write-out", "%{http_code}",
            "--tlsv1.2", "--output", archive,
            "https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign%2F0.29.0/\(distribution).tar.gz",
        ])
        let code = String(decoding: status, as: UTF8.self)
        if code == "200" { break }
        guard code == "618", attempt < 3 else { throw Failure("rcodesign download HTTP \(code)") }
        Thread.sleep(forTimeInterval: Double(1 << attempt))
    }
    guard try digest(archive) == "d98372d5524226ccf9dc0eda03d4e4f5826182dabb2fc3f2bd303ed9113a748d" else {
        throw Failure("rcodesign checksum mismatch")
    }
    try run("/usr/bin/tar", ["-xzf", archive, "-C", "stage", "\(distribution)/rcodesign"])
}

do {
    let version = try required("RELEASE_VERSION")
    guard version.wholeMatch(of: #/(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)/#) != nil,
          try required("ARTIFACT_ID").wholeMatch(of: #/[1-9][0-9]*/#) != nil else {
        throw Failure("Expected a stable release version and one artifact ID")
    }
    switch CommandLine.arguments.dropFirst().first {
    case "inputs":
        guard try required("UNSIGNED_SHA256").wholeMatch(of: #/[a-f0-9]{64}/#) != nil else {
            throw Failure("Invalid artifact digest")
        }
    case "prepare":
        try unpack()
        try validate(version)
    case "install": try installSigner()
    case "sign":
        try sign(version)
    case "cleanup": try cleanup()
    default: throw Failure("Expected inputs, prepare, install, sign or cleanup")
    }
} catch {
    let message = (error as? Failure)?.message ?? "File or process operation failed"
    FileHandle.standardError.write(Data("\(message)\n".utf8))
    exit(1)
}
