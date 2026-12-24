import path from 'path';
import { promises as fs } from 'fs';
import { DiskManager } from './storage/DiskManager.js';
import { MemDiskManager } from './storage/MemDiskManager.js';
import { LogManager } from './recovery/LogManager.js';
import { MemLogManager } from './recovery/MemLogManager.js';
import { BufferPool } from './storage/BufferPool.js';
import { ensureFsmPage } from './storage/HeapFile.js';
import { JSONCatalogStorage } from './catalog/JSONCatalogStorage.js';
import { MemCatalogStorage } from './catalog/MemCatalogStorage.js';
import type { CatalogStorage } from './catalog/CatalogStorage.js';
import { Catalog } from './catalog/Catalog.js';
import { LockManager } from './concurrency/LockManager.js';
import { TxnManager } from './concurrency/TxnManager.js';
import { DeadlockDetector } from './concurrency/DeadlockDetector.js';
import { recover } from './recovery/CrashRecovery.js';
import { undoChange } from './recovery/Undo.js';
import { parseSQL } from './sql/Parser.js';
import { Binder } from './sql/Binder.js';
import { PhysicalPlanner } from './optimizer/PhysicalPlanner.js';
import { Executor } from './execution/Executor.js';
import type { TxnId, ResultSet } from './common/types.js';
import type { IDiskManager, ILogManager, Transaction } from './common/interfaces.js';
import type { Statement } from './sql/AST.js';
import { Mutex } from './common/Mutex.js';
import { TxnState } from './common/interfaces.js';
import { POOL_SIZE } from './common/config.js';

export class MiniDB {
  public diskManager!: IDiskManager;
  public logManager!: ILogManager;
  public bufferPool!: BufferPool;
  public catalog!: Catalog;
  public lockManager!: LockManager;
  public txnManager!: TxnManager;
  public deadlockDetector!: DeadlockDetector;
  
  public binder!: Binder;
  public planner!: PhysicalPlanner;
  public executor!: Executor;

  private isAcceptingQueries = false;
  /** Transaction opened with BEGIN; statements run without a txnId belong to it. */
  private sessionTxnId: TxnId | undefined;
  private statementTurns = new WeakMap<Transaction, Mutex>();
  /** File that exists only while the database is closed with every page on disk. */
  private cleanMarker: string | null = null;

  constructor(private readonly dataDir: string, private readonly poolSize: number = 64) {}

  async open(): Promise<void> {
    const dbPath = path.join(this.dataDir, 'minidb.db');
    const walPath = path.join(this.dataDir, 'wal.log');
    const catalogPath = path.join(this.dataDir, 'catalog.json');

    const diskManager = await DiskManager.open(dbPath);
    const logManager = new LogManager(walPath);
    await logManager.init();
    await this.setup(diskManager, logManager, new JSONCatalogStorage(catalogPath));

    // The catalog is loaded first so pages re-created by redo get their table's heapId
    await recover(this.logManager, this.bufferPool, this.txnManager, this.dataDir, tableId => this.catalog.heapIdOf(tableId));

    const cleanMarker = path.join(this.dataDir, 'clean_shutdown');
    const wasClean = await fs.unlink(cleanMarker).then(() => true, err => {
      if (err.code !== 'ENOENT') throw err;
      return false;
    });
    if (!wasClean) await this.catalog.rebuildIndexes();
    this.cleanMarker = cleanMarker;

    this.deadlockDetector = new DeadlockDetector(this.lockManager, this.txnManager);
    this.deadlockDetector.start();

    this.isAcceptingQueries = true;
  }

  /**
   * An opened database that lives entirely in memory: no file system, no
   * recovery and no timer while nothing waits for a lock, so it also runs in a
   * browser.
   */
  static async inMemory(opts: { poolSize?: number } = {}): Promise<MiniDB> {
    const db = new MiniDB(':memory:', opts.poolSize ?? POOL_SIZE);
    await db.setup(new MemDiskManager(), new MemLogManager(), new MemCatalogStorage());
    db.deadlockDetector = new DeadlockDetector(db.lockManager, db.txnManager);
    db.deadlockDetector.startOnWait(db.lockManager);
    db.isAcceptingQueries = true;
    return db;
  }

  private async setup(diskManager: IDiskManager, logManager: ILogManager, catalogStorage: CatalogStorage): Promise<void> {
    this.diskManager = diskManager;
    this.logManager = logManager;
    this.bufferPool = new BufferPool(diskManager, logManager, this.poolSize);
    await ensureFsmPage(this.bufferPool, diskManager);

    this.catalog = new Catalog(catalogStorage, this.bufferPool, diskManager);
    await this.catalog.load();

    this.lockManager = new LockManager();
    this.txnManager = new TxnManager(this.lockManager, logManager,
      record => undoChange(record, this.bufferPool, logManager, this.catalog));

    this.binder = new Binder(this.catalog);
    this.planner = new PhysicalPlanner(this.catalog);
    this.executor = new Executor();
  }

