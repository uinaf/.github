export function* backoffSeconds(seconds: number) {
  for (let backoff = 2; seconds > 0; backoff = Math.min(30, backoff * 2)) {
    const wait = Math.min(backoff, seconds);
    yield wait;
    seconds -= wait;
  }
}

export function missingAttestation(error: unknown, tag: string, sha: string, repository: string) {
  if (!(error instanceof Error && "status" in error && error.status === 1 && "stderr" in error)) return false;
  const message = String(error.stderr).trim();
  return (
    message === `no attestations for tag ${tag} (sha1:${sha})` ||
    message === `no attestations found for release ${tag} in ${repository.split("/")[1]}`
  );
}
