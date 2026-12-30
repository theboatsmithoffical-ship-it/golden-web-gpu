// Isolated job runner. Reads one task from stdin, runs a whitelisted operation
// (or a local Ollama chat for inference jobs), and writes JSON to stdout.
// It runs as a child process with a memory cap and a hard timeout.
import { runOp, resultHash } from './jobs.mjs';
import { redactString } from './redact.mjs';

async function readStdin() {
  let data = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) data += chunk;
  return data;
}

async function runInference(job) {
  const base = (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/$/, '');
  let model = job.spec.model || process.env.OLLAMA_MODEL || '';
  if (!model) {
    const tags = await (await fetch(`${base}/api/tags`)).json();
    model = tags?.models?.[0]?.name;
    if (!model) throw new Error('No local model installed in Ollama');
  }
  const res = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model, stream: false,
      messages: [{ role: 'user', content: job.spec.prompt }],
      options: { num_predict: Math.min(2048, Number(job.spec.maxTokens) || 512) },
    }),
  });
  if (!res.ok) throw new Error(`Ollama returned ${res.status}`);
  const json = await res.json();
  const text = json?.message?.content || '';
  if (!text) throw new Error('Empty answer from Ollama');
  return { result: { text, model, tokens: (json.prompt_eval_count || 0) + (json.eval_count || 0) } };
}

async function main() {
  const input = JSON.parse(await readStdin());
  let out;
  if (input.job.category === 'inference') {
    out = await runInference(input.job);
  } else {
    const r = runOp(input.job.spec);
    out = { result: r.result, hash: r.hash };
  }
  process.stdout.write(JSON.stringify(out));
}

main().catch((err) => {
  process.stderr.write(redactString(String(err?.message || err)));
  process.exit(1);
});
