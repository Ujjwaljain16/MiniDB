import type { ITxnManager, ILockManager, ILogManager, LogRecord, Transaction } from '../common/interfaces.js';
import { TxnState } from '../common/interfaces.js';
import type { TxnId, LSN } from '../common/types.js';
import { INVALID_LSN } from '../common/types.js';
import { isDataChange } from '../recovery/Undo.js';

/** A point in a transaction that it can be rolled back to. */
export interface Savepoint {
  readonly lsn: LSN;
  readonly commitActions: number;
}

export class TxnManager implements ITxnManager {
  private nextTxnId = 1 as TxnId;
  private active = new Map<TxnId, Transaction>();
  private aborting = new Map<TxnId, Promise<void>>();

  constructor(
    private lockManager: ILockManager,
    private logManager: ILogManager,
    /** Reverses one logged change and returns the LSN of its compensation record. */
    private undoChange?: (record: LogRecord) => Promise<LSN>
  ) {}

  async begin(): Promise<Transaction> {
    const txnId = (this.nextTxnId++) as TxnId;
    
    const lsn = await this.logManager.append({
      txnId,
      type: 'BEGIN',
      prevLsn: INVALID_LSN,
    });

    const txn: Transaction = {
      txnId,
      state: TxnState.GROWING,
      beginLsn: lsn,
      prevLsn: lsn,
    };

    this.active.set(txnId, txn);
    return txn;
  }

  async commit(txnId: TxnId): Promise<void> {
    const txn = this.active.get(txnId);
    if (!txn) throw new Error(`Cannot commit: Txn ${txnId} not active`);
    if (txn.state === TxnState.ABORTED) throw new Error(`Cannot commit: Txn ${txnId} already aborted`);

    // 1. Append COMMIT log record
    const lsn = await this.logManager.append({
      txnId,
      type: 'COMMIT',
      prevLsn: txn.prevLsn,
    });

    // 2. Flush WAL to make commit durable
    await this.logManager.flush(lsn);

    txn.state = TxnState.COMMITTED;
    txn.prevLsn = lsn;

    try {
      for (const action of txn.onCommit ?? []) await action();
    } finally {
      // 3. Strict 2PL: Release all locks
      this.lockManager.releaseAll(txnId);
      this.active.delete(txnId);
    }
  }

  async abort(txnId: TxnId): Promise<void> {
    const txn = this.active.get(txnId);
    if (!txn) return; // Already finished or unknown

    if (txn.state === TxnState.COMMITTED) {
      throw new Error(`Cannot abort: Txn ${txnId} already committed`);
    }

    // The deadlock detector and the victim's own failed statement can both abort
    // it; they must share one rollback.
    let rollback = this.aborting.get(txnId);
    if (!rollback) {
      rollback = this.rollback(txn).finally(() => this.aborting.delete(txnId));
      this.aborting.set(txnId, rollback);
    }
    return rollback;
  }

  private async rollback(txn: Transaction): Promise<void> {
    const { txnId } = txn;

    // Mark as aborted immediately to stop further operations
    txn.state = TxnState.ABORTED;

    // A statement still waiting for a lock must not resume in the middle of the undo.
    this.lockManager.cancelWaits(txnId);

    await this.undoBackTo(txn, txn.beginLsn);

    const lsn = await this.logManager.append({
      txnId,
      type: 'ABORT',
      prevLsn: txn.prevLsn,
    });

    // Strict 2PL: Release all locks
    this.lockManager.releaseAll(txnId);

    txn.prevLsn = lsn;
    this.active.delete(txnId);
  }

  savepoint(txn: Transaction): Savepoint {
    return { lsn: txn.prevLsn, commitActions: txn.onCommit?.length ?? 0 };
  }

  /** Undo what the transaction did since `savepoint`. It stays active and keeps its locks. */
  async rollbackTo(txn: Transaction, savepoint: Savepoint): Promise<void> {
    await this.undoBackTo(txn, savepoint.lsn);
    txn.onCommit?.splice(savepoint.commitActions);
  }

  private async undoBackTo(txn: Transaction, stopLsn: LSN): Promise<void> {
    let nextLsn = txn.prevLsn;
    while (nextLsn !== stopLsn) {
      const record = await this.logManager.read(nextLsn);
      if (isDataChange(record)) {
        if (!this.undoChange) throw new Error(`Cannot undo ${record.type} of txn ${txn.txnId}: no undo handler`);
        txn.prevLsn = await this.undoChange(record);
      }
      nextLsn = record.prevLsn;
    }
  }

  getTransaction(txnId: TxnId): Transaction | undefined {
    return this.active.get(txnId);
  }

  activeTransactions(): ReadonlyMap<TxnId, Transaction> {
    return this.active;
  }
}
