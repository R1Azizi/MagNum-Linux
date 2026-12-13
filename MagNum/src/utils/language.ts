export function getFileLanguage(filename: string): string {
  const lower = filename.split(/[\\/]/).pop()?.toLowerCase() || '';
  if (lower === 'dockerfile') return 'dockerfile';
  const ext = lower.split('.').pop();
  switch (ext) {
    case 'js':
    case 'mjs':
    case 'cjs':
    case 'jsx': return 'javascript';
    case 'ts':
    case 'mts':
    case 'cts':
    case 'tsx': return 'typescript';
    case 'html':
    case 'htm': return 'html';
    case 'css': return 'css';
    case 'scss':
    case 'sass': return 'scss';
    case 'less': return 'less';
    case 'json':
    case 'jsonc': return 'json';
    case 'py': return 'python';
    case 'rs': return 'rust';
    case 'go': return 'go';
    case 'md':
    case 'mdx': return 'markdown';
    case 'sql': return 'sql';
    case 'sh':
    case 'bash':
    case 'zsh': return 'shell';
    case 'ps1': return 'powershell';
    case 'bat':
    case 'cmd': return 'bat';
    case 'yml':
    case 'yaml': return 'yaml';
    case 'xml':
    case 'svg': return 'xml';
    case 'toml':
    case 'ini':
    case 'env':
    case 'conf': return 'ini';
    case 'c':
    case 'h': return 'c';
    case 'cpp':
    case 'hpp':
    case 'cc': return 'cpp';
    case 'cs': return 'csharp';
    case 'java': return 'java';
    case 'php': return 'php';
    case 'rb': return 'ruby';
    default: return 'plaintext';
  }
}
