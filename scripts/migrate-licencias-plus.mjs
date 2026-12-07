import assert from "node:assert/strict";

import {
  columnName, createGoogleSheetsClient, normalizeSubmissionId, quoteSheetName,
} from "../server/inscripcion-sheet.js";
import {
  DEFAULT_LICENCIAS_SHEET_NAME, DEFAULT_LICENCIAS_SYSTEM_SHEET_NAME,
  LICENCIAS_PUBLIC_COLUMNS, LICENCIAS_SHEET_COLUMNS,
} from "../server/licencias-sheet.js";
import { PUBLIC_MANAGEMENT_HEADERS } from "../server/public-sheet-sync.js";

const plusKeys = ["license_plus", "license_plus_scope"];
const spreadsheetId = process.env.GOOGLE_SHEETS_LICENCIAS_SPREADSHEET_ID?.trim();
const apply = process.argv.includes("--apply");
const client = createGoogleSheetsClient();

async function loadTab(name, columns) {
  const { data } = await client.spreadsheets.get({
    spreadsheetId,
    fields: "sheets.properties(sheetId,title,gridProperties(rowCount,columnCount))",
  });
  const tab = data.sheets.find(({ properties }) => properties.title === name)?.properties;
  assert(tab, `No se encuentra la pestaña ${name}.`);

  const width = Math.min(columns.length, tab.gridProperties.columnCount);
  const range = `${quoteSheetName(name)}!A1:${columnName(width)}${tab.gridProperties.rowCount}`;
  const response = await client.spreadsheets.values.get({
    spreadsheetId, range, valueRenderOption: "UNFORMATTED_VALUE",
  });
  const [headers, ...rows] = response.data.values;
  const legacyColumns = columns.filter(({ key }) => !plusKeys.includes(key));
  const legacyHeaders = legacyColumns.map(({ key, header }) =>
    key === "schema_version" ? "Versión de esquema · v1" : header);
  const currentHeaders = columns.map(({ header }) => header);
  const current = columns.every(({ header }, index) => headers[index] === header);
  assert.deepEqual(headers, current ? currentHeaders : legacyHeaders, `Cabecera inesperada en ${name}.`);

  const activeColumns = current ? columns : legacyColumns;
  const index = (key) => activeColumns.findIndex((column) => column.key === key);
  const plusStart = columns.findIndex(({ key }) => key === plusKeys[0]);
  const records = rows.flatMap((row, i) => row.some((value) => value !== "" && value != null)
    ? [{ rowNumber: i + 2, record: Object.fromEntries(activeColumns.map(({ key }, j) => [key, row[j] ?? ""])) }]
    : []);
  return { tab, current, index, plusStart, columns, records };
}

function recoverPlus({ record, rowNumber }) {
  const raw = record.unmapped_answers || "[]";
  let answers;
  try {
    answers = JSON.parse(raw);
  } catch {
    throw new Error(`Las respuestas guardadas de la fila técnica ${rowNumber} no son válidas.`);
  }
  assert(Array.isArray(answers), `Formato inesperado en la fila técnica ${rowNumber}.`);
  return plusKeys.map((key) => {
    const matches = answers.filter((answer) => answer?.key === key);
    assert(matches.length <= 1, `Respuesta Plus repetida en la fila técnica ${rowNumber}.`);
    return String(matches[0]?.value ?? "");
  });
}

function writeCells(sheetId, rowIndex, columnIndex, values) {
  return { updateCells: {
    start: { sheetId, rowIndex, columnIndex },
    rows: [{ values: values.map((value) => value ? { userEnteredValue: { stringValue: value } } : {}) }],
    fields: "userEnteredValue",
  } };
}

function insertPlusColumns({ tab: { sheetId }, plusStart, columns }) {
  const dimensions = { sheetId, dimension: "COLUMNS", startIndex: plusStart, endIndex: plusStart + 2 };
  return [
    { insertDimension: { range: dimensions, inheritFromBefore: true } },
    writeCells(sheetId, 0, plusStart, columns.slice(plusStart, plusStart + 2).map(({ header }) => header)),
  ];
}

