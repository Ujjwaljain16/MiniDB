import * as fs from 'fs';
import * as path from 'path';
import { MiniDB } from '../../src/MiniDB.js';
import type { Transaction } from '../../src/common/interfaces.js';

const rowsOf = async (db: MiniDB, sql: string, txn?: Transaction) => (await db.execute(sql, txn?.txnId)).rows;

describe('aborting a transaction', () => {
  let db: MiniDB;

  beforeEach(async () => {
    db = await MiniDB.inMemory({ poolSize: 16 });
    await db.execute('CREATE TABLE t (id INT, v INT)');
    await db.execute('CREATE INDEX idx_t_id ON t (id)');
  });

  afterEach(async () => {
    expect(db.bufferPool.stats().pinnedPages).toBe(0);
    await db.close();
  });

  const indexed = async (id: number) => {
    const rids = [];
    for await (const rid of db.catalog.getTable('t' as any).indexes['idx_t_id' as any]!.tree.searchRange(id, id)) rids.push(rid);
    return rids;
  };

  it('undoes inserts and deletes in the heap and the index', async () => {
    await db.execute('INSERT INTO t VALUES (1, 10)');
    const txn = await db.txnManager.begin();
    await db.execute('INSERT INTO t VALUES (2, 20)', txn.txnId);
    await db.execute('DELETE FROM t WHERE id = 1', txn.txnId);
    await db.txnManager.abort(txn.txnId);

    expect(await rowsOf(db, 'SELECT * FROM t')).toEqual([[1, 10]]);
    expect(await rowsOf(db, 'SELECT * FROM t WHERE id = 1')).toEqual([[1, 10]]);
    expect(await rowsOf(db, 'SELECT * FROM t WHERE id = 2')).toEqual([]);
    expect(await indexed(1)).toHaveLength(1);
    expect(await indexed(2)).toHaveLength(0);
  });

  it('undoes many changes, including rows it inserted and deleted itself', async () => {
    for (let i = 0; i < 300; i++) await db.execute(`INSERT INTO t VALUES (${i}, ${i})`);
    const txn = await db.txnManager.begin();
    await db.execute('DELETE FROM t WHERE id < 200', txn.txnId);
    for (let i = 0; i < 300; i++) await db.execute(`INSERT INTO t VALUES (${i}, -1)`, txn.txnId);
    await db.execute('DELETE FROM t WHERE v = -1', txn.txnId);
    await db.txnManager.abort(txn.txnId);

    const rows = await rowsOf(db, 'SELECT * FROM t');
    expect(rows.sort((a: any, b: any) => a[0] - b[0])).toEqual(Array.from({ length: 300 }, (_, i) => [i, i]));
    for (const id of [0, 150, 299]) expect(await indexed(id)).toHaveLength(1);
  });

  it('undoes what a failing auto-commit statement already wrote', async () => {
    const { tree } = db.catalog.getTable('t' as any).indexes['idx_t_id' as any]!;
    const insert = tree.insert.bind(tree);
    let calls = 0;
    tree.insert = async (key: any, rid: any) => {
      if (++calls === 2) throw new Error('index write failed');
      return insert(key, rid);
    };
    await expect(db.execute('INSERT INTO t VALUES (1, 10), (2, 20)')).rejects.toThrow('index write failed');
    tree.insert = insert;

    expect(await rowsOf(db, 'SELECT * FROM t')).toEqual([]);
    expect(await indexed(1)).toHaveLength(0);
    expect(db.txnManager.activeTransactions().size).toBe(0);
  });

  it("does not overwrite another transaction's row when restoring a deleted one", async () => {
    await db.execute('INSERT INTO t VALUES (1, 10)');
    const txn = await db.txnManager.begin();
    await db.execute('DELETE FROM t WHERE id = 1', txn.txnId);
    await db.execute('INSERT INTO t VALUES (2, 20)');
    await db.txnManager.abort(txn.txnId);

    expect((await rowsOf(db, 'SELECT * FROM t')).sort()).toEqual([[1, 10], [2, 20]]);
  });

  it('does not show a waiting reader the rows that were rolled back', async () => {
    const txn = await db.txnManager.begin();
    await db.execute('INSERT INTO t VALUES (1, 10)', txn.txnId);
    const reading = rowsOf(db, 'SELECT * FROM t');
    await new Promise(resolve => setTimeout(resolve, 10));
    await db.txnManager.abort(txn.txnId);
    expect(await reading).toEqual([]);
  });

  it('runs a single rollback when abort is called twice at once', async () => {
    await db.execute('INSERT INTO t VALUES (1, 10)');
    const txn = await db.txnManager.begin();
    await db.execute('DELETE FROM t WHERE id = 1', txn.txnId);
    await Promise.all([db.txnManager.abort(txn.txnId), db.txnManager.abort(txn.txnId)]);

    const types = (await rowsOf(db, 'SHOW WAL')).filter(r => r[1] === txn.txnId).map(r => r[2]);
    expect(types).toEqual(['BEGIN', 'DELETE', 'CLR', 'ABORT']);
    expect(await rowsOf(db, 'SELECT * FROM t')).toEqual([[1, 10]]);
  });

  it('restores rows on a full page after another rollback repacked it', async () => {
    await db.execute('CREATE TABLE w (id INT, s VARCHAR(400))');
    // Found through the index, so each delete locks only its own row.
    await db.execute('CREATE INDEX idx_w_id ON w (id)');
    const s = 'x'.repeat(400);
    for (let i = 0; i < 9; i++) await db.execute(`INSERT INTO w VALUES (${i}, '${s}')`);
    const a = await db.txnManager.begin();
    const b = await db.txnManager.begin();
    await db.execute('DELETE FROM w WHERE id = 3', a.txnId);
    await db.execute('DELETE FROM w WHERE id = 5', b.txnId);
    await db.txnManager.abort(b.txnId);
    await db.execute(`INSERT INTO w VALUES (100, '${s}')`);
    await db.txnManager.abort(a.txnId);

    const rows = await rowsOf(db, 'SELECT * FROM w');
    expect(rows.map(r => r[0]).sort((x: any, y: any) => x - y)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 100]);
    expect(rows.every(r => r[1] === s)).toBe(true);
  });
});

