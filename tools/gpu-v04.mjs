import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const privateDir = fileURLToPath(new URL('../.video-scout/', import.meta.url));

export async function withGpuLease(useGpu, path = privateDir + 'gpu-v04.sqlite') {
  mkdirSync(privateDir, { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;');
    // The OS releases the SQLite lock if the owning process exits.
    return await useGpu();
  } finally {
    db.close();
  }
}

export function withWhisperGpu(useGpu) {
  return withGpuLease(async () => {
    let response;
    try {
      response = await fetch('http://127.0.0.1:11434/api/ps', { signal: AbortSignal.timeout(3000), redirect: 'error' });
    } catch (error) {
      if (error.cause?.code === 'ECONNREFUSED') return useGpu();
      throw Object.assign(new Error('OLLAMA_GPU_STATUS_UNKNOWN'), { diagnostic: 'OLLAMA_GPU_STATUS_UNKNOWN' });
    }
    if (!response.ok) throw Object.assign(new Error('OLLAMA_GPU_STATUS_UNKNOWN'), { diagnostic: 'OLLAMA_GPU_STATUS_UNKNOWN' });
    const { models } = await response.json();
    if (!Array.isArray(models) || models.length) {
      throw Object.assign(new Error('GPU_BUSY_WITH_OLLAMA'), { diagnostic: 'GPU_BUSY_WITH_OLLAMA' });
    }
    return useGpu();
  });
}
