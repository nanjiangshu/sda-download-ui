// In-memory stand-in for the File System Access API, for unit tests only. It models
// the semantics the download code relies on: data written through a writable only
// becomes visible in the file on close(), abort() discards it, and
// keepExistingData: true starts from a copy of the current file contents.

export class FakeFile {
  data: Uint8Array = new Uint8Array(0);
  createWritableCalls: { keepExistingData: boolean }[] = [];
  closeCount = 0;
}

export class FakeDirectory {
  files = new Map<string, FakeFile>();
  directories = new Map<string, FakeDirectory>();

  asHandle(): FileSystemDirectoryHandle {
    return createDirectoryHandle(this);
  }

  text(name: string): string {
    const file = this.files.get(name);
    if (!file) throw new Error(`No such file ${name}`);
    return new TextDecoder().decode(file.data);
  }

  put(name: string, content: string | Uint8Array) {
    const file = this.files.get(name) ?? new FakeFile();
    file.data =
      typeof content === "string" ? new TextEncoder().encode(content) : content;
    this.files.set(name, file);
    return file;
  }
}

function notFound(name: string) {
  return new DOMException(`${name} not found`, "NotFoundError");
}

export function createFileHandle(file: FakeFile): FileSystemFileHandle {
  return {
    kind: "file",
    async getFile() {
      return new File([file.data.slice()], "fake");
    },
    async createWritable(options?: { keepExistingData?: boolean }) {
      const keepExistingData = options?.keepExistingData ?? false;
      file.createWritableCalls.push({ keepExistingData });
      let buffer = keepExistingData ? file.data.slice() : new Uint8Array(0);
      let position = 0;
      let state: "open" | "closed" | "aborted" = "open";

      const assertOpen = () => {
        if (state !== "open") throw new TypeError("Writable is not open");
      };

      return {
        async write(chunk: Uint8Array | string) {
          assertOpen();
          const bytes =
            typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
          const end = position + bytes.byteLength;
          if (end > buffer.byteLength) {
            const grown = new Uint8Array(end);
            grown.set(buffer);
            buffer = grown;
          }
          buffer.set(bytes, position);
          position = end;
        },
        async seek(offset: number) {
          assertOpen();
          position = offset;
        },
        async close() {
          assertOpen();
          state = "closed";
          file.data = buffer;
          file.closeCount++;
        },
        async abort() {
          state = "aborted";
        },
      } as unknown as FileSystemWritableFileStream;
    },
  } as unknown as FileSystemFileHandle;
}

function createDirectoryHandle(dir: FakeDirectory): FileSystemDirectoryHandle {
  return {
    kind: "directory",
    async getFileHandle(name: string, options?: { create?: boolean }) {
      let file = dir.files.get(name);
      if (!file) {
        if (!options?.create) throw notFound(name);
        file = new FakeFile();
        dir.files.set(name, file);
      }
      return createFileHandle(file);
    },
    async getDirectoryHandle(name: string, options?: { create?: boolean }) {
      let child = dir.directories.get(name);
      if (!child) {
        if (!options?.create) throw notFound(name);
        child = new FakeDirectory();
        dir.directories.set(name, child);
      }
      return createDirectoryHandle(child);
    },
    async *keys() {
      yield* [...dir.files.keys(), ...dir.directories.keys()];
    },
    async removeEntry(name: string) {
      if (!dir.files.delete(name) && !dir.directories.delete(name)) {
        throw notFound(name);
      }
    },
  } as unknown as FileSystemDirectoryHandle;
}
