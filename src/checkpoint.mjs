// Checkpointing and recovery for distributed tasks.
//
// Stores intermediate task state so a reassigned worker can resume after a
// node disconnects. Uses the existing SQLite database (no blockchain).

import { withTx } from './db.mjs';

export function ensureCheckpointTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS checkpoints (
    task_id TEXT PRIMARY KEY,
    worker_id TEXT,
    state TEXT NOT NULL,
    progress REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );`);
}

export function saveCheckpoint(db, taskId, workerId, state, progress = 0, now = Date.now()) {
  ensureCheckpointTable(db);
  const existing = db.prepare('SELECT 1 FROM checkpoints WHERE task_id = ?').get(taskId);
  if (existing) {
    db.prepare('UPDATE checkpoints SET worker_id = ?, state = ?, progress = ?, updated_at = ? WHERE task_id = ?')
      .run(workerId, JSON.stringify(state), progress, now, taskId);
  } else {
    db.prepare('INSERT INTO checkpoints(task_id, worker_id, state, progress, created_at, updated_at) VALUES (?,?,?,?,?,?)')
      .run(taskId, workerId, JSON.stringify(state), progress, now, now);
  }
  return { taskId, progress };
}

export function loadCheckpoint(db, taskId) {
  ensureCheckpointTable(db);
  const row = db.prepare('SELECT * FROM checkpoints WHERE task_id = ?').get(taskId);
  if (!row) return null;
  return { taskId: row.task_id, workerId: row.worker_id, state: JSON.parse(row.state), progress: row.progress, updatedAt: row.updated_at };
}

export function clearCheckpoint(db, taskId) {
  ensureCheckpointTable(db);
  db.prepare('DELETE FROM checkpoints WHERE task_id = ?').run(taskId);
}

// Reassign a task whose worker disconnected: mark leased task pending again,
// preserving any checkpoint. Returns true if reassigned.
export function reassignTask(db, taskId, now = Date.now()) {
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!task || task.status !== 'leased') return false;
  withTx(db, () => {
    db.prepare('UPDATE tasks SET status = ?, worker_id = NULL, lease_expires = NULL WHERE id = ?')
      .run('pending', taskId);
  });
  return true;
}