  async execute(input: string, txnId?: TxnId): Promise<ResultSet> {
    if (!this.isAcceptingQueries) {
      throw new Error('MiniDB is not accepting queries. Has it been opened?');
    }

    const trimmed = input.trim();
    if (/^SHOW\s+/i.test(trimmed)) {
      return this.handleAdminCommand(trimmed);
    }

    const stmt = parseSQL(trimmed);
    if (stmt.kind === 'begin' || stmt.kind === 'commit' || stmt.kind === 'abort') {
      return this.controlTransaction(stmt.kind, txnId);
    }

    const currentTxnId = txnId ?? this.sessionTxnId;
    if (currentTxnId === undefined) return this.runStatement(stmt);
    return this.inTurn(currentTxnId, () => this.runStatement(stmt, currentTxnId));
  }

  /**
   * Statements of one transaction run one after another: undoing a failed one
   * walks the transaction's log, which must not hold another's changes too.
   */
  private inTurn<T>(txnId: TxnId, statement: () => Promise<T>): Promise<T> {
    const txn = this.txnManager.getTransaction(txnId);
    if (!txn) return statement();
    let turns = this.statementTurns.get(txn);
    if (!turns) this.statementTurns.set(txn, turns = new Mutex());
    return turns.run(statement);
  }

  private async runStatement(stmt: Statement, txnId?: TxnId): Promise<ResultSet> {
    // Wrap in auto-txn if none provided
    let autoCommit = false;
    let currentTxnId = txnId;
    let txn: any;
    if (!currentTxnId) {
      txn = await this.txnManager.begin();
      currentTxnId = txn.txnId;
      autoCommit = true;
    } else {
      txn = Array.from(this.txnManager.activeTransactions().values()).find(t => t.txnId === currentTxnId);
      if (!txn) throw new Error('Transaction not found');
    }
    const savepoint = this.txnManager.savepoint(txn);

    try {
      const ctx = {
        txn,
        txnId: currentTxnId,
        txnManager: this.txnManager,
        logManager: this.logManager,
        lockManager: this.lockManager,
        bufferPool: this.bufferPool,
        catalog: this.catalog
      } as any;

      let result: ResultSet;

      if (stmt.kind === 'explain') {
        const logicalPlan = this.binder.bind(stmt.stmt);
        const physicalPlan = this.planner.plan(logicalPlan);
        if (stmt.analyze) {
          const root = this.executor.buildOperatorTree(physicalPlan);
          await root.open(ctx);
          try {
            while (await root.next()) {} // exhaust
          } finally {
            await root.close();
          }
          result = {
            columns: ['EXPLAIN ANALYZE'],
            rows: [[this.executor.explainAnalyzeTree(root)]],
            plan: this.executor.explainAnalyzePlan(root),
          };
        } else {
          result = {
            columns: ['EXPLAIN'],
            rows: [[this.executor.explainTree(physicalPlan)]],
            plan: this.executor.explainPlan(physicalPlan),
          };
        }
      } else if (stmt.kind === 'analyze') {
        const entry = this.catalog.getTable(stmt.table as any);
        const logicalPlan = { kind: 'scan', tableId: entry.tableId, schema: entry.schema };
        const physicalPlan = this.planner.plan(logicalPlan as any);
        const scanResult = await this.executor.execute(physicalPlan, ctx);
        const columnStats: Record<string, any> = {};
        for (let i = 0; i < entry.schema.length; i++) {
          const colName = entry.schema[i]!.name;
          const distinctValues = new Set<any>();
          let min = Infinity;
          let max = -Infinity;
          
          for (const row of scanResult.rows) {
            const val = row[i];
            if (val !== null && val !== undefined) {
              distinctValues.add(val);
              if (typeof val === 'number') {
                if (val < min) min = val;
                if (val > max) max = val;
              }
            }
          }
          
          columnStats[colName] = {
            nDistinct: distinctValues.size,
            min: min === Infinity ? undefined : min,
            max: max === -Infinity ? undefined : max
          };
        }

        await this.catalog.updateStats(entry.tableId, {
          rowCount: scanResult.rows.length,
          columnStats
        });
        result = { columns: ['Result'], rows: [[`Analyzed ${stmt.table}: ${scanResult.rows.length} rows`]] };
      } else if (stmt.kind === 'create_table') {
        const schema = stmt.columns.map(c => ({
          name: c.name,
          type: c.type as any,
          nullable: c.nullable,
          maxLen: c.maxLen,
          primaryKey: c.primaryKey
        } as any));
        await this.catalog.createTable({ tableId: stmt.table as any, schema, primaryKey: '' as any, indexes: {} });
        result = { columns: ['Result'], rows: [[`Table ${stmt.table} created`]] };
      } else if (stmt.kind === 'create_index') {
        await this.catalog.createIndex(stmt.table as any, {
          indexId: stmt.indexName as any,
          type: 'btree',
          column: stmt.column,
          indexFile: `${stmt.indexName}.tree`,
          rootPageId: -1 as any
        });
        result = { columns: ['Result'], rows: [[`Index ${stmt.indexName} created on ${stmt.table}(${stmt.column})`]] };
      } else {
        const logicalPlan = this.binder.bind(stmt);
        const physicalPlan = this.planner.plan(logicalPlan);
        result = await this.executor.execute(physicalPlan, ctx);
      }
      
      if (autoCommit && currentTxnId) {
        await this.txnManager.commit(currentTxnId);
      }
      
      return result;
    } catch (err) {
      if (autoCommit && currentTxnId) {
        await this.txnManager.abort(currentTxnId).catch(console.error);
      } else if (currentTxnId === this.sessionTxnId && txn.state === TxnState.ABORTED) {
        // The deadlock detector picked this transaction, so BEGIN is needed again.
        this.sessionTxnId = undefined;
        await this.txnManager.abort(currentTxnId!);
      } else if (txn.state !== TxnState.ABORTED) {
        await this.txnManager.rollbackTo(txn, savepoint);
      }
      throw err;
    }
  }

