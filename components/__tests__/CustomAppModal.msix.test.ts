// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deflateRawSync } from 'node:zlib';
import * as reader from '@/lib/msix-manifest-reader';
import { CustomAppModal } from '../CustomAppModal';
import { useCartStore } from '@/stores/cart-store';

vi.mock('@/components/SavedCustomApps', () => ({
  SavedCustomApps: ({ onLoad }: { onLoad: (value: object) => void }) =>
    createElement('button', { onClick: () => onLoad({
      installerType: 'msix', displayName: 'Saved', publisher: 'Vendor',
      packageName: 'Saved.App', architecture: 'x64', installScope: 'machine',
    }) }, 'Deploy new version'),
}));

function file(name = 'Sample', arch = 'arm64', versions?: string[]) {
  const path = versions ? 'AppxMetadata/AppxBundleManifest.xml' : 'AppxManifest.xml';
  const identity = `<Identity Name="${name}.App" Version="2024.1.0.0" ProcessorArchitecture="${arch}"/>`;
  const content = versions
    ? `<Bundle>${identity}<Packages>${versions.map((v, i) =>
      `<Package Type="application" Version="${v}" Architecture="${i ? 'x64' : arch}"/>`).join('')}</Packages></Bundle>`
    : `<Package>${identity}<Properties><DisplayName>${name === 'Markup' ? '&lt;img src=x&gt;' : name}</DisplayName>
      <PublisherDisplayName>${name} Ltd</PublisherDisplayName></Properties></Package>`;
  const data = deflateRawSync(content);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(path.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(content.length, 24);
  central.writeUInt16LE(path.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(46 + path.length, 12);
  end.writeUInt32LE(30 + path.length + data.length, 16);
  return new File([local, path, data, central, path, end], name + (versions ? '.msixbundle' : '.msix'));
}

let root: Root | undefined;
const field = (id: string) => document.getElementById('custom-app-' + id) as HTMLInputElement;
const picker = () => document.querySelector<HTMLInputElement>('input[type=file]')!;
const status = () => document.querySelector('[role=status]')!;
const button = (text: string) => [...document.querySelectorAll('button')].find(b => b.textContent === text)!;
const click = (text: string) => act(() => button(text).click());
function change(id: string, value: string) {
  const node = field(id);
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value')!.set!;
  act(() => {
    setter.call(node, value);
    node.dispatchEvent(new Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  });
}
function choose(input: File) {
  Object.defineProperty(picker(), 'files', { value: [input], configurable: true });
  act(() => { picker().dispatchEvent(new Event('change', { bubbles: true })); });
}
async function finish() {
  for (let i = 0; i < 100 && button('Add to Cart').disabled; i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  }
  expect(button('Add to Cart').disabled).toBe(false);
}
async function read(input: File) {
  choose(input);
  await finish();
}
function delay(input: File) {
  const slice = input.slice.bind(input);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(input, 'slice').mockImplementationOnce((start, end) => {
    const blob = slice(start, end);
    const bytes = blob.arrayBuffer.bind(blob);
    vi.spyOn(blob, 'arrayBuffer').mockImplementation(async () => { await gate; return bytes(); });
    return blob;
  });
  const readManifest = vi.spyOn(reader, 'readMsixManifest');
  choose(input);
  const pending = readManifest.mock.results.at(-1)!.value;
  return () => act(async () => {
    release();
    await Promise.allSettled([pending]);
  });
}
const details = () => ['name', 'publisher', 'package-name', 'version'].map(id => field(id).value);
const bundle = () => file('Bundle', 'arm64', ['1.5.0.0']);
const url = 'https://example.com/app.msix';
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn());
  useCartStore.setState({ items: [] });
  root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root!.render(createElement(CustomAppModal, { onClose: vi.fn() })));
  expect(picker()).toBeNull();
  change('installer-type', 'msix');
  expect(picker()).toBeTruthy();
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
it('links the visible MSIX control to its label, help and status', () => {
  expect(picker().accept).toBe('.msix,.msixbundle');
  expect(document.querySelector(`label[for="${picker().id}"]`)?.textContent).toContain('Read from package file');
  const ids = picker().getAttribute('aria-describedby')!.split(' ');
  expect(ids).toContain(status().id);
  expect(ids.map(id => document.getElementById(id)?.textContent).join(' ')).toContain('The file stays on this PC. Choose the same package that the installer URL downloads.');
  change('installer-type', 'msi');
  expect(picker()).toBeNull();
});
it('clears errors and adds exactly the same item as manual entry', async () => {
  change('installer-url', url);
  click('Add to Cart');
  await read(file());
  expect(details()).toEqual(['Sample', 'Sample Ltd', 'Sample.App', '2024.1.0.0']);
  expect(document.body.textContent).not.toContain('Display name is required');
  expect(field('package-name').getAttribute('aria-invalid')).toBe('false');
  expect(field('installer-url').value).toBe(url);
  vi.useFakeTimers({ toFake: ['Date'] });
  click('Add to Cart');
  const [item] = useCartStore.getState().items;
  expect(item.architecture).toBe('arm64');
  useCartStore.setState({ items: [] });
  change('installer-type', 'msix');
  change('installer-url', url);
  change('name', 'Sample');
  change('publisher', 'Sample Ltd');
  change('package-name', 'Sample.App');
  change('version', '2024.1.0.0');
  click('arm64');
  click('Add to Cart');
  expect(useCartStore.getState().items).toEqual([item]);
});
it('preserves typed labels and replaces identity and version', async () => {
  for (const id of ['name', 'publisher', 'package-name', 'version']) change(id, 'Custom');
  await read(file());
  expect(details()).toEqual(['Custom', 'Custom', 'Sample.App', '2024.1.0.0']);
});
it('replaces previous labels and clears them for bundles', async () => {
  await read(file());
  await read(file('Second'));
  expect(details().slice(0, 2)).toEqual(['Second', 'Second Ltd']);
  await read(bundle());
  expect(details().slice(0, 2)).toEqual(['', '']);
  expect(status().textContent).toMatch(/display name.*publisher/i);
});
it('clears file labels and version on type change so a new package can fill them', async () => {
  await read(file());
  change('installer-type', 'exe');
  for (const id of ['name', 'publisher', 'version']) expect(field(id).value).toBe('');
  change('installer-type', 'msix');
  await read(file('Right'));
  expect(details()).toEqual(['Right', 'Right Ltd', 'Right.App', '2024.1.0.0']);
});
it('keeps typed labels and edits across installer type changes', async () => {
  change('name', 'Sample');
  await read(file());
  change('publisher', 'My vendor');
  change('version', '2.0');
  change('installer-type', 'exe');
  change('installer-type', 'msix');
  expect(details()).toEqual(['Sample', 'My vendor', '', '2.0']);
  await read(file('Right'));
  expect(details()).toEqual(['Sample', 'My vendor', 'Right.App', '2024.1.0.0']);
});
it('explains a missing user version after a failed read and scope change', async () => {
  await read(file('Mixed', 'arm64', ['2.0', '3.0']));
  await read(new File(['bad'], 'bad.msix'));
  expect(status().textContent).toContain('Fields are unchanged');
  expect(field('version').value).toBe('2024.1.0.0');
  click('Per-User');
  expect(field('version').value).toBe('');
  expect(status().textContent).toMatch(/Mixed.msixbundle.*different versions/);
  expect(picker().getAttribute('aria-invalid')).toBe('false');
});
it('switches versions in both directions', async () => {
  await read(bundle());
  expect(field('version').value).toBe('2024.1.0.0');
  click('Per-User');
  expect(field('version').value).toBe('1.5.0.0');
  click('Per-Machine');
  expect(field('version').value).toBe('2024.1.0.0');
});
it('preserves a manually edited version', async () => {
  await read(bundle());
  change('version', '2.0');
  click('Per-User');
  expect(field('version').value).toBe('2.0');
});
it('requires a manual user version for mixed bundles', async () => {
  change('installer-url', url);
  change('name', 'Custom');
  change('publisher', 'Vendor');
  change('version', '9.0');
  click('Per-User');
  await read(file('Mixed', 'arm64', ['2.0', '3.0']));
  expect(field('version').value).toBe('');
  expect(status().textContent).toMatch(/different versions/i);
  click('Add to Cart');
  expect(useCartStore.getState().items).toEqual([]);
  click('Per-Machine');
  expect(field('version').value).toBe('2024.1.0.0');
});
it('keeps supported selections and neutral, switches to arm64 and warns for arm', async () => {
  click('x86');
  await read(file('Multi', 'x86', ['1.0', '1.0']));
  expect(button('x86').className).toContain('bg-accent-cyan');
  await read(file('Any', 'neutral'));
  expect(button('x86').className).toContain('bg-accent-cyan');
  click('x64');
  await read(file());
  expect(button('arm64').className).toContain('bg-accent-cyan');
  await read(file('Old', 'arm'));
  expect(button('arm64').className).toContain('bg-accent-cyan');
  expect(status().textContent).toMatch(/check.*architecture/i);
});
it('ignores a slower first file', async () => {
  const release = delay(file());
  await read(file('New'));
  await release();
  expect(field('name').value).toBe('New');
  expect(status().textContent).toContain('New.msix');
});
it.each(['success', 'failure'])('ignores an older %s while the newer read is pending', async outcome => {
  const older = delay(outcome === 'success' ? file() : new File(['bad'], 'bad.msix'));
  const newer = delay(file('New'));
  await older();
  expect(details()).toEqual(['', '', '', '']);
  expect(button('Add to Cart').disabled).toBe(true);
  expect(status().textContent).toBe('Reading New.msix...');
  expect(picker().getAttribute('aria-invalid')).toBe('false');
  await newer();
  await finish();
  expect(field('name').value).toBe('New');
  expect(status().textContent).toContain('Read New.msix');
});
it('keeps labels typed while reading', async () => {
  const release = delay(file());
  change('name', 'Mine');
  change('publisher', 'Vendor');
  await release();
  expect(details()).toEqual(['Mine', 'Vendor', 'Sample.App', '2024.1.0.0']);
});
it.each(['change', 'return', 'saved'])('invalidates pending reads on %s', async mode => {
  const release = delay(file());
  if (mode === 'saved') click('Deploy new version');
  else {
    change('installer-type', 'exe');
    if (mode === 'return') change('installer-type', 'msix');
  }
  await release();
  expect(field('name').value).toBe(mode === 'saved' ? 'Saved' : '');
  expect(field('version').value).toBe('');
  expect(status()?.textContent ?? '').toBe('');
});
it('can unmount while a read is pending', async () => {
  const release = delay(file());
  act(() => root!.unmount());
  root = undefined;
  await release();
  expect(document.body.textContent).toBe('');
});
it('uses the scope selected during a read', async () => {
  const release = delay(bundle());
  click('Per-User');
  await release();
  await finish();
  expect(field('version').value).toBe('1.5.0.0');
});
it('blocks add only while reading and allows a new choice', async () => {
  for (const input of [file(), new File(['bad'], 'bad.msix')]) {
    const release = delay(input);
    expect(button('Add to Cart').disabled).toBe(true);
    expect(picker().disabled).toBe(false);
    await release();
    await finish();
  }
});
it('links failures and leaves previous values unchanged', async () => {
  await read(file());
  const before = details();
  await read(new File(['bad'], 'bad.msix'));
  expect(details()).toEqual(before);
  expect(picker().getAttribute('aria-invalid')).toBe('true');
  expect(picker().getAttribute('aria-describedby')).toContain(status().id);
  expect(status().textContent).toMatch(/bad.msix.*unchanged/i);
});
it('allows retrying the same file after an error', async () => {
  const input = file();
  vi.spyOn(input, 'slice').mockImplementationOnce(() => { throw new Error('locked'); });
  await read(input);
  expect(picker().value).toBe('');
  expect(picker().getAttribute('aria-invalid')).toBe('true');
  await read(input);
  expect(field('name').value).toBe('Sample');
});
it('shows markup as text', async () => {
  await read(file('Markup'));
  expect(field('name').value).toBe('<img src=x>');
  expect(document.querySelector('img')).toBeNull();
});
it('makes no request', async () => {
  await read(file());
  expect(fetch).not.toHaveBeenCalled();
});