describe('aborts and crashes', () => {
  let dir: string;
  let db: MiniDB;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(process.cwd(), 'crash-abort-'));
    db = new MiniDB(dir);
    await db.open();
    await db.execute('CREATE TABLE t (id INT, v INT)');
    await db.execute('INSERT INTO t VALUES (1, 10)');
  });

  afterEach(async () => {
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** The WAL reaches disk, the buffer pool does not. */
  const crashAndReopen = async () => {
    db.deadlockDetector.stop();
    await db.logManager.flush(db.logManager.currentLsn());
    await db.logManager.close();
    await db.diskManager.close();
    db = new MiniDB(dir);
    await db.open();
  };

  const change = async () => {
    const txn = await db.txnManager.begin();
    await db.execute('INSERT INTO t VALUES (2, 20)', txn.txnId);
    await db.execute('INSERT INTO t VALUES (3, 30)', txn.txnId);
    await db.execute('DELETE FROM t WHERE id = 1', txn.txnId);
    return txn;
  };

  it('keeps an abort undone after a crash', async () => {
    const txn = await change();
    await db.txnManager.abort(txn.txnId);
    await crashAndReopen();
    expect(await rowsOf(db, 'SELECT * FROM t')).toEqual([[1, 10]]);
  });

  it('finishes an abort that a crash interrupted, without undoing twice', async () => {
    const txn = await change();
    const manager = db.txnManager as any;
    const undo = manager.undoChange;
    let undone = 0;
    manager.undoChange = async (record: any) => {
      if (undone++ === 1) throw new Error('crash');
      return undo(record);
    };
    await expect(db.txnManager.abort(txn.txnId)).rejects.toThrow('crash');
    await crashAndReopen();

    expect(await rowsOf(db, 'SELECT * FROM t')).toEqual([[1, 10]]);
    const clrs = [];
    for await (const r of db.logManager.iterator(0 as any)) if (r.type === 'CLR') clrs.push(r);
    expect(clrs).toHaveLength(3);
  });

  it('keeps losers undone when the database crashes again after recovery', async () => {
    await change();
    await crashAndReopen();
    await crashAndReopen();
    expect(await rowsOf(db, 'SELECT * FROM t')).toEqual([[1, 10]]);
  });
});
