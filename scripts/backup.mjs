// Golden Web backup and restore.
// Usage: node scripts/backup.mjs backup [dest]   |   node scripts/backup.mjs restore <src>
import fs from 'node:fs';
import path from 'node:path';

const cmd = process.argv[2];
const arg = process.argv[3];

function defaultDb() {
  return process.env.GW_DB_PATH || path.resolve(process.cwd(), 'data', 'goldenweb.db');
}

if (cmd === 'backup') {
  const dbPath = defaultDb();
  const dest = arg || path.resolve(process.cwd(), 'backups', `goldenweb-${Date.now()}.db`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(dbPath, dest);
  console.log(`Backup written to ${dest}`);
} else if (cmd === 'restore') {
  if (!arg) { console.error('Usage: restore <backup-file>'); process.exit(1); }
  const dbPath = defaultDb();
  fs.copyFileSync(arg, dbPath);
  console.log(`Restored ${arg} to ${dbPath}`);
} else {
  console.log('Usage: node scripts/backup.mjs backup [dest] | restore <src>');
}
