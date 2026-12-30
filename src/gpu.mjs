// GPU discovery for Golden Web workers.
//
// Detects GPUs from multiple vendors (NVIDIA via nvidia-smi, AMD via rocm-smi,
// Intel via sycl-ls/clinfo) and reports a normalized capability list. Falls back
// to CPU-only when no GPU tool is available. Designed so backends (CUDA, ROCm,
// OpenCL, Vulkan, WebGPU) can be added without changing the registration schema.
//
// No external dependencies: only node:child_process and node:os.

import os from 'node:os';
import { execFile } from 'node:child_process';

const TIMEOUT_MS = 5000;

function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: TIMEOUT_MS }, (err, stdout) => {
      if (err) return resolve(null);
      resolve(String(stdout || ''));
    });
  });
}

// Each detector returns an array of { vendor, model, vramMb, backend }.
async function detectNvidia() {
  const out = await run('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits']);
  if (!out) return [];
  const gpus = [];
  for (const line of out.trim().split('\n')) {
    const parts = line.split(',').map((s) => s.trim());
    if (parts.length < 2) continue;
    const model = parts[0];
    const vramMb = parseInt(parts[1], 10) || 0;
    if (model) gpus.push({ vendor: 'nvidia', model, vramMb, backend: 'cuda' });
  }
  return gpus;
}

async function detectAmd() {
  // rocm-smi: try JSON output first, fall back to text.
  const jsonOut = await run('rocm-smi', ['--showproductname', '--showmeminfo', 'vram', '--json']);
  if (jsonOut) {
    try {
      const data = JSON.parse(jsonOut);
      const gpus = [];
      for (const [key, info] of Object.entries(data)) {
        if (!key.startsWith('card')) continue;
        const model = info?.['Card series'] || info?.['Card model'] || info?.['GPU ID'] || key;
        const vramRaw = info?.['VRAM Total Memory (B)'] || info?.['vram_total'] || 0;
        const vramMb = Math.floor(Number(vramRaw) / (1024 * 1024)) || 0;
        gpus.push({ vendor: 'amd', model: String(model), vramMb, backend: 'rocm' });
      }
      if (gpus.length) return gpus;
    } catch { /* fall through to text parsing */ }
  }
  const textOut = await run('rocm-smi', ['--showproductname']);
  if (!textOut) return [];
  const gpus = [];
  for (const line of textOut.split('\n')) {
    const m = line.match(/card\d+:\s*(.+)/i);
    if (m) gpus.push({ vendor: 'amd', model: m[1].trim(), vramMb: 0, backend: 'rocm' });
  }
  return gpus;
}

async function detectIntel() {
  // sycl-ls lists Intel oneAPI devices; clinfo lists OpenCL platforms.
  const sycl = await run('sycl-ls', []);
  const gpus = [];
  if (sycl) {
    for (const line of sycl.split('\n')) {
      if (/intel/i.test(line) && /gpu/i.test(line)) {
        const model = line.trim().slice(0, 120);
        gpus.push({ vendor: 'intel', model, vramMb: 0, backend: 'sycl' });
      }
    }
  }
  return gpus;
}

// Normalized GPU capability list, vendor-agnostic.
export async function detectGpus() {
  const [nvidia, amd, intel] = await Promise.all([detectNvidia(), detectAmd(), detectIntel()]);
  return [...nvidia, ...amd, ...intel];
}

// Node-level capability summary used for registration.
export async function detectNode() {
  return {
    hostname: os.hostname(),
    cpuCores: os.cpus()?.length || 1,
    ramMb: Math.floor(os.totalmem() / (1024 * 1024)),
    gpus: await detectGpus(),
    backends: await availableBackends(),
  };
}

async function availableBackends() {
  const backends = ['cpu'];
  if (await run('nvidia-smi', ['--version'])) backends.push('cuda');
  if (await run('rocm-smi', ['--version'])) backends.push('rocm');
  if (await run('clinfo', ['--version'])) backends.push('opencl');
  // Vulkan and WebGPU are planned; detect their tooling opportunistically.
  if (await run('vulkaninfo', ['--summary'])) backends.push('vulkan');
  return [...new Set(backends)];
}

// Pick the primary GPU (largest VRAM) for the legacy single-gpu fields.
export function primaryGpu(gpus) {
  if (!gpus || gpus.length === 0) return null;
  return [...gpus].sort((a, b) => (b.vramMb || 0) - (a.vramMb || 0))[0];
}
