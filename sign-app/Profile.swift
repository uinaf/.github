import Foundation

struct Profile: Decodable {
    let app: String
    let executable: String
    let identifier: String
    let architectures: [String]
    let resources: [String]
    let archive: String
    let wrapped: Bool

    var prefix: String { wrapped ? app + "/" : "" }
    var path: String { prefix + app + ".app" }
    var package: String { wrapped ? app : path }

    static func load() throws -> Profile {
        let repo = try required("GITHUB_REPOSITORY")
        let id = try required("GITHUB_REPOSITORY_ID")
        let workflow: String
        let identifier: String
        let architectures: [String]
        switch (repo, id) {
        case ("uinaf/slopwake", "1330848886"):
            (workflow, identifier, architectures) = ("release", "dev.uinaf.slopwake", ["arm64", "x86_64"])
        case ("altaywtf/dotfiles", "1235808393"):
            (workflow, identifier, architectures) = ("verify", "dev.uinaf.dotfiles", ["arm64"])
        case ("altaywtf/endelito", "1247437491"):
            (workflow, identifier, architectures) = ("release", "local.endelito", ["arm64"])
        default: throw Failure("Unexpected caller")
        }
        guard try required("GITHUB_EVENT_NAME") == "push",
              try required("GITHUB_REF") == "refs/heads/main",
              try required("GITHUB_WORKFLOW_REF") == "\(repo)/.github/workflows/\(workflow).yml@refs/heads/main" else {
            throw Failure("Unexpected caller")
        }
        let profile = try JSONDecoder().decode(Profile.self, from: Data(required("APP_PROFILE").utf8))
        guard profile.identifier == identifier, profile.architectures == architectures,
              profile.app.wholeMatch(of: #/[A-Za-z][A-Za-z0-9_-]{0,63}/#) != nil,
              profile.executable.wholeMatch(of: #/[A-Za-z][A-Za-z0-9_-]{0,63}/#) != nil,
              profile.archive.wholeMatch(of: #/[a-z][a-z0-9-]*-\{version\}-macos-(arm64|universal)\.zip/#) != nil,
              (1...64).contains(profile.resources.count),
              Set(profile.resources.map { $0.lowercased() }).count == profile.resources.count,
              profile.resources.allSatisfy({ name in
                  name == "PkgInfo" || name.wholeMatch(of: #/Resources/(AppIcon\.iconset/)?[A-Za-z0-9_@-]+\.(icns|car|png|js|json)/#) != nil
              }) else { throw Failure("Unexpected app profile") }
        return profile
    }
}
