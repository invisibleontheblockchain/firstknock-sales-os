import Papa from 'papaparse';
import { hasPropertyColumns } from './propertyImportData.js';

function cellValue(cell) {
  const value = cell.value;
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    if ('result' in value) return value.result ?? null;
    if ('richText' in value) return value.richText.map(part => part.text).join('');
    return value.text ?? null;
  }
  return value;
}

const hasValue = value => value != null && String(value).trim() !== '';
const HISTORY_OR_COVERAGE_HEADERS = ['status', 'parsedstatus', 'originalstatus', 'state', 'stateorprovince', 'county', 'countyname', 'addresshash', 'propertyid', 'mls'];

// The cells a row actually has, by column number. Reading only these keeps a
// sheet whose header row was pasted across all 16,384 columns fast.
function rowCells(row) {
  const cells = new Map();
  row.eachCell({ includeEmpty: false }, (cell, colNumber) => cells.set(colNumber, cell));
  return cells;
}

/**
 * The header row's columns, left to right. A header that appears again (a
 * header row copied across the sheet) keeps its first column; later copies get
 * "Address (2)" style names so they can never replace the real column.
 */
function headerColumns(cells) {
  const seen = new Map();
  const columns = [];
  for (const [colNumber, cell] of [...cells].sort(([a], [b]) => a - b)) {
    const base = String(cellValue(cell) || '').trim();
    if (!base) continue;
    const count = (seen.get(base) || 0) + 1;
    seen.set(base, count);
    columns.push({ colNumber, header: count === 1 ? base : `${base} (${count})`, repeated: count > 1 });
  }
  return columns;
}

export function workbookToRows(workbook) {
  const rows = [];
  for (const sheet of workbook.worksheets.filter(sheet => sheet.state === 'visible')) {
    let columns;
    const sheetRows = [];
    sheet.eachRow({ includeEmpty: false }, row => {
      const cells = rowCells(row);
      if (!columns) {
        const candidate = headerColumns(cells);
        const headers = candidate.map(column => column.header);
        if (!hasPropertyColumns(headers) && !headers.some(header => HISTORY_OR_COVERAGE_HEADERS.includes(header.toLowerCase().replace(/[^a-z0-9]/g, '')))) return;
        columns = candidate;
        return;
      }
      const entries = columns.map(({ colNumber, header }) => {
        const cell = cells.get(colNumber);
        return [header, cell ? cellValue(cell) : null];
      });
      if (entries.some(([, value]) => hasValue(value))) sheetRows.push(Object.fromEntries(entries));
    });
    // A repeated header with nothing under it is formatting, not data: drop it
    // rather than carry thousands of empty fields into every imported house.
    const emptyRepeats = (columns || [])
      .filter(column => column.repeated && !sheetRows.some(row => hasValue(row[column.header])))
      .map(column => column.header);
    for (const row of sheetRows) {
      for (const header of emptyRepeats) delete row[header];
      rows.push(row);
    }
  }
  if (!rows.length) throw new Error('No property rows found in the visible Excel sheets. Include an Address column.');
  return rows;
}

export async function parsePropertyImportFile(file) {
  const extension = file.name.split('.').pop().toLowerCase();
  if (['xlsx', 'xlsm'].includes(extension)) {
    const module = await import('exceljs');
    const ExcelJS = module.default || module;
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await file.arrayBuffer());
    return workbookToRows(workbook);
  }
  if (extension === 'json') {
    const parsed = JSON.parse(await file.text());
    const data = Array.isArray(parsed) ? parsed : (parsed?.properties || parsed?.data || parsed?.items || parsed?.results || [parsed]);
    if (!Array.isArray(data) || data.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw new Error('JSON must contain property objects or an array of properties.');
    return data;
  }
  if (extension !== 'csv') throw new Error('Please upload a CSV, Excel (.xlsx) or JSON file.');
  const parsed = Papa.parse(await file.text(), { header: true, skipEmptyLines: 'greedy', transformHeader: header => header.trim() });
  if (parsed.errors.some(error => error.type === 'Quotes')) throw new Error('The CSV contains an unclosed quote. Correct the file and try again.');
  const rows = parsed.data.filter(row => Object.values(row).some(value => value != null && String(value).trim()));
  if (!rows.length) throw new Error('The file has no data rows.');
  return rows;
}
