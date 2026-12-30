import Foundation

private func decoded(_ name: String) throws -> Data {
    let encoded = try required(name).filter { !$0.isWhitespace }
    guard let bytes = Data(base64Encoded: encoded), !bytes.isEmpty else {
        throw Failure("Invalid base64 in \(name)")
    }
    return bytes
}

private func privateDirectory() throws -> URL {
    URL(fileURLWithPath: try required("RUNNER_TEMP")).appendingPathComponent("app-signing")
}

func cleanup() throws {
    let directory = try privateDirectory()
    if FileManager.default.fileExists(atPath: directory.path) {
        try FileManager.default.removeItem(at: directory)
    }
}

private func withPrivateDirectory(_ body: (URL) throws -> Void) throws {
    let files = FileManager.default
    let directory = try privateDirectory()
    try files.createDirectory(at: directory, withIntermediateDirectories: false,
                              attributes: [.posixPermissions: 0o700])
    do {
        try body(directory)
    } catch {
        do { try files.removeItem(at: directory) }
        catch { print("::error::Failed to remove signing credentials") }
        throw error
    }
    try files.removeItem(at: directory)
}

private func verify(_ team: String, bundle app: String = app) throws {
    try run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app])
    for arch in profile.architectures {
        let output = try run("/usr/bin/codesign", ["--display", "--verbose=4", "--arch", arch, app], stderr: true)
        let lines = String(decoding: output, as: UTF8.self).split(separator: "\n")
        guard lines.contains("TeamIdentifier=\(team)"),
              lines.contains("Identifier=\(profile.identifier)"),
              lines.contains(where: { $0.hasPrefix("CodeDirectory ") && $0.contains("flags=") && $0.contains("runtime") }),
              lines.contains(where: { $0.hasPrefix("Timestamp=") && $0 != "Timestamp=none" }),
              lines.contains(where: { $0.hasPrefix("Authority=Developer ID Application:") }) else {
            throw Failure("Invalid \(arch) Developer ID signature, team, runtime or timestamp")
        }
    }
}

private func package(_ path: String) throws {
    try run("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", "stage/" + profile.package, path])
}

private func secret(_ bytes: Data, at url: URL) throws {
    guard FileManager.default.createFile(atPath: url.path, contents: bytes, attributes: [.posixPermissions: 0o600]) else {
        throw Failure("Could not create signing file")
    }
}

func sign(_ version: String) throws {
    let team = try required("APPLE_TEAM_ID")
    let keyID = try required("APPLE_NOTARY_API_KEY_ID")
    let issuer = try required("APPLE_NOTARY_API_ISSUER_ID")
    guard team.wholeMatch(of: #/[A-Z0-9]{10}/#) != nil,
          keyID.wholeMatch(of: #/[A-Z0-9]{10}/#) != nil,
          UUID(uuidString: issuer)?.uuidString.lowercased() == issuer else {
        throw Failure("Invalid Apple team, key ID or issuer")
    }
    try withPrivateDirectory { directory in
        let certificate = directory.appendingPathComponent("identity.p12")
        let password = directory.appendingPathComponent("password")
        try secret(decoded("APPLE_DEVELOPER_ID_CERTIFICATE_P12_BASE64"), at: certificate)
        try secret(Data(required("APPLE_DEVELOPER_ID_CERTIFICATE_PASSWORD").utf8), at: password)
        try run("stage/\(distribution)/rcodesign", [
            "sign", "--p12-file", certificate.path, "--p12-password-file", password.path,
            "--for-notarization", app,
        ])
    }
    try verify(team)
    let submission = "stage/submit.zip"
    try package(submission)
    try withPrivateDirectory { directory in
        let key = directory.appendingPathComponent("AuthKey_\(keyID).p8")
        let env = ProcessInfo.processInfo.environment
        let raw = env["APPLE_NOTARY_API_KEY_P8"] ?? ""
        guard raw.isEmpty != (env["APPLE_NOTARY_API_KEY_P8_BASE64"] ?? "").isEmpty else {
            throw Failure("Provide exactly one notary key encoding")
        }
        if !raw.isEmpty {
            try secret(Data((raw + "\n").utf8), at: key)
        } else {
            try secret(decoded("APPLE_NOTARY_API_KEY_P8_BASE64"), at: key)
        }
        try run("/usr/bin/openssl", ["pkey", "-in", key.path, "-noout"])
        let auth = ["--key", key.path, "--key-id", keyID, "--issuer", issuer]
        func notary(_ args: [String]) throws -> [String: Any] {
            let data = try run("/usr/bin/xcrun", ["notarytool"] + args + auth + ["--output-format", "plist"])
            guard let reply = try PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any] else {
                throw Failure("Invalid notarization response")
            }
            return reply
        }
        let receipt = try notary(["submit", submission, "--no-wait"])
        guard let raw = receipt["id"] as? String, let id = UUID(uuidString: raw)?.uuidString else {
            throw Failure("Missing notarization submission ID")
        }
        print("Notarization submission: \(id)")
        do {
            let reply = try notary(["wait", id, "--timeout", "90m"])
            guard reply["status"] as? String == "Accepted" else {
                throw Failure("Apple did not accept submission \(id)")
            }
        } catch {
            if let data = try? run("/usr/bin/xcrun", ["notarytool", "log", id] + auth),
               let log = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let status = log["statusCode"] as? Int {
                print("Apple status code: \(status)")
            }
            throw Failure("Notarization incomplete. Inspect submission \(id) with notarytool log.")
        }
    }
    try run("/usr/bin/xcrun", ["stapler", "staple", app])
    try run("/usr/bin/xcrun", ["stapler", "validate", app])
    try verify(team)
    try run("/usr/sbin/spctl", ["--assess", "--type", "execute", app])
    try FileManager.default.createDirectory(atPath: "dist", withIntermediateDirectories: false)
    let name = profile.archive.replacingOccurrences(of: "{version}", with: version)
    try package("dist/" + name)
    let final = "stage/final/" + profile.path
    try run("/usr/bin/ditto", ["-x", "-k", "dist/" + name, "stage/final"])
    try validate(version, bundle: final)
    try verify(team, bundle: final)
    try run("/usr/bin/xcrun", ["stapler", "validate", final])
    try run("/usr/sbin/spctl", ["--assess", "--type", "execute", final])
    let restricted = try run("/usr/bin/find", [final, "(", "-type", "d", "!", "-perm", "-005", ")",
                                               "-o", "(", "-type", "f", "!", "-perm", "-004", ")"])
    guard restricted.isEmpty else { throw Failure("App is inaccessible to other users") }
    let checksum = try digest("dist/" + name)
    try Data("\(checksum)  \(name)\n".utf8).write(to: URL(fileURLWithPath: "dist/SHA256SUMS"))
}
