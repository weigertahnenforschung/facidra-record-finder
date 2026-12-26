const express = require('express');
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

// .env Datei ohne externes Paket laden
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  fs.readFileSync(envPath, 'utf-8').split(/\r?\n/).forEach((line) => {
    const match = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
    if (match && !process.env[match[1]]) {
      process.env[match[1]] = (match[2] || '').replace(/^['"]|['"]$/g, '');
    }
  });
}

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(express.json({ limit: '10mb' }));
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});
app.use(express.static(path.join(__dirname, 'public')));
app.use('/downloads', express.static(path.join(__dirname, 'downloads')));

let isRunning = false;
let stopRequested = false;
let clients = [];

app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  clients.push(res);
  req.on('close', () => {
    clients = clients.filter((c) => c !== res);
  });
});

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  clients.forEach((client) => client.write(payload));
}

// Einheitliches Datumsformat (TT.MM.JJJJ) für alle Einträge sicherstellen
function normalizeDateFormat(rawDate) {
  const str = String(rawDate ?? '').trim();
  if (!str) return '';

  const monthMap = {
    januar: '01', jaenner: '01', janner: '01', januarius: '01', jan: '01',
    februar: '02', februarius: '02', feb: '02',
    maerz: '03', marz: '03', martius: '03', mrz: '03', mar: '03',
    april: '04', aprilis: '04', apr: '04',
    mai: '05', majus: '05', may: '05',
    juni: '06', junius: '06', jun: '06',
    juli: '07', julius: '07', jul: '07',
    august: '08', augustus: '08', aug: '08',
    september: '09', septembris: '09', sept: '09', sep: '09', '7bris': '09', viibris: '09',
    oktober: '10', october: '10', octobris: '10', okt: '10', oct: '10', '8bris': '10', viiibris: '10',
    november: '11', novembris: '11', nov: '11', '9bris': '11', ixbris: '11',
    dezember: '12', december: '12', decembris: '12', dez: '12', dec: '12', '10bris': '12', xbris: '12'
  };

  const pad2 = (n) => String(parseInt(n, 10)).padStart(2, '0');

  let m = str.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (m) return `${pad2(m[3])}.${pad2(m[2])}.${m[1]}`;

  m = str.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (m) return `${pad2(m[1])}.${pad2(m[2])}.${m[3]}`;

  const cleaned = str
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/\bden\b/g, '')
    .replace(/(\d+)(?:ten|ter|te|st|nd|rd|th)\b/g, '$1')
    .replace(/[.,]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  m = cleaned.match(/^(\d{1,2})\s+([a-z0-9]+)\s+(\d{4})$/);
  if (m && monthMap[m[2]]) {
    return `${pad2(m[1])}.${monthMap[m[2]]}.${m[3]}`;
  }

  m = cleaned.match(/^([a-z0-9]+)\s+(\d{4})$/);
  if (m && monthMap[m[1]]) {
    return `${monthMap[m[1]]}.${m[2]}`;
  }
  m = str.match(/^(\d{1,2})[./-](\d{4})$/);
  if (m) return `${pad2(m[1])}.${m[2]}`;

  return str;
}

function normalizeTranscriptionDates(transcription) {
  if (!transcription || typeof transcription !== 'object') return transcription;
  const copy = JSON.parse(JSON.stringify(transcription));
  ['taufeintraege', 'traueintraege', 'todeseintraege'].forEach((key) => {
    if (Array.isArray(copy[key])) {
      copy[key].forEach((row) => {
        if (row && typeof row.datum === 'string') {
          row.datum = normalizeDateFormat(row.datum);
        }
      });
    }
  });
  return copy;
}

function removeCarryOverStubFromTranscription(tObj, carryTyp) {
  if (!tObj || typeof tObj !== 'object') return false;
  const keyMap = {
    taufe: 'taufeintraege',
    trauung: 'traueintraege',
    tod: 'todeseintraege'
  };

  let removed = false;
  const targetKeys = keyMap[carryTyp] ? [keyMap[carryTyp]] : ['taufeintraege', 'traueintraege', 'todeseintraege'];

  targetKeys.forEach((k) => {
    const arr = tObj[k];
    if (!Array.isArray(arr) || arr.length === 0) return;
    const lastIdx = arr.length - 1;
    if (arr[lastIdx]?.unvollstaendig) {
      arr.splice(lastIdx, 1);
      removed = true;
    }
  });

  if (!removed && keyMap[carryTyp] && Array.isArray(tObj[keyMap[carryTyp]]) && tObj[keyMap[carryTyp]].length > 0 && tObj.hat_unfertigen_eintrag) {
    tObj[keyMap[carryTyp]].pop();
    removed = true;
  }

  if (removed) {
    tObj.hat_unfertigen_eintrag = false;
    tObj.unfertiger_eintrag = null;
  }
  return removed;
}

function parseMatriculaUrl(rawUrl) {
  const parsed = new URL(rawUrl.trim());
  if (!parsed.hostname.includes('matricula-online.eu')) {
    throw new Error('Bitte eine gültige data.matricula-online.eu URL eingeben.');
  }
  const cleanPath = parsed.pathname.endsWith('/') ? parsed.pathname : parsed.pathname + '/';
  const baseUrl = `${parsed.origin}${cleanPath}`;
  const startPg = parseInt(parsed.searchParams.get('pg') || '1', 10);
  const segments = cleanPath.split('/').filter(Boolean);
  const bookSlug = (segments[segments.length - 1] || 'Matricula_Buch').replace(/[^a-zA-Z0-9_-]/g, '_');

  return { baseUrl, startPg, bookSlug };
}

function loadAllBooksFromDisk() {
  const downloadsRoot = path.join(__dirname, 'downloads');
  if (!fs.existsSync(downloadsRoot)) return [];
  const books = [];

  fs.readdirSync(downloadsRoot, { withFileTypes: true }).forEach((dirent) => {
    if (!dirent.isDirectory()) return;
    const dbFile = path.join(downloadsRoot, dirent.name, 'database.json');
    if (!fs.existsSync(dbFile)) return;
    try {
      const db = JSON.parse(fs.readFileSync(dbFile, 'utf-8'));
      books.push(db);
    } catch (e) {
      console.error(`Fehler beim Lesen von ${dbFile}:`, e.message);
    }
  });
  return books;
}

function rebuildStandalonePersonDatabase() {
  const templatePath = path.join(__dirname, 'public', 'personen.html');
  const downloadsRoot = path.join(__dirname, 'downloads');
  if (!fs.existsSync(templatePath)) return;

  fs.mkdirSync(downloadsRoot, { recursive: true });
  const books = loadAllBooksFromDisk();
  const safeJson = JSON.stringify(books)
    .replace(/<\/script>/gi, '<\\/script>')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

  let html = fs.readFileSync(templatePath, 'utf-8');
  const injection = `<script>window.__EMBEDDED_BOOKS__ = ${safeJson};</script>\n</head>`;
  html = html.replace('</head>', injection);
  fs.writeFileSync(path.join(downloadsRoot, 'personen_datenbank.html'), html, 'utf-8');
}

// Wandelt das Gemini-Schema (UPPERCASE types) in ein Mistral-kompatibles Strict JSON Schema um
function toMistralStrictSchema(node) {
  if (!node || typeof node !== 'object') return node;
  const copy = { ...node };
  if (typeof copy.type === 'string') {
    copy.type = copy.type.toLowerCase();
  }
  if (copy.type === 'object') {
    copy.additionalProperties = false;
    if (copy.properties) {
      const nextProps = {};
      for (const [k, v] of Object.entries(copy.properties)) {
        nextProps[k] = toMistralStrictSchema(v);
      }
      copy.properties = nextProps;
    }
  } else if (copy.type === 'array' && copy.items) {
    copy.items = toMistralStrictSchema(copy.items);
  }
  return copy;
}

// Parst Modellantworten sicher – egal ob String, Content-Block-Array oder bereits geparstes Objekt
function parseModelJsonContent(rawContent) {
  if (!rawContent) return {};
  if (typeof rawContent === 'string') {
    const cleaned = rawContent
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    return JSON.parse(cleaned || '{}');
  }
  if (Array.isArray(rawContent)) {
    const joined = rawContent
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        if (part && typeof part.content === 'string') return part.content;
        return '';
      })
      .join('')
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    return JSON.parse(joined || '{}');
  }
  if (typeof rawContent === 'object') {
    return rawContent;
  }
  return {};
}

// Einzelner API-Aufruf an Mistral Chat Completions (Vision + Structured Outputs)
async function requestMistralVision({ mistralModel, mistralKey, prompt, mimeType, imageBase64, responseSchema }) {
  const res = await fetch('https://api.mistral.ai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${mistralKey}`
    },
    body: JSON.stringify({
      model: mistralModel,
      temperature: 0.1,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: `data:${mimeType};base64,${imageBase64}` }
          ]
        }
      ],
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'kirchenbuch_transkription',
          strict: true,
          schema: toMistralStrictSchema(responseSchema)
        }
      }
    })
  });

  const json = await res.json();
  if (!res.ok) {
    const msg = json?.message || json?.error?.message || `Mistral HTTP ${res.status}`;
    throw new Error(msg);
  }

  const rawContent = json?.choices?.[0]?.message?.content;
  const parsed = parseModelJsonContent(rawContent);
  return normalizeTranscriptionDates(parsed);
}

// Steuert mistral-small-latest, mistral-large-latest und das intelligente mistral-mix Routing
async function transcribeWithMistral({ requestedModel, mistralKey, prompt, mimeType, imageBase64, responseSchema, buchtyp }) {
  if (requestedModel !== 'mistral-mix') {
    const data = await requestMistralVision({
      mistralModel: requestedModel,
      mistralKey,
      prompt,
      mimeType,
      imageBase64,
      responseSchema
    });
    return { transcription: data, actualModelUsed: requestedModel };
  }

  // 1. Vorab-Check anhand der Buch-Metadaten: Traubücher direkt an Large 4 senden
  const isMarriageBook = /trau|heirat|ehe|copul|hochzeit|vermähl/i.test(String(buchtyp || ''));
  if (isMarriageBook) {
    const data = await requestMistralVision({
      mistralModel: 'mistral-large-latest',
      mistralKey,
      prompt,
      mimeType,
      imageBase64,
      responseSchema
    });
    return { transcription: data, actualModelUsed: 'mistral-large-latest' };
  }

  // 2. Standardpfad: Zuerst günstig mit mistral-small-latest lesen
  const smallData = await requestMistralVision({
    mistralModel: 'mistral-small-latest',
    mistralKey,
    prompt,
    mimeType,
    imageBase64,
    responseSchema
  });

  // 3. Auto-Eskalation: Falls auf der Seite Trauungen oder ein Seitenumbruch-Überhang auftauchen -> Large 4 nachlegen
  const hasMarriages = Array.isArray(smallData.traueintraege) && smallData.traueintraege.length > 0;
  const hasCarryOver = Boolean(smallData.hat_unfertigen_eintrag);

  if (hasMarriages || hasCarryOver) {
    const largeData = await requestMistralVision({
      mistralModel: 'mistral-large-latest',
      mistralKey,
      prompt,
      mimeType,
      imageBase64,
      responseSchema
    });
    return { transcription: largeData, actualModelUsed: 'mistral-large-latest' };
  }

  return { transcription: smallData, actualModelUsed: 'mistral-small-latest' };
}

