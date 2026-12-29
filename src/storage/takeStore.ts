import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { AnalysisMode, SavedTake } from '../types/analysis';

export interface TakeSummary {
  id: string;
  name: string;
  createdAt: number;
  source: SavedTake['source'];
  mode: AnalysisMode;
  overallScore: number;
  hasScore: boolean;
}

interface StringLabDB extends DBSchema {
  takes: {
    key: string;
    value: SavedTake;
    indexes: { 'by-date': number };
  };
}

const DB_NAME = 'stringlab-conservatory-db';
const DB_VERSION = 1;

let dbPromise: Promise<IDBPDatabase<StringLabDB>> | null = null;

function getDb(): Promise<IDBPDatabase<StringLabDB>> {
  if (!dbPromise) {
    dbPromise = openDB<StringLabDB>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('takes')) {
          const store = db.createObjectStore('takes', { keyPath: 'id' });
          store.createIndex('by-date', 'createdAt');
        }
      },
    });
  }
  return dbPromise;
}

export async function saveTake(take: SavedTake): Promise<void> {
  const db = await getDb();
  await db.put('takes', take);
}

/**
 * Loads ONLY lightweight metadata summaries so past recordings' audio Blobs and 470KB XMLs
 * do not stay resident in JS RAM.
 */
export async function getTakeSummaries(): Promise<TakeSummary[]> {
  const db = await getDb();
  const tx = db.transaction('takes', 'readonly');
  const idx = tx.store.index('by-date');
  const summaries: TakeSummary[] = [];
  let cursor = await idx.openCursor(null, 'prev');
  while (cursor) {
    const val = cursor.value;
    if (val && val.analysis && Array.isArray(val.analysis.missions)) {
      summaries.push({
        id: val.id,
        name: val.name,
        createdAt: val.createdAt,
        source: val.source,
        mode: val.mode,
        overallScore: val.analysis.metrics?.overallScore ?? 0,
        hasScore: Boolean(val.scoreXml),
      });
    }
    cursor = await cursor.continue();
  }
  await tx.done;
  return summaries;
}

export async function getTakeById(id: string): Promise<SavedTake | undefined> {
  const db = await getDb();
  return db.get('takes', id);
}

export async function deleteTake(id: string): Promise<void> {
  const db = await getDb();
  await db.delete('takes', id);
}

export async function updateTake(take: SavedTake): Promise<void> {
  const db = await getDb();
  await db.put('takes', take);
}
