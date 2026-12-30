// Secret redaction for logs, errors and API responses.
// Redaction is best-effort and must not replace real secret storage controls.

const REDACTED = '[REDACTED]';

const RULES = [
  // Private key blocks.
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, to: '[REDACTED PRIVATE KEY]' },
  // Authorization headers and bearer tokens.
  { re: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, to: `$1 ${REDACTED}` },
  // Common provider tokens.
  { re: /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, to: '[REDACTED]' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, to: '[REDACTED]' },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, to: '[REDACTED]' },
  { re: /\bsk-[A-Za-z0-9_-]{16,}\b/g, to: '[REDACTED]' },
  { re: /\bAIza[0-9A-Za-z_-]{20,}\b/g, to: '[REDACTED]' },
  { re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, to: '[REDACTED]' },
  // key=value / key: value pairs for secret-like names.
  {
    re: /(\b(?:password|passwd|pwd|secret|client_secret|token|access_token|refresh_token|api[_-]?key|apikey|authorization|credential|private[_-]?key)\b\s*[:=]\s*)(["']?)([^\s"',;]{4,})\2/gi,
    to: `$1$2${REDACTED}$2`,
  },
  // Credentials in URLs (scheme://user:pass@host).
  { re: /(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, to: `$1${REDACTED}@` },
  // Secret query parameters.
  { re: /([?&](?:token|access_token|api_key|key|secret|password)=)[^&\s]+/gi, to: `$1${REDACTED}` },
];

export function redactString(value) {
  if (typeof value !== 'string') return value;
  let out = value;
  for (const { re, to } of RULES) out = out.replace(re, to);
  return out;
}

// Recursively redact strings in plain objects and arrays.
export function redact(value, seen = new WeakSet()) {
  if (typeof value === 'string') return redactString(value);
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Error) return redactError(value);
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((v) => redact(v, seen));
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = redact(v, seen);
  return out;
}

// Safe error form for logs and responses.
export function redactError(err) {
  if (!err || typeof err !== 'object') return redactString(String(err));
  return {
    name: err.name || 'Error',
    message: redactString(String(err.message || err)),
    stack: err.stack ? redactString(String(err.stack)) : undefined,
    code: err.code,
  };
}

export { REDACTED };
