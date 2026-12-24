import { Operator } from '../Operator.js';
import type { PhysSeqScan } from '../../optimizer/PhysicalPlan.js';
import type { ExecContext, TupleSlot } from '../../common/interfaces.js';
import { LockMode } from '../../common/interfaces.js';
import type { RID, Tuple } from '../../common/types.js';

export class SeqScanOp extends Operator {
  private iterator: AsyncIterableIterator<[RID, Tuple | null]> | undefined;

  constructor(private plan: PhysSeqScan) {
    super();
  }

  async open(ctx: ExecContext): Promise<void> {
    this.ctx = ctx;
    const tableInfo = this.ctx.catalog.getTable(this.plan.tableId);
    if (!tableInfo) {
      throw new Error(`SeqScanOp: Table not found ${this.plan.tableId}`);
    }
    
    // We scan using the schema required by the query plan
    this.iterator = tableInfo.heapFile.scanPending(
      this.plan.schema, (rid: RID) => ctx.lockManager.isLocked(rid, ctx.txn.txnId));
  }

  async next(): Promise<TupleSlot | null> {
    const { lockManager, txn, catalog } = this.ctx;
    while (true) {
      const result = await this.iterator!.next();
      if (result.done) {
        return null;
      }

      const [rid, tuple] = result.value;

      // Strict 2PL: Acquire Shared Lock for read visibility
      const contended = lockManager.isLocked(rid, txn.txnId);
      await lockManager.acquireRowLock(txn.txnId, rid, LockMode.S);
      if (tuple && !contended) return { tuple, rid };

      // The holder may have changed the row, or rolled a change back, before we got the lock.
      const current = await catalog.getTable(this.plan.tableId).heapFile.getTuple(rid, this.plan.schema);
      if (current) return { tuple: current, rid };
    }
  }

  async close(): Promise<void> {
    // Ending the generator early runs its finally block, which unpins the current page.
    await this.iterator?.return?.();
    this.iterator = undefined;
  }
}
