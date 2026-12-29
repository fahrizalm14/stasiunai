import { parseGitHubLink } from '../github-links.js';
import type { StepInfo } from '../types.js';
import { record, text } from './cli-data.js';

/** Match a direct command or its CLI shell wrapper. Exclude pipelines and fallback commands. */
function isPullRequestCreate(command: string): boolean {
  let shell = command.trim();
  const wrapper = /^(?:[\w./-]+\/)?(?:bash|zsh|sh)\s+-(?:lc|c)\s+(['"])([\s\S]*)\1$/.exec(shell);
  if (wrapper) shell = wrapper[2];
  const tokens = shell.match(/(?:"(?:[^"\\]|\\.)*"|'[^']*'|\\.|[^\s"'\\&;|<>])+|&&|[&;|<>\n\r]|./g)
    ?.filter(token => token.trim() || /[\n\r]/.test(token)) ?? [];
  if (tokens[0] === 'cd' && tokens[2] === '&&') tokens.splice(0, 3);
  return /^(?:[\w./-]+\/)?gh$/.test(tokens[0] ?? '') && tokens[1] === 'pr' && tokens[2] === 'create'
    && !tokens.slice(3).some(token => /^[&;|<>\r\n]$/.test(token) || token === '&&' || /^--dry-run(?:=|$)/.test(token));
}

export function prCreationInfo(info: StepInfo | undefined, command: string, output: unknown, success: boolean): StepInfo | undefined {
  if (!success || !isPullRequestCreate(command)) return info;
  const values = Array.isArray(output) ? output : [output];
  const links = new Set(values.flatMap(value => {
    const data = record(value);
    const stdout = typeof value === 'string' ? value : text(data.stdout) || text(data.text);
    return stdout.split(/\r?\n/).flatMap(line => {
      const reference = parseGitHubLink(line.trim(), 'pull');
      return reference ? [reference.url] : [];
    });
  }));
  const failed = values.some(value => {
    const data = record(value);
    const result = typeof value === 'string' ? value : [data.stderr, data.stdout, data.text].map(text).join('\n');
    return /(?:^|\n)\s*(?:process )?exit code:\s*[1-9]\d*\b|pull request[^\n]*already exists/i.test(result);
  });
  if (failed || links.size !== 1) return info;
  return { ...info, op: 'command', createdPullRequest: [...links][0] };
}