function generateOfflineViewer(bookDir, dbData) {
  const safeDbJson = JSON.stringify(dbData)
    .replace(/<\/script>/gi, '<\\/script>')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const meta = dbData.metadata || {};

  const html = `<!DOCTYPE html>
<html lang="de">
<head>
  <meta charset="UTF-8">
  <title>${dbData.bookName} – Offline Kirchenbuch-Datenbank</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #121316; color: #f1f3f5; display: flex; height: 100vh; overflow: hidden; }
    aside { width: 350px; background: #1a1c20; border-right: 1px solid #2c2f36; display: flex; flex-direction: column; flex-shrink: 0; }
    .header { padding: 16px; border-bottom: 1px solid #2c2f36; }
    .header h1 { font-size: 16px; margin-bottom: 4px; }
    .header p { font-size: 12px; color: #9aa0a6; }
    .nav-tabs { display: flex; border-bottom: 1px solid #2c2f36; }
    .nav-tab { flex: 1; padding: 10px; background: #16181c; border: none; color: #9aa0a6; font-size: 12px; font-weight: 600; cursor: pointer; }
    .nav-tab.active { background: #1a1c20; color: #fff; border-bottom: 2px solid #007AFF; }
    .ai-controls { padding: 12px; border-bottom: 1px solid #2c2f36; background: #16181c; display: flex; flex-direction: column; gap: 8px; }
    .ai-row { display: flex; gap: 6px; align-items: center; }
    .ai-controls input, .ai-controls select { background: #121316; border: 1px solid #343842; color: #fff; padding: 6px 8px; font-size: 12px; flex: 1; }
    .btn-primary { background: #007AFF; color: #fff; border: none; padding: 8px 12px; font-size: 12px; font-weight: 600; cursor: pointer; width: 100%; }
    .btn-primary:hover:not(:disabled) { background: #0066d6; }
    .btn-primary:disabled { opacity: 0.45; cursor: not-allowed; }
    .btn-small { background: #2c2f36; color: #ddd; border: none; padding: 5px 8px; font-size: 11px; cursor: pointer; font-weight: 600; }
    .btn-small:hover { background: #3b3f48; }
    .btn-danger-small { background: #5c2424; color: #ffd4d4; border: 1px solid #8a3636; padding: 5px 9px; font-size: 11px; cursor: pointer; font-weight: 600; }
    .btn-danger-small:hover { background: #7a2e2e; color: #fff; }
    .btn-accent-small { background: #007AFF; color: #fff; border: none; padding: 5px 10px; font-size: 11px; cursor: pointer; font-weight: 600; }
    .btn-accent-small:hover { background: #0066d6; }

    /* Lokale Bildanalyse Statusleiste */
    .scan-status-bar { padding: 8px 12px; border-bottom: 1px solid #2c2f36; background: #14161a; display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 11px; color: #9aa0a6; }
    .scan-status-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .scan-summary-pills { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }

    .search-box { padding: 10px 12px; border-bottom: 1px solid #2c2f36; }
    .search-box input { width: 100%; padding: 7px 10px; background: #121316; border: 1px solid #343842; color: #fff; font-size: 12px; }
    .page-list { flex: 1; overflow-y: auto; padding: 6px; }
    .page-item { padding: 8px 10px; cursor: pointer; display: flex; justify-content: space-between; align-items: center; font-size: 13px; margin-bottom: 3px; gap: 8px; }
    .page-item:hover { background: #252830; }
    .page-item.active { background: #007AFF; color: #fff; font-weight: 600; }
    .page-item.no-text-page { opacity: 0.68; }
    .page-item.no-text-page.active { opacity: 1; }
    .page-left { display: flex; align-items: center; gap: 7px; overflow: hidden; }
    .page-left input[type="checkbox"] { cursor: pointer; width: 15px; height: 15px; flex-shrink: 0; }

    /* Icons für lokale Seiten-Erkennung */
    .cv-icon { display: inline-flex; align-items: center; justify-content: center; font-size: 12px; width: 20px; height: 20px; border-radius: 4px; flex-shrink: 0; }
    .cv-icon.text { background: rgba(31, 111, 67, 0.35); border: 1px solid rgba(74, 222, 128, 0.45); }
    .cv-icon.blank { background: rgba(148, 163, 184, 0.14); border: 1px solid rgba(148, 163, 184, 0.28); }
    .cv-icon.cover { background: rgba(217, 119, 6, 0.18); border: 1px solid rgba(245, 158, 11, 0.35); }
    .cv-icon.pending { background: rgba(255, 255, 255, 0.06); color: #9aa0a6; font-size: 10px; }
    .page-item.active .cv-icon { background: rgba(255, 255, 255, 0.2); border-color: rgba(255, 255, 255, 0.4); }

    .badge-done { background: #1f6f43; color: #b7f5d0; font-size: 10px; padding: 2px 5px; font-weight: 600; }
    .badge-compare { background: #6b46c1; color: #e9d8fd; font-size: 10px; padding: 2px 5px; font-weight: 600; margin-right: 4px; }
    .page-item.active .badge-done, .page-item.active .badge-compare { background: rgba(255,255,255,0.22); color: #fff; }

    main { flex: 1; display: flex; flex-direction: column; background: #0d0e10; overflow: hidden; min-width: 0; }
    .toolbar { height: 48px; background: #1a1c20; border-bottom: 1px solid #2c2f36; display: flex; align-items: center; justify-content: space-between; padding: 0 20px; flex-shrink: 0; }
    .toolbar button { background: #2c2f36; border: none; color: #fff; padding: 6px 12px; cursor: pointer; font-size: 12px; }
    .toolbar button:hover { background: #3b3f48; }
    .content-scroll { flex: 1; overflow-y: auto; padding: 20px; }

    .info-card { max-width: 780px; margin: 0 auto; background: #1a1c20; border: 1px solid #2c2f36; padding: 24px; }
    .info-card h2 { font-size: 18px; margin-bottom: 6px; }
    .info-card p.sub { font-size: 13px; color: #9aa0a6; margin-bottom: 20px; }
    .info-table { width: 100%; border-collapse: collapse; margin-bottom: 20px; }
    .info-table th, .info-table td { border: 1px solid #2c2f36; padding: 10px 14px; text-align: left; font-size: 13px; }
    .info-table th { width: 200px; background: #141619; color: #9aa0a6; font-weight: 600; }
    .info-table input { width: 100%; background: #121316; border: 1px solid #343842; color: #fff; padding: 6px 8px; font-size: 13px; }

    .image-stage { display: flex; justify-content: center; align-items: flex-start; margin-bottom: 22px; overflow: auto; background: #08090b; border: 1px solid #23262d; padding: 12px; }
    .image-stage img { width: 100%; max-width: 1150px; height: auto; display: block; box-shadow: 0 8px 30px rgba(0,0,0,0.6); }
    .extraction-panel { background: #1a1c20; border: 1px solid #2c2f36; padding: 18px; }
    .extraction-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; flex-wrap: wrap; gap: 10px; }
    .extraction-header h3 { font-size: 15px; display: flex; align-items: center; gap: 8px; }

    .compare-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; align-items: start; }
    @media (max-width: 1180px) {
      .compare-grid { grid-template-columns: 1fr; }
    }
    .model-column { background: #141619; border: 1px solid #2c2f36; padding: 14px; min-width: 0; }
    .model-column.placeholder-col { border: 1px dashed #3a3f4b; background: #121418; display: flex; flex-direction: column; justify-content: center; min-height: 210px; }
    .model-col-header { display: flex; justify-content: space-between; align-items: center; padding-bottom: 10px; margin-bottom: 12px; border-bottom: 1px solid #2c2f36; gap: 8px; flex-wrap: wrap; }
    .model-title { font-size: 13px; font-weight: 700; color: #fff; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .model-tag { font-size: 10px; padding: 2px 6px; background: #262a33; color: #9aa0a6; font-weight: 600; }
    .model-tag.primary { background: #1f6f43; color: #b7f5d0; }

    .carryover-banner { background: rgba(59, 130, 246, 0.14); border: 1px solid rgba(59, 130, 246, 0.4); color: #93c5fd; font-size: 11px; padding: 7px 10px; margin-bottom: 10px; }
    .carryover-warn { background: rgba(245, 158, 11, 0.14); border: 1px solid rgba(245, 158, 11, 0.4); color: #fcd34d; font-size: 11px; padding: 7px 10px; margin-bottom: 10px; }

    .table-group { margin-bottom: 18px; overflow-x: auto; }
    .table-group:last-child { margin-bottom: 0; }
    .table-group h4 { font-size: 12px; color: #66b2ff; margin-bottom: 8px; text-transform: uppercase; letter-spacing: 0.4px; }
    table.data-table { width: 100%; border-collapse: collapse; font-size: 12px; background: #121316; }
    table.data-table th, table.data-table td { border: 1px solid #2c2f36; padding: 6px 8px; text-align: left; white-space: nowrap; }
    table.data-table th { background: #22252b; color: #d0d5dd; font-weight: 600; }
    table.data-table tr:nth-child(even) td { background: #16181d; }
    table.data-table tr.incomplete-row td { border-bottom: 2px dashed #f59e0b; }
    table.data-table td.diff-cell { background: rgba(245, 158, 11, 0.18) !important; color: #fcd34d; border-color: rgba(245, 158, 11, 0.5); }
    .cross-badge { color: #ff7b7b; font-weight: 700; }
    .status-msg { font-size: 13px; color: #9aa0a6; padding: 12px 0; }
    .notes-bar { background: #1a1c20; border-top: 1px solid #2c2f36; padding: 10px 20px; display: flex; gap: 10px; flex-shrink: 0; }
    .notes-bar input { flex: 1; background: #121316; border: 1px solid #343842; color: #fff; padding: 8px 12px; font-size: 13px; }

    .modal-backdrop { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.72); display: none; align-items: center; justify-content: center; z-index: 1000; padding: 20px; }
    .modal-backdrop.open { display: flex; }
    .modal-box { background: #1a1c20; border: 1px solid #343842; width: 100%; max-width: 520px; padding: 22px; box-shadow: 0 20px 50px rgba(0, 0, 0, 0.75); }
    .modal-box h3 { font-size: 17px; margin-bottom: 6px; color: #fff; }
    .modal-box p.modal-sub { font-size: 13px; color: #9aa0a6; margin-bottom: 16px; line-height: 1.45; }
    .model-choice-list { display: flex; flex-direction: column; gap: 10px; margin-bottom: 16px; }
    .model-choice-btn { width: 100%; text-align: left; background: #121316; border: 1px solid #343842; padding: 13px 15px; cursor: pointer; color: #f1f3f5; display: flex; justify-content: space-between; align-items: center; gap: 12px; transition: border-color 0.15s, background 0.15s; }
    .model-choice-btn:hover { border-color: #007AFF; background: #18202c; }
    .model-choice-title { font-size: 14px; font-weight: 700; margin-bottom: 3px; display: flex; align-items: center; gap: 8px; }
    .model-choice-desc { font-size: 12px; color: #9aa0a6; }
    .pill-old { font-size: 10px; padding: 2px 6px; background: #2c2f36; color: #cbd5e1; font-weight: 600; }
    .pill-new { font-size: 10px; padding: 2px 6px; background: #1d4ed8; color: #dbeafe; font-weight: 600; }
    .pill-mix { font-size: 10px; padding: 2px 6px; background: #1f6f43; color: #b7f5d0; font-weight: 600; }
    .modal-footer { display: flex; justify-content: space-between; align-items: center; gap: 10px; border-top: 1px solid #2c2f36; padding-top: 12px; }
    .modal-footer select { background: #121316; border: 1px solid #343842; color: #fff; padding: 6px 8px; font-size: 12px; }
  </style>
</head>
<body>
  <aside>
    <div class="header">
      <h1>${meta.pfarreOrt ? meta.pfarreOrt + ' · ' : ''}${meta.signatur || dbData.bookName}</h1>
      <p>${meta.buchtyp || 'Kirchenbuch'} (${dbData.pages.length} Seiten)</p>
    </div>

    <div class="nav-tabs">
      <button class="nav-tab active" id="tabPages" onclick="switchView('pages')">Seiten & Tabellen</button>
      <button class="nav-tab" id="tabInfo" onclick="switchView('info')">Buch-Info</button>
    </div>

    <div class="ai-controls">
      <div class="ai-row">
        <input type="password" id="apiKeyInput" placeholder="Gemini API Key (optional, falls in .env)">
      </div>
      <div class="ai-row">
        <input type="password" id="mistralKeyInput" placeholder="Mistral API Key (optional, falls in .env)">
      </div>
      <div class="ai-row" style="justify-content: space-between;">
        <div style="display:flex; gap:4px; flex-wrap:wrap;">
          <button class="btn-small" onclick="selectPages('all')">Alle</button>
          <button class="btn-small" onclick="selectPages('text_unprocessed')" title="Nur noch nicht transkribierte Seiten mit erkanntem Text wählen">Nur Text</button>
          <button class="btn-small" onclick="selectPages('unprocessed')">Offene</button>
          <button class="btn-small" onclick="selectPages('none')">Keine</button>
        </div>
        <span id="selectedCount" style="font-size:11px; color:#9aa0a6;">0 gewählt</span>
      </div>
      <button class="btn-primary" id="extractBtn" onclick="openModelChooser('selected')">Transkribieren (0)</button>
    </div>

    <div class="scan-status-bar">
      <span class="scan-status-text" id="cvScanStatus">Lokale Texterkennung bereit...</span>
      <button class="btn-small" style="padding:3px 7px; font-size:10px;" onclick="runLocalPageAnalysis(true)" title="Alle Seiten lokal auf Papier & Tinten-Text neu analysieren">Neu prüfen</button>
    </div>

    <div class="search-box">
      <input type="text" id="filterInput" placeholder="Seite, Name oder Notiz suchen...">
    </div>
    <div class="page-list" id="pageList"></div>
  </aside>

  <main>
    <div class="toolbar">
      <div>
        <button onclick="prevPage()">← Zurück</button>
        <span id="pageIndicator" style="margin: 0 14px; font-size: 13px;">Seite 1</span>
        <button onclick="nextPage()">Weiter →</button>
      </div>
      <div style="display:flex; align-items:center; gap:8px;">
        <button onclick="setZoom(zoom - 0.25)">−</button>
        <button onclick="setZoom(1)">100%</button>
        <button onclick="setZoom(zoom + 0.25)">+</button>
        <button onclick="exportAllCsv()" style="background:#1f6f43;">CSV Export</button>
        <a id="personDbLink" href="../personen_datenbank.html" target="_blank" style="background:#007AFF; color:#fff; padding:6px 11px; font-size:12px; font-weight:600; text-decoration:none;">Personen-Datenbank ↗</a>
        <a id="origLink" href="#" target="_blank" style="color:#66b2ff; font-size:12px; margin-left:4px; text-decoration:none;">Original ↗</a>
      </div>
    </div>

    <div class="content-scroll" id="viewPages">
      <div class="image-stage">
        <img id="pageImg" src="" alt="Kirchenbuchseite">
      </div>
      <div class="extraction-panel" id="extractionPanel">
        <div class="extraction-header">
          <h3 id="tableTitle">Transkribierte Daten (Seite 1)</h3>
          <div style="display:flex; gap:8px; align-items:center;">
            <span id="pageCvBadge" style="font-size:12px; color:#9aa0a6;"></span>
            <button class="btn-accent-small" onclick="openModelChooser('current')">Transkribieren / Modell vergleichen</button>
          </div>
        </div>
        <div id="tablesContainer"></div>
      </div>
    </div>

    <div class="content-scroll" id="viewInfo" style="display:none;">
      <div class="info-card">
        <h2>Buch-Informationen & KI-Kontext</h2>
        <p class="sub">Diese Metadaten werden bei jeder Transkription als Kontext an die KI übergeben, damit Buchtyp, Ortsnamen und Zeitraum korrekt erkannt werden.</p>
        <table class="info-table">
          <tr><th>Pfarre/Ort</th><td><input type="text" id="metaPfarre"></td></tr>
          <tr><th>Signatur</th><td><input type="text" id="metaSignatur"></td></tr>
          <tr><th>Buchtyp</th><td><input type="text" id="metaBuchtyp" placeholder="z.B. Taufen, Trauungen, Beerdigungen, Firmungen"></td></tr>
          <tr><th>Datum von</th><td><input type="text" id="metaDatumVon" placeholder="z.B. 01.01.1736"></td></tr>
          <tr><th>Datum bis</th><td><input type="text" id="metaDatumBis" placeholder="z.B. 31.12.1915"></td></tr>
          <tr><th>Matricula-Quelle</th><td id="metaSourceUrl" style="color:#9aa0a6;"></td></tr>
        </table>
        <button class="btn-primary" style="width:auto; padding:10px 20px;" onclick="saveMetadata()">Buch-Infos speichern</button>
        <span id="metaSaveStatus" style="margin-left:12px; font-size:13px; color:#7ee787;"></span>
      </div>
    </div>

    <div class="notes-bar">
      <input type="text" id="noteInput" placeholder="Eigene Notiz / Bemerkung für diese Seite speichern...">
    </div>
  </main>

  <div class="modal-backdrop" id="modelModal" onclick="if(event.target===this) closeModelChooser()">
    <div class="modal-box">
      <h3>KI-Modell für Transkription wählen</h3>
      <p class="modal-sub" id="modalTargetInfo">Wähle aus, welches Modell verwendet werden soll. Ergebnisse verschiedener Modelle stehen nebeneinander und können einzeln gelöscht oder übernommen werden.</p>
      <div class="model-choice-list">
        <button type="button" class="model-choice-btn" onclick="confirmModelAndStart('mistral-mix')">
          <div>
            <div class="model-choice-title">mistral-mix <span class="pill-mix">Smart-Mix · Sehr günstig</span></div>
            <div class="model-choice-desc">Mistral Small für Taufen/Tode, automatischer Wechsel auf Mistral Large 4 bei Trauungen & Überhängen.</div>
          </div>
          <span style="color:#66b2ff; font-weight:700;">Start →</span>
        </button>
        <button type="button" class="model-choice-btn" onclick="confirmModelAndStart('mistral-large-latest')">
          <div>
            <div class="model-choice-title">mistral-large-latest <span class="pill-new">Mistral Large 4</span></div>
            <div class="model-choice-desc">Maximale Mistral-Genauigkeit für komplexe Trauungen & Kurrentschrift.</div>
          </div>
          <span style="color:#66b2ff; font-weight:700;">Start →</span>
        </button>
        <button type="button" class="model-choice-btn" onclick="confirmModelAndStart('gemini-4-argon')">
          <div>
            <div class="model-choice-title">gemini-4-argon <span class="pill-new">Gemini Pro/Argon</span></div>
            <div class="model-choice-desc">Höchste Gemini-Lesegenauigkeit bei schwieriger Kurrentschrift & Trauungen.</div>
          </div>
          <span style="color:#66b2ff; font-weight:700;">Start →</span>
        </button>
        <button type="button" class="model-choice-btn" onclick="confirmModelAndStart('gemini-3.8-flash')">
          <div>
            <div class="model-choice-title">gemini-3.8-flash <span class="pill-old">Bisheriges Modell</span></div>
            <div class="model-choice-desc">Schnell & kostengünstig – ideal für gut lesbare Einträge.</div>
          </div>
          <span style="color:#66b2ff; font-weight:700;">Start →</span>
        </button>
      </div>
      <div class="modal-footer">
        <div style="display:flex; align-items:center; gap:6px;">
          <span style="font-size:11px; color:#9aa0a6;">Alternativ:</span>
          <select id="altModelSelect">
            <option value="mistral-small-latest">mistral-small-latest</option>
            <option value="gemini-2.5-pro">gemini-2.5-pro</option>
            <option value="gemini-2.5-flash">gemini-2.5-flash</option>
          </select>
          <button type="button" class="btn-small" onclick="confirmModelAndStart(document.getElementById('altModelSelect').value)">Start</button>
        </div>
        <button type="button" class="btn-small" onclick="closeModelChooser()">Abbrechen</button>
      </div>
    </div>
  </div>

  <script>
    const DB = ${safeDbJson};
    const IS_HTTP = window.location.protocol.startsWith('http');
    const API_BASE = IS_HTTP ? '' : 'http://localhost:3000';
    if (IS_HTTP) {
      document.getElementById('personDbLink').href = '/personen.html';
    }
    const STORAGE_KEY = 'matricula_notes_' + DB.bookName;
    const CV_CACHE_KEY = 'matricula_cv_' + DB.bookName;
    let notes = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    let cvCache = JSON.parse(localStorage.getItem(CV_CACHE_KEY) || '{}');
    let selectedPages = new Set();
    let currentIdx = 0;
    let zoom = 1;
    let isExtracting = false;
    let isAnalyzingCv = false;
    let pendingTargetMode = 'current';

    // Gecachte lokale Analysewerte in DB.pages einspielen (falls Offline-Modus)
    DB.pages.forEach(function(p) {
      if (typeof p.hasText !== 'boolean' && cvCache[p.page]) {
        p.hasText = cvCache[p.page].hasText;
        p.pageCategory = cvCache[p.page].pageCategory;
        p.cvReason = cvCache[p.page].cvReason;
      }
      if (p.transcription) {
        const cnt = (p.transcription.taufeintraege ? p.transcription.taufeintraege.length : 0) +
          (p.transcription.traueintraege ? p.transcription.traueintraege.length : 0) +
          (p.transcription.todeseintraege ? p.transcription.todeseintraege.length : 0);
        if (cnt > 0) {
          p.hasText = true;
          p.pageCategory = 'text';
          p.cvReason = 'Transkribierte Einträge vorhanden';
        }
      }
    });

    // Lokale Computer-Vision Bildanalyse (0 €):
    // Prüft auf Papier/Pergament-Substrat + Tintenfarbe (Eisengallustinte/Sepia/Schwarz) über Textzeilen
    function analyzeImageElementForInkOnPaper(imgEl) {
      const targetW = 240;
      const ratio = (imgEl.naturalHeight || 180) / (imgEl.naturalWidth || 240);
      const targetH = Math.max(80, Math.round(targetW * ratio));

      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(imgEl, 0, 0, targetW, targetH);

      const imgData = ctx.getImageData(0, 0, targetW, targetH).data;

      // Äußeren Scan-Rand (7 %) ausklammern
      const x0 = Math.floor(targetW * 0.07);
      const x1 = Math.ceil(targetW * 0.93);
      const y0 = Math.floor(targetH * 0.07);
      const y1 = Math.ceil(targetH * 0.93);
      const innerW = x1 - x0;
      const innerH = y1 - y0;

      const lum = new Float32Array(targetW * targetH);
      const satArr = new Float32Array(targetW * targetH);
      const isPaper = new Uint8Array(targetW * targetH);

      let totalInner = 0;
      let paperCount = 0;

      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const idx = y * targetW + x;
          const pIdx = idx * 4;
          const r = imgData[pIdx];
          const g = imgData[pIdx + 1];
          const b = imgData[pIdx + 2];

          const l = 0.299 * r + 0.587 * g + 0.114 * b;
          const maxC = Math.max(r, g, b);
          const minC = Math.min(r, g, b);
          const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
          const warmth = r - b;

          lum[idx] = l;
          satArr[idx] = sat;
          totalInner++;

          if (l >= 106 && l <= 253 && sat <= 0.42 && warmth >= -15 && warmth <= 88) {
            isPaper[idx] = 1;
            paperCount++;
          }
        }
      }

      const paperRatio = totalInner > 0 ? paperCount / totalInner : 0;

      if (paperRatio < 0.38) {
        return {
          hasText: false,
          pageCategory: 'cover',
          paperRatio: Number(paperRatio.toFixed(3)),
          inkRatio: 0,
          cvReason: 'Buchrücken / Einband (kein Papier/Pergament)'
        };
      }

      const gridCols = 16;
      const gridRows = 12;
      const blockPaperL = new Float32Array(gridCols * gridRows);

      for (let gy = 0; gy < gridRows; gy++) {
        const by0 = y0 + Math.floor((gy * innerH) / gridRows);
        const by1 = y0 + Math.floor(((gy + 1) * innerH) / gridRows);
        for (let gx = 0; gx < gridCols; gx++) {
          const bx0 = x0 + Math.floor((gx * innerW) / gridCols);
          const bx1 = x0 + Math.floor(((gx + 1) * innerW) / gridCols);

          const samples = [];
          for (let y = by0; y < by1; y++) {
            for (let x = bx0; x < bx1; x++) {
              const idx = y * targetW + x;
              if (isPaper[idx]) samples.push(lum[idx]);
            }
          }
          if (samples.length >= 6) {
            samples.sort(function(a, b) { return a - b; });
            blockPaperL[gy * gridCols + gx] = samples[Math.floor(samples.length * 0.75)];
          } else {
            blockPaperL[gy * gridCols + gx] = 0;
          }
        }
      }

      let inkPixels = 0;
      let activeTextRows = 0;

      for (let y = y0 + 1; y < y1 - 1; y++) {
        const gy = Math.min(gridRows - 1, Math.floor(((y - y0) * gridRows) / innerH));
        let rowInk = 0;

        for (let x = x0 + 1; x < x1 - 1; x++) {
          const gx = Math.min(gridCols - 1, Math.floor(((x - x0) * gridCols) / innerW));
          const refPaperL = blockPaperL[gy * gridCols + gx];
          if (refPaperL < 108) continue;

          const idx = y * targetW + x;
          const l = lum[idx];
          const sat = satArr[idx];
          const drop = refPaperL - l;

          if (drop >= 24 && l <= 185 && sat <= 0.48) {
            const edgeDiff = Math.max(
              Math.abs(l - lum[idx - 1]),
              Math.abs(l - lum[idx + 1]),
              Math.abs(l - lum[idx - targetW]),
              Math.abs(l - lum[idx + targetW])
            );
            if (edgeDiff >= 16) {
              inkPixels++;
              rowInk++;
            }
          }
        }

        if (rowInk >= 3) {
          activeTextRows++;
        }
      }

      const inkRatio = paperCount > 0 ? inkPixels / paperCount : 0;
      const activeRowsRatio = innerH > 0 ? activeTextRows / innerH : 0;

      if (inkRatio > 0.45) {
        return {
          hasText: false,
          pageCategory: 'cover',
          paperRatio: Number(paperRatio.toFixed(3)),
          inkRatio: Number(inkRatio.toFixed(4)),
          cvReason: 'Vorsatzmuster / Einband'
        };
      }

      if (inkRatio >= 0.011 && activeRowsRatio >= 0.14) {
        return {
          hasText: true,
          pageCategory: 'text',
          paperRatio: Number(paperRatio.toFixed(3)),
          inkRatio: Number(inkRatio.toFixed(4)),
          cvReason: 'Papier/Pergament mit Tinten-Text'
        };
      }

      return {
        hasText: false,
        pageCategory: 'blank',
        paperRatio: Number(paperRatio.toFixed(3)),
        inkRatio: Number(inkRatio.toFixed(4)),
        cvReason: 'Leere Seite / Anfangsblatt ohne Einträge'
      };
    }

    function analyzeSinglePageImage(relativePath) {
      return new Promise(function(resolve) {
        const img = new Image();
        img.onload = function() {
          try {
            resolve(analyzeImageElementForInkOnPaper(img));
          } catch (err) {
            resolve({ error: err.message });
          }
        };
        img.onerror = function() {
          resolve({ error: 'Bild konnte nicht geladen werden' });
        };
        img.src = relativePath;
      });
    }

    function updateCvSummaryLabel() {
      const el = document.getElementById('cvScanStatus');
      if (!el) return;
      const total = DB.pages.length;
      const analyzed = DB.pages.filter(function(p) { return typeof p.hasText === 'boolean'; }).length;
      const textCount = DB.pages.filter(function(p) { return p.hasText === true; }).length;
      const nonTextCount = analyzed - textCount;
      el.textContent = '✍️ ' + textCount + ' mit Text · ' + nonTextCount + ' leer/Einband (' + analyzed + '/' + total + ')';
    }

    async function runLocalPageAnalysis(forceAll) {
      if (isAnalyzingCv) return;
      const targets = DB.pages.filter(function(p) {
        return forceAll || typeof p.hasText !== 'boolean';
      });

      if (targets.length === 0) {
        updateCvSummaryLabel();
        return;
      }

      isAnalyzingCv = true;
      const statusEl = document.getElementById('cvScanStatus');
      const batchResults = [];

      for (let i = 0; i < targets.length; i++) {
        const p = targets[i];
        statusEl.textContent = 'Analysiere Seiten (' + (i + 1) + '/' + targets.length + ')...';

        const res = await analyzeSinglePageImage(p.relativePath);
        if (!res.error) {
          p.hasText = res.hasText;
          p.pageCategory = res.pageCategory;
          p.cvReason = res.cvReason;
          p.paperRatio = res.paperRatio;
          p.inkRatio = res.inkRatio;

          cvCache[p.page] = {
            hasText: res.hasText,
            pageCategory: res.pageCategory,
            cvReason: res.cvReason
          };
          batchResults.push({
            page: p.page,
            hasText: res.hasText,
            pageCategory: res.pageCategory,
            cvReason: res.cvReason,
            paperRatio: res.paperRatio,
            inkRatio: res.inkRatio
          });
        }

        if ((i + 1) % 5 === 0 || i === targets.length - 1) {
          renderList(document.getElementById('filterInput').value);
          updateCurrentPageCvBadge();
        }
      }

      localStorage.setItem(CV_CACHE_KEY, JSON.stringify(cvCache));
      isAnalyzingCv = false;
      updateCvSummaryLabel();
      updateCurrentPageCvBadge();

      if (batchResults.length > 0) {
        try {
          await fetch(API_BASE + '/api/books/' + encodeURIComponent(DB.bookName) + '/page-analysis', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ results: batchResults })
          });
        } catch (_) {}
      }
    }

    function updateCurrentPageCvBadge() {
      const badgeEl = document.getElementById('pageCvBadge');
      if (!badgeEl) return;
      const p = DB.pages[currentIdx];
      if (!p || typeof p.hasText !== 'boolean') {
        badgeEl.textContent = '';
        return;
      }
      if (p.hasText) {
        badgeEl.innerHTML = '<span style="color:#4ade80; font-weight:600;">✍️ Text auf Papier/Pergament erkannt</span>';
      } else if (p.pageCategory === 'cover') {
        badgeEl.innerHTML = '<span style="color:#fbbf24;">📕 Buchrücken / Einband</span>';
      } else {
        badgeEl.innerHTML = '<span style="color:#9aa0a6;">📄 Leere Seite / Anfangsblatt</span>';
      }
    }

    function formatConsistentDate(rawDate) {
      const str = String(rawDate ?? '').trim();
      if (!str) return '';

      const monthMap = {
        januar: '01', jaenner: '01', janner: '01', januarius: '01', jan: '01',
        februar: '02', februarius: '02', feb: '02',
        maerz: '03', marz: '03', martius: '03', mrz: '03', mar: '03',
        april: '04', aprilis: '04', apr: '04',
        mai: '05', majus: '05', may: '05',
        juni: '06', junius: '06', jun: '06',
        juli: '07', julius: '07', jul: '07',
        august: '08', augustus: '08', aug: '08',
        september: '09', septembris: '09', sept: '09', sep: '09', '7bris': '09', viibris: '09',
        oktober: '10', october: '10', octobris: '10', okt: '10', oct: '10', '8bris': '10', viiibris: '10',
        november: '11', novembris: '11', nov: '11', '9bris': '11', ixbris: '11',
        dezember: '12', december: '12', decembris: '12', dez: '12', dec: '12', '10bris': '12', xbris: '12'
      };

      const pad2 = function(n) { return String(parseInt(n, 10)).padStart(2, '0'); };

      let m = str.match(/^(\\d{4})[-/.](\\d{1,2})[-/.](\\d{1,2})$/);
      if (m) return pad2(m[3]) + '.' + pad2(m[2]) + '.' + m[1];

      m = str.match(/^(\\d{1,2})[./-](\\d{1,2})[./-](\\d{4})$/);
      if (m) return pad2(m[1]) + '.' + pad2(m[2]) + '.' + m[3];

      const cleaned = str
        .toLowerCase()
        .replace(/ä/g, 'ae')
        .replace(/ö/g, 'oe')
        .replace(/ü/g, 'ue')
        .replace(/\\bden\\b/g, '')
        .replace(/(\\d+)(?:ten|ter|te|st|nd|rd|th)\\b/g, '$1')
        .replace(/[.,]/g, ' ')
        .replace(/\\s+/g, ' ')
        .trim();

      m = cleaned.match(/^(\\d{1,2})\\s+([a-z0-9]+)\\s+(\\d{4})$/);
      if (m && monthMap[m[2]]) {
        return pad2(m[1]) + '.' + monthMap[m[2]] + '.' + m[3];
      }

      m = cleaned.match(/^([a-z0-9]+)\\s+(\\d{4})$/);
      if (m && monthMap[m[1]]) {
        return monthMap[m[1]] + '.' + m[2];
      }
      m = str.match(/^(\\d{1,2})[./-](\\d{4})$/);
      if (m) return pad2(m[1]) + '.' + m[2];

      return str;
    }

    function getPageTranscriptionsMap(pageObj) {
      const map = {};
      if (pageObj.transcriptionsByModel && typeof pageObj.transcriptionsByModel === 'object') {
        Object.keys(pageObj.transcriptionsByModel).forEach(function(mKey) {
          const entry = pageObj.transcriptionsByModel[mKey];
          if (entry && (entry.data || entry.taufeintraege || entry.traueintraege || entry.todeseintraege)) {
            map[mKey] = entry.data ? entry : { data: entry, transcribedAt: '' };
          }
        });
      }
      if (pageObj.transcription && Object.keys(map).length === 0) {
        const fallbackModel = pageObj.activeModel || 'gemini-3.8-flash';
        map[fallbackModel] = { data: pageObj.transcription, transcribedAt: '' };
      }
      return map;
    }

    function initMetadataForm() {
      const m = DB.metadata || {};
      document.getElementById('metaPfarre').value = m.pfarreOrt || '';
      document.getElementById('metaSignatur').value = m.signatur || DB.bookName || '';
      document.getElementById('metaBuchtyp').value = m.buchtyp || '';
      document.getElementById('metaDatumVon').value = m.datumVon || '';
      document.getElementById('metaDatumBis').value = m.datumBis || '';
      document.getElementById('metaSourceUrl').textContent = DB.baseUrl || '';
    }

    async function saveMetadata() {
      DB.metadata = {
        pfarreOrt: document.getElementById('metaPfarre').value.trim(),
        signatur: document.getElementById('metaSignatur').value.trim(),
        buchtyp: document.getElementById('metaBuchtyp').value.trim(),
        datumVon: document.getElementById('metaDatumVon').value.trim(),
        datumBis: document.getElementById('metaDatumBis').value.trim()
      };
      try {
        const res = await fetch(API_BASE + '/api/books/' + encodeURIComponent(DB.bookName) + '/metadata', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(DB.metadata)
        });
        if (!res.ok) throw new Error('Server nicht erreichbar');
        document.getElementById('metaSaveStatus').textContent = 'Gespeichert!';
        setTimeout(function() { document.getElementById('metaSaveStatus').textContent = ''; }, 2500);
      } catch (e) {
        alert('Konnte nicht auf dem lokalen Server speichern (läuft npm start?): ' + e.message);
      }
    }

    function switchView(view) {
      document.getElementById('viewPages').style.display = view === 'pages' ? 'block' : 'none';
      document.getElementById('viewInfo').style.display = view === 'info' ? 'block' : 'none';
      document.getElementById('tabPages').classList.toggle('active', view === 'pages');
      document.getElementById('tabInfo').classList.toggle('active', view === 'info');
    }

    function updateSelectionUI() {
      const count = selectedPages.size;
      document.getElementById('selectedCount').textContent = count + ' gewählt';
      const btn = document.getElementById('extractBtn');
      if (!isExtracting) {
        btn.textContent = 'Transkribieren (' + count + ')';
        btn.disabled = count === 0;
      }
    }

    function selectPages(mode) {
      selectedPages.clear();
      if (mode === 'all') {
        DB.pages.forEach(function(p) { selectedPages.add(p.page); });
      } else if (mode === 'text_unprocessed') {
        DB.pages.forEach(function(p) {
          if (!p.transcription && p.hasText !== false) selectedPages.add(p.page);
        });
      } else if (mode === 'unprocessed') {
        DB.pages.forEach(function(p) { if (!p.transcription) selectedPages.add(p.page); });
      }
      renderList(document.getElementById('filterInput').value);
      updateSelectionUI();
    }

    function escapeHtml(str) {
      return String(str ?? '').replace(/[&<>"']/g, function(c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
      });
    }

    function openModelChooser(targetMode) {
      if (isExtracting) return;
      if (targetMode === 'selected' && selectedPages.size === 0) return;
      pendingTargetMode = targetMode;

      const infoEl = document.getElementById('modalTargetInfo');
      if (targetMode === 'selected') {
        infoEl.textContent = selectedPages.size + ' ausgewählte Seite(n) werden transkribiert. Vorhandene Ergebnisse anderer Modelle bleiben nebeneinander erhalten.';
      } else {
        const pgNum = DB.pages[currentIdx].page;
        infoEl.textContent = 'Seite ' + pgNum + ' wird transkribiert. Beide Modell-Tabellen stehen danach direkt nebeneinander.';
      }
      document.getElementById('modelModal').classList.add('open');
    }

    function closeModelChooser() {
      document.getElementById('modelModal').classList.remove('open');
    }

    function confirmModelAndStart(chosenModel) {
      closeModelChooser();
      if (pendingTargetMode === 'selected') {
        const ordered = Array.from(selectedPages).sort(function(a, b) { return a - b; });
        processQueue(ordered, chosenModel);
      } else {
        const pgNum = DB.pages[currentIdx].page;
        processQueue([pgNum], chosenModel);
      }
    }

    async function setPrimaryModel(pgNum, modelName) {
      try {
        const res = await fetch(API_BASE + '/api/books/' + encodeURIComponent(DB.bookName) + '/select-model', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ page: pgNum, model: modelName })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Fehler beim Speichern');

        const idx = DB.pages.findIndex(function(p) { return p.page === pgNum; });
        if (idx !== -1) {
          DB.pages[idx].transcription = data.transcription;
          DB.pages[idx].activeModel = modelName;
          renderTablesForPage(DB.pages[idx]);
          renderList(document.getElementById('filterInput').value);
        }
      } catch (e) {
        alert('Konnte Hauptmodell nicht speichern: ' + e.message);
      }
    }

    async function deleteModelTranscription(pgNum, modelName) {
      if (!confirm('Transkription von "' + modelName + '" auf Seite ' + pgNum + ' wirklich löschen?')) return;
      try {
        const res = await fetch(API_BASE + '/api/books/' + encodeURIComponent(DB.bookName) + '/delete-model', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ page: pgNum, model: modelName })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Fehler beim Löschen');

        const idx = DB.pages.findIndex(function(p) { return p.page === pgNum; });
        if (idx !== -1) {
          DB.pages[idx] = data.pageEntry;
          renderTablesForPage(DB.pages[idx]);
          renderList(document.getElementById('filterInput').value);
        }
      } catch (e) {
        alert('Konnte Tabelle nicht löschen: ' + e.message);
      }
    }

    function renderSingleTranscriptionTables(t, compareOtherT) {
      const taufen = t.taufeintraege || [];
      const trauungen = t.traueintraege || [];
      const tode = t.todeseintraege || [];

      let banners = '';
      if (t.fortsetzung_von_vorseite_uebernommen) {
        banners += '<div class="carryover-banner">↪ Überhang-Eintrag vom Ende der vorherigen Seite erfolgreich hier vervollständigt.</div>';
      }
      if (t.hat_unfertigen_eintrag && t.unfertiger_eintrag) {
        banners += '<div class="carryover-warn">⤵ Unfertiger Eintrag unten rechts erkannt – wird automatisch an die nächste Seite übergeben.</div>';
      }

      if (taufen.length === 0 && trauungen.length === 0 && tode.length === 0) {
        return banners + '<div class="status-msg">Keine Tauf-, Trau- oder Todeseinträge gefunden.</div>';
      }

      const cellTd = function(val, otherVal) {
        const v = String(val ?? '').trim();
        const isDiff = compareOtherT && otherVal !== undefined && v !== String(otherVal ?? '').trim();
        return '<td class="' + (isDiff ? 'diff-cell' : '') + '">' + escapeHtml(v) + '</td>';
      };

      let html = banners;

      if (taufen.length > 0) {
        const otherTaufen = compareOtherT ? (compareOtherT.taufeintraege || []) : null;
        html += '<div class="table-group"><h4>Taufeinträge (' + taufen.length + ')</h4><table class="data-table"><thead><tr>' +
          '<th>Ort</th><th>Datum</th><th>Vorname</th><th>Nachname</th><th>Vater VN</th><th>Vater NN</th><th>Mutter VN</th><th>Mutter NN</th><th>†</th>' +
          '</tr></thead><tbody>';
        taufen.forEach(function(r, idx) {
          const o = otherTaufen ? otherTaufen[idx] : null;
          const dVal = formatConsistentDate(r.datum);
          const dOther = o ? formatConsistentDate(o.datum) : undefined;
          html += '<tr class="' + (r.unvollstaendig ? 'incomplete-row' : '') + '">' +
            cellTd(r.ort, o ? o.ort : undefined) +
            cellTd(dVal, dOther) +
            cellTd(r.vorname, o ? o.vorname : undefined) +
            cellTd(r.nachname, o ? o.nachname : undefined) +
            cellTd(r.vatervorname, o ? o.vatervorname : undefined) +
            cellTd(r.vaternachname, o ? o.vaternachname : undefined) +
            cellTd(r.muttervorname, o ? o.muttervorname : undefined) +
            cellTd(r.mutternachname, o ? o.mutternachname : undefined) +
            '<td>' + (r.died_early ? '<span class="cross-badge">† Ja</span>' : '–') + '</td>' +
            '</tr>';
        });
        html += '</tbody></table></div>';
      }

      if (trauungen.length > 0) {
        const otherTrau = compareOtherT ? (compareOtherT.traueintraege || []) : null;
        html += '<div class="table-group"><h4>Traueinträge (' + trauungen.length + ')</h4><table class="data-table"><thead><tr>' +
          '<th>Ort</th><th>Datum</th><th>Bräutigam VN</th><th>Bräutigam NN</th><th>Bräutigam Vater VN</th><th>Bräutigam Vater NN</th><th>Bräutigam Mutter VN</th><th>Bräutigam Mutter NN</th>' +
          '<th>Braut VN</th><th>Braut NN</th><th>Braut Vater VN</th><th>Braut Vater NN</th><th>Braut Mutter VN</th><th>Braut Mutter NN</th>' +
          '</tr></thead><tbody>';
        trauungen.forEach(function(r, idx) {
          const o = otherTrau ? otherTrau[idx] : null;
          const dVal = formatConsistentDate(r.datum);
          const dOther = o ? formatConsistentDate(o.datum) : undefined;
          html += '<tr class="' + (r.unvollstaendig ? 'incomplete-row' : '') + '">' +
            cellTd(r.ort, o ? o.ort : undefined) +
            cellTd(dVal, dOther) +
            cellTd(r.braeutigam_vorname, o ? o.braeutigam_vorname : undefined) +
            cellTd(r.braeutigam_nachname, o ? o.braeutigam_nachname : undefined) +
            cellTd(r.braeutigam_vater_vorname, o ? o.braeutigam_vater_vorname : undefined) +
            cellTd(r.braeutigam_vater_nachname, o ? o.braeutigam_vater_nachname : undefined) +
            cellTd(r.braeutigam_mutter_vorname, o ? o.braeutigam_mutter_vorname : undefined) +
            cellTd(r.braeutigam_mutter_nachname, o ? o.braeutigam_mutter_nachname : undefined) +
            cellTd(r.braut_vorname, o ? o.braut_vorname : undefined) +
            cellTd(r.braut_nachname, o ? o.braut_nachname : undefined) +
            cellTd(r.braut_vater_vorname, o ? o.braut_vater_vorname : undefined) +
            cellTd(r.braut_vater_nachname, o ? o.braut_vater_nachname : undefined) +
            cellTd(r.braut_mutter_vorname, o ? o.braut_mutter_vorname : undefined) +
            cellTd(r.braut_mutter_nachname, o ? o.braut_mutter_nachname : undefined) +
            '</tr>';
        });
        html += '</tbody></table></div>';
      }

      if (tode.length > 0) {
        const otherTode = compareOtherT ? (compareOtherT.todeseintraege || []) : null;
        html += '<div class="table-group"><h4>Todeseinträge (' + tode.length + ')</h4><table class="data-table"><thead><tr>' +
          '<th>Ort</th><th>Datum</th><th>Vorname</th><th>Nachname</th><th>Alter</th>' +
          '</tr></thead><tbody>';
        tode.forEach(function(r, idx) {
          const o = otherTode ? otherTode[idx] : null;
          const dVal = formatConsistentDate(r.datum);
          const dOther = o ? formatConsistentDate(o.datum) : undefined;
          html += '<tr class="' + (r.unvollstaendig ? 'incomplete-row' : '') + '">' +
            cellTd(r.ort, o ? o.ort : undefined) +
            cellTd(dVal, dOther) +
            cellTd(r.vorname, o ? o.vorname : undefined) +
            cellTd(r.nachname, o ? o.nachname : undefined) +
            cellTd(r.alter, o ? o.alter : undefined) +
            '</tr>';
        });
        html += '</tbody></table></div>';
      }

      return html;
    }

    function renderTablesForPage(pageObj, loadingText) {
      const container = document.getElementById('tablesContainer');
      const map = getPageTranscriptionsMap(pageObj);
      const modelKeys = Object.keys(map);

      const preferredOrder = [
        'mistral-mix',
        'mistral-large-latest',
        'mistral-small-latest',
        'gemini-3.8-flash',
        'gemini-2.5-flash',
        'gemini-2.5-pro',
        'gemini-4-argon'
      ];
      modelKeys.sort(function(a, b) {
        const ia = preferredOrder.indexOf(a);
        const ib = preferredOrder.indexOf(b);
        if (ia === -1 && ib === -1) return a.localeCompare(b);
        if (ia === -1) return 1;
        if (ib === -1) return -1;
        return ia - ib;
      });

      const titleBadge = modelKeys.length >= 2
        ? ' <span class="badge-compare">' + modelKeys.length + ' Modelle nebeneinander</span>'
        : '';
      document.getElementById('tableTitle').innerHTML = 'Transkribierte Daten (Seite ' + pageObj.page + ')' + titleBadge;

      if (loadingText) {
        container.innerHTML = '<div class="status-msg">' + escapeHtml(loadingText) + '</div>';
        return;
      }

      if (modelKeys.length === 0) {
        container.innerHTML = '<div class="status-msg">Noch keine Daten extrahiert. Klicke auf <strong>„Transkribieren“</strong> und wähle ein KI-Modell (z. B. <strong>mistral-mix</strong>) aus.</div>';
        return;
      }

      const activeModel = pageObj.activeModel || modelKeys[modelKeys.length - 1];
      let gridHtml = '<div class="compare-grid">';

      modelKeys.forEach(function(mKey, idx) {
        const entry = map[mKey];
        const otherKey = modelKeys.length >= 2 ? modelKeys[idx === 0 ? 1 : 0] : null;
        const otherData = otherKey && map[otherKey] ? map[otherKey].data : null;
        const isPrimary = mKey === activeModel;
        const subModelBadge = (entry.actualModelUsed && entry.actualModelUsed !== mKey)
          ? ' <span class="model-tag">' + escapeHtml(entry.actualModelUsed) + '</span>'
          : '';

        gridHtml += '<div class="model-column">' +
          '<div class="model-col-header">' +
            '<div class="model-title">' + escapeHtml(mKey) + subModelBadge +
              (isPrimary ? ' <span class="model-tag primary">Hauptdaten</span>' : ' <span class="model-tag">Vergleich</span>') +
            '</div>' +
            '<div style="display:flex; gap:6px; flex-wrap:wrap;">' +
              (!isPrimary ? '<button class="btn-small" data-pg="' + pageObj.page + '" data-model="' + escapeHtml(mKey) + '" onclick="setPrimaryModel(Number(this.dataset.pg), this.dataset.model)">Als Hauptdaten</button>' : '') +
              '<button class="btn-small" data-pg="' + pageObj.page + '" data-model="' + escapeHtml(mKey) + '" onclick="processQueue([Number(this.dataset.pg)], this.dataset.model)">Neu laden</button>' +
              '<button class="btn-danger-small" data-pg="' + pageObj.page + '" data-model="' + escapeHtml(mKey) + '" onclick="deleteModelTranscription(Number(this.dataset.pg), this.dataset.model)">Löschen</button>' +
            '</div>' +
          '</div>' +
          renderSingleTranscriptionTables(entry.data, otherData) +
        '</div>';
      });

      if (modelKeys.length === 1) {
        const existingModel = modelKeys[0];
        const suggestedOther = existingModel === 'mistral-mix'
          ? 'gemini-4-argon'
          : (existingModel.startsWith('gemini-') ? 'mistral-mix' : 'mistral-large-latest');
        gridHtml += '<div class="model-column placeholder-col">' +
          '<div style="text-align:center; padding:16px;">' +
            '<div style="font-size:13px; font-weight:700; color:#e5e7eb; margin-bottom:6px;">2. Tabelle für Live-Vergleich daneben legen</div>' +
            '<div style="font-size:12px; color:#9aa0a6; margin-bottom:14px;">Transkribiere dieselbe Seite mit einem zweiten Modell, um beide Tabellen direkt nebeneinander zu prüfen.</div>' +
            '<div style="display:flex; gap:8px; justify-content:center; flex-wrap:wrap;">' +
              '<button class="btn-accent-small" data-pg="' + pageObj.page + '" data-model="' + escapeHtml(suggestedOther) + '" onclick="processQueue([Number(this.dataset.pg)], this.dataset.model)">Jetzt mit ' + escapeHtml(suggestedOther) + ' vergleichen</button>' +
              '<button class="btn-small" onclick="openModelChooser(\\'current\\')">Anderes Modell...</button>' +
            '</div>' +
          '</div>' +
        '</div>';
      }

      gridHtml += '</div>';
      container.innerHTML = gridHtml;
    }

    function renderCvIconHtml(pageObj) {
      if (typeof pageObj.hasText !== 'boolean') {
        return '<span class="cv-icon pending" title="Wird analysiert...">·</span>';
      }
      if (pageObj.hasText) {
        return '<span class="cv-icon text" title="' + escapeHtml(pageObj.cvReason || 'Text auf Papier/Pergament erkannt') + '">✍️</span>';
      }
      if (pageObj.pageCategory === 'cover') {
        return '<span class="cv-icon cover" title="' + escapeHtml(pageObj.cvReason || 'Buchrücken / Einband') + '">📕</span>';
      }
      return '<span class="cv-icon blank" title="' + escapeHtml(pageObj.cvReason || 'Leere Seite / Anfangsblatt') + '">📄</span>';
    }

    function renderList(filter) {
      const list = document.getElementById('pageList');
      list.innerHTML = '';
      const q = (filter || '').toLowerCase();

      DB.pages.forEach(function(p, idx) {
        const note = notes[p.page] || '';
        const map = getPageTranscriptionsMap(p);
        const modelCount = Object.keys(map).length;
        const jsonStr = p.transcription ? JSON.stringify(p.transcription).toLowerCase() : '';
        const label = 'Seite ' + p.page;
        if (q && !label.toLowerCase().includes(q) && !note.toLowerCase().includes(q) && !jsonStr.includes(q)) return;

        const isNoText = p.hasText === false;
        const div = document.createElement('div');
        div.className = 'page-item' + (idx === currentIdx ? ' active' : '') + (isNoText ? ' no-text-page' : '');

        const left = document.createElement('div');
        left.className = 'page-left';

        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = selectedPages.has(p.page);
        cb.onclick = function(e) {
          e.stopPropagation();
          if (cb.checked) selectedPages.add(p.page);
          else selectedPages.delete(p.page);
          updateSelectionUI();
        };

        const iconWrap = document.createElement('span');
        iconWrap.innerHTML = renderCvIconHtml(p);

        const titleSpan = document.createElement('span');
        titleSpan.textContent = label + (note ? ' · ' + note.slice(0, 14) : '');

        left.appendChild(cb);
        left.appendChild(iconWrap.firstChild);
        left.appendChild(titleSpan);
        div.appendChild(left);

        const right = document.createElement('div');
        if (p.transcription) {
          const totalEntries = (p.transcription.taufeintraege ? p.transcription.taufeintraege.length : 0) +
            (p.transcription.traueintraege ? p.transcription.traueintraege.length : 0) +
            (p.transcription.todeseintraege ? p.transcription.todeseintraege.length : 0);
          right.innerHTML = (modelCount >= 2 ? '<span class="badge-compare">2×</span>' : '') +
            '<span class="badge-done">✓ ' + totalEntries + '</span>';
        } else {
          right.innerHTML = '<span style="opacity:0.5;font-size:11px">' + p.width + '×' + p.height + '</span>';
        }
        div.appendChild(right);

        div.onclick = function() {
          switchView('pages');
          selectPage(idx);
        };
        list.appendChild(div);
      });
    }

    function selectPage(idx) {
      if (idx < 0 || idx >= DB.pages.length) return;
      currentIdx = idx;
      const p = DB.pages[idx];
      document.getElementById('pageImg').src = p.relativePath;
      document.getElementById('pageIndicator').textContent = 'Seite ' + p.page + ' von ' + DB.pages.length;
      document.getElementById('origLink').href = p.sourceUrl;
      document.getElementById('noteInput').value = notes[p.page] || '';
      updateCurrentPageCvBadge();
      renderTablesForPage(p);
      renderList(document.getElementById('filterInput').value);
    }

    function prevPage() { selectPage(currentIdx - 1); }
    function nextPage() { selectPage(currentIdx + 1); }
    function setZoom(z) {
      zoom = Math.max(0.5, Math.min(3, z));
      const img = document.getElementById('pageImg');
      if (zoom === 1) {
        img.style.width = '100%';
        img.style.maxWidth = '1150px';
      } else {
        img.style.maxWidth = 'none';
        img.style.width = Math.round(zoom * 100) + '%';
      }
    }

    async function processQueue(pageNumbers, chosenModel) {
      if (isExtracting || pageNumbers.length === 0) return;
      isExtracting = true;
      const btn = document.getElementById('extractBtn');
      btn.disabled = true;

      const model = chosenModel || 'mistral-mix';
      const apiKey = document.getElementById('apiKeyInput').value.trim();
      const mistralApiKey = document.getElementById('mistralKeyInput').value.trim();

      for (let i = 0; i < pageNumbers.length; i++) {
        const pgNum = pageNumbers[i];
        const idx = DB.pages.findIndex(function(p) { return p.page === pgNum; });
        if (idx === -1) continue;

        btn.textContent = 'Verarbeite ' + (i + 1) + '/' + pageNumbers.length + ' (' + model + ')...';
        switchView('pages');
        selectPage(idx);
        renderTablesForPage(DB.pages[idx], 'Sende Seite ' + pgNum + ' an ' + model + ' und extrahiere Tabellen...');

        try {
          const res = await fetch(API_BASE + '/api/transcribe', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              bookSlug: DB.bookName,
              page: pgNum,
              model: model,
              apiKey: apiKey,
              mistralApiKey: mistralApiKey
            })
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'API-Fehler');

          DB.pages[idx].transcription = data.transcription;
          DB.pages[idx].activeModel = model;
          if (!DB.pages[idx].transcriptionsByModel) DB.pages[idx].transcriptionsByModel = {};
          DB.pages[idx].transcriptionsByModel[model] = {
            data: data.transcription,
            actualModelUsed: data.actualModelUsed || model,
            transcribedAt: new Date().toISOString()
          };

          if (data.updatedPrevPage) {
            const prevIdx = DB.pages.findIndex(function(p) { return p.page === data.updatedPrevPage.page; });
            if (prevIdx !== -1) {
              DB.pages[prevIdx] = data.updatedPrevPage;
            }
          }

          selectedPages.delete(pgNum);
          renderTablesForPage(DB.pages[idx]);
          renderList(document.getElementById('filterInput').value);
        } catch (err) {
          renderTablesForPage(DB.pages[idx], 'Fehler auf Seite ' + pgNum + ': ' + err.message);
          alert('Fehler auf Seite ' + pgNum + ': ' + err.message);
          break;
        }
      }

      isExtracting = false;
      updateSelectionUI();
    }

    function exportAllCsv() {
      const rows = [['Seite', 'Modell', 'Typ', 'Ort', 'Datum', 'Vorname / Bräutigam VN', 'Nachname / Bräutigam NN', 'Vater VN / Bräutigam Vater VN', 'Vater NN / Bräutigam Vater NN', 'Mutter VN / Bräutigam Mutter VN', 'Mutter NN / Bräutigam Mutter NN', 'Braut VN', 'Braut NN', 'Braut Vater VN', 'Braut Vater NN', 'Braut Mutter VN', 'Braut Mutter NN', 'Früh verstorben / Alter']];
      DB.pages.forEach(function(p) {
        if (!p.transcription) return;
        const mName = p.activeModel || 'gemini-3.8-flash';
        (p.transcription.taufeintraege || []).forEach(function(r) {
          rows.push([p.page, mName, 'Taufe', r.ort, formatConsistentDate(r.datum), r.vorname, r.nachname, r.vatervorname, r.vaternachname, r.muttervorname, r.mutternachname, '', '', '', '', '', '', r.died_early ? '†' : '']);
        });
        (p.transcription.traueintraege || []).forEach(function(r) {
          rows.push([p.page, mName, 'Trauung', r.ort, formatConsistentDate(r.datum), r.braeutigam_vorname, r.braeutigam_nachname, r.braeutigam_vater_vorname, r.braeutigam_vater_nachname, r.braeutigam_mutter_vorname, r.braeutigam_mutter_nachname, r.braut_vorname, r.braut_nachname, r.braut_vater_vorname, r.braut_vater_nachname, r.braut_mutter_vorname, r.braut_mutter_nachname, '']);
        });
        (p.transcription.todeseintraege || []).forEach(function(r) {
          rows.push([p.page, mName, 'Tod', r.ort, formatConsistentDate(r.datum), r.vorname, r.nachname, '', '', '', '', '', '', '', '', '', '', r.alter]);
        });
      });

      const csv = rows.map(function(r) {
        return r.map(function(v) { return '"' + String(v ?? '').replace(/"/g, '""') + '"'; }).join(';');
      }).join('\\n');
      const blob = new Blob(['\\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = DB.bookName + '_transkription.csv';
      a.click();
    }

    document.getElementById('noteInput').addEventListener('input', function(e) {
      const pg = DB.pages[currentIdx].page;
      notes[pg] = e.target.value;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(notes));
      renderList(document.getElementById('filterInput').value);
    });

    document.getElementById('filterInput').addEventListener('input', function(e) { renderList(e.target.value); });
    document.addEventListener('keydown', function(e) {
      if (['INPUT', 'SELECT'].includes(document.activeElement.tagName)) return;
      if (e.key === 'ArrowRight') nextPage();
      if (e.key === 'ArrowLeft') prevPage();
      if (e.key === 'Escape') closeModelChooser();
    });

    initMetadataForm();
    updateSelectionUI();
    selectPage(0);
    // Automatisch beim Start alle ungeprüften Seiten auf Papier/Pergament + Tinten-Text analysieren
    runLocalPageAnalysis(false);
  </script>
</body>
</html>`;
  fs.writeFileSync(path.join(bookDir, 'index.html'), html, 'utf-8');
}

