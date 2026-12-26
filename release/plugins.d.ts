type Context = {
  commits: { hash: string; message: string; committerDate: Date }[];
  cwd: string;
  logger: Pick<Console, "log">;
  lastRelease: { gitTag: string; version: string };
  options: { repositoryUrl: string };
};

declare module "@semantic-release/commit-analyzer" {
  export function analyzeCommits(options: { preset: string }, context: Context): Promise<unknown>;
}

declare module "@semantic-release/release-notes-generator" {
  export function generateNotes(
    options: { preset: string },
    context: Context & {
      nextRelease: { gitTag: string; gitHead: string; version: string };
    },
  ): Promise<string>;
}
