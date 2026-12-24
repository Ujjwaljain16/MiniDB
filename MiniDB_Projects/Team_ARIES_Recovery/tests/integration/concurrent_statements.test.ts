import * as fs from 'fs';
import * as path from 'path';
import { MiniDB } from '../../src/MiniDB.js';
import { LogManager } from '../../src/recovery/LogManager.js';

describe('statements running at the same time', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(process.cwd(), 'concurrent-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('writes each WAL record once when flushes overlap', async () => {
    const log = new LogManager(path.join(dir, 'wal.log'));
    await log.init();
    const begin = await log.append({ txnId: 1 as any, type: 'BEGIN', prevLsn: -1 as any });
    const commit = await log.append({ txnId: 1 as any, type: 'COMMIT', prevLsn: begin });
    await Promise.all([log.flush(commit), log.flush(begin), log.flush(commit)]);

    const lsns = [];
    for await (const record of log.iterator(0 as any)) lsns.push(record.lsn);
    expect(lsns).toEqual([begin, commit]);
    await log.close();
  });

  it.each([64, 12])('keeps every committed row, before and after a crash (pool of %i)', async (poolSize) => {
    let db = new MiniDB(dir, poolSize);
    await db.open();
    await db.execute('CREATE TABLE t (id INT, s VARCHAR(64))');
    await db.execute('CREATE INDEX idx ON t (id)');
    const ids = Array.from({ length: 400 }, (_, i) => i);
    for (let i = 0; i < 400; i += 40) {
      await Promise.all(ids.slice(i, i + 40).map(id => db.execute(`INSERT INTO t VALUES (${id}, '${'x'.repeat(64)}')`)));
    }

    const heapIds = async () => (await db.execute('SELECT id FROM t')).rows.map(r => Number(r[0])).sort((a, b) => a - b);
    expect(await heapIds()).toEqual(ids);
    const rids = [];
    for await (const rid of db.catalog.getTable('t' as any).indexes['idx' as any]!.tree.searchRange(null, null)) rids.push(`${rid.pageId}:${rid.slotId}`);
    expect(new Set(rids).size).toBe(400);
    expect(db.bufferPool.stats().pinnedPages).toBe(0);

    db.deadlockDetector.stop();
    await db.logManager.flush(db.logManager.currentLsn());
    await db.logManager.close();
    await db.diskManager.close();
    db = new MiniDB(dir, poolSize);
    await db.open();
    expect(await heapIds()).toEqual(ids);
    await db.close();
  }, 30000);
});
