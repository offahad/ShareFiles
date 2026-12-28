// Where received bytes go.
//  - DirectorySink: File System Access API (Chrome/Edge). Streams to disk and keeps folder structure.
//  - MemorySink: fallback for other browsers. Holds the file in memory, then downloads it.
//    Large files will fail here because the whole file must fit in memory.

export interface FileSink {
  open(path: string): Promise<void>;
  write(chunk: ArrayBuffer): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

interface FsWritable {
  write(data: ArrayBuffer): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
}

interface FsFileHandle {
  createWritable(): Promise<FsWritable>;
}

export interface FsDirHandle {
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<FsDirHandle>;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<FsFileHandle>;
}

type PickerWindow = {
  showDirectoryPicker?: (opts?: { mode?: "readwrite" }) => Promise<FsDirHandle>;
};

export function supportsFolderSave(): boolean {
  return typeof (window as unknown as PickerWindow).showDirectoryPicker === "function";
}

/** Must be called directly from a click handler (needs user activation). */
export function pickDirectory(): Promise<FsDirHandle> {
  return (window as unknown as PickerWindow).showDirectoryPicker!({ mode: "readwrite" });
}

export class DirectorySink implements FileSink {
  private writable: FsWritable | null = null;

  constructor(private root: FsDirHandle) {}

  async open(path: string): Promise<void> {
    const parts = path.split("/");
    const name = parts.pop() as string;
    let dir = this.root;
    for (const part of parts) {
      dir = await dir.getDirectoryHandle(part, { create: true });
    }
    const handle = await dir.getFileHandle(name, { create: true });
    this.writable = await handle.createWritable();
  }

  async write(chunk: ArrayBuffer): Promise<void> {
    if (!this.writable) throw new Error("No file is open for writing.");
    await this.writable.write(chunk);
  }

  async close(): Promise<void> {
    const w = this.writable;
    this.writable = null;
    if (w) await w.close();
  }

  async abort(): Promise<void> {
    const w = this.writable;
    this.writable = null;
    if (w) await w.abort?.();
  }
}

export class MemorySink implements FileSink {
  private parts: ArrayBuffer[] = [];
  private path = "";

  async open(path: string): Promise<void> {
    this.path = path;
    this.parts = [];
  }

  async write(chunk: ArrayBuffer): Promise<void> {
    this.parts.push(chunk);
  }

  async close(): Promise<void> {
    const blob = new Blob(this.parts);
    this.parts = [];
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = this.path.split("/").pop() ?? "file";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  async abort(): Promise<void> {
    this.parts = [];
  }
}
