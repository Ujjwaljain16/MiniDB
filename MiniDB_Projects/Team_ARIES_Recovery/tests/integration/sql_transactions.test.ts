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
