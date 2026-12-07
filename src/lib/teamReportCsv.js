// CSV for Team → Reports. Cells that a spreadsheet would run as a formula are
// prefixed with an apostrophe; a phone number such as +1 555 0100 is left as is.
const FORMULA_START = /^(?:[=@\t\r]|[+-](?![\d\s(]))/;

export function reportCsvCell(value) {
    const raw = String(value ?? '');
    const safe = FORMULA_START.test(raw) ? `'${raw}` : raw;
    return `"${safe.replaceAll('"', '""')}"`;
}

export function reportCsv(columns, rows) {
    const lines = [columns.map((column) => reportCsvCell(column.label))];
    for (const row of rows) lines.push(columns.map((column) => reportCsvCell(column.csv ? column.csv(row) : row[column.id])));
    return lines.map((line) => line.join(',')).join('\r\n');
}

export function downloadReportCsv(fileName, columns, rows) {
    const url = URL.createObjectURL(new Blob(['﻿', reportCsv(columns, rows)], { type: 'text/csv;charset=utf-8' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    anchor.click();
    // Safari and iOS web views read the file after click() returns.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}
