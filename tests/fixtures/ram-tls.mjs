import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const config = `[req]
prompt = no
distinguished_name = dn
x509_extensions = server

[dn]
CN = localhost

[server]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = @names

[names]
DNS.1 = localhost
IP.1 = 127.0.0.1
IP.2 = ::1
`;

function runOpenSsl(args) {
  const options = { encoding: 'utf8', windowsHide: true, timeout: 30_000 };
  const override = process.env.OPENSSL;
  let result = spawnSync(override || 'openssl', args, options);
  if (!override && process.platform === 'win32' && result.error?.code === 'ENOENT') {
    // Git for Windows keeps libexec/git-core and bin under the same prefix.
    const git = spawnSync('git', ['--exec-path'], options);
    if (git.status === 0 && git.stdout.trim()) {
      const bundled = path.resolve(git.stdout.trim(), '../../bin/openssl.exe');
      result = spawnSync(bundled, args, options);
    }
  }
  if (result.status !== 0) {
    const detail = result.error?.message || result.stderr.trim() || `exit ${result.status}`;
    throw new Error(`RAM TLS fixture requires OpenSSL (set OPENSSL to its executable): ${detail}`);
  }
}

// The caller owns the private temp directory and removes it after the test.
export function createRamTls(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const root = fs.mkdtempSync(path.resolve(dir, 'ram-tls-'));
  const configPath = path.join(root, 'openssl.cnf');
  const certPath = path.join(root, 'cert.pem');
  const keyPath = path.join(root, 'key.pem');
  try {
    fs.writeFileSync(configPath, config, { mode: 0o600 });
    runOpenSsl([
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '1',
      '-config', configPath, '-keyout', keyPath, '-out', certPath,
    ]);
    fs.chmodSync(keyPath, 0o600);
    fs.unlinkSync(configPath);
    // Trust this exact self-signed server certificate only in the test client.
    return { certPath, keyPath, caPath: certPath };
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
