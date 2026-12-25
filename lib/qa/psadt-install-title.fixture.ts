const standard = '{AppVendor} {AppName} {AppVersion}';

function titleCase(label: string, installTitlePattern: string, expected: string,
  omitVendorWhenNamePrefixed = false, displayName = 'Git') {
  return {
    label, expected, displayName, publisher: 'Git', version: '2.47.1', architecture: 'arm64' as const,
    psadtConfig: { installTitlePattern, omitVendorWhenNamePrefixed },
  };
}

export const installTitleCases = [
  titleCase('empty pattern', '', ''),
  titleCase('all tokens', standard + ' {AppArch} {AppLang}', 'Git Git 2.47.1 arm64 EN'),
  titleCase('unknown and wrong-case tokens', '{Other} {appName}', '{Other} {appName}'),
  titleCase('exact vendor', standard, 'Git 2.47.1', true),
  titleCase('prefix enabled', standard, 'gIT Desktop 2.47.1', true, 'gIT Desktop'),
  titleCase('prefix disabled', standard, 'Git Git Desktop 2.47.1', false, 'Git Desktop'),
  titleCase('partial word', standard, 'Git GitHub Desktop 2.47.1', true, 'GitHub Desktop'),
  titleCase('literal expression', '$(Get-Date) {AppName}', "$(Get-Date) O'Brien $(test) \x60",
    false, "O'Brien $(test) \x60"),
  titleCase('typographic quotes', '\u2018\u2019\u201A\u201B', '\u2018\u2019\u201A\u201B'),
  { ...titleCase('empty vendor', standard, 'Git 2.47.1'), publisher: '' },
  { ...titleCase('missing architecture', '{AppArch}', 'x64'), architecture: undefined },
  { ...titleCase('empty architecture', '{AppArch}', 'x64'), architecture: '' },
  { ...titleCase('x86 architecture', '{AppArch}', 'x86'), architecture: 'x86' },
  titleCase('non-breaking space', standard, 'Git Desktop 2.47.1', true, 'Git\u00A0Desktop'),
  titleCase('byte order mark', standard, 'Git Desktop 2.47.1', true, 'Git\uFEFFDesktop'),
  titleCase('next line', standard, 'Git Desktop 2.47.1', true, 'Git\u0085Desktop'),
  titleCase('lone surrogates', 'A\uD800B\uDC00C😀\uFFFD\\ud800', 'ABC😀\uFFFD\\ud800'),
  titleCase('single pass', '{AppName}', '{AppVersion}', false, '{AppVersion}'),
  titleCase('controls and whitespace', '  A\u0001B  \n C  ', 'AB C'),
  titleCase('blank expansion', ' {AppVendor} ', '', true),
  titleCase('length limit', 'a'.repeat(256), 'a'.repeat(128)),
  titleCase('surrogate boundary', 'a'.repeat(127) + '😀', 'a'.repeat(127)),
  titleCase('invalid pattern', 'a'.repeat(257), ''),
];
