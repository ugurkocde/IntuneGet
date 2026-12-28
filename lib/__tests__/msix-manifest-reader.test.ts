// @vitest-environment happy-dom
import { deflateRawSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { readMsixManifest } from '../msix-manifest-reader';

const manifest = 'AppxManifest.xml';
const bundleManifest = 'AppxMetadata/AppxBundleManifest.xml';
const xml = `<Package xmlns="urn:msix"><Identity Name="Example.App" Version="1.5.0.0" Publisher="CN=Private" ProcessorArchitecture="x86"/>
  <Properties><DisplayName>Example</DisplayName><PublisherDisplayName>Example Ltd</PublisherDisplayName></Properties></Package>`;
const expected = {
  name: 'Example.App', versions: { machine: '1.5.0.0', user: '1.5.0.0' },
  architectures: ['x86'], displayName: 'Example', publisherDisplayName: 'Example Ltd',
};

// Only the manifest needs a local record. Duplicate directory entries point at it.
function zip(content: string | Buffer = xml, options: {
  names?: string[]; stored?: boolean; descriptor?: boolean; zip64?: boolean; comment?: string;
  padding?: number; truncated?: boolean; size?: number; compressed?: number;
  directorySize?: number; directoryOffset?: number; entryOffset?: number;
} = {}) {
  const { names = [manifest], stored, descriptor, zip64 } = options;
  const raw = Buffer.from(content);
  const data = stored ? raw : deflateRawSync(raw);
  const packed = options.truncated ? data.subarray(0, -5) : data;
  const prefix = Buffer.alloc(options.padding ?? 0);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(descriptor ? 8 : 0, 6);
  local.writeUInt16LE(stored ? 0 : 8, 8);
  if (!descriptor) {
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(raw.length, 22);
  }
  local.writeUInt16LE(names[0].length, 26);
  local.writeUInt16LE(4, 28);
  const trailer = Buffer.alloc(descriptor ? 16 : 0);
  if (descriptor) {
    trailer.writeUInt32LE(0x08074b50);
    trailer.writeUInt32LE(packed.length, 8);
    trailer.writeUInt32LE(raw.length, 12);
  }
  const body = Buffer.concat([prefix, local, Buffer.from(names[0]), Buffer.alloc(4), packed, trailer]);
  const directory = Buffer.concat(names.map(name => {
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50);
    header.writeUInt16LE(descriptor ? 8 : 0, 8);
    header.writeUInt16LE(stored ? 0 : 8, 10);
    header.writeUInt32LE(zip64 ? 0xffffffff : options.compressed ?? packed.length, 20);
    header.writeUInt32LE(zip64 ? 0xffffffff : options.size ?? raw.length, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE(zip64 ? 0xffffffff : options.entryOffset ?? prefix.length, 42);
    const extra = Buffer.alloc(zip64 ? 28 : 0);
    if (zip64) {
      header.writeUInt16LE(extra.length, 30);
      extra.writeUInt16LE(1);
      extra.writeUInt16LE(24, 2);
      extra.writeBigUInt64LE(BigInt(raw.length), 4);
      extra.writeBigUInt64LE(BigInt(packed.length), 12);
      extra.writeBigUInt64LE(BigInt(prefix.length), 20);
    }
    return Buffer.concat([header, Buffer.from(name), extra]);
  }));
  const extension = Buffer.alloc(zip64 ? 76 : 0);
  if (zip64) {
    extension.writeUInt32LE(0x06064b50);
    extension.writeUInt32LE(44, 4);
    extension.writeUInt32LE(names.length, 24);
    extension.writeUInt32LE(names.length, 32);
    extension.writeUInt32LE(directory.length, 40);
    extension.writeUInt32LE(body.length, 48);
    extension.writeUInt32LE(0x07064b50, 56);
    extension.writeUInt32LE(body.length + directory.length, 64);
    extension.writeUInt32LE(1, 72);
  }
  const comment = Buffer.from(options.comment ?? '');
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(zip64 ? 65535 : names.length, 8);
  end.writeUInt16LE(zip64 ? 65535 : names.length, 10);
  end.writeUInt32LE(zip64 ? 0xffffffff : options.directorySize ?? directory.length, 12);
  end.writeUInt32LE(zip64 ? 0xffffffff : options.directoryOffset ?? body.length, 16);
  end.writeUInt16LE(comment.length, 20);
  return new File([body, directory, extension, end, comment], 'example.msix');
}

const app = '<Package Type="application" Version="1.5.0.0" Architecture="x64"/>';
const arm = app.replace('x64', 'arm64');
const bundle = (packages: string) => zip(`<Bundle><Identity Name="Example.App" Version="2024.1.0.0"/>
  <Packages>${packages}</Packages><OptionalBundle><Packages>${arm.replace('1.5', '9.5')}</Packages></OptionalBundle></Bundle>`,
  { names: [bundleManifest] });

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
it.each([
  ['deflate', {}], ['stored', { stored: true }], ['descriptor', { descriptor: true }],
  ['ZIP64', { zip64: true }], ['comment and BOM', { comment: 'x'.repeat(65535) }],
  ['end signature inside a comment', { comment: 'PK\x05\x06' + '\0'.repeat(19) }],
  ['case insensitive', { names: [manifest.toUpperCase()] }],
] as const)('reads a package with %s', async (_, options) => {
  expect(await readMsixManifest(zip('\ufeff' + xml, options))).toEqual(expected);
});

it('reads a bundle named .msix and separates the scope versions', async () => {
  expect(await readMsixManifest(bundle(app))).toEqual({
    name: 'Example.App', versions: { machine: '2024.1.0.0', user: '1.5.0.0' }, architectures: ['x64'],
  });
});
it('keeps all application architectures with a shared version', async () => {
  expect(await readMsixManifest(bundle(app + arm))).toMatchObject({
    versions: { user: '1.5.0.0' }, architectures: ['x64', 'arm64'],
  });
});
it('omits the user version for mixed versions', async () => {
  expect((await readMsixManifest(bundle(app + arm.replace('1.5', '2.5')))).versions)
    .toStrictEqual({ machine: '2024.1.0.0' });
});
it('ignores resources, default types and optional bundles', async () => {
  const other = arm.replace('1.5', '9.5');
  expect(await readMsixManifest(bundle(app + other.replace('application', 'resource') + other.replace('Type="application"', ''))))
    .toMatchObject({ versions: { user: '1.5.0.0' }, architectures: ['x64'] });
});
it('requires an application', async () => {
  await expect(readMsixManifest(bundle(''))).rejects.toMatchObject({ code: 'manifest' });
});
it('defaults to neutral in both formats', async () => {
  expect((await readMsixManifest(zip(xml.replace('ProcessorArchitecture="x86"', '')))).architectures).toEqual(['neutral']);
  expect((await readMsixManifest(bundle(app.replace('Architecture="x64"', '')))).architectures).toEqual(['neutral']);
});
it('drops resource references and long names without using the certificate', async () => {
  const result = await readMsixManifest(zip(xml.replace('>Example<', '>Ms-ReSoUrCe:key<').replace('Example Ltd', 'a'.repeat(257))));
  expect(result.displayName).toBeUndefined();
  expect(result.publisherDisplayName).toBeUndefined();
});
it.each([
  ['missing', zip(xml, { names: ['other'] })], ['duplicate', zip(xml, { names: [manifest, manifest.toLowerCase()] })],
  ['both kinds', zip(xml, { names: [manifest, bundleManifest] })], ['non ZIP', new Blob(['x'.repeat(90)])],
  ['empty', new Blob()],
] as const)('reports %s as an invalid package', async (_, file) => {
  await expect(readMsixManifest(file)).rejects.toMatchObject({
    code: 'format', message: 'This is not an MSIX package or bundle.',
  });
});
it.each([
  ['directory offset', { directoryOffset: 9999 }, 1],
  ['entry offset', { entryOffset: 9999 }, 2],
  ['declared size', { size: 4194305 }, 2],
  ['compressed size', { compressed: 4194305 }, 2],
] as const)('rejects invalid %s before reading the affected range', async (_, options, count) => {
  const file = zip(xml, options);
  const slice = vi.spyOn(file, 'slice');
  await expect(readMsixManifest(file)).rejects.toMatchObject({ code: 'manifest' });
  const directoryEnd = file.size - 22;
  expect(slice.mock.calls).toEqual([
    [0, file.size], [directoryEnd - 46 - manifest.length, directoryEnd],
  ].slice(0, count));
});
it('rejects a short inflate result before parsing zero-padded XML', async () => {
  const parse = vi.spyOn(DOMParser.prototype, 'parseFromString');
  await expect(readMsixManifest(zip(xml, { size: Buffer.byteLength(xml) + 1 })))
    .rejects.toMatchObject({ code: 'manifest' });
  expect(parse).not.toHaveBeenCalled();
});
it.each([
  ['truncated', zip(xml, { truncated: true })],
  ['invalid UTF-8 in a label', zip(Buffer.from(xml.replace('>Example<', '>\xff<'), 'latin1'))],
  ['doctype', zip('<!DOCTYPE Package>' + xml)], ['malformed XML', zip(xml.slice(0, -8))],
  ['root', zip(xml.replaceAll('Package', 'Bundle'))], ['name', zip(xml.replace('Example.App', '!'))],
  ['version', zip(xml.replace('1.5', '65536.5'))], ['inner version', bundle(app.replace('1.5', 'invalid'))],
] as const)('rejects %s', async (_, file) => {
  await expect(readMsixManifest(file)).rejects.toMatchObject({ code: 'manifest' });
});
it('cancels inflation at the output limit despite a small declared size', async () => {
  const cancel = vi.spyOn(ReadableStreamDefaultReader.prototype, 'cancel');
  await expect(readMsixManifest(zip(xml + ' '.repeat(8388608), { size: 20 }))).rejects.toMatchObject({ code: 'manifest' });
  expect(cancel).toHaveBeenCalled();
});
it('rejects oversized directories before slicing them', async () => {
  const file = zip(xml, { directorySize: 33554433, padding: 33554433, directoryOffset: 0 });
  const slice = vi.spyOn(file, 'slice');
  await expect(readMsixManifest(file)).rejects.toMatchObject({ code: 'manifest' });
  expect(slice).toHaveBeenCalledTimes(1);
});
it('reads only four bounded ranges in large packages', async () => {
  const file = zip(xml, { padding: 200000 });
  const slice = vi.spyOn(file, 'slice');
  await readMsixManifest(file);
  expect(slice.mock.calls.map(([start, end]) => end! - start!)).toEqual([
    65557, 46 + manifest.length, 30, deflateRawSync(xml).length,
  ]);
  expect(slice.mock.calls[0][0]).toBe(file.size - 65557);
});
it.each([undefined, class { constructor() { throw new Error(); } }])('supports stored entries without deflate (%s)', async ctor => {
  vi.stubGlobal('DecompressionStream', ctor);
  await expect(readMsixManifest(zip())).rejects.toThrow(/browser cannot read/i);
  expect(await readMsixManifest(zip(xml, { stored: true }))).toEqual(expected);
});
it('reports a file read failure', async () => {
  const file = zip();
  vi.spyOn(file, 'slice').mockReturnValue({ arrayBuffer: () => Promise.reject(new Error('locked')) } as Blob);
  await expect(readMsixManifest(file)).rejects.toThrow(/could not be read/i);
});