function rebuildAllExistingViewers() {
  const downloadsRoot = path.join(__dirname, 'downloads');
  if (!fs.existsSync(downloadsRoot)) return;
  fs.readdirSync(downloadsRoot, { withFileTypes: true }).forEach((dirent) => {
    if (!dirent.isDirectory()) return;
    const bDir = path.join(downloadsRoot, dirent.name);
    const dbFile = path.join(bDir, 'database.json');
    if (fs.existsSync(dbFile)) {
      try {
        const existingDb = JSON.parse(fs.readFileSync(dbFile, 'utf-8'));
        let changed = false;
        (existingDb.pages || []).forEach((p) => {
          if (p.transcription) {
            const norm = normalizeTranscriptionDates(p.transcription);
            if (JSON.stringify(norm) !== JSON.stringify(p.transcription)) {
              p.transcription = norm;
              changed = true;
            }
          }
          if (p.transcriptionsByModel) {
            Object.keys(p.transcriptionsByModel).forEach((mKey) => {
              const entry = p.transcriptionsByModel[mKey];
              if (entry && entry.data) {
                const norm = normalizeTranscriptionDates(entry.data);
                if (JSON.stringify(norm) !== JSON.stringify(entry.data)) {
                  entry.data = norm;
                  changed = true;
                }
              }
            });
          }
        });
        if (changed) {
          fs.writeFileSync(dbFile, JSON.stringify(existingDb, null, 2), 'utf-8');
        }
        generateOfflineViewer(bDir, existingDb);
      } catch (e) {
        console.error(`Konnte Viewer für ${dirent.name} nicht aktualisieren:`, e.message);
      }
    }
  });
  rebuildStandalonePersonDatabase();
}
rebuildAllExistingViewers();