async function migrate() {
  assert(spreadsheetId, "Falta GOOGLE_SHEETS_LICENCIAS_SPREADSHEET_ID.");
  const systemName = process.env.GOOGLE_SHEETS_LICENCIAS_SYSTEM_TAB || DEFAULT_LICENCIAS_SYSTEM_SHEET_NAME;
  const publicName = process.env.GOOGLE_SHEETS_LICENCIAS_TAB || DEFAULT_LICENCIAS_SHEET_NAME;
  const [id, ...statusHeaders] = PUBLIC_MANAGEMENT_HEADERS;
  const publicColumns = [...LICENCIAS_PUBLIC_COLUMNS, { key: "submission_id", header: id },
    ...statusHeaders.map((header) => ({ key: header, header }))];
  const readTabs = () => Promise.all([
    loadTab(systemName, LICENCIAS_SHEET_COLUMNS), loadTab(publicName, publicColumns),
  ]);
  const [system, visible] = await readTabs();
  assert.equal(system.current, visible.current, "Las pestañas tienen versiones distintas.");
  if (system.current) {
    console.log(JSON.stringify({ alreadyMigrated: true, rows: visible.records.length }));
    return;
  }

  const plusById = new Map();
  const systemValues = system.records.map((entry) => {
    const key = normalizeSubmissionId(entry.record.submission_id);
    const plus = recoverPlus(entry);
    if (plusById.has(key)) {
      assert.deepEqual(plus, plusById.get(key), "Hay respuestas Plus distintas para un mismo envío.");
    }
    plusById.set(key, plus);
    return plus;
  });
  const visibleIds = new Set();
  const publicValues = visible.records.map(({ rowNumber, record }) => {
    // Staff may have entered a row manually, outside the web form.
    if (!record.submission_id) return ["", ""];
    const key = normalizeSubmissionId(record.submission_id);
    assert(!visibleIds.has(key), `ID de envío duplicado en la fila visible ${rowNumber}.`);
    visibleIds.add(key);
    const plus = plusById.get(key);
    assert(plus, `La fila visible ${rowNumber} no tiene registro técnico.`);
    return plus;
  });
  assert.equal(visibleIds.size, plusById.size, "Hay registros técnicos ausentes de la vista de licencias.");

  const summary = {
    applied: apply,
    rows: visibleIds.size,
    manualRows: visible.records.length - visibleIds.size,
    recovered: publicValues.filter(([answer]) => answer.startsWith("Sí,")).length,
  };
  if (!apply) {
    console.log(JSON.stringify(summary));
    return;
  }

  // Run with form writes paused. Insert columns and backfill both tabs in one atomic request.
  const requests = [
    ...insertPlusColumns(system),
    ...insertPlusColumns(visible),
    writeCells(system.tab.sheetId, 0, system.index("schema_version"), [
      LICENCIAS_SHEET_COLUMNS[system.index("schema_version")].header,
    ]),
  ];
  for (const [tab, values] of [[system, systemValues], [visible, publicValues]]) {
    tab.records.forEach(({ rowNumber }, i) => {
      if (values[i].some(Boolean)) requests.push(writeCells(tab.tab.sheetId, rowNumber - 1, tab.plusStart, values[i]));
    });
  }
  requests.push({ autoResizeDimensions: { dimensions: {
    sheetId: visible.tab.sheetId, dimension: "COLUMNS", startIndex: visible.plusStart, endIndex: visible.plusStart + 2,
  } } });
  await client.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } });

  const [newSystem, newVisible] = await readTabs();
  for (const [before, after, values] of [[system, newSystem, systemValues], [visible, newVisible, publicValues]]) {
    assert(after.current, "No se ha podido verificar la nueva cabecera.");
    assert.equal(after.records.length, before.records.length, "Cambió el número de filas durante la migración.");
    for (const [i, { rowNumber, record }] of after.records.entries()) {
      const { license_plus, license_plus_scope, ...original } = record;
      assert.equal(rowNumber, before.records[i].rowNumber, "Cambió la posición de una fila.");
      assert(Object.keys(original).every((key) => original[key] === before.records[i].record[key]),
        `Cambió un dato preexistente en la fila ${rowNumber}.`);
      assert(license_plus === values[i][0] && license_plus_scope === values[i][1],
        `No se ha podido verificar el suplemento Plus de la fila ${rowNumber}.`);
    }
  }
  console.log(JSON.stringify(summary));
}

try {
  await migrate();
} catch (error) {
  console.error(error.response?.data?.error?.message || error.message);
  process.exitCode = 1;
}