  private async controlTransaction(kind: 'begin' | 'commit' | 'abort', txnId?: TxnId): Promise<ResultSet> {
    const current = txnId ?? this.sessionTxnId;
    if (kind === 'begin') {
      if (current !== undefined) throw new Error('A transaction is already active');
      this.sessionTxnId = (await this.txnManager.begin()).txnId;
      return { columns: ['Result'], rows: [['Transaction started']] };
    }

    if (current === undefined) throw new Error('No transaction is active');
    if (current === this.sessionTxnId) this.sessionTxnId = undefined;
    if (kind === 'abort') {
      await this.txnManager.abort(current);
      return { columns: ['Result'], rows: [['Transaction rolled back']] };
    }
    try {
      await this.inTurn(current, () => this.txnManager.commit(current));
    } catch (err) {
      await this.txnManager.abort(current).catch(console.error);
      throw err;
    }
    return { columns: ['Result'], rows: [['Transaction committed']] };
  }

  private async handleAdminCommand(cmd: string): Promise<ResultSet> {
    const tokens = cmd.replace(/;/g, '').trim().split(/\s+/);
    if (tokens.length < 2) throw new Error(`Invalid admin command: ${cmd}`);
    
    const target = tokens[1]!.toUpperCase();
    
    if (target === 'BUFFER_POOL') {
      const stats = this.bufferPool.stats();
      return {
        columns: ['Metric', 'Value'],
        rows: Object.entries(stats).map(([k, v]) => [k, v]),
      };
    } else if (target === 'WAL') {
      const records = [];
      for await (const record of this.logManager.iterator(0 as any)) {
        records.push([record.lsn, record.txnId, record.type, record.prevLsn]);
      }
      // Return last 100 for sanity
      const tail = records.slice(-100);
      return {
        columns: ['LSN', 'TxnId', 'Type', 'PrevLSN'],
        rows: tail,
      };
    } else if (target === 'TRANSACTIONS') {
      const txns = Array.from(this.txnManager.activeTransactions().values());
      return {
        columns: ['TxnId', 'State', 'BeginLSN'],
        rows: txns.map(t => [t.txnId, t.state, t.beginLsn]),
      };
    } else if (target === 'ENGINE' && tokens[2]?.toUpperCase() === 'STATUS') {
      const stats = this.bufferPool.stats();
      const txns = this.txnManager.activeTransactions();
      const lsn = this.logManager.currentLsn();
      const waiting = Array.from(txns.values()).filter(t => t.state === 'WAITING').length;
      
      const lines = [
        'Buffer Pool',
        '-----------',
        `Hit Ratio: ${(stats.hitRatio * 100).toFixed(0)}%`,
        `Dirty Pages: ${stats.dirtyPages}`,
        `Pinned Pages: ${stats.pinnedPages}`,
        '',
        'WAL',
        '---',
        `Last LSN: ${lsn}`,
        `Buffered Records: ${(this.logManager as any).logBuffer?.length || 0}`,
        '',
        'Transactions',
        '------------',
        `Active: ${txns.size}`,
        `Waiting: ${waiting}`
      ];
      return { columns: ['Engine Status'], rows: [[lines.join('\n')]] };
    }
    
    throw new Error(`Unsupported admin command: ${cmd}`);
  }

  async close(): Promise<void> {
    this.isAcceptingQueries = false;

    if (this.deadlockDetector) {
      this.deadlockDetector.stop();
    }

    if (this.sessionTxnId !== undefined) {
      await this.txnManager.abort(this.sessionTxnId);
      this.sessionTxnId = undefined;
    }

    if (this.bufferPool) {
      await this.bufferPool.flushAll();
    }

    if (this.logManager) {
      await this.logManager.flush(this.logManager.currentLsn());
      await this.logManager.close();
    }

    if (this.diskManager) {
      await this.diskManager.close();
    }

    // Recovery will undo unfinished transactions in the heap but not in the indexes.
    if (this.cleanMarker && this.txnManager.activeTransactions().size === 0) {
      await fs.writeFile(this.cleanMarker, '');
    }
    this.cleanMarker = null;
  }
}
