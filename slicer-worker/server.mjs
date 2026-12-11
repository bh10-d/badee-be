import { existsSync } from 'fs';
import http from 'http';
import { getSlicerRuntimeConfig, runSliceJob } from './slice-runner.mjs';

const PORT = Number(process.env.PORT || 6010);
const cfg = getSlicerRuntimeConfig();
const MAX_CONCURRENCY = cfg.maxConcurrency;

let activeJobs = 0;
const waitQueue = [];

function acquireSlot() {
  if (activeJobs < MAX_CONCURRENCY) {
    activeJobs++;
    return Promise.resolve();
  }
  return new Promise((resolve) => waitQueue.push(resolve));
}

function releaseSlot() {
  if (waitQueue.length > 0) {
    const next = waitQueue.shift();
    next();
  } else {
    activeJobs = Math.max(0, activeJobs - 1);
  }
}

function readJsonBody(req, maxBytes = 150 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('Payload exceeds 150MB worker limit'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json');

  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200);
    res.end(
      JSON.stringify({
        status: 'ok',
        engine: cfg.slicerBin.toLowerCase().includes('orca') ? 'orcaslicer' : 'prusaslicer',
        binaryPath: cfg.slicerBin,
        binaryAvailable: existsSync(cfg.slicerBin),
        activeJobs,
        queuedJobs: waitQueue.length,
        maxConcurrency: MAX_CONCURRENCY,
      }),
    );
    return;
  }

  if (req.method === 'POST' && req.url === '/slice') {
    try {
      const payload = await readJsonBody(req);
      if (!Array.isArray(payload.files) || payload.files.length === 0) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'At least one STL file is required' }));
        return;
      }
      await acquireSlot();
      try {
        const startedAt = Date.now();
        const result = await runSliceJob(payload);
        res.writeHead(200);
        res.end(
          JSON.stringify({
            ...result,
            durationMs: Date.now() - startedAt,
          }),
        );
      } finally {
        releaseSlot();
      }
    } catch (err) {
      res.writeHead(500);
      res.end(JSON.stringify({ error: err.message || 'Slice error' }));
    }
    return;
  }

  res.writeHead(404);
  res.end(JSON.stringify({ error: 'Not found' }));
});

server.listen(PORT, '0.0.0.0', () => {
  console.info(
    `[slicer-worker] Listening on :${PORT} | bin=${cfg.slicerBin} (exists=${existsSync(cfg.slicerBin)}) | concurrency=${MAX_CONCURRENCY}`,
  );
});
