// Audit trail for security and accounting events.
export function logAudit(db, { actor = 'system', action, subject = null, detail = null, now = Date.now() }) {
  db.prepare(
    'INSERT INTO audit_log(actor, action, subject, detail, created_at) VALUES (?,?,?,?,?)'
  ).run(
    String(actor).slice(0, 64),
    String(action).slice(0, 80),
    subject === null || subject === undefined ? null : String(subject).slice(0, 160),
    detail === null || detail === undefined ? null : JSON.stringify(detail),
    now
  );
}

export function listAudit(db, limit = 100) {
  const n = Math.min(Math.max(1, Number(limit) || 100), 500);
  return db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(n).map((row) => ({
    id: row.id,
    actor: row.actor,
    action: row.action,
    subject: row.subject,
    detail: row.detail ? JSON.parse(row.detail) : null,
    createdAt: row.created_at,
  }));
}
