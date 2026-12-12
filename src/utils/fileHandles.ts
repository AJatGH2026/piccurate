/**
 * File handles instead of file snapshots — added 2026-12-12.
 *
 * A File from <input type="file"> or a drop is a snapshot: once the file on
 * disk changes, or another program holds it, reading it fails for good with
 * NotReadableError (W3C File API). Seen 2026-12-11: a tester added photos
 * from several folders while an export was evidently still writing them; 317
 * stayed unreadable, and retrying re-read the same dead snapshot.
 *
 * A FileSystemFileHandle points at the file instead, and handle.getFile()
 * returns it as it is on disk NOW — so a retry after the export has finished
 * succeeds without the user selecting anything again. Only Chrome and Edge
 * hand out handles for the user's own files (showOpenFilePicker, drag and
 * drop); everywhere else this module returns nothing and the upload keeps
 * using plain snapshots, as before.
 */
import { isMobileDevice } from '@/utils/device';

// Not in TypeScript's DOM lib (WICG File System Access).
interface OpenFilePickerOptions {
  multiple?: boolean;
  excludeAcceptAllOption?: boolean;
  types?: { description?: string; accept: Record<string, string[]> }[];
}
type ShowOpenFilePicker = (opts?: OpenFilePickerOptions) => Promise<FileSystemFileHandle[]>;
type HandleItem = DataTransferItem & { getAsFileSystemHandle?: () => Promise<FileSystemHandle | null> };

/** Chrome/Edge on a computer. Phones keep the plain picker, which hands photos over from the gallery. */
export function canUseFileHandles(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as unknown as { showOpenFilePicker?: unknown }).showOpenFilePicker === 'function' &&
    !isMobileDevice()
  );
}

const PICKER_TYPES = [
  {
    description: 'Fotos',
    accept: {
      'image/jpeg': ['.jpg', '.jpeg'],
      'image/png': ['.png'],
      'image/webp': ['.webp'],
      'image/heic': ['.heic'],
      'image/heif': ['.heif'],
    },
  },
];

export interface PickedFiles {
  files: File[];
  handles: FileSystemFileHandle[];
}

/**
 * Opens the OS file dialog (must run inside a click). Resolves null when the
 * user cancels. Throws only for unexpected failures — the caller then falls
 * back to the plain <input type="file">.
 */
export async function pickFilesWithHandles(): Promise<PickedFiles | null> {
  const pick = (window as unknown as { showOpenFilePicker: ShowOpenFilePicker }).showOpenFilePicker;
  let handles: FileSystemFileHandle[];
  try {
    handles = await pick({ multiple: true, types: PICKER_TYPES });
  } catch (err) {
    if ((err as { name?: unknown } | null)?.name === 'AbortError') return null; // cancelled
    throw err;
  }
  return snapshotsFor(handles);
}

/** Current snapshots for a set of handles; a handle that cannot be read right now is skipped. */
async function snapshotsFor(handles: FileSystemFileHandle[]): Promise<PickedFiles> {
  const results = await Promise.all(
    handles.map(async (h) => {
      try {
        return { h, f: await h.getFile() };
      } catch {
        return null;
      }
    })
  );
  const ok = results.filter((r): r is { h: FileSystemFileHandle; f: File } => r !== null);
  return { files: ok.map((r) => r.f), handles: ok.map((r) => r.h) };
}

/**
 * Handles for a drop. Must be CALLED synchronously inside the drop event (the
 * data transfer is emptied afterwards); the promise may settle later. Returns
 * null when the browser offers no handles, so the caller uses
 * dataTransfer.files as before. Folders are left out, as before.
 */
export function handlesFromDrop(dt: DataTransfer): Promise<PickedFiles> | null {
  if (!canUseFileHandles()) return null;
  const items = Array.from(dt.items).filter((i) => i.kind === 'file') as HandleItem[];
  if (items.length === 0 || typeof items[0].getAsFileSystemHandle !== 'function') return null;
  const pending = items.map((i) => i.getAsFileSystemHandle!().catch(() => null));
  return Promise.all(pending).then((hs) =>
    snapshotsFor(hs.filter((h): h is FileSystemFileHandle => !!h && h.kind === 'file'))
  );
}

/** The file as it is on disk now; null when it can no longer be found or read. */
export async function freshFile(handle: FileSystemFileHandle): Promise<File | null> {
  try {
    return await handle.getFile();
  } catch {
    return null;
  }
}