app.get('/api/all-books', (req, res) => {
  res.json({ books: loadAllBooksFromDisk() });
});

app.post('/api/books/:bookSlug/metadata', (req, res) => {
  const bookSlug = req.params.bookSlug.replace(/[^a-zA-Z0-9_-]/g, '_');
  const bookDir = path.join(__dirname, 'downloads', bookSlug);
  const dbPath = path.join(bookDir, 'database.json');

  if (!fs.existsSync(dbPath)) {
    return res.status(404).json({ error: 'Buch-Datenbank nicht gefunden.' });
  }

  const dbData = JSON.parse(fs.readFileSync(dbPath, 'utf-8'));
  dbData.metadata = { ...(dbData.metadata || {}), ...req.body };
  fs.writeFileSync(dbPath, JSON.stringify(dbData, null, 2), 'utf-8');
  generateOfflineViewer(bookDir, dbData);
  rebuildStandalonePersonDatabase();

  res.json({ status: 'ok', metadata: dbData.metadata });
});

// Ergebnisse der lokalen Papier-/Tinten-Bildanalyse dauerhaft speichern
app.post('/api/books/:bookSlug/page-analysis', (req, res) => {
  const bookSlug = req.params.bookSlug.replace(/[^a-zA-Z0-9_-]/g, '_');
  const { results } = req.body;
  const bookDir = path.join(__dirname, 'downloads', bookSlug);
  const dbPath = path.join(bookDir, 'database.json');

  if (!fs.existsSync(dbPath)) {
    return res.status(404).json({ error: 'Buch-Datenbank nicht gefunden.' });
  }
  if (!Array.isArray(results)) {
    return res.status(400).json({ error: 'Ungültige Analyse-Daten.' });
  }

  const dbData = JSON.parse(fs.readFileSync(dbPath, 'utf-8'));
  const byPage = new Map(results.map((r) => [Number(r.page), r]));

  (dbData.pages || []).forEach((p) => {
    const r = byPage.get(Number(p.page));
    if (r) {
      p.hasText = Boolean(r.hasText);
      p.pageCategory = r.pageCategory || (p.hasText ? 'text' : 'blank');
      p.cvReason = r.cvReason || '';
      if (typeof r.paperRatio === 'number') p.paperRatio = r.paperRatio;
      if (typeof r.inkRatio === 'number') p.inkRatio = r.inkRatio;
    }
  });

  fs.writeFileSync(dbPath, JSON.stringify(dbData, null, 2), 'utf-8');
  generateOfflineViewer(bookDir, dbData);

  res.json({ status: 'ok', updated: results.length });
});

