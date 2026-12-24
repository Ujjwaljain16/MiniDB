import { MiniDB } from '../../src/MiniDB.js';
import { parseSQL } from '../../src/sql/Parser.js';
import type { PhysicalNode } from '../../src/optimizer/PhysicalPlan.js';

describe('hash join', () => {
  let db: MiniDB;

  beforeAll(async () => {
    db = await MiniDB.inMemory({ poolSize: 16 });
    await db.execute('CREATE TABLE a (id INT, k INT, s VARCHAR(8))');
    await db.execute('CREATE TABLE b (id INT, k INT, s VARCHAR(8))');
    await db.execute('CREATE TABLE empty (id INT, k INT)');
    const values = (n: number, mod: number) => Array.from({ length: n }, (_, i) =>
      `(${i}, ${i % 7 === 0 ? 'NULL' : i % mod}, 's${i % 3}')`).join(', ');
    await db.execute(`INSERT INTO a VALUES ${values(120, 20)}`);
    await db.execute(`INSERT INTO b VALUES ${values(90, 25)}`);
  });

  afterAll(async () => {
    expect(db.bufferPool.stats().pinnedPages).toBe(0);
    await db.close();
  });

  const toNestedLoop = (node: any): PhysicalNode => {
    const copy = { ...node };
    if (copy.kind === 'phys_hash_join') copy.kind = 'phys_nlj';
    for (const side of ['child', 'left', 'right']) if (copy[side]?.kind?.startsWith('phys_')) copy[side] = toNestedLoop(copy[side]);
    return copy;
  };

  const run = async (plan: PhysicalNode) => {
    const txn = await db.txnManager.begin();
    try {
      return (await db.executor.execute(plan, { ...db, txn, txnId: txn.txnId } as any)).rows;
    } finally {
      await db.txnManager.commit(txn.txnId);
    }
  };

  it.each([
    ['duplicate and NULL keys', 'SELECT a.id, b.id FROM a JOIN b ON a.k = b.k', true],
    ['two keys', 'SELECT a.id, b.id FROM a JOIN b ON a.k = b.k AND b.s = a.s', true],
    ['a key plus a range condition', 'SELECT a.id, b.id FROM a JOIN b ON a.k = b.k AND a.id < b.id', true],
    ['string keys', 'SELECT a.id, b.id FROM a JOIN b ON a.s = b.s', true],
    ['three tables', 'SELECT x.id, y.id, z.id FROM a x JOIN b y ON x.k = y.k JOIN a z ON y.id = z.id', true],
    ['an empty input', 'SELECT a.id FROM a JOIN empty ON a.k = empty.k', false],
  ])('matches the nested loop output for %s', async (_name, sql, hasRows) => {
    const plan = db.planner.plan(db.binder.bind(parseSQL(sql) as any));
    expect(db.executor.explainTree(plan)).toContain('phys_hash_join');
    const rows = await run(plan);
    expect(rows).toEqual(await run(toNestedLoop(plan)));
    expect(rows.length > 0).toBe(hasRows);
  });

  it('keeps nested loops for joins without an equality between the tables', async () => {
    const plan = String((await db.execute('EXPLAIN SELECT a.id FROM a JOIN b ON a.k < b.k')).rows[0]![0]);
    expect(plan).toContain('phys_nlj [k < k]');
  });

  it('reads each input once', async () => {
    const text = String((await db.execute('EXPLAIN ANALYZE SELECT a.id FROM a JOIN b ON a.k = b.k')).rows[0]![0]);
    expect(text).toMatch(/phys_seq_scan \[a\].*actual rows=120,/);
    expect(text).toMatch(/phys_seq_scan \[b\].*actual rows=90,/);
  });

  it('stops early under LIMIT without leaking pins', async () => {
    expect((await db.execute('SELECT a.id FROM a JOIN b ON a.k = b.k LIMIT 3')).rows).toHaveLength(3);
    expect(db.bufferPool.stats().pinnedPages).toBe(0);
  });
});
