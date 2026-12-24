import type { IBufferPool, ICatalog, ILogManager, LogRecord } from '../common/interfaces.js';
import type { LSN, PageId } from '../common/types.js';
import { Page } from '../storage/Page.js';
import { FreeSpaceMap } from '../storage/FreeSpaceMap.js';
import { deserializeTuple } from '../storage/HeapFile.js';

export function isDataChange(record: LogRecord): boolean {
  return record.type === 'INSERT' || record.type === 'UPDATE' || record.type === 'DELETE';
}

/** Put the heap page back as it was before `record`, logging the step as a CLR. */
export async function undoPageChange(
  record: LogRecord,
  bufferPool: IBufferPool,
  logManager: ILogManager
): Promise<{ lsn: LSN; freeSpace: number }> {
  const { pageId, slotId } = record.rid!;
  const page = new Page(await bufferPool.fetchPage(pageId));
  try {
    const lsn = await logManager.append({
      txnId: record.txnId,
      type: 'CLR',
      // Skips the undone record, so an interrupted undo resumes after it.
      prevLsn: record.prevLsn,
      tableId: record.tableId!,
      rid: record.rid!,
      ...(record.beforeImage && { afterImage: record.beforeImage }),
    });
    page.deleteRecord(slotId);
    if (record.beforeImage) page.restoreRecord(slotId, record.beforeImage);
    bufferPool.setPageLsn(pageId, lsn);
    return { lsn, freeSpace: page.freeSpace() };
  } finally {
    bufferPool.unpinPage(pageId, true);
  }
}

/** Undo one change of a live transaction: its index entries, heap row and free space entry. */
export async function undoChange(
  record: LogRecord,
  bufferPool: IBufferPool,
  logManager: ILogManager,
  catalog: ICatalog
): Promise<LSN> {
  const rid = record.rid!;
  const { schema, indexes } = catalog.getTable(record.tableId!);

  // Index changes are not logged, and the statement may have failed before making
  // them, so each step here must be safe whether or not the entry exists.
  for (const index of Object.values(indexes)) {
    const colIdx = schema.findIndex(c => c.name === index.column);
    if (colIdx === -1) continue;
    if (record.afterImage) {
      await index.tree.delete(deserializeTuple(record.afterImage, schema)[colIdx]!, rid);
    }
    if (record.beforeImage) {
      const key = deserializeTuple(record.beforeImage, schema)[colIdx]!;
      await index.tree.delete(key, rid);
      await index.tree.insert(key, rid);
    }
  }

  const { lsn, freeSpace } = await undoPageChange(record, bufferPool, logManager);
  await new FreeSpaceMap(bufferPool, 0 as PageId).updateFreeSpace(rid.pageId, freeSpace);
  return lsn;
}
