import { isMsixPackageName, isMsixVersion } from './custom-msix';

export interface MsixManifest {
  name: string;
  versions: { machine: string; user?: string };
  architectures: string[];
  displayName?: string;
  publisherDisplayName?: string;
}

const DIRECTORY_LIMIT = 32 * 1024 * 1024;
const MANIFEST_LIMIT = 4 * 1024 * 1024;
const MARKER = 0xffffffff;
const PACKAGE = 'appxmanifest.xml';
const BUNDLE = 'appxmetadata/appxbundlemanifest.xml';

const messages = {
  format: 'This is not an MSIX package or bundle.',
  manifest: 'The package manifest could not be read.',
  browser: 'This browser cannot read package files. Enter the details by hand.',
};

export class MsixReadError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
  }
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new MsixReadError('manifest');
}

function range(file: Blob, start: number, length: number) {
  check(start >= 0 && length >= 0 && length <= file.size - start);
  return file.slice(start, start + length);
}

async function view(file: Blob, start: number, length: number) {
  return new DataView(await range(file, start, length).arrayBuffer());
}

function uint64(bytes: DataView, offset: number) {
  const value = Number(bytes.getBigUint64(offset, true));
  check(Number.isSafeInteger(value));
  return value;
}

async function readDirectory(file: Blob) {
  const start = Math.max(0, file.size - 65557);
  const tail = await view(file, start, file.size - start);
  // The comment must end at EOF, even if it contains another signature.
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) !== 0x06054b50 || i + 22 + tail.getUint16(i + 20, true) !== tail.byteLength) continue;
    let size = tail.getUint32(i + 12, true);
    let offset = tail.getUint32(i + 16, true);
    let end = start + i;
    if (size === MARKER || offset === MARKER || tail.getUint16(i + 10, true) === 65535) {
      const locator = await view(file, end - 20, 20);
      check(locator.getUint32(0, true) === 0x07064b50);
      end = uint64(locator, 8);
      const record = await view(file, end, 56);
      check(record.getUint32(0, true) === 0x06064b50);
      size = uint64(record, 40);
      offset = uint64(record, 48);
    }
    check(size <= DIRECTORY_LIMIT && size <= end - offset);
    return view(file, offset, size);
  }
  throw new MsixReadError('format');
}

// ZIP64 includes only the fields whose classic values are saturated, in this order.
function entrySizes(dir: DataView, pos: number, extra: number, end: number) {
  const fields = [dir.getUint32(pos + 24, true), dir.getUint32(pos + 20, true), dir.getUint32(pos + 42, true)];
  if (!fields.includes(MARKER)) return fields;
  while (extra + 4 <= end) {
    const tag = dir.getUint16(extra, true);
    const next = extra + 4 + dir.getUint16(extra + 2, true);
    check(next <= end);
    extra += 4;
    if (tag === 1) {
      return fields.map(value => {
        if (value !== MARKER) return value;
        check(extra + 8 <= next);
        extra += 8;
        return uint64(dir, extra - 8);
      });
    }
    extra = next;
  }
  throw new MsixReadError('manifest');
}

function findManifest(dir: DataView) {
  let entry;
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  for (let pos = 0; pos < dir.byteLength;) {
    check(dir.getUint32(pos, true) === 0x02014b50);
    const length = dir.getUint16(pos + 28, true);
    const extra = pos + 46 + length;
    const end = extra + dir.getUint16(pos + 30, true);
    const next = end + dir.getUint16(pos + 32, true);
    check(next <= dir.byteLength);
    if (length === PACKAGE.length || length === BUNDLE.length) {
      const path = decoder.decode(new Uint8Array(dir.buffer, pos + 46, length)).toLowerCase();
      if (path === PACKAGE || path === BUNDLE) {
        if (entry) throw new MsixReadError('format');
        const [size, packed, offset] = entrySizes(dir, pos, extra, end);
        entry = { size, packed, offset, method: dir.getUint16(pos + 10, true), bundle: path === BUNDLE };
      }
    }
    pos = next;
  }
  if (!entry) throw new MsixReadError('format');
  return entry;
}

async function inflate(data: Blob, size: number) {
  let stream;
  try {
    stream = new DecompressionStream('deflate-raw');
  } catch {
    throw new MsixReadError('browser');
  }
  const reader = data.stream().pipeThrough(stream).getReader();
  const output = new Uint8Array(size);
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (length + value.length > size) {
      await reader.cancel();
      throw new MsixReadError('manifest');
    }
    output.set(value, length);
    length += value.length;
  }
  check(length === size);
  return output;
}

function child(parent: Element, name: string) {
  return Array.from(parent.children).find(element => element.localName === name);
}

function label(properties: Element | undefined, name: string) {
  const value = properties && child(properties, name)?.textContent?.trim();
  return value && value.length <= 256 && !/^ms-resource:/i.test(value) ? value : undefined;
}

function parseManifest(bytes: Uint8Array, bundle: boolean): MsixManifest {
  const xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  check(!xml.includes('<!DOCTYPE'));
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  check(!doc.querySelector('parsererror'));
  const root = doc.documentElement;
  check(root.localName === (bundle ? 'Bundle' : 'Package'));
  const identity = child(root, 'Identity');
  const name = identity?.getAttribute('Name');
  const machine = identity?.getAttribute('Version');
  check(identity && isMsixPackageName(name) && isMsixVersion(machine));
  if (!bundle) {
    const properties = child(root, 'Properties');
    return {
      name, versions: { machine, user: machine },
      architectures: [identity.getAttribute('ProcessorArchitecture') ?? 'neutral'],
      displayName: label(properties, 'DisplayName'),
      publisherDisplayName: label(properties, 'PublisherDisplayName'),
    };
  }

  const packages = child(root, 'Packages');
  check(packages);
  const architectures = new Set<string>();
  const versions = new Set<string>();
  for (const item of packages.children) {
    if (item.localName !== 'Package' || item.getAttribute('Type') !== 'application') continue;
    const version = item.getAttribute('Version');
    check(isMsixVersion(version));
    versions.add(version);
    architectures.add(item.getAttribute('Architecture') ?? 'neutral');
  }
  check(versions.size > 0);
  return {
    name, architectures: [...architectures],
    versions: versions.size === 1 ? { machine, user: [...versions][0] } : { machine },
  };
}

export async function readMsixManifest(file: Blob): Promise<MsixManifest> {
  try {
    const { size, packed, offset, method, bundle } = findManifest(await readDirectory(file));
    check(size <= MANIFEST_LIMIT && packed <= MANIFEST_LIMIT);
    check(method === 8 || (method === 0 && size === packed));
    // Local sizes may be zero when the writer uses a data descriptor.
    const header = await view(file, offset, 30);
    check(header.getUint32(0, true) === 0x04034b50);
    const start = offset + 30 + header.getUint16(26, true) + header.getUint16(28, true);
    const data = range(file, start, packed);
    const bytes = method === 8 ? await inflate(data, size) : new Uint8Array(await data.arrayBuffer());
    return parseManifest(bytes, bundle);
  } catch (error) {
    if (error instanceof MsixReadError) throw error;
    throw new MsixReadError('manifest');
  }
}
