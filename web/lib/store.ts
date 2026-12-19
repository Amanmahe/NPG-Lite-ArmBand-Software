// Tiny IndexedDB wrapper: recordings + saved settings survive page reloads.
export interface Rep { go: number; stop: number | null; holdSec?: number }
export interface Session {
  id?: number;
  subject: string;
  gesture: string;
  trial: number;
  created: number;
  sr: number;
  n: number;
  data: ArrayBuffer; // Float32 n*6
  segments: [number, number][];
  reps: Rep[];
  mode: "continuous" | "reps";
  include: boolean;
  hasBeep: boolean;
  source: string;
  fileBase?: string;
  reactionDelay?: number;
  holdRange?: [number, number] | null;
}
export type SessionMeta = Omit<Session, "data">;

const DB = "npg-armband-next";
let dbp: Promise<IDBDatabase> | null = null;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains("sessions")) d.createObjectStore("sessions", { keyPath: "id", autoIncrement: true });
      if (!d.objectStoreNames.contains("kv")) d.createObjectStore("kv");
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
function req<T>(r: IDBRequest<T>) { return new Promise<T>((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
async function os(store: string, mode: IDBTransactionMode) { return (await db()).transaction(store, mode).objectStore(store); }

export const store = {
  addSession: async (s: Session) => req((await os("sessions", "readwrite")).add(s)) as Promise<number>,
  putSession: async (s: Session) => req((await os("sessions", "readwrite")).put(s)),
  getSession: async (id: number) => req((await os("sessions", "readonly")).get(id)) as Promise<Session>,
  deleteSession: async (id: number) => req((await os("sessions", "readwrite")).delete(id)),
  clearSessions: async () => req((await os("sessions", "readwrite")).clear()),
  async listSessions(): Promise<SessionMeta[]> {
    const st = await os("sessions", "readonly");
    return new Promise((res, rej) => {
      const out: SessionMeta[] = [];
      const c = st.openCursor();
      c.onsuccess = () => {
        const cur = c.result;
        if (!cur) return res(out);
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { data, ...rest } = cur.value as Session;
        out.push(rest);
        cur.continue();
      };
      c.onerror = () => rej(c.error);
    });
  },
  get: async <T,>(k: string) => req((await os("kv", "readonly")).get(k)) as Promise<T | undefined>,
  set: async (k: string, v: unknown) => req((await os("kv", "readwrite")).put(v, k)),
  del: async (k: string) => req((await os("kv", "readwrite")).delete(k)),
};
