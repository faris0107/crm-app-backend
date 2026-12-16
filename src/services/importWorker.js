// Reads an Excel file off the main thread: parsing 100k rows takes seconds and would
// otherwise freeze every other request. Used by ImportService.
const { parentPort, workerData } = require('worker_threads');
const xlsx = require('xlsx');

try {
    const workbook = xlsx.readFile(workerData.filePath, { cellDates: true });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const rows = xlsx.utils.sheet_to_json(sheet, { defval: '', raw: true });
    parentPort.postMessage({ rows });
} catch (err) {
    parentPort.postMessage({ error: err.message });
}