// Modell als Hauptdaten für die Datenbank festlegen
app.post('/api/books/:bookSlug/select-model', (req, res) => {
  const bookSlug = req.params.bookSlug.replace(/[^a-zA-Z0-9_-]/g, '_');
  const { page, model } = req.body;
  const bookDir = path.join(__dirname, 'downloads', bookSlug);
  const dbPath = path.join(bookDir, 'database.json');

  if (!fs.existsSync(dbPath)) {
    return res.status(404).json({ error: 'Buch-Datenbank nicht gefunden.' });
  }

  const dbData = JSON.parse(fs.readFileSync(dbPath, 'utf-8'));
  const pageIdx = dbData.pages.findIndex((p) => p.page === Number(page));
  if (pageIdx === -1) {
    return res.status(404).json({ error: `Seite ${page} nicht gefunden.` });
  }

  const pageEntry = dbData.pages[pageIdx];
  const savedModelData = pageEntry.transcriptionsByModel?.[model]?.data;
  if (!savedModelData) {
    return res.status(404).json({ error: `Keine Transkription für Modell ${model} gefunden.` });
  }

  pageEntry.transcription = savedModelData;
  pageEntry.activeModel = model;

  fs.writeFileSync(dbPath, JSON.stringify(dbData, null, 2), 'utf-8');
  generateOfflineViewer(bookDir, dbData);
  rebuildStandalonePersonDatabase();

  res.json({ status: 'ok', transcription: savedModelData });
});

