// TLS helpers for Golden Web: load cert/key from files, or generate a
// self-signed certificate for local demos.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export function resolveTls(cfg = {}, env = process.env) {
  const selfSigned = Boolean(cfg.tlsSelfSigned) ||
    env.GW_TLS_SELF_SIGNED === '1' || env.GW_TLS_SELF_SIGNED === 'true';

  if (selfSigned) {
    const dir = cfg.tlsDir || env.GW_TLS_DIR || path.resolve(process.cwd(), 'data', 'tls');
    const cn = cfg.tlsCommonName || env.GW_TLS_CN || 'localhost';
    const days = Number(cfg.tlsDays || env.GW_TLS_DAYS || 365);
    fs.mkdirSync(dir, { recursive: true });
    const keyPath = path.join(dir, 'key.pem');
    const certPath = path.join(dir, 'cert.pem');
    if (!fs.existsSync(keyPath) || !fs.existsSync(certPath)) {
      const r = spawnSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048',
        '-keyout', keyPath, '-out', certPath,
        '-days', String(days), '-nodes',
        '-subj', `/CN=${cn}`,
        '-addext', 'subjectAltName=DNS:localhost,DNS:127.0.0.1,IP:127.0.0.1,IP:::1',
      ], { stdio: 'ignore' });
      if (r.status !== 0) throw new Error('Failed to generate self-signed certificate (openssl required)');
      try { fs.chmodSync(keyPath, 0o600); } catch { /* ignore */ }
    }
    return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath), keyPath, certPath };
  }

  const certPath = cfg.tlsCertPath || env.GW_TLS_CERT;
  const keyPath = cfg.tlsKeyPath || env.GW_TLS_KEY;
  if (!certPath || !keyPath) return null;
  const opts = { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath), keyPath, certPath };
  const caPath = cfg.tlsCaPath || env.GW_TLS_CA;
  if (caPath) opts.ca = fs.readFileSync(caPath);
  return opts;
}
