// src/recovery/CrashRecovery.ts — Phase 6
// ARIES-lite: analysis → redo → undo.

import type { ILogManager, IBufferPool, ITxnManager, Transaction } from '../common/interfaces.js';
import type { LSN, PageId, TxnId } from '../common/types.js';
import { TxnState } from '../common/interfaces.js';
import { Page } from '../storage/Page.js';
import { CheckpointManager } from './CheckpointManager.js';
import { DEFAULT_HEAP_ID } from '../common/config.js';
import { isDataChange, undoPageChange } from './Undo.js';

/** Maps a log record's tableId to the heapId its re-created pages must carry. */
export type HeapOwnerResolver = (tableId: string | undefined) => number;

export async function recover(
  logManager: ILogManager,
  bufferPool: IBufferPool,
  txnManager: ITxnManager,
  dataDir: string,
  heapOwnerOf: HeapOwnerResolver = () => DEFAULT_HEAP_ID
): Promise<void> {

  const checkpointManager = new CheckpointManager(logManager, bufferPool, txnManager, dataDir);
  const lastCheckpointLsn = await checkpointManager.readLastCheckpoint() || 0 as unknown as LSN;

  // ── ANALYSIS PASS ─────────────────────────────────────────────────────────
  console.log(`[CrashRecovery] Starting Analysis Pass from LSN ${lastCheckpointLsn}`);
  
  // Start with tables from checkpoint, or empty if none
  let activeTxns = new Map<TxnId, Transaction>();
  let dirtyPageTable = new Map<PageId, LSN>();

  if (lastCheckpointLsn > 0) {
    // We need to read the CHECKPOINT record to populate the tables
    // Since checkpoint is fuzzy, the CHECKPOINT record is exactly at lastCheckpointLsn
    // We iterate from it. The first record SHOULD be the CHECKPOINT record.
  }

  let iterator = logManager.iterator(lastCheckpointLsn);
  
  for await (const record of iterator) {
    if (record.type === 'CHECKPOINT') {
      const payload = record.afterImage;
      if (payload) {
        const decoded = checkpointManager.deserializeCheckpoint(payload);
        activeTxns = decoded.activeTxns;
        // A finished abort leaves the table, so one listed here was still undoing.
        for (const txn of activeTxns.values()) {
          if (txn.state === TxnState.ABORTED) txn.state = TxnState.GROWING;
        }
        dirtyPageTable = decoded.dirtyPages;
      }
      continue;
    }

    // Update active transaction table
    if (record.txnId > 0) {
      if (!activeTxns.has(record.txnId)) {
        activeTxns.set(record.txnId, {
          txnId: record.txnId,
          state: TxnState.GROWING,
          beginLsn: record.lsn,
          prevLsn: record.prevLsn,
        });
      }
      const txn = activeTxns.get(record.txnId)!;
      txn.prevLsn = record.lsn; // move the chain forward

      if (record.type === 'COMMIT') {
        txn.state = TxnState.COMMITTED;
      } else if (record.type === 'ABORT') {
        txn.state = TxnState.ABORTED;
      }
    }

    // Update dirty page table
    if ((isDataChange(record) || record.type === 'CLR') && record.rid) {
      const pageId = record.rid.pageId;
      if (!dirtyPageTable.has(pageId)) {
        dirtyPageTable.set(pageId, record.lsn);
      }
    }
  }

  // Determine winners and losers
  const winnerSet = new Set<TxnId>();
  const loserSet = new Set<TxnId>();
  for (const [txnId, txn] of activeTxns.entries()) {
    if (txn.state === TxnState.COMMITTED || txn.state === TxnState.ABORTED) {
      winnerSet.add(txnId);
    } else {
      loserSet.add(txnId);
    }
  }

  console.log(`[CrashRecovery] Analysis complete. Winners: ${winnerSet.size}, Losers: ${loserSet.size}, DirtyPages: ${dirtyPageTable.size}`);

  // ── REDO PASS ─────────────────────────────────────────────────────────────
  // Start from min recLsn
  let redoStartLsn = Number.MAX_SAFE_INTEGER as unknown as LSN;
  for (const recLsn of dirtyPageTable.values()) {
    if (Number(recLsn) < Number(redoStartLsn)) {
      redoStartLsn = recLsn;
    }
  }

  if (dirtyPageTable.size === 0) {
    redoStartLsn = lastCheckpointLsn;
  }

  console.log(`[CrashRecovery] Starting Redo Pass from LSN ${redoStartLsn}`);

  iterator = logManager.iterator(redoStartLsn);
  for await (const record of iterator) {
    if ((isDataChange(record) || record.type === 'CLR') && record.rid) {
      const pageId = record.rid.pageId;
      
      // Repeating history
      const buf = await bufferPool.fetchPage(pageId);
      const page = new Page(buf);

      if (Number(page.pageLsn) < Number(record.lsn)) {
        if (page.freeSpacePtr === 0) {
          // Page was never flushed to disk before crash
          page.init(pageId, pageId === 0 ? 3 : 0, pageId === 0 ? 0 : heapOwnerOf(record.tableId as string | undefined));
        }

        if (record.type === 'INSERT' && record.afterImage) {
          page.forceInsertRecord(record.rid.slotId, record.afterImage);
        } else if (record.type === 'DELETE') {
          page.deleteRecord(record.rid.slotId);
        } else if (record.type === 'UPDATE') {
          if (record.afterImage) {
            page.deleteRecord(record.rid.slotId);
            page.forceInsertRecord(record.rid.slotId, record.afterImage);
          }
        } else if (record.type === 'CLR') {
          page.deleteRecord(record.rid.slotId);
          if (record.afterImage) page.restoreRecord(record.rid.slotId, record.afterImage);
        }
        page.pageLsn = record.lsn;
        bufferPool.setPageLsn(pageId, record.lsn);
        bufferPool.unpinPage(pageId, true);
      } else {
        bufferPool.unpinPage(pageId, false);
      }
    }
  }

  console.log(`[CrashRecovery] Redo Pass complete.`);

  // ── UNDO PASS ─────────────────────────────────────────────────────────────
  console.log(`[CrashRecovery] Starting Undo Pass for ${loserSet.size} losers.`);
  
  // Losers are undone together, newest record first.
  const undoQueue: LSN[] = [];
  for (const txnId of loserSet) {
    undoQueue.push(activeTxns.get(txnId)!.prevLsn);
  }

  while (undoQueue.length > 0) {
    undoQueue.sort((a, b) => Number(b) - Number(a));
    const nextLsn = undoQueue.shift()!;
    if (Number(nextLsn) === -1 || Number(nextLsn) === 0) continue; // -1/0 is invalid/null prevLsn

    const record = await logManager.read(nextLsn);
    if (isDataChange(record) && record.rid) {
      await undoPageChange(record, bufferPool, logManager);
    }

    if (Number(record.prevLsn) !== -1 && Number(record.prevLsn) !== 0) {
      undoQueue.push(record.prevLsn);
    } else {
      // We reached the beginning of the transaction, it is fully undone.
      await logManager.append({
        prevLsn: record.lsn,
        txnId: record.txnId,
        type: 'ABORT'
      });
    }
  }

  // Force a checkpoint at the end of recovery to flush all state
  await checkpointManager.writeCheckpoint();

  console.log(`[CrashRecovery] Undo Pass complete. Recovery successful.`);
}
