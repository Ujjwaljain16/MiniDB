import * as fs from 'fs';
import * as path from 'path';
import { MiniDB } from '../../src/MiniDB.js';

describe('indexes after a restart', () => {
  let dir: string;
  let db: MiniDB;

  const reopen = async () => {
    db = new MiniDB(dir);
    await db.open();
  };

  const crash = async () => {
    db.deadlockDetector.stop();
    await db.logManager.flush(db.logManager.currentLsn());
    await db.logManager.close();
    await db.diskManager.close();
  };

  const tree = () => db.catalog.getTable('t' as any).indexes['idx' as any]!.tree;
  const entries = async () => {
    const rids = [];
    for await (const rid of tree().searchRange(null, null)) rids.push(rid);
    return rids.length;
  };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(process.cwd(), 'index-recovery-'));
    await reopen();
    await db.execute('CREATE TABLE t (id INT, v INT)');
    await db.execute('CREATE INDEX idx ON t (id)');
  });

  afterEach(async () => {
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const insert = (from: number, to: number) => db.execute(
    `INSERT INTO t VALUES ${Array.from({ length: to - from }, (_, i) => `(${from + i}, ${from + i})`).join(', ')}`);

  it.each([10, 1000])('finds %i committed rows through the index after a crash', async (n) => {
    await insert(0, n);
    await crash();
    await reopen();

    const id = n >> 1;
    expect(String((await db.execute(`EXPLAIN SELECT * FROM t WHERE id = ${id}`)).rows[0]![0])).toContain('phys_index_scan');
    expect((await db.execute(`SELECT * FROM t WHERE id = ${id}`)).rows).toEqual([[id, id]]);
    expect(await entries()).toBe(n);
  });

  it('leaves uncommitted changes out of the rebuilt index', async () => {
    await insert(0, 5);
    const txn = await db.txnManager.begin();
    await db.execute('INSERT INTO t VALUES (99, 99)', txn.txnId);
    await db.execute('DELETE FROM t WHERE id = 3', txn.txnId);
    await crash();
    await reopen();
    expect(await entries()).toBe(5);
    expect((await db.execute('SELECT * FROM t WHERE id = 3')).rows).toEqual([[3, 3]]);
  });

  it('rebuilds after closing with a transaction still open', async () => {
    await insert(0, 5);
    const txn = await db.txnManager.begin();
    await db.execute('DELETE FROM t WHERE id = 3', txn.txnId);
    await db.close();
    await reopen();
    expect((await db.execute('SELECT * FROM t WHERE id = 3')).rows).toEqual([[3, 3]]);
  });

  it('survives a second crash right after recovery', async () => {
    await insert(0, 50);
    await crash();
    await reopen();
    await crash();
    await reopen();
    expect((await db.execute('SELECT * FROM t WHERE id = 7')).rows).toEqual([[7, 7]]);
  });

  it('keeps the index as it is after a clean close', async () => {
    await insert(0, 50);
    const root = tree().rootPageId();
    await db.close();
    await reopen();
    expect(tree().rootPageId()).toBe(root);
    expect((await db.execute('SELECT * FROM t WHERE id = 7')).rows).toEqual([[7, 7]]);
  });
});