// Einzelne Modell-Tabelle löschen
app.post('/api/books/:bookSlug/delete-model', (req, res) => {
  const bookSlug = req.params.bookSlug.replace(/[^a-zA-Z0-9_-]/g, '_');
  const { page, model } = req.body;
  const bookDir = path.join(__dirname, 'downloads', bookSlug);
  const dbPath = path.join(bookDir, 'database.json');

  if (!fs.existsSync(dbPath)) {
    return res.status(404).json({ error: 'Buch-Datenbank nicht gefunden.' });
  }

  const dbData = JSON.parse(fs.readFileSync(dbPath, 'utf-8'));
  const pageIdx = dbData.pages.findIndex((p) => p.page === Number(page));
  if (pageIdx === -1) {
    return res.status(404).json({ error: `Seite ${page} nicht gefunden.` });
  }

  const pageEntry = dbData.pages[pageIdx];

  if (!pageEntry.transcriptionsByModel && pageEntry.transcription) {
    const prevModel = pageEntry.activeModel || 'gemini-3.8-flash';
    pageEntry.transcriptionsByModel = {
      [prevModel]: { data: pageEntry.transcription, transcribedAt: '' }
    };
  }

  if (pageEntry.transcriptionsByModel && pageEntry.transcriptionsByModel[model]) {
    delete pageEntry.transcriptionsByModel[model];
  }

  const remainingKeys = Object.keys(pageEntry.transcriptionsByModel || {});
  if (remainingKeys.length === 0) {
    delete pageEntry.transcription;
    delete pageEntry.activeModel;
    delete pageEntry.transcriptionsByModel;
  } else if (pageEntry.activeModel === model || !pageEntry.transcription) {
    const nextPrimary = remainingKeys[remainingKeys.length - 1];
    pageEntry.activeModel = nextPrimary;
    pageEntry.transcription = pageEntry.transcriptionsByModel[nextPrimary].data;
  }

  fs.writeFileSync(dbPath, JSON.stringify(dbData, null, 2), 'utf-8');
  generateOfflineViewer(bookDir, dbData);
  rebuildStandalonePersonDatabase();

  res.json({ status: 'ok', pageEntry });
});

