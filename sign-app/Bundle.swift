import Foundation

func unpack() throws {
    let files = FileManager.default
    let archive = "payload/unsigned.zip"
    guard try files.attributesOfItem(atPath: "payload")[.type] as? FileAttributeType == .typeDirectory,
          try files.contentsOfDirectory(atPath: "payload") == ["unsigned.zip"],
          try files.attributesOfItem(atPath: archive)[.type] as? FileAttributeType == .typeRegular else {
        throw Failure("Expected only unsigned.zip")
    }

    guard try digest(archive) == required("UNSIGNED_SHA256") else { throw Failure("Artifact digest mismatch") }
    let root = profile.path + "/Contents/"
    let executable = root + "MacOS/" + profile.executable
    var directories: Set = [profile.path + "/", root, root + "MacOS/", root + "Resources/"]
    var allowed: Set = [executable, root + "Info.plist"]
    allowed.formUnion(profile.resources.map { root + $0 })
    if profile.resources.contains(where: { $0.hasPrefix("Resources/AppIcon.iconset/") }) {
        directories.insert(root + "Resources/AppIcon.iconset/")
    }
    if profile.wrapped {
        directories.insert(profile.prefix)
        allowed.formUnion(["README.md", "LICENSE", "VERSION"].map { profile.prefix + $0 })
    }
    let metadata = Set(allowed.union(directories).map { path in
        let url = URL(fileURLWithPath: path)
        return String(path.dropLast(url.lastPathComponent.count + (path.hasSuffix("/") ? 1 : 0)))
            + "._" + url.lastPathComponent
    })
    let listing = try run("/usr/bin/zipinfo", ["-l", archive])
    let lines = String(decoding: listing, as: UTF8.self).split(separator: "\n")
    var seen = Set<String>()
    var sizes = [String: Int]()
    var remaining = 256 * 1024 * 1024
    guard lines.count >= 5, lines[1].hasSuffix("number of entries: \(lines.count - 3)") else {
        throw Failure("Unexpected ZIP directory")
    }
    for line in lines.dropFirst(2).dropLast() {
        let fields = line.split(separator: " ", maxSplits: 9)
        guard fields.count == 10, let size = Int(fields[3]), (0...remaining).contains(size) else {
            throw Failure("Invalid ZIP entry or size")
        }
        remaining -= size
        let path = String(fields[9])
        sizes[path] = size
        guard seen.insert(path).inserted,
              (line.first == "d" && directories.contains(path)) ||
              (line.first == "-" && (allowed.contains(path) || metadata.contains(path))) else {
            throw Failure("Unexpected ZIP path, duplicate or link")
        }
    }
    guard allowed.isSubset(of: seen) else {
        throw Failure("Incomplete app")
    }

    // Read bytes only. Never let the archive create paths, links or extended attributes.
    try files.createDirectory(atPath: "stage", withIntermediateDirectories: false)
    for directory in directories {
        try files.createDirectory(atPath: "stage/" + directory, withIntermediateDirectories: true)
    }
    for path in allowed.intersection(seen) {
        guard let size = sizes[path], size > 0 else { throw Failure("Empty resource") }
        let data = try run("/usr/bin/unzip", ["-p", archive, path], limit: size)
        guard data.count == size else { throw Failure("Truncated resource") }
        let target = "stage/" + path
        try data.write(to: URL(fileURLWithPath: target), options: .withoutOverwriting)
        if path == executable {
            try files.setAttributes([.posixPermissions: 0o755], ofItemAtPath: target)
        }
    }
}

func validate(_ version: String, bundle app: String = app) throws {
    let data = try Data(contentsOf: URL(fileURLWithPath: app + "/Contents/Info.plist"))
    guard let info = try PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
          info["CFBundleShortVersionString"] as? String == version,
          info["CFBundleIdentifier"] as? String == profile.identifier,
          info["CFBundleExecutable"] as? String == profile.executable,
          info["CFBundlePackageType"] as? String == "APPL" else {
        throw Failure("Unexpected Info.plist or version")
    }
    let binary = app + "/Contents/MacOS/" + profile.executable
    let archs = try run("/usr/bin/lipo", ["-archs", binary])
    guard String(decoding: archs, as: UTF8.self).split(whereSeparator: \.isWhitespace).map(String.init).sorted() == profile.architectures else {
        throw Failure("Expected exactly " + profile.architectures.joined(separator: " and "))
    }
    for arch in profile.architectures {
        let commands = try run("/usr/bin/otool", ["-arch", arch, "-l", binary])
        if !String(decoding: commands, as: UTF8.self).contains("cmd LC_CODE_SIGNATURE") { continue }
        let entitlements = try run("/usr/bin/codesign", ["-d", "--arch", arch, "--entitlements", "-", binary])
        guard entitlements.isEmpty else { throw Failure("Unexpected entitlements") }
    }
}
