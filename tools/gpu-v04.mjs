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

// Speech recognition runs on the CPU unless the user opts in with SCROLLLESS_ASR=gpu.
export const gpuAsrSelected = () => process.env.SCROLLLESS_ASR === 'gpu';
