export interface GitHubReference {
  host: string;
  owner: string;
  repo: string;
  number: number;
  url: string;
}

export function parseGitHubLink(value: string, kind: 'issues' | 'pull'): GitHubReference | null {
  const match = /^https?:\/\/github\.com\/([\w-]+)\/([\w.-]+)\/(issues|pull)\/([1-9]\d*)\/?(?:[?#][^\s]*)?$/i.exec(value);
  if (!match || match[3].toLowerCase() !== kind || ['.', '..'].includes(match[2])) return null;
  const number = Number(match[4]);
  if (!Number.isSafeInteger(number)) return null;
  return { host: 'github.com', owner: match[1], repo: match[2], number, url: value };
}

export function githubRepo(reference: GitHubReference): string {
  return `${reference.owner}/${reference.repo}`;
}
