// Secret scanner for Golden Web.
// Usage:
//   node scripts/secret-scan.mjs [dir]        scan a directory (default: cwd)
//   node scripts/secret-scan.mjs --staged     scan staged git files only
// Exits with code 1 if potential secrets are found.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const STAGED = args.includes('--staged');
const ROOT = path.resolve(args.find((a) => !a.startsWith('--')) || process.cwd());
const IGNORE = new Set(['node_modules', '.git', 'data', 'backups', 'dist', 'build']);
const PATTERNS = [
  { name: 'AWS key', re: /AKIA[0-9A-Z]{16}/ },
  { name: 'GitHub token', re: /ghp_[A-Za-z0-9]{36,}/ },
  { name: 'GitHub OAuth', re: /gho_[A-Za-z0-9]{36,}/ },
  { name: 'Private key', re: /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { name: 'Generic secret', re: /(password|secret|token|api_key)\s*[:=]\s*['"][^'"]{8,}['"]/i },
  { name: 'OpenAI key', re: /sk-[A-Za-z0-9]{20,}/ },
];

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

function stagedFiles() {
  const raw = execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACM'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  return raw.split(/\r?\n/).filter(Boolean).map((f) => path.join(ROOT, f));
}

let files;
try {
  files = STAGED ? stagedFiles() : walk(ROOT);
} catch (e) {
  console.error(`[SECRET] scanner could not list files: ${e.message}`);
  process.exit(2);
}

let found = 0;
for (const file of files) {
  if (STAGED && !fs.existsSync(file)) continue;
  let content;
  try { content = fs.readFileSync(file, 'utf8'); } catch { continue; }
  if (content.includes('secret-scan: ignore-file')) continue;
  // Skip binary files.
  if (content.includes('\u0000')) continue;
  for (const { name, re } of PATTERNS) {
    if (re.test(content)) {
      console.log(`[SECRET] ${name} in ${path.relative(ROOT, file)}`);
      found++;
    }
  }
}
if (found > 0) {
  console.log(`\nFound ${found} potential secret(s). Review and rotate if real.`);
  console.log('To accept a false positive, add this marker to the file: secret-scan: ignore-file');
  process.exit(1);
} else {
  console.log(STAGED ? 'No potential secrets in staged files.' : 'No potential secrets found.');
}
