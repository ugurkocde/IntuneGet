import type { SccmCsvRow } from '@/types/sccm';

// Keep the physical starting line for diagnostics and the original text for retries.
function* csvRecords(text: string) {
  let line = 1;
  let row = 1;
  let start = 0;
  let fields: string[] = [];
  let value = '';
  let quoted = false;
  let closed = false;
  let malformed = false;

  for (let i = 0; i <= text.length; i++) {
    const char = text[i];
    const newline = char === '\n' || char === '\r';
    const crlf = char === '\r' && text[i + 1] === '\n';
    if (newline) line++;

    if (quoted && char !== undefined) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          value += '"';
          i++;
        } else {
          quoted = false;
          closed = true;
        }
      } else {
        value += char;
        if (crlf) value += text[++i];
      }
    } else if (char === ',' || newline || char === undefined) {
      fields.push(closed ? value : value.trim());
      value = '';
      closed = false;
      if (char === ',') continue;
      const raw = text.slice(start, i);
      if (raw.trim()) yield { row, raw, fields, malformed: malformed || quoted };
      if (crlf) i++;
      start = i + 1;
      row = line;
      fields = [];
      malformed = false;
    } else if (char === '"' && !closed && !value.trim()) {
      quoted = true;
      value = '';
    } else if (closed) {
      if (char.trim()) malformed = true;
    } else {
      if (char === '"') malformed = true;
      value += char;
    }
  }
}

export function* sccmCsvRows(text: string) {
  const records = csvRecords(text);
  const header = records.next().value;
  if (!header) return;
  const keys = header.fields.map(key => key.trim());
  for (const { row, fields, malformed } of records) {
    if (header.malformed || malformed || fields.length !== keys.length) {
      yield { row, message: 'Malformed CSV record. Check quotes and column count.' };
      continue;
    }
    const data = Object.fromEntries(keys.map((key, index) => [key, fields[index]])) as unknown as SccmCsvRow;
    if (!data.CI_ID?.trim() || !data.LocalizedDisplayName?.trim()) {
      yield { row, message: 'Missing required fields: CI_ID or LocalizedDisplayName' };
      continue;
    }
    yield { row, data };
  }
}

export function skippedImportFile(text: string, type: 'csv' | 'json', rows: Set<number>) {
  if (type === 'csv') {
    const records = csvRecords(text);
    const lines = [records.next().value?.raw];
    for (const record of records) {
      if (rows.has(record.row)) lines.push(record.raw);
    }
    return lines.join('\r\n');
  }
  const parsed = JSON.parse(text);
  const apps = Array.isArray(parsed) ? parsed : [parsed.applications].flat();
  return JSON.stringify(apps.filter((_: unknown, i: number) => rows.has(i + 1)), null, 2);
}
