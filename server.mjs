import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const rootPrefix = root.endsWith(sep) ? root : root + sep;
const port = Number(process.env.PORT || 10000);
const fetchTimeoutMs = Number(process.env.FETCH_TIMEOUT_MS || 15000);

function fetchWithTimeout(url, opts = {}) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), fetchTimeoutMs);
  return fetch(url, { ...opts, signal: controller.signal })
    .finally(() => clearTimeout(timeoutId));
}
const spreadsheetId = '1RpLHOzhQd58zO2NvIoubybaHiXNavWGczVOa5fzS-m0';
const clusteringOfflineGid = '211915398';
const monthlySalesGid = '953675285';
const activeSkuOfflineGid = '963622879';  // Tab "active sku offline"
const onlineSpreadsheetId = '1Sc4y1_fIfWSIYarB_dasBIP4TO0EjBlnzZ09ted62UU';
const onlineSummaryGid = '1008501005';
const masterCostGid = '686994777';
const onlineParetoGid = '1197311588';
const onlineForecastGid = '1008501006'; // Tab "Additional Qty Forecast online"
const activeSkuOnlineGid = '286827248'; // Tab "ACTIVE SKU ONLINE"
const onlineSkuCategorySheetName = 'SKU CATEGORY';
const inTheWayGid = '1732356964'; // Tab "In the way" (online spreadsheet), split by Warehouse
const offlineParetoGid = '616754166';
const offlineForecastGid = '2026112701'; // Tab "Additional Qty Forecast offline"
const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function send(res, status, body, type = 'text/plain; charset=utf-8', headers = {}) {
  const securityHeaders = {
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:;",
  };
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    ...securityHeaders,
    ...headers,
  });
  res.end(res.req?.method === 'HEAD' ? undefined : body);
}

// In-memory cache for Google Sheets-backed payloads.
// - Fresh for CACHE_TTL_MS: served without contacting Google.
// - Concurrent requests share one in-flight fetch.
// - If a refresh fails, the last good payload is served (up to CACHE_MAX_STALE_MS).
const cacheTtlMs = Number(process.env.CACHE_TTL_MS || 5 * 60 * 1000);
const cacheMaxStaleMs = Number(process.env.CACHE_MAX_STALE_MS || 24 * 60 * 60 * 1000);
const forceRefreshCooldownMs = 15 * 1000;
const dataCache = new Map();

async function cachedPayload(key, loader, forceRefresh = false) {
  const entry = dataCache.get(key) ?? {};
  dataCache.set(key, entry);
  const now = Date.now();
  const canForce = forceRefresh && (!entry.fetchedAt || now - entry.fetchedAt >= forceRefreshCooldownMs);
  if (!canForce && entry.body && now - entry.fetchedAt < cacheTtlMs) {
    return { body: entry.body, fetchedAt: entry.fetchedAt, status: 'HIT' };
  }
  if (!entry.pending) {
    entry.pending = (async () => {
      try {
        const body = JSON.stringify(await loader());
        entry.body = body;
        entry.fetchedAt = Date.now();
        return { body, fetchedAt: entry.fetchedAt, status: 'MISS' };
      } finally {
        entry.pending = null;
      }
    })();
  }
  try {
    return await entry.pending;
  } catch (error) {
    if (entry.body && Date.now() - entry.fetchedAt < cacheMaxStaleMs) {
      console.error(key + ' refresh failed, serving stale cache:', error.message);
      return { body: entry.body, fetchedAt: entry.fetchedAt, status: 'STALE' };
    }
    throw error;
  }
}

async function sendCached(res, key, loader, errorMessage, forceRefresh = false) {
  try {
    const { body, fetchedAt, status } = await cachedPayload(key, loader, forceRefresh);
    const extraHeaders = {
      'X-Cache': status,
      'X-Data-Fetched-At': new Date(fetchedAt).toISOString(),
    };
    if (status === 'STALE') {
      extraHeaders['X-Stale-Data'] = 'true';
      extraHeaders['Warning'] = '199 - "Stale data served due to upstream sync failure"';
    }
    send(res, 200, body, 'application/json; charset=utf-8', extraHeaders);
  } catch (error) {
    console.error(key + ' data sync failed:', error.message);
    send(res, 502, JSON.stringify({ error: errorMessage }), 'application/json; charset=utf-8');
  }
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n') {
      row.push(field.replace(/\r$/, ''));
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += char;
    }
  }
  if (field.length || row.length) {
    row.push(field.replace(/\r$/, ''));
    rows.push(row);
  }
  return rows;
}

