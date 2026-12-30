// Cross-platform CPU detection and monitoring for Golden Web.
//
// Detects Intel, AMD, ARM and other processors. Reports physical cores, logical
// threads, clock speed, RAM, capabilities and live utilization. Works on
// Windows, Linux and macOS using only node:os and node:child_process.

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

function detectManufacturer(model) {
  const m = String(model || '').toLowerCase();
  if (m.includes('intel')) return 'intel';
  if (m.includes('amd')) return 'amd';
  if (m.includes('arm') || m.includes('apple') || m.includes('cortex')) return 'arm';
  return 'unknown';
}

// Parse /proc/cpuinfo on Linux for model name and MHz.
async function linuxCpuInfo() {
  const out = await run('cat', ['/proc/cpuinfo']);
  if (!out) return null;
  const model = (out.match(/^model name\s*:\s*(.+)$/m) || [])[1]?.trim() || null;
  const mhz = parseFloat((out.match(/^cpu MHz\s*:\s*([\d.]+)/m) || [])[1]) || 0;
  const cores = (out.match(/^core id\s*:/gm) || []).length || null;
  return { model, mhz, cores };
}

// macOS: sysctl.
async function macCpuInfo() {
  const brand = await run('sysctl', ['-n', 'machdep.cpu.brand_string']);
  const cores = await run('sysctl', ['-n', 'hw.physicalcpu']);
  const threads = await run('sysctl', ['-n', 'hw.logicalcpu']);
  const mhz = await run('sysctl', ['-n', 'hw.cpufrequency']);
  return {
    model: brand?.trim() || null,
    physicalCores: parseInt(cores, 10) || null,
    logicalThreads: parseInt(threads, 10) || null,
    mhz: mhz ? Math.round(parseInt(mhz, 10) / 1_000_000) : 0,
  };
}

// Windows: wmic.
async function windowsCpuInfo() {
  const out = await run('wmic', ['cpu', 'get', 'Name,NumberOfCores,NumberOfLogicalProcessors,MaxClockSpeed', '/format:csv']);
  if (!out) return null;
  const lines = out.trim().split('\n').filter(Boolean);
  // skip header
  const data = lines.slice(1);
  if (!data.length) return null;
  const parts = data[0].split(',');
  // csv: Node,MaxClockSpeed,Name,NumberOfCores,NumberOfLogicalProcessors
  return {
    model: parts[2]?.trim() || null,
    physicalCores: parseInt(parts[3], 10) || null,
    logicalThreads: parseInt(parts[4], 10) || null,
    mhz: parseInt(parts[1], 10) || 0,
  };
}

export async function detectCpu() {
  const platform = process.platform;
  let info = null;
  if (platform === 'linux') info = await linuxCpuInfo();
  else if (platform === 'darwin') info = await macCpuInfo();
  else if (platform === 'win32') info = await windowsCpuInfo();

  const cpus = os.cpus() || [];
  const model = info?.model || cpus[0]?.model || 'unknown';
  const physicalCores = info?.physicalCores || Math.max(1, Math.floor(cpus.length / 2)) || 1;
  const logicalThreads = info?.logicalThreads || cpus.length || 1;
  const mhz = info?.mhz || (cpus[0]?.speed || 0);

  return {
    platform,
    manufacturer: detectManufacturer(model),
    model,
    physicalCores,
    logicalThreads,
    clockMhz: mhz,
    ramMb: Math.floor(os.totalmem() / (1024 * 1024)),
    freeRamMb: Math.floor(os.freemem() / (1024 * 1024)),
    capabilities: detectCapabilities(model, cpus),
  };
}

function detectCapabilities(model, cpus) {
  const caps = ['standard'];
  const m = String(model).toLowerCase();
  if (m.includes('avx2')) caps.push('avx2');
  if (m.includes('avx512')) caps.push('avx512');
  if (m.includes('sse4')) caps.push('sse4');
  if (m.includes('neon') || m.includes('arm')) caps.push('neon');
  // os.cpus() features (node 20+ may expose)
  if (cpus[0]?.model?.toLowerCase().includes('avx')) caps.push('avx');
  return [...new Set(caps)];
}

// Live utilization snapshot (non-blocking, best-effort).
export function cpuUtilization() {
  const cpus = os.cpus() || [];
  let idle = 0, total = 0;
  for (const c of cpus) {
    for (const t of Object.values(c.times)) total += t;
    idle += c.times.idle;
  }
  const busyPct = total > 0 ? Math.round((1 - idle / total) * 1000) / 10 : 0;
  return {
    busyPct,
    freeRamMb: Math.floor(os.freemem() / (1024 * 1024)),
    loadAvg: os.loadavg ? os.loadavg() : [0, 0, 0],
    uptimeSec: Math.floor(os.uptime()),
  };
}

// Estimate safe available capacity for accepting work (0..1).
export function availableCapacity(cpu, util) {
  const u = util?.busyPct ?? 0;
  if (u > 80) return 0;
  const freeRatio = 1 - u / 100;
  const ramOk = (util?.freeRamMb ?? cpu.ramMb) > 512;
  if (!ramOk) return 0;
  return Math.max(0, Math.min(1, freeRatio * 0.8));
}

// Temperature (best-effort, platform-specific).
export async function cpuTemperature() {
  if (process.platform === 'linux') {
    const out = await run('cat', ['/sys/class/thermal/thermal_zone0/temp']);
    if (out) {
      const t = parseInt(out.trim(), 10);
      if (Number.isFinite(t)) return t / 1000;
    }
  }
  if (process.platform === 'darwin') {
    const out = await run('osx-cpu-temp', []);
    if (out) {
      const m = out.match(/([\d.]+)/);
      if (m) return parseFloat(m[1]);
    }
  }
  return null;
}
