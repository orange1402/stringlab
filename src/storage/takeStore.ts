import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { SavedTake } from '../types/analysis';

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

export async function getAllTakes(): Promise<SavedTake[]> {
  const db = await getDb();
  const all = await db.getAllFromIndex('takes', 'by-date');
  return all.reverse(); // newest first
}

export async function deleteTake(id: string): Promise<void> {
  const db = await getDb();
  await db.delete('takes', id);
}

export async function updateTake(take: SavedTake): Promise<void> {
  const db = await getDb();
  await db.put('takes', take);
}
