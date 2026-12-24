import { Operator } from '../Operator.js';
import type { PhysHashJoin } from '../../optimizer/PhysicalPlan.js';
import type { BoundExpression } from '../../sql/LogicalPlan.js';
import type { ExecContext, TupleSlot } from '../../common/interfaces.js';
import type { Tuple } from '../../common/types.js';
import { evaluate } from '../Evaluator.js';

/**
 * Equi-join that reads the right input once into an in-memory hash table and
 * probes it with each left row. Rows come out in nested-loop order.
 */
export class HashJoinOp extends Operator {
  private left: Operator;
  private right: Operator;

  private table: Map<unknown, Tuple[]> | null = null;
  private leftTuple: Tuple = [];
  private matches: Tuple[] = [];
  private matchIdx = 0;

  constructor(private plan: PhysHashJoin, buildChild: (node: any) => Operator) {
    super();
    this.left = buildChild(plan.left);
    this.right = buildChild(plan.right);
  }

  async open(ctx: ExecContext): Promise<void> {
    this.ctx = ctx;
    await this.left.open(ctx);
  }

  async next(): Promise<TupleSlot | null> {
    while (true) {
      while (this.matchIdx < this.matches.length) {
        const joinedTuple = [...this.leftTuple, ...this.matches[this.matchIdx++]!];
        // Covers the non-equality conjuncts, and keys that merely hash alike.
        if (evaluate(this.plan.condition, joinedTuple, [])) return { tuple: joinedTuple };
      }

      const leftSlot = await this.left.next();
      if (!leftSlot) return null;
      this.table ??= await this.buildTable();

      this.leftTuple = leftSlot.tuple;
      const key = hashKey(this.plan.leftKeys, leftSlot.tuple);
      this.matches = (key !== null && this.table.get(key)) || [];
      this.matchIdx = 0;
    }
  }

  private async buildTable(): Promise<Map<unknown, Tuple[]>> {
    const table = new Map<unknown, Tuple[]>();
    try {
      await this.right.open(this.ctx);
      for (let slot = await this.right.next(); slot; slot = await this.right.next()) {
        const key = hashKey(this.plan.rightKeys, slot.tuple);
        if (key === null) continue;
        const bucket = table.get(key);
        if (bucket) bucket.push(slot.tuple);
        else table.set(key, [slot.tuple]);
      }
    } finally {
      await this.right.close();
    }
    return table;
  }

  async close(): Promise<void> {
    this.table = null;
    this.matches = [];
    await this.left.close();
  }
}

/** Null when any key column is NULL, since NULL equals nothing. */
function hashKey(keys: BoundExpression[], tuple: Tuple): unknown {
  const values = keys.map(k => evaluate(k, tuple, []));
  if (values.some(v => v === null)) return null;
  return values.length === 1 ? values[0] : values.join('\0');
}
