import * as fs from 'fs';
import * as path from 'path';
import { MiniDB } from '../../src/MiniDB.js';

describe('BEGIN, COMMIT and ROLLBACK', () => {
  let db: MiniDB;
  const rows = async () => (await db.execute('SELECT * FROM t')).rows;

  beforeEach(async () => {
    db = await MiniDB.inMemory({ poolSize: 16 });
    await db.execute('CREATE TABLE t (id INT)');
    await db.execute('INSERT INTO t VALUES (1)');
  });

  afterEach(async () => {
    await db.close();
  });

  it('ROLLBACK undoes every statement since BEGIN', async () => {
    await db.execute('BEGIN');
    await db.execute('INSERT INTO t VALUES (2)');
    await db.execute('DELETE FROM t WHERE id = 1');
    expect(await rows()).toEqual([[2]]);
    await db.execute('ROLLBACK');
    expect(await rows()).toEqual([[1]]);
    expect(db.txnManager.activeTransactions().size).toBe(0);
  });

  it.each(['COMMIT', 'END', 'commit transaction'])('%s keeps them', async (sql) => {
    await db.execute('BEGIN TRANSACTION');
    await db.execute('INSERT INTO t VALUES (2)');
    await db.execute(sql);
    expect(await rows()).toEqual([[1], [2]]);
    await expect(db.execute('ROLLBACK')).rejects.toThrow('No transaction is active');
  });

  it('rejects statements that do not fit the current state', async () => {
    await expect(db.execute('COMMIT')).rejects.toThrow('No transaction is active');
    await db.execute('BEGIN');
    await expect(db.execute('BEGIN')).rejects.toThrow('A transaction is already active');
  });

  it('stays open after a statement that fails', async () => {
    await db.execute('BEGIN');
    await db.execute('INSERT INTO t VALUES (2)');
    await expect(db.execute('SELECT * FROM missing')).rejects.toThrow();
    await expect(db.execute('not sql')).rejects.toThrow();
    await db.execute('ROLLBACK');
    expect(await rows()).toEqual([[1]]);
  });

  describe('when a statement fails partway', () => {
    const TOO_BIG = `(9, '${'x'.repeat(5000)}')`; // fits the column but not a page
    const all = async () => (await db.execute('SELECT id FROM w')).rows;

    beforeEach(async () => {
      await db.execute('CREATE TABLE w (id INT, s VARCHAR(6000))');
      await db.execute('CREATE INDEX idx ON w (id)');
      await db.execute("INSERT INTO w VALUES (1, 'a'), (2, 'b')");
      await db.execute('BEGIN');
      await db.execute('DELETE FROM w WHERE id = 1');
      await db.execute("INSERT INTO w VALUES (3, 'c')");
      await expect(db.execute(`INSERT INTO w VALUES (4, 'd'), (5, 'e'), ${TOO_BIG}`)).rejects.toThrow('Failed to insert');
    });

    it('undoes only that statement and commits the rest', async () => {
      expect(await all()).toEqual([[2], [3]]);
      await db.execute("INSERT INTO w VALUES (6, 'f')");
      await db.execute('COMMIT');
      expect(await all()).toEqual([[2], [3], [6]]);
      for (const [id, found] of [[1, 0], [3, 1], [4, 0], [6, 1]]) {
        expect((await db.execute(`SELECT id FROM w WHERE id = ${id}`)).rows).toHaveLength(found!);
      }
    });

    it('can still roll everything back', async () => {
      await db.execute("INSERT INTO w VALUES (6, 'f')");
      await db.execute('ROLLBACK');
      expect(await all()).toEqual([[1], [2]]);
      expect((await db.execute('SELECT id FROM w WHERE id = 1')).rows).toEqual([[1]]);
    });

    it('keeps the rows of statements issued at the same time', async () => {
      const results = await Promise.allSettled([
        db.execute(`INSERT INTO w VALUES (7, 'g'), ${TOO_BIG}`),
        db.execute("INSERT INTO w VALUES (8, 'h')"),
        db.execute('COMMIT'),
      ]);
      expect(results.map(r => r.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
      expect(await all()).toEqual([[2], [3], [8]]);
    });
  });

  it('puts back rows that a failed DELETE had removed, in the index too', async () => {
    await db.execute('CREATE INDEX idx_t ON t (id)');
    await db.execute('INSERT INTO t VALUES (2), (3)');
    await db.execute('BEGIN');
    const { heapFile, indexes } = db.catalog.getTable('t' as any);
    const deleteTuple = heapFile.deleteTuple.bind(heapFile);
    let calls = 0;
    heapFile.deleteTuple = async (rid: any, ctx: any) => {
      if (++calls === 3) throw new Error('disk error');
      return deleteTuple(rid, ctx);
    };
    await expect(db.execute('DELETE FROM t')).rejects.toThrow('disk error');
    await db.execute('COMMIT');

    expect(await rows()).toEqual([[1], [2], [3]]);
    const rids = [];
    for await (const rid of indexes['idx_t' as any]!.tree.searchRange(null, null)) rids.push(rid);
    expect(rids).toHaveLength(3);
  });

  it('ends a transaction started from code', async () => {
    const txn = await db.txnManager.begin();
    await db.execute('INSERT INTO t VALUES (2)', txn.txnId);
    await db.execute('ROLLBACK', txn.txnId);
    expect(await rows()).toEqual([[1]]);
  });
});

describe('BEGIN on a file-backed database', () => {
  let dir: string;
  let db: MiniDB;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(process.cwd(), 'sql-txn-'));
    db = new MiniDB(dir);
    await db.open();
    await db.execute('CREATE TABLE t (id INT, v INT)');
    await db.execute('CREATE INDEX idx ON t (id)');
    await db.execute('INSERT INTO t VALUES (1, 0), (2, 0)');
  });

  afterEach(async () => {
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('rolls back a transaction left open at close', async () => {
    await db.execute('BEGIN');
    await db.execute('DELETE FROM t WHERE id = 1');
    await db.close();
    db = new MiniDB(dir);
    await db.open();
    expect((await db.execute('SELECT * FROM t WHERE id = 1')).rows).toEqual([[1, 0]]);
  });

  it('is over once the deadlock detector aborts it', async () => {
    const other = await db.txnManager.begin();
    await db.execute('BEGIN');
    await db.execute('INSERT INTO t VALUES (3, 0)', other.txnId);
    await db.execute('INSERT INTO t VALUES (4, 0)');

    const othersRows = db.execute('SELECT id FROM t', other.txnId);
    await expect(db.execute('SELECT id FROM t')).rejects.toThrow('aborted while waiting for lock');
    expect((await othersRows).rows).toEqual([[1], [2], [3]]);
    await db.execute('COMMIT', other.txnId);

    await expect(db.execute('ROLLBACK')).rejects.toThrow('No transaction is active');
    expect((await db.execute('SELECT id FROM t')).rows).toEqual([[1], [2], [3]]);
  });
});
