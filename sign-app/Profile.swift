import Foundation

struct Profile: Decodable {
    let app: String
    let executable: String
    let identifier: String
    private(set) var architectures: [String]
    let resources: [String]
    let archive: String
    struct Folder: Decodable {
        let name: String
        let files: [String]
    }
    let folder: Folder?

    var prefix: String { folder.map { $0.name + "/" } ?? "" }
    var path: String { prefix + app + ".app" }
    var package: String { folder?.name ?? path }

    var files: Set<String> {
        let root = path + "/Contents/"
        var paths: Set = [root + "MacOS/" + executable, root + "Info.plist"]
        paths.formUnion(resources.map { root + $0 })
        if let folder { paths.formUnion(folder.files.map { prefix + $0 }) }
        return paths
    }

    private static func leaf(_ name: String) -> Bool {
        name.wholeMatch(of: #/[A-Za-z0-9][A-Za-z0-9_@. -]{0,127}/#) != nil &&
            !name.hasSuffix(" ") && !name.hasSuffix(".")
    }

    private static func resource(_ name: String) -> Bool {
        if name == "PkgInfo" { return true }
        let parts = name.components(separatedBy: "/")
        guard (2...8).contains(parts.count), parts.first == "Resources",
              parts.allSatisfy(leaf) else { return false }
        return parts.dropLast().allSatisfy {
            !["app", "framework", "bundle", "appex", "xpc", "plugin"].contains(($0 as NSString).pathExtension.lowercased())
        }
    }

    static func load() throws -> Profile {
        let repo = try required("GITHUB_REPOSITORY")
        let workflow = try required("GITHUB_WORKFLOW_REF")
        guard try ["push", "workflow_dispatch"].contains(required("GITHUB_EVENT_NAME")),
              try required("GITHUB_REF") == "refs/heads/main",
              workflow.hasPrefix("\(repo)/.github/workflows/"),
              workflow.hasSuffix("@refs/heads/main") else {
            throw Failure("Unexpected caller")
        }
        var profile = try JSONDecoder().decode(Profile.self, from: Data(required("APP_PROFILE").utf8))
        profile.architectures.sort()
        guard try required("APPLE_TEAM_ID").wholeMatch(of: #/[A-Z0-9]{10}/#) != nil,
              profile.identifier.wholeMatch(of: #/[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+/#) != nil,
              [["arm64"], ["x86_64"], ["arm64", "x86_64"]].contains(profile.architectures),
              leaf(profile.app), leaf(profile.executable),
              profile.archive.wholeMatch(of: #/[A-Za-z0-9][A-Za-z0-9_-]*\{version\}[A-Za-z0-9_-]*\.zip/#) != nil,
              profile.resources.allSatisfy(resource) else { throw Failure("Unexpected app profile") }
        if let folder = profile.folder {
            guard leaf(folder.name), folder.files.allSatisfy(leaf) else { throw Failure("Invalid package folder") }
        }
        let count = 2 + profile.resources.count + (profile.folder?.files.count ?? 0)
        guard count <= 256, Set(profile.files.map { $0.lowercased() }).count == count else {
            throw Failure("Duplicate or excessive files")
        }
        return profile
    }
}
