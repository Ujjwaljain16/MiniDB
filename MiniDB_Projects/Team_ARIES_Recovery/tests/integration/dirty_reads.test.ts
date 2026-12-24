import { MiniDB } from '../../src/MiniDB.js';
import type { Transaction } from '../../src/common/interfaces.js';

describe('readers and uncommitted changes', () => {
  let db: MiniDB;
  let writer: Transaction;

  beforeEach(async () => {
    db = await MiniDB.inMemory({ poolSize: 16 });
    await db.execute('CREATE TABLE t (id INT, v INT)');
    await db.execute('CREATE INDEX idx ON t (id)');
    await db.execute('INSERT INTO t VALUES (1, 10), (2, 20), (3, 30)');
    writer = await db.txnManager.begin();
  });

  afterEach(async () => {
    expect(db.bufferPool.stats().pinnedPages).toBe(0);
    await db.close();
  });

  const write = (sql: string) => db.execute(sql, writer.txnId);

  /** Start a query, check that it waits for the writer, and return its rows once `finish` ran. */
  const readAcross = async (sql: string, finish: () => Promise<void>) => {
    let finished = false;
    const reading = db.execute(sql).then(res => { finished = true; return res.rows; });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(finished).toBe(false);
    await finish();
    return reading;
  };
  const commit = () => db.txnManager.commit(writer.txnId);
  const abort = () => db.txnManager.abort(writer.txnId);

  const SCAN = 'SELECT * FROM t';
  const LOOKUP = 'SELECT * FROM t WHERE id = 2';
  const ALL = [[1, 10], [2, 20], [3, 30]];

  it('uses the access paths these tests are about', async () => {
    expect(String((await db.execute(`EXPLAIN ${SCAN}`)).rows[0]![0])).toContain('phys_seq_scan');
    expect(String((await db.execute(`EXPLAIN ${LOOKUP}`)).rows[0]![0])).toContain('phys_index_scan');
    await commit();
  });

  it.each([
    [SCAN, ALL, [[1, 10], [3, 30]]],
    [LOOKUP, [[2, 20]], []],
  ])('waits for a delete before answering %s', async (sql, ifAborted, ifCommitted) => {
    await write('DELETE FROM t WHERE id = 2');
    expect(await readAcross(sql, abort)).toEqual(ifAborted);

    writer = await db.txnManager.begin();
    await write('DELETE FROM t WHERE id = 2');
    expect(await readAcross(sql, commit)).toEqual(ifCommitted);
  });

  it('waits for an insert, however the read and the insert interleave', async () => {
    const inserting = write('INSERT INTO t VALUES (4, 40), (5, 50)');
    const reading = db.execute(SCAN);
    await inserting;
    await abort();
    expect((await reading).rows).toEqual(ALL);
  });

  it('range lookups keep the rows after one that is deleted meanwhile', async () => {
    await write('DELETE FROM t WHERE id = 2');
    const plan = { kind: 'phys_index_scan', tableId: 't', indexId: 'idx', keyColumn: 'id', schema: db.catalog.getTable('t' as any).schema, lowKey: 1, highKey: 3, estRows: 3, estCost: 1 };
    const reader = await db.txnManager.begin();
    const reading = db.executor.execute(plan as any, { ...db, txn: reader, txnId: reader.txnId } as any);
    await new Promise(resolve => setTimeout(resolve, 20));
    await commit();
    expect((await reading).rows).toEqual([[1, 10], [3, 30]]);
    await db.txnManager.commit(reader.txnId);
  });

  it('a transaction sees its own changes without waiting', async () => {
    await write('DELETE FROM t WHERE id = 2');
    await write('INSERT INTO t VALUES (2, 21)');
    expect((await write(LOOKUP)).rows).toEqual([[2, 21]]);
    expect((await write(SCAN)).rows).toEqual([[1, 10], [3, 30], [2, 21]]);
    await commit();
    expect((await db.execute(LOOKUP)).rows).toEqual([[2, 21]]);
  });

  it('removes the index entry once the delete commits', async () => {
    await write('DELETE FROM t WHERE id = 2');
    await commit();
    const rids = [];
    for await (const rid of db.catalog.getTable('t' as any).indexes['idx' as any]!.tree.searchRange(2, 2)) rids.push(rid);
    expect(rids).toEqual([]);
  });
});
