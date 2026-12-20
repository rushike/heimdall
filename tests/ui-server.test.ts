import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { HeimdallDB } from '../src/db/sqlite.js';
import { startUiServer } from '../src/ui/server.js';

describe('UI server', () => {
  it('serves built dashboard, /api/timeseries, and blocks traversal', async () => {
    const db = new HeimdallDB(':memory:');
    const config = { ...loadConfig(), host: '127.0.0.1', uiPort: 0 };
    const ui = await startUiServer(config, db);
    const baseUrl = `http://127.0.0.1:${ui.port}`;

    try {
      const tsRes = await fetch(`${baseUrl}/api/timeseries?sinceSec=3600&bucketSec=60`);
      expect(tsRes.status).toBe(200);
      const tsBody = (await tsRes.json()) as { sinceMs: number; bucketMs: number; points: unknown[] };
      expect(tsBody.bucketMs).toBe(60_000);
      expect(Array.isArray(tsBody.points)).toBe(true);

      const travRes = await fetch(`${baseUrl}/%2e%2e/package.json`);
      expect(travRes.status).toBe(404);
    } finally {
      await ui.close();
      db.close();
    }
  });
});
