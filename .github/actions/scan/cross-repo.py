"""Fail when CI here does another of our repositories' work. See "Cross-repository work" in the README."""
import os
import re
import subprocess
import sys

OWNERS = "altaywtf|uinaf|putdotio"
EXCEPTIONS = ".github/cross-repo.txt"
TASKS = {"package.json", "mise.toml", ".mise.toml", "Makefile", "justfile", ".gitmodules"}
REPO = rf"(?P<repo>(?:{OWNERS})/[\w.-]+)"
HOST = rf"github\.com[:/]{REPO}"
API = r"(?:commits|git|branches|compare|contents|tarball|zipball|dispatches|actions|pulls)\b"
RULES = [
    ("checks out", REPO),
    ("clones or fetches", rf"\bgit\b.*\b(?:clone|fetch|pull|ls-remote|remote|submodule)\b.*{HOST}"),
    ("has a submodule from", rf"^\s*url\s*=\s*[^\s\"']*{HOST}"),
    ("clones or fetches", rf"\bgh\s+repo\s+(?:clone|sync)\s.*?{REPO}"),
    ("downloads source of", rf"raw\.githubusercontent\.com/{REPO}|github\.com/(?P<repo2>(?:{OWNERS})/[\w.-]+)/(?:archive/(?!refs/tags/)|raw/|tarball/|zipball/)"),
    ("downloads source of", rf"codeload\.github\.com/{REPO}/[\w.]+/(?!refs/tags/)"),
    ("reads or dispatches", rf"\brepos/{REPO}/{API}"),
    ("reads or dispatches", rf"\bgh\s+(?:workflow|run|pr)\b.*(?:-R|--repo)[\s=\"']+(?:github\.com/)?{REPO}"),
    ("reads or dispatches", rf"\bGH_REPO=[\"']?{REPO}.*\bgh\s+(?:workflow|run|pr)\b"),
]
RULES = [(what, re.compile(rule, re.I)) for what, rule in RULES]
CHECKOUT = re.compile(r"^\s*(?:-\s+)?(?:with:\s*)?(?:\{(?:.*,)?\s*)?repository:\s")
FOLDED = re.compile(r"(\s*(?:-\s+)?)[\w-]+:\s*>[-+\d]*\s*$")
ASSIGN = re.compile(rf"\b([A-Za-z_]\w*)[\"']?\s*[:=]\s*[\"']?((?:https://github\.com/)?(?:{OWNERS})(?:/[\w.-]+)?)(?=[\"';,\s)]|$)", re.I)


def read(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as file:
            return file.read()
    except OSError:
        return ""


def called(tracked):
    """Workflows, actions and task files, then every tracked file they name, and so on."""
    suffixes = {}
    for path in tracked:
        parts = path.split("/")
        for start in range(len(parts)):
            suffixes.setdefault("/".join(parts[start:]), []).append(path)
    queue = [p for p in tracked if re.match(r"\.github/workflows/[^/]+\.ya?ml$", p)
             or re.search(r"(^|/)action\.ya?ml$", p) or p in TASKS]
    seen = {}
    while queue:
        path = queue.pop()
        if path in seen or re.search(r"\.(md|lock|svg|txt)$|(^|/)([\w-]+-)?lock\.(json|ya?ml)$", path):
            continue
        seen[path] = read(path)
        for name in set(re.findall(r"[\w@.+-]*(?:/[\w@.+-]+)+|[\w@+-][\w@.+-]*\.\w+", seen[path])):
            # A script can be named through a variable or a checkout path: cli/scripts/run.sh.
            parts = name.split("/")
            queue += next((suffixes[rest] for rest in ("/".join(parts[i:]) for i in range(len(parts))) if rest in suffixes), [])
    return seen


def lines(text, own):
    """Numbered commands, with continuations and folded YAML joined and fixed repository names filled in."""
    owner = own.split("/")[0]
    text = re.sub(r"\$\{\{\s*github\.repository_owner\s*\}\}|\$GITHUB_REPOSITORY_OWNER\b|\$\{GITHUB_REPOSITORY_OWNER\b[^}]*\}", owner, text)
    text = re.sub(r"(?m)^[ \t]*(#|//).*$", "", text)
    names = {}
    for name, value in ASSIGN.findall(text):
        names.setdefault(name, set()).add(value)
    pending, start, fold = "", 1, None
    rows = text.split("\n")
    for number, line in enumerate(rows, 1):
        if not pending:
            start = number
            folded = FOLDED.match(line)
            fold = len(folded[1]) if folded else None
        pending += line
        if fold is not None and number < len(rows) and len(rows[number]) - len(rows[number].lstrip()) > fold:
            pending += " "
            continue
        if pending.endswith("\\"):
            pending = pending[:-1] + " "
            continue
        options = {pending}
        for name, values in names.items():
            use = re.compile(rf"\$\{{\{{\s*env\.{name}\s*\}}\}}|\$\{{{name}\}}|\${name}\b")
            options = {use.sub(lambda _: value, option) for option in options for value in values}
        yield start, options
        pending = ""


def main():
    own = os.environ["GITHUB_REPOSITORY"].lower()
    tracked = subprocess.run(["git", "ls-files", "-z"], check=True, capture_output=True, text=True).stdout.split("\0")[:-1]
    hits = {}
    for path, text in called(tracked).items():
        for number, options in lines(text, own):
            for what, rule in RULES:
                for match in (m for option in options for m in rule.finditer(option)):
                    if what == "checks out" and not (path.endswith((".yml", ".yaml")) and CHECKOUT.search(match.string)):
                        continue
                    if what == "has a submodule from" and path != ".gitmodules":
                        continue
                    found = match.groupdict()
                    repo = re.sub(r"(\.git|\.)$", "", (found["repo"] or found["repo2"]).lower())
                    if repo != own:
                        hits.setdefault((path, repo), {}).setdefault(number, what)
    allowed, failed = {}, False
    for number, line in enumerate(read(EXCEPTIONS).split("\n"), 1):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        path, repo, reason = (line.split(None, 2) + ["", ""])[:3]
        if not reason or (path, repo.lower()) not in hits:
            failed = True
            print(f"::error file={EXCEPTIONS},line={number}::{'Matches nothing, remove it' if reason else 'Write: path owner/repository reason'}")
        allowed[path, repo.lower()] = reason
    for (path, repo), found in sorted(hits.items()):
        for number, what in sorted(found.items()):
            if (path, repo) in allowed:
                print(f"cross-repo: allowed {path}:{number} {what} {repo}: {allowed[path, repo]}")
            else:
                failed = True
                print(f"::error file={path},line={number}::{what} {repo}. That work belongs in {repo}; for a real exception see {EXCEPTIONS}")
    print("cross-repo: failed" if failed else "cross-repo: ok")
    return failed


if __name__ == "__main__":
    sys.exit(main())