// Endpunkt zur KI-Transkription (Gemini + Mistral Mix) mit Seitenumbruch-Übertrag (Carry-Over)
app.post('/api/transcribe', async (req, res) => {
  try {
    const { bookSlug, page, model = 'gemini-3.8-flash', apiKey, mistralApiKey } = req.body;
    const isMistral = String(model).startsWith('mistral-');

    const resolvedGeminiKey = (apiKey || process.env.GEMINI_API_KEY || '').trim();
    const resolvedMistralKey = (mistralApiKey || process.env.MISTRAL_API_KEY || '').trim();

    if (!isMistral && !resolvedGeminiKey) {
      return res.status(400).json({ error: 'Kein GEMINI_API_KEY gefunden. Bitte in .env hinterlegen oder im Viewer eingeben.' });
    }
    if (isMistral && !resolvedMistralKey) {
      return res.status(400).json({ error: 'Kein MISTRAL_API_KEY gefunden. Bitte in .env hinterlegen oder im Viewer eingeben.' });
    }

    const safeSlug = String(bookSlug || '').replace(/[^a-zA-Z0-9_-]/g, '_');
    const bookDir = path.join(__dirname, 'downloads', safeSlug);
    const dbPath = path.join(bookDir, 'database.json');
    if (!fs.existsSync(dbPath)) {
      return res.status(404).json({ error: 'Buch-Datenbank nicht gefunden.' });
    }

    const dbData = JSON.parse(fs.readFileSync(dbPath, 'utf-8'));
    const pageIdx = dbData.pages.findIndex((p) => p.page === Number(page));
    if (pageIdx === -1) {
      return res.status(404).json({ error: `Seite ${page} nicht gefunden.` });
    }

    const pageEntry = dbData.pages[pageIdx];
    const imagePath = path.join(bookDir, pageEntry.relativePath);
    if (!fs.existsSync(imagePath)) {
      return res.status(404).json({ error: 'Bilddatei auf Festplatte nicht gefunden.' });
    }

    let prevDateContext = '';
    let carryOverContext = '';
    const prevPage = dbData.pages.find((p) => p.page === Number(page) - 1) || (pageIdx > 0 ? dbData.pages[pageIdx - 1] : null);
    const prevTransData = prevPage
      ? (prevPage.transcriptionsByModel?.[model]?.data || prevPage.transcription)
      : null;

    if (prevPage && prevTransData) {
      const getLastTwoDates = (arr) =>
        (arr || [])
          .map((item) => normalizeDateFormat(item.datum || ''))
          .filter(Boolean)
          .slice(-2);

      const lastTaufen = getLastTwoDates(prevTransData.taufeintraege);
      const lastTrauungen = getLastTwoDates(prevTransData.traueintraege);
      const lastTode = getLastTwoDates(prevTransData.todeseintraege);

      const lines = [];
      if (lastTaufen.length > 0) lines.push(`- Taufeinträge (letzte Daten auf Seite ${prevPage.page}): ${lastTaufen.join(' | ')}`);
      if (lastTrauungen.length > 0) lines.push(`- Traueinträge (letzte Daten auf Seite ${prevPage.page}): ${lastTrauungen.join(' | ')}`);
      if (lastTode.length > 0) lines.push(`- Todeseinträge (letzte Daten auf Seite ${prevPage.page}): ${lastTode.join(' | ')}`);

      if (lines.length > 0) {
        prevDateContext = `
DATUMS-KONTEXT VON DER VORHERIGEN SEITE (Seite ${prevPage.page}):
${lines.join('\n')}
WICHTIGE REGEL FÜR FORTLAUFENDE DATEN: In historischen Kirchenbüchern wird das Jahr (und oft auch der Monat) nicht bei jedem Eintrag oder Seitenbeginn wiederholt, sondern läuft von der vorherigen Seite weiter, bis ein neuer Monat oder ein neues Jahr genannt wird. Ergänze fehlende Monate/Jahre logisch aus den letzten Daten der vorherigen Seite.`;
      }

      if (prevTransData.hat_unfertigen_eintrag && prevTransData.unfertiger_eintrag) {
        const u = prevTransData.unfertiger_eintrag;
        carryOverContext = `
MÖGLICHER UNFERTIGER EINTRAG VOM ENDE DER VORHERIGEN SEITE (Seite ${prevPage.page}):
- Vermuteter Typ: ${u.typ || 'unbekannt'}
- Letzte Zeilen unten rechts auf Seite ${prevPage.page}: "${u.rohtext_ende || ''}"
- Bisher extrahierte Teilfelder: ${u.teilfelder_json || '{}'}

ENTSCHEIDUNGSREGEL FÜR DEN SEITENANFANG OBEN LINKS AUF SEITE ${pageEntry.page}:
- Prüfe genau, ob der Text oben links auf Seite ${pageEntry.page} die direkte Fortsetzung dieses Eintrags ist (z. B. fehlende Braut bei einer Trauung, fehlende Eltern bei einer Taufe oder Fortsetzung mitten im Satz ohne neuen Eintragsbeginn).
- FALL A (Echte Fortsetzung): Führe die Teilfelder von Seite ${prevPage.page} und den Resttext oben links auf Seite ${pageEntry.page} zu EINEM vollständigen Eintrag zusammen (als ersten Eintrag in der passenden Tabelle) und setze "fortsetzung_von_vorseite_uebernommen": true.
- FALL B (Fehlalarm – oben links beginnt eindeutig ein neuer Eintrag): Ignoriere diesen Überhang komplett, extrahiere normal alle Einträge von Seite ${pageEntry.page} und setze "fortsetzung_von_vorseite_uebernommen": false.`;
      }
    }

    const imageBase64 = fs.readFileSync(imagePath).toString('base64');
    const mimeType = imagePath.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';
    const meta = dbData.metadata || {};

    const prompt = `Du bist ein Experte für historische Genealogie, Paläografie (Kurrentschrift, Sütterlin, Kirchenlatein) und historische Kirchenbücher.
Analysiere diese Kirchenbuchseite (Seite ${pageEntry.page}) und extrahiere ALLE erkennbaren Einträge präzise in die vorgegebene JSON-Struktur.

BUCH-KONTEXT (aus Matricula):
- Pfarre/Ort: ${meta.pfarreOrt || 'Unbekannt'}
- Signatur: ${meta.signatur || dbData.bookName}
- Buchtyp: ${meta.buchtyp || 'Unbekannt (prüfe jeden Eintrag individuell)'}
- Zeitraum: ${meta.datumVon || '?'} bis ${meta.datumBis || '?'}
${prevDateContext}
${carryOverContext}

WICHTIGE REGELN:
1. Eine Seite kann gemischte Eintragsarten enthalten (z. B. Taufeinträge und Traueinträge auf derselben Seite). Entscheide für JEDEN einzelnen Eintrag individuell, ob er in "taufeintraege", "traueintraege" oder "todeseintraege" gehört.
2. DATUMSFORMAT: Gib jedes Datum zwingend im einheitlichen Format "TT.MM.JJJJ" zurück (z. B. "14.03.1842" mit führenden Nullen für Tag und Monat). Löse historische Monatsabkürzungen (7bris = 09, 8bris = 10, 9bris = 11, 10bris/Xbris = 12) direkt in Zahlen um.
3. Taufeinträge: Prüfe genau, ob neben dem Namen des Täuflings ein kleines Kreuz († oder +) für frühen Kindstod eingezeichnet ist -> setze dann "died_early": true, sonst false.
4. Todeseinträge: Der Ort ist oft nicht extra vermerkt – wenn kein Ort angegeben ist, lasse "ort" leer ("").
5. SEITENENDE UNTEN RECHTS (Unfertiger Eintrag): Falls ganz unten rechts am Ende der Seite ein Eintrag durch das Umblättern sichtbar abgeschnitten ist (z. B. nur der Bräutigam steht da, aber die Braut fehlt noch, oder der Satz bricht ab):
  - Nimm die bereits vorhandenen Felder trotzdem in die jeweilige Tabelle auf und markiere diesen letzten Eintrag mit "unvollstaendig": true (bei allen anderen Einträgen false).
  - Setze außerdem "hat_unfertigen_eintrag": true und fülle "unfertiger_eintrag" mit Typ ("taufe" | "trauung" | "tod"), den letzten 2-3 gelesenen Zeilen ("rohtext_ende") und den Teilfeldern als JSON-String ("teilfelder_json"), damit die nächste Seite ihn vervollständigen kann.
6. Erfinde keine Daten. Wenn ein Feld auf dem Scan nicht lesbar oder nicht vorhanden ist, gib einen leeren String "" zurück.`;

    const responseSchema = {
      type: 'OBJECT',
      properties: {
        fortsetzung_von_vorseite_uebernommen: { type: 'BOOLEAN' },
        hat_unfertigen_eintrag: { type: 'BOOLEAN' },
        unfertiger_eintrag: {
          type: 'OBJECT',
          properties: {
            typ: { type: 'STRING' },
            rohtext_ende: { type: 'STRING' },
            teilfelder_json: { type: 'STRING' }
          },
          required: ['typ', 'rohtext_ende', 'teilfelder_json']
        },
        taufeintraege: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              ort: { type: 'STRING' },
              datum: { type: 'STRING' },
              vorname: { type: 'STRING' },
              nachname: { type: 'STRING' },
              vatervorname: { type: 'STRING' },
              vaternachname: { type: 'STRING' },
              muttervorname: { type: 'STRING' },
              mutternachname: { type: 'STRING' },
              died_early: { type: 'BOOLEAN' },
              unvollstaendig: { type: 'BOOLEAN' }
            },
            required: ['ort', 'datum', 'vorname', 'nachname', 'vatervorname', 'vaternachname', 'muttervorname', 'mutternachname', 'died_early', 'unvollstaendig']
          }
        },
        traueintraege: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              ort: { type: 'STRING' },
              datum: { type: 'STRING' },
              braeutigam_vorname: { type: 'STRING' },
              braeutigam_nachname: { type: 'STRING' },
              braeutigam_vater_vorname: { type: 'STRING' },
              braeutigam_vater_nachname: { type: 'STRING' },
              braeutigam_mutter_vorname: { type: 'STRING' },
              braeutigam_mutter_nachname: { type: 'STRING' },
              braut_vorname: { type: 'STRING' },
              braut_nachname: { type: 'STRING' },
              braut_vater_vorname: { type: 'STRING' },
              braut_vater_nachname: { type: 'STRING' },
              braut_mutter_vorname: { type: 'STRING' },
              braut_mutter_nachname: { type: 'STRING' },
              unvollstaendig: { type: 'BOOLEAN' }
            },
            required: [
              'ort', 'datum',
              'braeutigam_vorname', 'braeutigam_nachname',
              'braeutigam_vater_vorname', 'braeutigam_vater_nachname',
              'braeutigam_mutter_vorname', 'braeutigam_mutter_nachname',
              'braut_vorname', 'braut_nachname',
              'braut_vater_vorname', 'braut_vater_nachname',
              'braut_mutter_vorname', 'braut_mutter_nachname',
              'unvollstaendig'
            ]
          }
        },
        todeseintraege: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              ort: { type: 'STRING' },
              datum: { type: 'STRING' },
              vorname: { type: 'STRING' },
              nachname: { type: 'STRING' },
              alter: { type: 'STRING' },
              unvollstaendig: { type: 'BOOLEAN' }
            },
            required: ['ort', 'datum', 'vorname', 'nachname', 'alter', 'unvollstaendig']
          }
        }
      },
      required: ['fortsetzung_von_vorseite_uebernommen', 'hat_unfertigen_eintrag', 'unfertiger_eintrag', 'taufeintraege', 'traueintraege', 'todeseintraege']
    };

    let transcription;
    let actualModelUsed = model;

    if (isMistral) {
      const mistralResult = await transcribeWithMistral({
        requestedModel: model,
        mistralKey: resolvedMistralKey,
        prompt,
        mimeType,
        imageBase64,
        responseSchema,
        buchtyp: meta.buchtyp
      });
      transcription = mistralResult.transcription;
      actualModelUsed = mistralResult.actualModelUsed;
    } else {
      const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(resolvedGeminiKey)}`;
      const apiRes = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: prompt },
                { inline_data: { mime_type: mimeType, data: imageBase64 } }
              ]
            }
          ],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: 'application/json',
            responseSchema
          }
        })
      });

      const apiJson = await apiRes.json();
      if (!apiRes.ok) {
        const msg = apiJson?.error?.message || `HTTP ${apiRes.status}`;
        return res.status(apiRes.status).json({ error: msg });
      }

      const rawContent = apiJson?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
      transcription = normalizeTranscriptionDates(parseModelJsonContent(rawContent));
    }

    let updatedPrevPage = null;
    if (transcription.fortsetzung_von_vorseite_uebernommen && prevPage && prevTransData) {
      const carryTyp = prevTransData.unfertiger_eintrag?.typ || '';
      let prevModified = false;

      if (prevPage.transcriptionsByModel?.[model]?.data) {
        if (removeCarryOverStubFromTranscription(prevPage.transcriptionsByModel[model].data, carryTyp)) {
          prevModified = true;
        }
      }
      if (prevPage.transcription && (prevPage.activeModel === model || !prevPage.activeModel)) {
        if (removeCarryOverStubFromTranscription(prevPage.transcription, carryTyp)) {
          prevModified = true;
        }
      }
      if (prevModified) {
        updatedPrevPage = prevPage;
      }
    }

    if (!pageEntry.transcriptionsByModel) {
      pageEntry.transcriptionsByModel = {};
    }
    if (pageEntry.transcription && Object.keys(pageEntry.transcriptionsByModel).length === 0) {
      const prevModel = pageEntry.activeModel || 'gemini-3.8-flash';
      pageEntry.transcriptionsByModel[prevModel] = {
        data: normalizeTranscriptionDates(pageEntry.transcription),
        transcribedAt: ''
      };
    }

    pageEntry.transcriptionsByModel[model] = {
      data: transcription,
      actualModelUsed,
      transcribedAt: new Date().toISOString()
    };
    pageEntry.transcription = transcription;
    pageEntry.activeModel = model;

    fs.writeFileSync(dbPath, JSON.stringify(dbData, null, 2), 'utf-8');
    generateOfflineViewer(bookDir, dbData);
    rebuildStandalonePersonDatabase();

    res.json({ status: 'ok', page: Number(page), model, actualModelUsed, transcription, updatedPrevPage });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/start', async (req, res) => {
  if (isRunning) {
    return res.status(400).json({ error: 'Ein Scraping-Vorgang läuft bereits.' });
  }

  const {
    url,
    startPage,
    endPage,
    delayMs = 800,
    concurrency = 4,
    format = 'jpg',
    crop = { top: 0, right: 300, bottom: 0, left: 300 },
    headless = true,
    skipExisting = true
  } = req.body;

  let parsed;
  try {
    parsed = parseMatriculaUrl(url);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  isRunning = true;
  stopRequested = false;
  res.json({ status: 'started', bookSlug: parsed.bookSlug });

  const bookDir = path.join(__dirname, 'downloads', parsed.bookSlug);
  const pagesDir = path.join(bookDir, 'pages');
  const dbPath = path.join(bookDir, 'database.json');
  fs.mkdirSync(pagesDir, { recursive: true });

  let dbData = {
    bookName: parsed.bookSlug,
    baseUrl: parsed.baseUrl,
    createdAt: new Date().toISOString(),
    metadata: {
      pfarreOrt: '',
      signatur: parsed.bookSlug,
      buchtyp: '',
      datumVon: '',
      datumBis: ''
    },
    pages: []
  };

  if (fs.existsSync(dbPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(dbPath, 'utf-8'));
      dbData = {
        ...dbData,
        ...existing,
        bookName: parsed.bookSlug,
        baseUrl: parsed.baseUrl,
        metadata: { ...dbData.metadata, ...(existing.metadata || {}) },
        pages: Array.isArray(existing.pages) ? existing.pages : []
      };
    } catch (e) {
      console.error('Konnte bestehende database.json nicht lesen:', e.message);
    }
  }

  let browser;
  const startTime = Date.now();

  try {
    const workerCount = Math.max(1, Math.min(10, parseInt(concurrency, 10) || 4));
    broadcast('log', { message: `Starte Browser (${workerCount} parallele Tabs) für ${parsed.bookSlug}...` });

    browser = await chromium.launch({ headless: Boolean(headless) });
    const context = await browser.newContext({
      viewport: { width: 1920, height: 1080 },
      deviceScaleFactor: 2
    });

    const firstPg = parseInt(startPage, 10) || parsed.startPg || 1;
    let maxPg = parseInt(endPage, 10) || 0;

    const initPage = await context.newPage();
    broadcast('log', { message: `Analysiere Buch-Metadaten & Seitenanzahl (?pg=${firstPg})...` });
    await initPage.goto(`${parsed.baseUrl}?pg=${firstPg}`, { waitUntil: 'networkidle', timeout: 45000 });

    try {
      const cookieBtn = initPage.locator('button:has-text("Akzeptieren"), button:has-text("Alle akzeptieren"), .cc-dismiss, .cc-allow').first();
      if (await cookieBtn.isVisible({ timeout: 2000 })) {
        await cookieBtn.click();
      }
    } catch (_) {}

    const extractedMeta = await initPage.evaluate(() => {
      const raw = {};
      document.querySelectorAll('table tr').forEach((tr) => {
        const cells = tr.querySelectorAll('th, td');
        if (cells.length >= 2) {
          const key = cells[0].innerText.replace(/\s+/g, ' ').trim();
          const val = cells[1].innerText.replace(/\s+/g, ' ').trim();
          if (key && val) raw[key.toLowerCase()] = val;
        }
      });
      document.querySelectorAll('dl').forEach((dl) => {
        const dts = dl.querySelectorAll('dt');
        const dds = dl.querySelectorAll('dd');
        dts.forEach((dt, i) => {
          if (dds[i]) {
            raw[dt.innerText.trim().toLowerCase()] = dds[i].innerText.trim();
          }
        });
      });

      const findVal = (keys) => {
        for (const k of Object.keys(raw)) {
          if (keys.some((target) => k.includes(target))) return raw[k];
        }
        return '';
      };

      return {
        pfarreOrt: findVal(['pfarre/ort', 'pfarre', 'ort']),
        signatur: findVal(['signatur']),
        buchtyp: findVal(['buchtyp', 'matrikeltyp']),
        datumVon: findVal(['datum von', 'beginn']),
        datumBis: findVal(['datum bis', 'ende'])
      };
    });

    dbData.metadata = {
      pfarreOrt: dbData.metadata.pfarreOrt || extractedMeta.pfarreOrt || '',
      signatur: dbData.metadata.signatur || extractedMeta.signatur || parsed.bookSlug,
      buchtyp: dbData.metadata.buchtyp || extractedMeta.buchtyp || '',
      datumVon: dbData.metadata.datumVon || extractedMeta.datumVon || '',
      datumBis: dbData.metadata.datumBis || extractedMeta.datumBis || ''
    };

    if (!maxPg) {
      maxPg = await initPage.evaluate(() => {
        let highest = 1;
        document.querySelectorAll('a[href*="pg="]').forEach((a) => {
          const match = a.href.match(/[?&]pg=(\d+)/);
          if (match) highest = Math.max(highest, parseInt(match[1], 10));
        });
        document.querySelectorAll('select option').forEach((opt) => {
          const val = parseInt(opt.value || opt.textContent.trim(), 10);
          if (!isNaN(val) && val < 5000) highest = Math.max(highest, val);
        });
        const bodyText = document.body.innerText;
        const m = bodyText.match(/(?:von|\/)\s*(\d{1,4})\b/i);
        if (m) highest = Math.max(highest, parseInt(m[1], 10));
        return highest;
      });
    }

    await initPage.close();

    const fullRange = [];
    for (let p = firstPg; p <= maxPg; p++) {
      fullRange.push(p);
    }

    let skippedCount = 0;
    const pageQueue = [];

    for (const p of fullRange) {
      const existingEntry = dbData.pages.find((item) => item.page === p);
      if (skipExisting && existingEntry) {
        const existingImgPath = path.join(bookDir, existingEntry.relativePath);
        if (fs.existsSync(existingImgPath)) {
          skippedCount++;
          continue;
        }
      }
      pageQueue.push(p);
    }

    fs.writeFileSync(dbPath, JSON.stringify(dbData, null, 2), 'utf-8');
    generateOfflineViewer(bookDir, dbData);

    let processedInRun = skippedCount;
    const totalTarget = fullRange.length;

    if (skippedCount > 0) {
      for (const p of fullRange) {
        const existingEntry = dbData.pages.find((item) => item.page === p);
        if (existingEntry) {
          broadcast('progress', {
            completed: processedInRun,
            total: totalTarget,
            elapsedSec: '0.0',
            bookSlug: parsed.bookSlug,
            imageUrl: `/downloads/${parsed.bookSlug}/${existingEntry.relativePath}`,
            pageEntry: existingEntry
          });
        }
      }
    }

    if (pageQueue.length === 0) {
      rebuildStandalonePersonDatabase();
      broadcast('done', {
        bookSlug: parsed.bookSlug,
        totalCaptured: dbData.pages.length,
        totalSec: '0.0',
        viewerUrl: `/downloads/${parsed.bookSlug}/index.html`
      });
      return;
    }

    let queueIdx = 0;
    let reachedEnd = false;
    const activeWorkers = Math.min(workerCount, pageQueue.length);

    broadcast('log', {
      message: `Buchtyp: "${dbData.metadata.buchtyp || 'k.A.'}" · Lade ${pageQueue.length} neue Seiten (${skippedCount} vorhandene übersprungen)...`
    });

    const runWorker = async () => {
      const page = await context.newPage();
      try {
        while (!stopRequested && !reachedEnd) {
          const myIdx = queueIdx++;
          if (myIdx >= pageQueue.length) break;

          const currentPg = pageQueue[myIdx];
          const targetUrl = `${parsed.baseUrl}?pg=${currentPg}`;

          await page.goto(targetUrl, { waitUntil: 'networkidle', timeout: 45000 }).catch(() => {});

          if (stopRequested || reachedEnd) break;

          const actualUrl = page.url();
          if (currentPg > 1 && actualUrl.includes('pg=1') && !actualUrl.includes(`pg=${currentPg}`)) {
            reachedEnd = true;
            broadcast('log', { message: `Ende des Buches vor Seite ${currentPg} erreicht.` });
            break;
          }

          const viewer = page.locator('.ol-viewport, canvas').first();
          await viewer.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
          await page.waitForTimeout(Number(delayMs));

          await page.addStyleTag({
            content: `
              .ol-control, .ol-zoom, .ol-attribution, .ol-rotate,
              header, nav, footer, .navbar, .cookie-banner, [id*="cookie"], [class*="cookie"] {
                opacity: 0 !important;
                pointer-events: none !important;
              }
            `
          });

          const box = await viewer.boundingBox();
          if (!box || box.width < 50 || box.height < 50) {
            broadcast('log', { message: `Warnung: Viewer auf Seite ${currentPg} nicht gefunden.` });
            continue;
          }

          const clipX = Math.max(0, box.x + (Number(crop.left) || 0));
          const clipY = Math.max(0, box.y + (Number(crop.top) || 0));
          const clipW = Math.max(50, box.width - (Number(crop.left) || 0) - (Number(crop.right) || 0));
          const clipH = Math.max(50, box.height - (Number(crop.top) || 0) - (Number(crop.bottom) || 0));

          const ext = format === 'png' ? 'png' : 'jpg';
          const fileName = `page_${String(currentPg).padStart(4, '0')}.${ext}`;
          const filePath = path.join(pagesDir, fileName);

          await page.screenshot({
            path: filePath,
            type: ext === 'png' ? 'png' : 'jpeg',
            quality: ext === 'jpg' ? 92 : undefined,
            clip: { x: clipX, y: clipY, width: clipW, height: clipH }
          });

          const stats = fs.statSync(filePath);
          const existingIdx = dbData.pages.findIndex((item) => item.page === currentPg);
          const existingPage = existingIdx !== -1 ? dbData.pages[existingIdx] : {};

          const pageEntry = {
            ...existingPage,
            page: currentPg,
            fileName,
            relativePath: `pages/${fileName}`,
            sourceUrl: targetUrl,
            width: Math.round(clipW * 2),
            height: Math.round(clipH * 2),
            sizeKB: Math.round(stats.size / 1024),
            capturedAt: new Date().toISOString()
          };

          if (existingIdx !== -1) {
            dbData.pages[existingIdx] = pageEntry;
          } else {
            dbData.pages.push(pageEntry);
          }
          dbData.pages.sort((a, b) => a.page - b.page);

          fs.writeFileSync(dbPath, JSON.stringify(dbData, null, 2), 'utf-8');
          generateOfflineViewer(bookDir, dbData);

          processedInRun++;
          const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
          broadcast('progress', {
            completed: Math.min(totalTarget, processedInRun),
            total: totalTarget,
            elapsedSec,
            bookSlug: parsed.bookSlug,
            imageUrl: `/downloads/${parsed.bookSlug}/pages/${fileName}`,
            pageEntry
          });
        }
      } finally {
        await page.close().catch(() => {});
      }
    };

    const workers = [];
    for (let i = 0; i < activeWorkers; i++) {
      workers.push(runWorker());
    }
    await Promise.all(workers);

    rebuildStandalonePersonDatabase();

    const totalSec = ((Date.now() - startTime) / 1000).toFixed(1);
    broadcast('done', {
      bookSlug: parsed.bookSlug,
      totalCaptured: dbData.pages.length,
      totalSec,
      viewerUrl: `/downloads/${parsed.bookSlug}/index.html`
    });
  } catch (err) {
    broadcast('error', { message: err.message });
  } finally {
    if (browser) await browser.close();
    isRunning = false;
  }
});

app.post('/api/stop', (req, res) => {
  stopRequested = true;
  res.json({ status: 'stopping' });
});

require('./finder/routes')(app);

app.listen(PORT, process.env.HOST || '127.0.0.1', () => {
  console.log(`Matricula Scraper & KI-Viewer läuft auf: http://localhost:${PORT}`);
});
