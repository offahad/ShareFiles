// Collecting files and folders from a file picker or a drag-and-drop.
// Paths are "/"-separated and relative to the top-level selection.

export interface OutFile {
  file: File;
  path: string;
}

export function collectFromInput(list: FileList | null): OutFile[] {
  if (!list) return [];
  return Array.from(list).map((file) => ({
    file,
    path: file.webkitRelativePath || file.name,
  }));
}

export async function collectFromDrop(dt: DataTransfer): Promise<OutFile[]> {
  // Read the entries synchronously: the DataTransfer is invalid after the event returns.
  const entries = Array.from(dt.items).map((item) => item.webkitGetAsEntry());
  if (entries.every((e) => e === null)) return collectFromInput(dt.files);

  const out: OutFile[] = [];
  for (const entry of entries) {
    if (entry) await walk(entry, "", out);
  }
  return out;
}

async function walk(entry: FileSystemEntry, prefix: string, out: OutFile[]): Promise<void> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) =>
      (entry as FileSystemFileEntry).file(resolve, reject),
    );
    out.push({ file, path: prefix + entry.name });
    return;
  }
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  // readEntries returns results in batches; an empty batch means done.
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
      reader.readEntries(resolve, reject),
    );
    if (batch.length === 0) break;
    for (const child of batch) {
      await walk(child, `${prefix}${entry.name}/`, out);
    }
  }
}