function normalized(value) {
  return String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function skuKey(value) {
  return String(value ?? '').trim().toUpperCase();
}

function findHeader(rows, required) {
  return rows.findIndex(row => required.every(name => row.some(value => normalized(value) === normalized(name))));
}

function columnIndex(row, name) {
  return row.findIndex(value => normalized(value) === normalized(name));
}

function parseNumber(value) {
  const text = String(value ?? '').trim();
  if (!text || text === '-' || text === '—') return 0;
  const normalizedText = text.replace(/\s/g, '');
  const hasComma = normalizedText.includes(',');
  const hasDot = normalizedText.includes('.');
  if (hasComma && hasDot) {
    // Whichever separator appears last is the decimal separator.
    return normalizedText.lastIndexOf(',') > normalizedText.lastIndexOf('.')
      ? Number(normalizedText.replace(/\./g, '').replace(',', '.'))
      : Number(normalizedText.replace(/,/g, ''));
  }
  if (hasComma) {
    if (/^-?\d{1,3}(,\d{3})+$/.test(normalizedText)) {
      return Number(normalizedText.replace(/,/g, ''));
    }
    return Number(normalizedText.replace(',', '.'));
  }
  if (hasDot && /^-?\d{1,3}(\.\d{3}){2,}$/.test(normalizedText)) {
    return Number(normalizedText.replace(/\./g, ''));
  }
  return Number(normalizedText);
}

function parseIndonesianNumber(value) {
  const text = String(value ?? '').trim();
  if (!text || text === '-' || text === '—') return 0;
  const normalizedText = text.replace(/\s/g, '');
  const hasComma = normalizedText.includes(',');
  const hasDot = normalizedText.includes('.');
  if (hasComma && hasDot) {
    return normalizedText.lastIndexOf(',') > normalizedText.lastIndexOf('.')
      ? Number(normalizedText.replace(/\./g, '').replace(',', '.'))
      : Number(normalizedText.replace(/,/g, ''));
  }
  if (hasComma) {
    if (/^-?\d{1,3}(,\d{3})+$/.test(normalizedText)) {
      return Number(normalizedText.replace(/,/g, ''));
    }
    return Number(normalizedText.replace(',', '.'));
  }
  if (hasDot && /^-?\d{1,3}(\.\d{3})+$/.test(normalizedText)) {
    return Number(normalizedText.replace(/\./g, ''));
  }
  return Number(normalizedText);
}

function parsePercent(value) {
  const text = String(value ?? '').trim().replace(/%/g, '');
  if (!text || text === '-' || text === '—') return null;
  const parsed = parseNumber(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseExpiry(value) {
  const text = String(value ?? '').trim();
  const match = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!match) return null;
  const year = Number(match[3]);
  const month = Number(match[2]);
  const day = Number(match[1]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const salesMonthCount = 6;

function hasSalesValue(value) {
  const text = String(value ?? '').trim();
  if (!text || text === '-' || text === '—') return false;
  const parsed = parseIndonesianNumber(text);
  return Number.isFinite(parsed) && parsed !== 0;
}

function jakartaDay(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    year: 'numeric', month: 'numeric', day: 'numeric', timeZone: 'Asia/Jakarta',
  }).formatToParts(now);
  const { year, month, day } = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return Date.UTC(Number(year), Number(month) - 1, Number(day));
}

// List all completed months (current month excluded because it is still running)
// that actually contain sales data in chronological order up to the most recent closed month.
function filledClosedMonthColumns(header, dataRows, now = new Date()) {
  const currentMonth = Number(new Intl.DateTimeFormat('en-US', { month: 'numeric', timeZone: 'Asia/Jakarta' }).format(now)) - 1;
  const selected = [];
  for (let offset = 1; offset < 12; offset += 1) {
    const month = monthNames[(currentMonth - offset + 12) % 12];
    const index = columnIndex(header, month);
    if (index < 0) continue;
    if (!dataRows.some(row => hasSalesValue(row[index]))) continue;
    selected.unshift({ month, index });
  }
  return selected;
}

function latestFilledCompletedMonths(header, dataRows, now = new Date()) {
  return filledClosedMonthColumns(header, dataRows, now).slice(-salesMonthCount);
}

async function fetchCsv(gid, sourceSpreadsheetId = spreadsheetId) {
  const exportUrl = 'https://docs.google.com/spreadsheets/d/' + sourceSpreadsheetId + '/export?format=csv&gid=';
  const response = await fetchWithTimeout(exportUrl + gid + '&cachebust=' + Date.now(), { cache: 'no-store' });
  if (!response.ok) throw new Error('Google Sheets returned ' + response.status);
  const text = await response.text();
  if (!text.trim() || /<html[\s>]/i.test(text)) throw new Error('Google Sheets did not return CSV data');
  return parseCsv(text);
}

async function fetchSheetCsv(sheetName, sourceSpreadsheetId = onlineSpreadsheetId) {
  const url = 'https://docs.google.com/spreadsheets/d/' + sourceSpreadsheetId
    + '/gviz/tq?tqx=out:csv&sheet=' + encodeURIComponent(sheetName) + '&cachebust=' + Date.now();
  const response = await fetchWithTimeout(url, { cache: 'no-store' });
  if (!response.ok) throw new Error('Google Sheets returned ' + response.status);
  const text = await response.text();
  if (!text.trim() || /<html[\s>]/i.test(text)) throw new Error('Google Sheets did not return CSV data');
  return parseCsv(text);
}

function parseRupiah(value) {
  const text = String(value ?? '').trim();
  if (!text || text === '-' || text === '—') return null;
  const digits = text.replace(/[^\d-]/g, '');
  if (!digits || digits === '-') return null;
  const number = Number(digits);
  return Number.isFinite(number) ? number : null;
}

function buildMasterCostMap(rows) {
  const headerIndex = findHeader(rows, ['SKU', 'Product Cost (Rp)']);
  if (headerIndex < 0) throw new Error('Master Cost headers not found');
  const header = rows[headerIndex];
  const skuIndex = columnIndex(header, 'SKU');
  const costIndex = columnIndex(header, 'Product Cost (Rp)');
  const costs = new Map();
  for (const row of rows.slice(headerIndex + 1)) {
    const sku = skuKey(row[skuIndex]);
    if (!sku || costs.has(sku)) continue;
    const cost = parseRupiah(row[costIndex]);
    if (cost !== null) costs.set(sku, cost);
  }
  if (!costs.size) throw new Error('Master Cost returned no usable rows');
  return costs;
}

function buildSkuCategoryMap(rows) {
  const headerIndex = findHeader(rows, ['SKU ID', 'Category']);
  if (headerIndex < 0) throw new Error('SKU CATEGORY headers not found');
  const header = rows[headerIndex];
  const skuIndex = columnIndex(header, 'SKU ID');
  const categoryIndex = columnIndex(header, 'Category');
  const categories = new Map();
  for (const row of rows.slice(headerIndex + 1)) {
    const sku = normalized(row[skuIndex]).toUpperCase();
    const category = String(row[categoryIndex] ?? '').trim();
    if (!sku || !category || categories.has(sku)) continue;
    categories.set(sku, category);
  }
  if (!categories.size) throw new Error('SKU CATEGORY returned no usable rows');
  return categories;
}

function buildOnlineAverageMap(rows) {
  const headerIndex = findHeader(rows, ['SKU', 'Avg / minggu (pcs)']);
  if (headerIndex < 0) throw new Error('SWC Online headers not found');
  const header = rows[headerIndex];
  const skuIndex = columnIndex(header, 'SKU');
  const weeklyIndex = columnIndex(header, 'Avg / minggu (pcs)');
  const averages = new Map();
  for (const row of rows.slice(headerIndex + 1)) {
    const sku = skuKey(row[skuIndex]);
    if (!sku || averages.has(sku)) continue;
    const raw = String(row[weeklyIndex] ?? '').trim();
    if (!raw || raw === '-' || raw === '—') continue;
    const weekly = parseNumber(raw);
    if (Number.isFinite(weekly) && weekly >= 0) averages.set(sku, weekly);
  }
  return averages;
}

function parseOptionalNumber(value) {
  const text = String(value ?? '').trim();
  if (!text || text === '-' || text === '—') return null;
  const parsed = parseIndonesianNumber(text);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function buildParetoMap(rows) {
  const headerIndex = findHeader(rows, ['SKU', 'Pareto Status']);
  if (headerIndex < 0) throw new Error('PARETO STATUS headers not found');
  const header = rows[headerIndex];
  const skuIndex = columnIndex(header, 'SKU');
  const statusIndex = columnIndex(header, 'Pareto Status');
  const contributionIndex = columnIndex(header, 'Kontribusi Sales (%)');
  const rankIndex = columnIndex(header, 'Rank');
  const totalSales13Index = columnIndex(header, 'Total Sales (13 minggu)');
  const weeklyAvgIndex = columnIndex(header, 'Avg / minggu (pcs)');
  const pareto = new Map();
  for (const row of rows.slice(headerIndex + 1)) {
    const sku = skuKey(row[skuIndex]);
    if (!sku || pareto.has(sku)) continue;
    const total13 = totalSales13Index >= 0 ? parseOptionalNumber(row[totalSales13Index]) : null;
    const avgWeekly = weeklyAvgIndex >= 0 ? parseOptionalNumber(row[weeklyAvgIndex]) : null;
    const exactWeekly = total13 !== null ? total13 / 13 : avgWeekly;
    pareto.set(sku, {
      status: String(row[statusIndex] ?? '').trim() || null,
      contribution: contributionIndex >= 0 ? parsePercent(row[contributionIndex]) : null,
      rank: rankIndex >= 0 ? parseNumber(row[rankIndex]) : null,
      exactWeekly,
    });
  }
  if (!pareto.size) throw new Error('PARETO STATUS returned no usable rows');
  return pareto;
}

function buildOfflineForecastMap(rows) {
  let headerIndex = findHeader(rows, ['SKU ID', 'Additional Qty Forecast']);
  let skuColName = 'SKU ID';
  if (headerIndex < 0) {
    headerIndex = findHeader(rows, ['SKU', 'Additional Qty Forecast']);
    skuColName = 'SKU';
  }
  if (headerIndex < 0) throw new Error('Additional Qty Forecast offline headers not found');

  const params = {
    unit: 'days',
    leadTimeDays: null,
    safetyStockDays: null,
    minStockDays: null,
    maxStockDays: null,
  };
  for (const row of rows.slice(0, headerIndex)) {
    const label = normalized(row[0]);
    const val = parseOptionalNumber(row[1]);
    if (val === null) continue;
    if (label === 'lead time (hari)') params.leadTimeDays = val;
    else if (label === 'safety stock (hari)') params.safetyStockDays = val;
    else if (label === 'min stock level (hari)') params.minStockDays = val;
    else if (label === 'max stock level (hari)') params.maxStockDays = val;
  }

  const header = rows[headerIndex];
  const skuIndex = columnIndex(header, skuColName);
  const ltdIndex = columnIndex(header, 'Lead Time Demand');
  const ssIndex = columnIndex(header, 'Safety Stock');
  const minIndex = columnIndex(header, 'Min Stock Level');
  const maxIndex = columnIndex(header, 'Max Stock Level');
  const ropIndex = columnIndex(header, 'Reorder Point');
  const addQtyIndex = columnIndex(header, 'Additional Qty Forecast');
  const statusIndex = columnIndex(header, 'Status Stok');
  const qtyPerCtnIndex = columnIndex(header, 'Qty / CTN (Pcs)');
  const addCtnIndex = columnIndex(header, 'Additional Qty (CTN)');

  const map = new Map();
  for (const row of rows.slice(headerIndex + 1)) {
    const sku = skuKey(row[skuIndex]);
    if (!sku || map.has(sku)) continue;
    const rawStatus = statusIndex >= 0 ? String(row[statusIndex] ?? '').trim() : '';
    map.set(sku, {
      leadTimeDemand: ltdIndex >= 0 ? parseOptionalNumber(row[ltdIndex]) : null,
      safetyStock: ssIndex >= 0 ? parseOptionalNumber(row[ssIndex]) : null,
      minStockLevel: minIndex >= 0 ? parseOptionalNumber(row[minIndex]) : null,
      maxStockLevel: maxIndex >= 0 ? parseOptionalNumber(row[maxIndex]) : null,
      reorderPoint: ropIndex >= 0 ? parseOptionalNumber(row[ropIndex]) : null,
      additionalQty: addQtyIndex >= 0 ? parseOptionalNumber(row[addQtyIndex]) : null,
      forecastStatus: rawStatus ? rawStatus.toUpperCase() : null,
      qtyPerCtn: qtyPerCtnIndex >= 0 ? parseOptionalNumber(row[qtyPerCtnIndex]) : null,
      additionalCtn: addCtnIndex >= 0 ? parseOptionalNumber(row[addCtnIndex]) : null,
    });
  }
  if (!map.size) throw new Error('Additional Qty Forecast offline returned no usable rows');
  return { params, map };
}

function buildOnlineForecastMap(rows) {
  const headerIndex = findHeader(rows, ['SKU', 'Additional Qty Forecast (pcs)']);
  if (headerIndex < 0) throw new Error('Additional Qty Forecast online headers not found');

  const params = {
    unit: 'weeks',
    leadTimeWeeks: null,
    safetyStockWeeks: null,
    minStockWeeks: null,
    maxStockWeeks: null,
  };
  for (const row of rows.slice(0, headerIndex)) {
    for (let i = 0; i < row.length; i += 1) {
      const label = normalized(row[i]);
      let targetKey = null;
      if (label === 'lead time (minggu)') targetKey = 'leadTimeWeeks';
      else if (label === 'safety stock (minggu)') targetKey = 'safetyStockWeeks';
      else if (label === 'target max stock (minggu)') targetKey = 'maxStockWeeks';
      if (!targetKey) continue;
      for (let j = i + 1; j < row.length; j += 1) {
        const val = parseOptionalNumber(row[j]);
        if (val !== null) {
          params[targetKey] = val;
          break;
        }
      }
    }
  }
  if (params.leadTimeWeeks !== null && params.safetyStockWeeks !== null) {
    params.minStockWeeks = params.leadTimeWeeks + params.safetyStockWeeks;
  }

  const header = rows[headerIndex];
  const skuIndex = columnIndex(header, 'SKU');
  const ltdIndex = columnIndex(header, 'Kebutuhan Lead Time (pcs)');
  const ssIndex = columnIndex(header, 'Safety Stock (pcs)');
  const minIndex = columnIndex(header, 'Stok Minimum (pcs)');
  const maxIndex = columnIndex(header, 'Stok Maksimum (pcs)');
  const statusIndex = columnIndex(header, 'Status Stok');
  const addQtyIndex = columnIndex(header, 'Additional Qty Forecast (pcs)');
  const orderValIndex = columnIndex(header, 'Estimasi Nilai Order (Rp)');
  const qtyPerCtnIndex = columnIndex(header, 'Qty / Karton (pcs)');
  const addCtnIndex = columnIndex(header, 'Additional Qty (Karton)');

  const map = new Map();
  for (const row of rows.slice(headerIndex + 1)) {
    const sku = skuKey(row[skuIndex]);
    if (!sku || map.has(sku)) continue;
    const rawStatus = statusIndex >= 0 ? String(row[statusIndex] ?? '').trim() : '';
    map.set(sku, {
      leadTimeDemand: ltdIndex >= 0 ? parseOptionalNumber(row[ltdIndex]) : null,
      safetyStock: ssIndex >= 0 ? parseOptionalNumber(row[ssIndex]) : null,
      minStockLevel: minIndex >= 0 ? parseOptionalNumber(row[minIndex]) : null,
      maxStockLevel: maxIndex >= 0 ? parseOptionalNumber(row[maxIndex]) : null,
      reorderPoint: null,
      additionalQty: addQtyIndex >= 0 ? parseOptionalNumber(row[addQtyIndex]) : null,
      forecastStatus: rawStatus || null,
      forecastOrderValue: orderValIndex >= 0 ? parseRupiah(row[orderValIndex]) : null,
      qtyPerCtn: qtyPerCtnIndex >= 0 ? parseOptionalNumber(row[qtyPerCtnIndex]) : null,
      additionalCtn: addCtnIndex >= 0 ? parseOptionalNumber(row[addCtnIndex]) : null,
    });
  }
  if (!map.size) throw new Error('Additional Qty Forecast online returned no usable rows');
  return { params, map };
}

function buildActiveSkuMap(rows) {
  let headerIndex = findHeader(rows, ['SKU', 'Status Barang']);
  let skuColumnName = 'SKU';
  let statusColumnName = 'Status Barang';
  let useItemStatusSchema = headerIndex >= 0;

  if (headerIndex < 0) {
    headerIndex = findHeader(rows, ['SKU ID', 'STATUS']);
    skuColumnName = 'SKU ID';
    statusColumnName = 'STATUS';
    useItemStatusSchema = headerIndex >= 0;
  }

  if (headerIndex < 0) {
    headerIndex = findHeader(rows, ['SKU', 'STATUS']);
    skuColumnName = 'SKU';
    statusColumnName = 'STATUS';
    useItemStatusSchema = headerIndex >= 0;
  }

  if (headerIndex < 0) {
    headerIndex = findHeader(rows, ['SKU', 'Active Status']);
    skuColumnName = 'SKU';
    statusColumnName = 'Active Status';
  }

  if (headerIndex < 0) {
    headerIndex = findHeader(rows, ['SKU', 'Note']);
    skuColumnName = 'SKU';
    statusColumnName = 'Note';
  }

  if (headerIndex < 0) throw new Error('Active SKU headers not found');
  const header = rows[headerIndex];
  const skuIndex = columnIndex(header, skuColumnName);
  const statusIndex = columnIndex(header, statusColumnName);
  const firstArrivalIndex = columnIndex(header, 'Tanggal Pertama Datang');
  const provisionStatusIndex = columnIndex(header, 'Status Provisi');
  const provisionValueIndex = columnIndex(header, 'Nilai Provisi (Rp)');
  const activeMap = new Map();
  for (const row of rows.slice(headerIndex + 1)) {
    const sku = skuKey(row[skuIndex]);
    if (!sku || activeMap.has(sku)) continue;
    const rawStatus = String(row[statusIndex] ?? '').trim();
    const upperStatus = rawStatus ? rawStatus.toUpperCase() : null;
    const lowerStatus = rawStatus.toLowerCase();
    const isActive = useItemStatusSchema
      ? (upperStatus === 'ACTIVE' || upperStatus === 'NEW')
      : (lowerStatus === 'active' || lowerStatus === 'new' || lowerStatus === 'ya' || lowerStatus === '1' || lowerStatus === 'true');
    activeMap.set(sku, {
      isActive,
      itemStatus: upperStatus,
      firstArrivalDate: firstArrivalIndex >= 0 ? String(row[firstArrivalIndex] ?? '').trim() || null : null,
      provisionStatus: provisionStatusIndex >= 0 ? String(row[provisionStatusIndex] ?? '').trim() || null : null,
      provisionValue: provisionValueIndex >= 0 ? parseRupiah(row[provisionValueIndex]) : null,
    });
  }
  if (!activeMap.size) throw new Error('Active SKU sheet returned no usable rows');
  return activeMap;
}

function activeStatusFields(activeInfo) {
  return {
    isActive: activeInfo?.isActive ?? false,
    itemStatus: activeInfo?.itemStatus ?? null,
    firstArrivalDate: activeInfo?.firstArrivalDate ?? null,
    provisionStatus: activeInfo?.provisionStatus ?? null,
    provisionValue: activeInfo?.provisionValue ?? null,
  };
}

function buildOfflineRecords(clusteringRows, salesRows, activeSkuRows) {
  let clusterHeaderIndex = findHeader(clusteringRows, ['SKU ID', 'SKU Name', 'Expired date']);
  if (clusterHeaderIndex < 0) {
    clusterHeaderIndex = findHeader(clusteringRows, ['SKU ID', 'Nama Barang', 'Kedaluwarsa']);
  }
  if (clusterHeaderIndex < 0) throw new Error('Clustering Offline headers not found');
  const clusterHeader = clusteringRows[clusterHeaderIndex];
  const firstColumn = (...names) => names.map(name => columnIndex(clusterHeader, name)).find(idx => idx >= 0) ?? -1;
  const clusterSku = firstColumn('SKU ID');
  const clusterName = firstColumn('SKU Name', 'Nama Barang');
  const clusterExpiry = firstColumn('Expired date', 'Kedaluwarsa');
  const clusterAvailable = firstColumn('Ready Stock', 'Tersedia untuk Picking');
  const clusterStatus = firstColumn('Safelife', 'Status');
  if ([clusterSku, clusterName, clusterExpiry, clusterAvailable].some(index => index < 0)) {
    throw new Error('Clustering Offline required columns not found');
  }

  const salesHeaderIndex = findHeader(salesRows, ['SKU', 'PRODUCT DESCRIPTION']);
  if (salesHeaderIndex < 0) throw new Error('Monthly sales headers not found');
  const salesHeader = salesRows[salesHeaderIndex];
  const salesSku = columnIndex(salesHeader, 'SKU');
  const salesName = columnIndex(salesHeader, 'PRODUCT DESCRIPTION');
  const salesMonthlyAvg = columnIndex(salesHeader, 'Monthly AVG');
  const salesOosFilter = columnIndex(salesHeader, 'OOS FILTER');
  const salesSwcNote = columnIndex(salesHeader, 'SWC NOTE');
  const salesDataRows = salesRows.slice(salesHeaderIndex + 1).filter(row => String(row[salesSku] ?? '').trim());
  const closedMonthColumns = filledClosedMonthColumns(salesHeader, salesDataRows);
  const minHistoryMonths = Math.min(3, closedMonthColumns.length);
  const monthColumns = closedMonthColumns.slice(-salesMonthCount);
  const months = monthColumns.map(({ month }) => month);
  if (monthColumns.length < salesMonthCount) {
    console.warn('offline sales: only ' + monthColumns.length + ' filled completed month(s) found: ' + (months.join(', ') || 'none'));
  }
  const salesBySku = new Map();
  for (const row of salesDataRows) {
    const rawSku = String(row[salesSku] ?? '').trim();
    const sku = skuKey(rawSku);
    if (!sku || salesBySku.has(sku)) continue;
    let averageMonthlySales = null;
    if (salesMonthlyAvg >= 0) {
      const avgText = String(row[salesMonthlyAvg] ?? '').trim();
      if (avgText && avgText !== '-' && avgText !== '—') {
        const parsedAvg = parseIndonesianNumber(avgText);
        if (Number.isFinite(parsedAvg) && parsedAvg >= 0) averageMonthlySales = parsedAvg;
      }
    }
    const completedSalesMonths = closedMonthColumns.filter(({ index }) => parseIndonesianNumber(row[index]) > 0).length;
    salesBySku.set(sku, {
      sku: rawSku,
      name: String(row[salesName] ?? '').trim(),
      monthlySales: monthColumns.map(({ index }) => parseIndonesianNumber(row[index])),
      averageMonthlySales,
      completedSalesMonths,
      oosFilter: salesOosFilter >= 0 ? String(row[salesOosFilter] ?? '').trim() || null : null,
      swcNote: salesSwcNote >= 0 ? String(row[salesSwcNote] ?? '').trim() || null : null,
    });
  }

  const activeSkuMap = buildActiveSkuMap(activeSkuRows);

  const grouped = new Map();
  for (const row of clusteringRows.slice(clusterHeaderIndex + 1)) {
    const sku = String(row[clusterSku] ?? '').trim();
    const key = skuKey(sku);
    if (!key) continue;
    if (clusterStatus >= 0 && normalized(row[clusterStatus]) === 'damage') continue;
    const qty = parseIndonesianNumber(row[clusterAvailable]);
    if (!Number.isFinite(qty) || qty <= 0) continue;
    const salesInfo = salesBySku.get(key);
    const group = grouped.get(key) ?? {
      sku,
      name: String(row[clusterName] ?? '').trim(),
      channel: 'Offline',
      stock: 0,
      expiries: new Map(),
      undatedStock: 0,
      monthlySales: salesInfo?.monthlySales ?? null,
      averageMonthlySales: salesInfo?.averageMonthlySales ?? null,
      completedSalesMonths: salesInfo?.completedSalesMonths ?? 0,
      oosFilter: normalized(salesInfo?.oosFilter) === 'oos' ? 'OOS' : 'STOCK AVAILABLE',
      swcNote: salesInfo?.swcNote ?? null,
    };
    if (!group.name) group.name = String(row[clusterName] ?? '').trim();
    group.stock += qty;
    const expiry = parseExpiry(row[clusterExpiry]);
    if (expiry) group.expiries.set(expiry, (group.expiries.get(expiry) ?? 0) + qty);
    else group.undatedStock += qty;
    grouped.set(key, group);
  }
  if (!grouped.size) throw new Error('Clustering Offline returned no usable stock rows');
  const stockedRecords = [...grouped.values()].map(group => {
    const key = skuKey(group.sku);
    return {
      sku: group.sku,
      name: group.name || salesBySku.get(key)?.name || group.sku,
      channel: group.channel,
      stock: group.stock,
      monthlySales: group.monthlySales ?? months.map(() => null),
      averageMonthlySales: group.averageMonthlySales,
      completedSalesMonths: group.completedSalesMonths,
      oosFilter: group.oosFilter,
      swcNote: group.swcNote,
      undatedStock: group.undatedStock,
      expiries: [...group.expiries].map(([date, qty]) => ({ date, qty })),
      ...activeStatusFields(activeSkuMap.get(key)),
    };
  });
  const oosRecords = [];
  for (const [key, salesInfo] of salesBySku) {
    if (grouped.has(key)) continue;
    oosRecords.push({
      sku: salesInfo.sku,
      name: salesInfo.name || salesInfo.sku,
      channel: 'Offline',
      stock: 0,
      monthlySales: salesInfo.monthlySales ?? months.map(() => null),
      averageMonthlySales: salesInfo.averageMonthlySales,
      completedSalesMonths: salesInfo.completedSalesMonths,
      oosFilter: 'OOS',
      swcNote: salesInfo.swcNote,
      undatedStock: 0,
      expiries: [],
      ...activeStatusFields(activeSkuMap.get(key)),
    });
  }
  return {
    salesMonths: months,
    minHistoryMonths,
    records: [...stockedRecords, ...oosRecords],
  };
}

function offlineData(res, forceRefresh = false) {
  return sendCached(res, 'offline', loadOfflineData, 'Offline Google Sheets synchronization failed', forceRefresh);
}

function proxyOnline(res, forceRefresh = false) {
  return sendCached(res, 'online', loadOnlineData, 'Online data unavailable', forceRefresh);
}

async function loadOfflineData() {
  const [clusteringRows, salesRows, costRows, paretoRows, activeSkuRows, forecastRows, inTheWay] = await Promise.all([
    fetchCsv(clusteringOfflineGid),
    fetchCsv(monthlySalesGid),
    fetchCsv(masterCostGid, onlineSpreadsheetId),
    fetchCsv(offlineParetoGid),
    fetchCsv(activeSkuOfflineGid),
    fetchCsv(offlineForecastGid),
    fetchInTheWayMap('Offline'),
  ]);
  const { minHistoryMonths, ...payload } = buildOfflineRecords(clusteringRows, salesRows, activeSkuRows);
  const costs = buildMasterCostMap(costRows);
  const pareto = buildParetoMap(paretoRows);
  const forecast = buildOfflineForecastMap(forecastRows);
  const today = jakartaDay();
  payload.forecastParams = forecast.params;
  payload.records = payload.records.map(row => {
    const key = skuKey(row.sku);
    const paretoEntry = pareto.get(key);
    const fc = row.isActive === true ? applyInTheWayToForecast(forecast.map.get(key), inTheWay.get(key)) : null;
    const hasUrgentExpiry = (row.expiries ?? []).some(exp => {
      const ms = Date.parse(exp.date + 'T00:00:00Z');
      if (!Number.isFinite(ms)) return false;
      const days = Math.round((ms - today) / 86_400_000);
      return days >= 0 && days <= 180;
    });
    const isRampUpSku = row.isActive === true
      && !hasUrgentExpiry
      && (
        row.itemStatus === 'NEW'
        || row.completedSalesMonths < minHistoryMonths
        || ((row.averageMonthlySales === 0 || row.averageMonthlySales === null) && !paretoEntry?.status)
      );
    return {
      ...row,
      ...(isRampUpSku ? {
        averageMonthlySales: null,
        monthlySales: Array.isArray(row.monthlySales) ? row.monthlySales.map(() => null) : [],
        incomplete: true,
      } : {}),
      productCost: costs.get(key) ?? null,
      inTheWayQty: inTheWay.get(key) ?? null,
      ...inTheWayEtaFields(inTheWay, key),
      paretoStatus: paretoEntry?.status ?? null,
      paretoContribution: paretoEntry?.contribution ?? null,
      paretoRank: paretoEntry?.rank ?? null,
      leadTimeDemand: fc?.leadTimeDemand ?? null,
      safetyStock: fc?.safetyStock ?? null,
      minStockLevel: fc?.minStockLevel ?? null,
      maxStockLevel: fc?.maxStockLevel ?? null,
      reorderPoint: fc?.reorderPoint ?? null,
      additionalQty: fc?.additionalQty ?? null,
      sheetAdditionalQty: fc?.sheetAdditionalQty ?? null,
      sheetForecastStatus: fc?.sheetForecastStatus ?? null,
      forecastStatus: fc?.forecastStatus ?? null,
      qtyPerCtn: fc?.qtyPerCtn ?? null,
      additionalCtn: fc?.additionalCtn ?? null,
    };
  });
  return payload;
}

// Parses an ETA cell: "20/12/2026" (day first), "2026-12-20" or "20 Des 2026" / "20 Dec 2026".
// Returns an ISO date (YYYY-MM-DD) or null when empty or unreadable.
const etaMonths = { jan: 1, feb: 2, mar: 3, apr: 4, mei: 5, may: 5, jun: 6, jul: 7, agu: 8, agt: 8, aug: 8, sep: 9, okt: 10, oct: 10, nov: 11, des: 12, dec: 12 };
function parseEtaDate(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  let year, month, day;
  let match = text.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/);
  if (match) [, day, month, year] = match.map(Number);
  else if ((match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) [, year, month, day] = match.map(Number);
  else if ((match = text.match(/^(\d{1,2})\s+([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{4})$/))) {
    day = Number(match[1]);
    month = etaMonths[match[2].toLowerCase()];
    year = Number(match[3]);
  }
  if (!year || !month || !day || month > 12 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1) return null;
  return date.toISOString().slice(0, 10);
}

// Reads the "In the way" tab and sums qty per SKU for one channel.
// An optional "ETA" column gives the expected arrival per row; blank means not known yet.
// Warehouse "offline'warehouse(PMA)" → Offline, "ID PMA warehouse" → Online.
function buildInTheWayMap(rows, channel) {
  const headerIndex = findHeader(rows, ['Inventory SKU Number', 'Warehouse', 'In the way']);
  if (headerIndex < 0) throw new Error('In the way headers not found');
  const header = rows[headerIndex];
  const skuIndex = columnIndex(header, 'Inventory SKU Number');
  const warehouseIndex = columnIndex(header, 'Warehouse');
  const qtyIndex = columnIndex(header, 'In the way');
  const nameIndex = columnIndex(header, 'English Name');
  const etaIndex = ['ETA', 'ETA in the way', 'Estimasi tiba'].map(name => columnIndex(header, name)).find(index => index >= 0) ?? -1;
  const map = new Map();
  map.names = new Map();
  map.skus = new Map();
  map.shipments = new Map();
  map.hasEtaColumn = etaIndex >= 0;
  for (const row of rows.slice(headerIndex + 1)) {
    const sku = skuKey(row[skuIndex]);
    if (!sku) continue;
    const warehouse = normalized(row[warehouseIndex]);
    const rowChannel = warehouse.includes('offline') ? 'Offline' : warehouse.includes('pma') ? 'Online' : null;
    if (rowChannel !== channel) continue;
    const qty = parseIndonesianNumber(row[qtyIndex]);
    if (!Number.isFinite(qty) || qty <= 0) continue;
    map.set(sku, (map.get(sku) ?? 0) + qty);
    const eta = etaIndex >= 0 ? parseEtaDate(row[etaIndex]) : null;
    if (!map.shipments.has(sku)) map.shipments.set(sku, []);
    map.shipments.get(sku).push({ qty, eta });
    const name = nameIndex >= 0 ? String(row[nameIndex] ?? '').trim() : '';
    if (name && !map.names.has(sku)) map.names.set(sku, name);
    if (!map.skus.has(sku)) map.skus.set(sku, String(row[skuIndex] ?? '').trim());
  }
  return map;
}

// Per-SKU ETA fields: shipments sorted by ETA (unknown last), earliest known ETA,
// and whether any qty still has no ETA.
function inTheWayEtaFields(inTheWay, key) {
  const shipments = [...(inTheWay.shipments?.get(key) ?? [])]
    .sort((a, b) => (a.eta ?? '9999') .localeCompare(b.eta ?? '9999'));
  if (!shipments.length) return { inTheWayEta: null, inTheWayEtaUnknownQty: null, inTheWayShipments: null };
  return {
    inTheWayEta: shipments.find(shipment => shipment.eta)?.eta ?? null,
    inTheWayEtaUnknownQty: shipments.reduce((total, shipment) => total + (shipment.eta ? 0 : shipment.qty), 0),
    inTheWayShipments: shipments,
  };
}

// "In the way" is optional: if the tab cannot be read, the dashboard still loads without it.
async function fetchInTheWayMap(channel) {
  try {
    return buildInTheWayMap(await fetchCsv(inTheWayGid, onlineSpreadsheetId), channel);
  } catch (error) {
    console.warn('In the way unavailable:', error.message);
    return new Map();
  }
}

// The forecast sheets only look at current stock, so stock already on its way
// is subtracted here: Additional Qty = max(0, sheet qty - in the way).
// CTN is re-rounded up and the order value scaled, matching the sheet formulas.
// When nothing is left to order, a restock status becomes "TERCOVER IN THE WAY".
const restockStatuses = new Set(['ORDER NOW', 'KRITIS (RESTOCK SEGERA)', 'PERLU RESTOCK']);
function applyInTheWayToForecast(fc, inTheWayQty) {
  if (!fc) return null;
  const sheetQty = fc.additionalQty;
  const base = { ...fc, sheetAdditionalQty: sheetQty, sheetForecastStatus: fc.forecastStatus };
  if (!(inTheWayQty > 0) || !(sheetQty > 0)) return base;
  const additionalQty = Math.max(0, sheetQty - inTheWayQty);
  const additionalCtn = fc.qtyPerCtn > 0 ? Math.ceil(additionalQty / fc.qtyPerCtn) : (additionalQty === 0 ? 0 : fc.additionalCtn);
  const forecastOrderValue = Number.isFinite(fc.forecastOrderValue)
    ? Math.round(fc.forecastOrderValue * additionalQty / sheetQty)
    : fc.forecastOrderValue;
  const coveredStatus = additionalQty === 0 && restockStatuses.has(String(fc.forecastStatus ?? '').trim().toUpperCase());
  return {
    ...base,
    additionalQty,
    additionalCtn,
    forecastOrderValue,
    forecastStatus: coveredStatus ? 'TERCOVER IN THE WAY' : fc.forecastStatus,
  };
}

// Builds the Online inventory rows straight from the "SWC Online" tab.
// SKUs with stock > 0 are included, plus SKUs with stock 0 that have qty in the way.
// SKUs that are only in the "In the way" tab get a minimal row built from that tab. Expiry batches come from the
// "Semua tanggal ED dan qty" column, e.g. "29/03/2027 (1 pcs) · 08/01/2028 (1 pcs)".
function buildOnlineInventoryRows(rows, inTheWay = new Map(), today = jakartaDay()) {
  const headerIndex = findHeader(rows, ['SKU', 'Nama produk', 'Stok (pcs)', 'Semua tanggal ED dan qty']);
  if (headerIndex < 0) throw new Error('SWC Online inventory headers not found');
  const header = rows[headerIndex];
  const col = name => columnIndex(header, name);
  const skuIndex = col('SKU');
  const nameIndex = col('Nama produk');
  const stockIndex = col('Stok (pcs)');
  const riskIndex = col('Risiko (pcs)');
  const statusIndex = col('Status');
  const expiriesIndex = col('Semua tanggal ED dan qty');
  const undatedIndex = col('Tanpa ED (pcs)');
  const records = [];
  const seen = new Set();
  for (const row of rows.slice(headerIndex + 1)) {
    const sku = String(row[skuIndex] ?? '').trim();
    if (!sku || seen.has(skuKey(sku))) continue;
    const stock = parseIndonesianNumber(row[stockIndex]);
    const hasInTheWay = inTheWay.get(skuKey(sku)) > 0;
    if (!Number.isFinite(stock) || stock < 0 || (stock === 0 && !hasInTheWay)) continue;
    seen.add(skuKey(sku));
    const expiries = [];
    const batchPattern = /(\d{1,2})\/(\d{1,2})\/(\d{4})\s*\(([\d.,]+)\s*pcs\)/g;
    for (const match of String(row[expiriesIndex] ?? '').matchAll(batchPattern)) {
      const ms = Date.UTC(Number(match[3]), Number(match[2]) - 1, Number(match[1]));
      const qty = parseIndonesianNumber(match[4]);
      if (!Number.isFinite(ms) || !Number.isFinite(qty) || qty <= 0) continue;
      expiries.push({
        date: new Date(ms).toISOString().slice(0, 10),
        days: Math.round((ms - today) / 86_400_000),
        qty,
      });
    }
    expiries.sort((a, b) => a.days - b.days);
    const undated = undatedIndex >= 0 ? parseIndonesianNumber(row[undatedIndex]) : 0;
    const riskText = riskIndex >= 0 ? String(row[riskIndex] ?? '').trim() : '';
    const risk = riskText ? parseIndonesianNumber(riskText) : null;
    const status = statusIndex >= 0 ? normalized(row[statusIndex]) : '';
    records.push({
      sku,
      name: String(row[nameIndex] ?? '').trim() || sku,
      stock,
      expiries,
      daysLeft: expiries.find(expiry => expiry.days >= 0)?.days ?? null,
      undatedStock: Number.isFinite(undated) && undated > 0 ? undated : 0,
      risk: Number.isFinite(risk) ? risk : null,
      incomplete: status === 'data sales belum lengkap',
    });
  }
  for (const [key, qty] of inTheWay) {
    if (seen.has(key) || !(qty > 0)) continue;
    seen.add(key);
    const sku = inTheWay.skus?.get(key) || key;
    records.push({
      sku,
      name: inTheWay.names?.get(key) || sku,
      stock: 0,
      expiries: [],
      daysLeft: null,
      undatedStock: 0,
      risk: null,
      incomplete: true,
    });
  }
  if (!records.length) throw new Error('SWC Online returned no SKUs with stock');
  return records.sort((a, b) => (a.daysLeft ?? Infinity) - (b.daysLeft ?? Infinity));
}

async function loadOnlineData() {
  const [costRows, summaryRows, paretoRows, categoryRows, forecastRows, activeSkuRows, inTheWay] = await Promise.all([
    fetchCsv(masterCostGid, onlineSpreadsheetId),
    fetchCsv(onlineSummaryGid, onlineSpreadsheetId),
    fetchCsv(onlineParetoGid, onlineSpreadsheetId),
    fetchSheetCsv(onlineSkuCategorySheetName, onlineSpreadsheetId),
    fetchCsv(onlineForecastGid, onlineSpreadsheetId),
    fetchCsv(activeSkuOnlineGid, onlineSpreadsheetId),
    fetchInTheWayMap('Online'),
  ]);
  const rows = buildOnlineInventoryRows(summaryRows, inTheWay);
  const costs = buildMasterCostMap(costRows);
  const averages = buildOnlineAverageMap(summaryRows);
  const pareto = buildParetoMap(paretoRows);
  const skuCategories = buildSkuCategoryMap(categoryRows);
  const forecast = buildOnlineForecastMap(forecastRows);
  const activeSkuMap = buildActiveSkuMap(activeSkuRows);
  const enriched = rows.map(row => {
    const key = skuKey(row.sku);
    const paretoEntry = pareto.get(key);
    const activeFields = activeStatusFields(activeSkuMap.get(key));
    const fc = activeFields.isActive === true ? applyInTheWayToForecast(forecast.map.get(key), inTheWay.get(key)) : null;
    const summaryWeekly = averages.has(key) ? averages.get(key) : null;
    const paretoWeekly = paretoEntry?.exactWeekly ?? null;
    const weekly = summaryWeekly !== null
      && Number.isFinite(paretoWeekly)
      && paretoWeekly >= 0
      && Math.abs(Number(paretoWeekly.toFixed(2)) - summaryWeekly) <= 0.015
      ? paretoWeekly
      : summaryWeekly;
    return {
      ...row,
      isActive: activeFields.isActive,
      itemStatus: activeFields.itemStatus,
      productCost: costs.get(key) ?? null,
      inTheWayQty: inTheWay.get(key) ?? null,
      ...inTheWayEtaFields(inTheWay, key),
      skuCategory: skuCategories.get(normalized(row.sku).toUpperCase()) ?? null,
      averageWeeklySales: weekly,
      averageDailySales: weekly !== null ? weekly / 7 : null,
      averageMonthlySales: weekly !== null ? weekly * 52 / 12 : null,
      paretoStatus: paretoEntry?.status ?? null,
      paretoContribution: paretoEntry?.contribution ?? null,
      paretoRank: paretoEntry?.rank ?? null,
      leadTimeDemand: fc?.leadTimeDemand ?? null,
      safetyStock: fc?.safetyStock ?? null,
      minStockLevel: fc?.minStockLevel ?? null,
      maxStockLevel: fc?.maxStockLevel ?? null,
      reorderPoint: fc?.reorderPoint ?? null,
      additionalQty: fc?.additionalQty ?? null,
      sheetAdditionalQty: fc?.sheetAdditionalQty ?? null,
      sheetForecastStatus: fc?.sheetForecastStatus ?? null,
      forecastStatus: fc?.forecastStatus ?? null,
      forecastOrderValue: fc?.forecastOrderValue ?? null,
      qtyPerCtn: fc?.qtyPerCtn ?? null,
      additionalCtn: fc?.additionalCtn ?? null,
    };
  });
  return {
    forecastParams: forecast.params,
    records: enriched,
  };
}

async function serveStatic(res, pathname) {
  const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = normalize(join(root, relative));
  if (!file.startsWith(rootPrefix) && file !== join(root, 'index.html')) return send(res, 403, 'Forbidden');
  try {
    const body = await readFile(file);
    send(res, 200, body, contentTypes[extname(file)] || 'application/octet-stream');
  } catch {
    if (!extname(relative)) {
      const body = await readFile(join(root, 'index.html'));
      return send(res, 200, body, contentTypes['.html']);
    }
    send(res, 404, 'Not found');
  }
}

createServer((req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
  if (url.pathname === '/healthz') return send(res, 200, 'ok');
  const forceRefresh = url.searchParams.get('refresh') === '1';
  if (url.pathname === '/api/offline') return offlineData(res, forceRefresh);
  if (url.pathname === '/api/online') return proxyOnline(res, forceRefresh);
  return serveStatic(res, url.pathname);
}).listen(port, '0.0.0.0', () => {
  console.log('OCI Safelife listening on ' + port);
});
