const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { URL } = require('url');
const crypto = require('crypto');

const PORT = 3000;
const ROOT = __dirname;

const DIRS = {
  uploads: path.join(ROOT, 'uploads'),
  processed: path.join(ROOT, 'processed'),
  base: path.join(ROOT, 'documentos_base'),
  baseOriginal: path.join(ROOT, 'documentos_base_originales'),
  trashBase: path.join(ROOT, 'papelera', 'documentos_base'),
  trashBaseOriginal: path.join(ROOT, 'papelera', 'documentos_base_originales'),
  trashAnalysis: path.join(ROOT, 'papelera', 'analisis'),
  data: path.join(ROOT, 'data')
};

const files = {
  bases: path.join(ROOT, 'bases.json'),
  history: path.join(ROOT, 'historial.json'),
  trash: path.join(ROOT, 'papelera.json'),
  auth: path.join(DIRS.data, 'auth.json'),
  config: path.join(DIRS.data, 'config.json')
};

Object.values(DIRS).forEach(d => fs.mkdirSync(d, { recursive: true }));

const allowed = ['.txt', '.pdf', '.docx', '.png', '.jpg', '.jpeg', '.bmp', '.tiff'];

function send(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization'
  });
  res.end(JSON.stringify(data));
}

function readJSON(f, fallback) {
  try {
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : fallback;
  } catch {
    return fallback;
  }
}

function saveJSON(f, data) {
  fs.writeFileSync(f, JSON.stringify(data, null, 2), 'utf8');
}

function id() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

function safeName(n) {
  return path.basename(n || 'archivo').replace(/[^a-zA-Z0-9._-]/g, '_');
}

function extName(n) {
  return path.extname(n || '').toLowerCase();
}

function execAsync(cmd, args) {
  return new Promise((resolve, reject) =>
    execFile(cmd, args, { maxBuffer: 1024 * 1024 * 50 }, (err, stdout, stderr) =>
      err ? reject({ err, stdout, stderr }) : resolve({ stdout, stderr })
    )
  );
}

function bodyBuffer(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function jsonBody(req) {
  const buf = await bodyBuffer(req);

  if (!buf.length) {
    return {};
  }

  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new Error('El cuerpo JSON no es válido');
  }
}

const sessions = new Map();
const SESSION_MS = 12 * 60 * 60 * 1000;
const LOCK_SECONDS = 28;
const MAX_LOGIN_ATTEMPTS = 3;
const tones = ['violet', 'blue', 'green', 'orange', 'pink'];

function defaultConfig() {
  return { appName: 'PlagioScan AI', tone: 'violet' };
}

function getConfig() {
  const cfg = readJSON(files.config, defaultConfig());
  return {
    appName: typeof cfg.appName === 'string' && cfg.appName.trim()
      ? cfg.appName.trim().slice(0, 40)
      : defaultConfig().appName,
    tone: tones.includes(cfg.tone) ? cfg.tone : defaultConfig().tone
  };
}

function getAuth() {
  const auth = readJSON(files.auth, {});
  return auth && auth.username && auth.passwordHash && auth.passwordSalt ? auth : null;
}

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}

function safeEqualHex(a, b) {
  try {
    const ab = Buffer.from(a, 'hex');
    const bb = Buffer.from(b, 'hex');
    return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
  } catch {
    return false;
  }
}

function bearerToken(req) {
  const value = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(value);
  return match ? match[1] : '';
}

function activeSession(req) {
  const token = bearerToken(req);
  const session = sessions.get(token);

  if (!session) {
    return null;
  }

  if (session.expiresAt <= Date.now()) {
    sessions.delete(token);
    return null;
  }

  session.expiresAt = Date.now() + SESSION_MS;
  return { token, ...session };
}

function requireAuth(req, res) {
  const session = activeSession(req);

  if (!session) {
    send(res, 401, { error: 'Sesión no válida. Inicia sesión nuevamente.' });
    return null;
  }

  return session;
}

function publicUser(auth) {
  return {
    username: auth.username,
    googleEmail: auth.googleEmail || '',
    createdAt: auth.createdAt || null
  };
}

async function setupAccount(req, res) {
  if (getAuth()) {
    return send(res, 409, { error: 'La cuenta principal ya fue creada.' });
  }

  const body = await jsonBody(req);
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  const googleEmail = String(body.googleEmail || '').trim().toLowerCase();

  if (username.length < 3 || username.length > 30) {
    return send(res, 400, { error: 'El usuario debe tener entre 3 y 30 caracteres.' });
  }

  if (password.length < 6) {
    return send(res, 400, { error: 'La contraseña debe tener al menos 6 caracteres.' });
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(googleEmail)) {
    return send(res, 400, { error: 'Ingresa una cuenta de Google con formato válido.' });
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const auth = {
    username,
    googleEmail,
    passwordSalt: salt,
    passwordHash: hashPassword(password, salt),
    failedAttempts: 0,
    lockUntil: 0,
    createdAt: new Date().toISOString()
  };

  saveJSON(files.auth, auth);
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { username, expiresAt: Date.now() + SESSION_MS });

  return send(res, 201, {
    ok: true,
    token,
    user: publicUser(auth),
    config: getConfig()
  });
}

async function login(req, res) {
  const auth = getAuth();

  if (!auth) {
    return send(res, 428, { error: 'Primero debes crear la cuenta principal.', setupRequired: true });
  }

  const now = Date.now();
  const lockUntil = Number(auth.lockUntil || 0);

  if (lockUntil > now) {
    return send(res, 423, {
      error: 'Cuenta bloqueada temporalmente.',
      locked: true,
      remainingSeconds: Math.max(1, Math.ceil((lockUntil - now) / 1000))
    });
  }

  if (lockUntil && lockUntil <= now) {
    auth.lockUntil = 0;
    auth.failedAttempts = 0;
    saveJSON(files.auth, auth);
  }

  const body = await jsonBody(req);
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  const hash = hashPassword(password, auth.passwordSalt);
  const valid = username === auth.username && safeEqualHex(hash, auth.passwordHash);

  if (!valid) {
    auth.failedAttempts = Number(auth.failedAttempts || 0) + 1;

    if (auth.failedAttempts >= MAX_LOGIN_ATTEMPTS) {
      auth.failedAttempts = 0;
      auth.lockUntil = Date.now() + LOCK_SECONDS * 1000;
      saveJSON(files.auth, auth);

      return send(res, 423, {
        error: 'Has alcanzado el límite de intentos.',
        locked: true,
        remainingSeconds: LOCK_SECONDS
      });
    }

    saveJSON(files.auth, auth);
    return send(res, 401, {
      error: 'Usuario o contraseña incorrectos.',
      attemptsRemaining: MAX_LOGIN_ATTEMPTS - auth.failedAttempts
    });
  }

  auth.failedAttempts = 0;
  auth.lockUntil = 0;
  saveJSON(files.auth, auth);

  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { username: auth.username, expiresAt: Date.now() + SESSION_MS });

  return send(res, 200, {
    ok: true,
    token,
    user: publicUser(auth),
    config: getConfig()
  });
}

function logout(req, res) {
  const token = bearerToken(req);
  if (token) sessions.delete(token);
  return send(res, 200, { ok: true });
}

async function updateConfig(req, res) {
  const body = await jsonBody(req);
  const current = getConfig();
  const appName = String(body.appName ?? current.appName).trim();
  const tone = String(body.tone ?? current.tone);

  if (appName.length < 2 || appName.length > 40) {
    return send(res, 400, { error: 'El nombre del programa debe tener entre 2 y 40 caracteres.' });
  }

  if (!tones.includes(tone)) {
    return send(res, 400, { error: 'El tono seleccionado no es válido.' });
  }

  const config = { appName, tone };
  saveJSON(files.config, config);
  return send(res, 200, config);
}

function parseMultipart(buf, contentType) {
  const m = /boundary=(?:(?:"([^"]+)")|([^;]+))/i.exec(contentType || '');

  if (!m) {
    throw new Error('No se encontró boundary multipart');
  }

  const boundary = Buffer.from('--' + (m[1] || m[2]));
  const parts = [];

  let start = buf.indexOf(boundary);

  while (start !== -1) {
    start += boundary.length;

    if (buf[start] === 45 && buf[start + 1] === 45) {
      break;
    }

    if (buf[start] === 13 && buf[start + 1] === 10) {
      start += 2;
    }

    const headerEnd = buf.indexOf(Buffer.from('\r\n\r\n'), start);

    if (headerEnd === -1) {
      break;
    }

    const header = buf.slice(start, headerEnd).toString('utf8');
    const dataStart = headerEnd + 4;
    const next = buf.indexOf(boundary, dataStart);

    if (next === -1) {
      break;
    }

    const dataEnd = next - 2;
    const content = buf.slice(dataStart, Math.max(dataStart, dataEnd));

    const name = /name="([^"]+)"/.exec(header)?.[1];
    const filename = /filename="([^"]*)"/.exec(header)?.[1];

    parts.push({ name, filename, content, header });

    start = next;
  }

  return parts;
}

async function receiveFile(req, field = 'documento') {
  const buf = await bodyBuffer(req);
  const parts = parseMultipart(buf, req.headers['content-type']);

  const part = parts.find(p => p.name === field && p.filename);

  if (!part) {
    throw new Error('No se recibió archivo');
  }

  const original = safeName(part.filename);
  const ext = extName(original);

  if (!allowed.includes(ext)) {
    throw new Error('Formato no permitido. Usa TXT, PDF, DOCX o imagen.');
  }

  const filename = `${Date.now()}-${original}`;
  const dest = path.join(DIRS.uploads, filename);

  fs.writeFileSync(dest, part.content);

  return {
    original,
    ext,
    path: dest,
    filename,
    size: part.content.length
  };
}

async function extract(filePath) {
  const { stdout, stderr } = await execAsync('python3', [
    path.join(ROOT, 'document_processor.py'),
    filePath
  ]);

  let data;

  try {
    data = JSON.parse(stdout);
  } catch {
    throw new Error('El procesador no devolvió JSON. ' + stderr);
  }

  if (data.error) {
    throw new Error(data.error);
  }

  return data;
}

async function runCpp(txtPath) {
  const bin = path.join(ROOT, 'cpp-engine', 'plagio');
  const { stdout } = await execAsync(bin, [txtPath, DIRS.base]);

  const data = JSON.parse(stdout);

  if (data.error) {
    throw new Error(data.error);
  }

  return data;
}

function listActiveBases() {
  return readJSON(files.bases, []).filter(x => !x.deleted);
}

function stats() {
  const hist = readJSON(files.history, []).filter(x => !x.deleted);

  const risk = {
    Bajo: 0,
    Moderado: 0,
    Alto: 0,
    Crítico: 0
  };

  const types = {};

  for (const h of hist) {
    if (risk[h.nivelRiesgo] !== undefined) {
      risk[h.nivelRiesgo]++;
    }

    const t = h.tipoDocumento || 'OTRO';
    types[t] = (types[t] || 0) + 1;
  }

  const avg = hist.length
    ? hist.reduce((a, b) => a + Number(b.resultadoGeneral || 0), 0) / hist.length
    : 0;

  return {
    resumen: {
      totalAnalizados: hist.length,
      promedioSimilitud: Number(avg.toFixed(2)),
      criticos: risk['Crítico'],
      riesgo: risk,
      tipos: types
    },
    historial: hist.slice(0, 10),
    bases: listActiveBases().length
  };
}

/*
  FUNCIÓN CORREGIDA:
  Antes usaba solo fs.renameSync().
  En Docker puede salir el error EXDEV cuando se mueve entre volúmenes.
  Ahora primero intenta mover; si falla por EXDEV, copia y luego borra.
*/
function moveIfExists(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });

  if (fs.existsSync(from)) {
    try {
      fs.renameSync(from, to);
    } catch (err) {
      if (err.code === 'EXDEV') {
        fs.copyFileSync(from, to);
        fs.unlinkSync(from);
      } else {
        throw err;
      }
    }
  }
}

async function uploadBase(req, res) {
  const f = await receiveFile(req);
  const extraction = await extract(f.path);

  if (!extraction.extracted_text || !extraction.extracted_text.trim()) {
    throw new Error('No se pudo extraer texto útil del documento base.');
  }

  const itemId = id();
  const originalPath = path.join(DIRS.baseOriginal, `${itemId}-${f.original}`);

  moveIfExists(f.path, originalPath);

  const processedName = `${itemId}-${path.parse(f.original).name}.txt`;
  const processedPath = path.join(DIRS.base, processedName);

  fs.writeFileSync(processedPath, extraction.extracted_text, 'utf8');

  const bases = readJSON(files.bases, []);

  const item = {
    id: itemId,
    nombre: f.original,
    tipo: f.ext.replace('.', '').toUpperCase(),
    fecha: new Date().toISOString(),
    processedName,
    originalName: path.basename(originalPath),
    palabras: extraction.metadata.palabras_extraidas || 0,
    visual: extraction.metadata,
    deleted: false
  };

  bases.unshift(item);
  saveJSON(files.bases, bases);

  send(res, 200, {
    ok: true,
    documento: item
  });
}

async function analyze(req, res) {
  const f = await receiveFile(req);
  const extraction = await extract(f.path);

  if (!extraction.extracted_text || !extraction.extracted_text.trim()) {
    throw new Error('No se pudo extraer texto útil del archivo analizado.');
  }

  const txt = path.join(DIRS.processed, `${Date.now()}-analisis.txt`);

  fs.writeFileSync(txt, extraction.extracted_text, 'utf8');

  const result = await runCpp(txt);

  try {
    fs.unlinkSync(txt);
  } catch {}

  const hist = readJSON(files.history, []);

  const h = {
    id: id(),
    fecha: new Date().toISOString(),
    documento: f.original,
    tipoDocumento: f.ext.replace('.', '').toUpperCase(),
    resultadoGeneral: result.resultadoGeneral,
    nivelRiesgo: result.nivelRiesgo,
    motor: result.motor,
    visual: extraction.metadata,
    comparaciones: result.comparaciones,
    deleted: false
  };

  hist.unshift(h);
  saveJSON(files.history, hist);

  result.documentoAnalizado = f.original;
  result.tipoDocumento = h.tipoDocumento;
  result.visual = extraction.metadata;
  result.id = h.id;
  result.resumenSistema = stats().resumen;

  send(res, 200, result);
}

function deleteBase(req, res, idv) {
  const bases = readJSON(files.bases, []);
  const item = bases.find(x => x.id === idv);

  if (!item) {
    return send(res, 404, { error: 'Base no encontrada' });
  }

  item.deleted = true;
  item.deletedAt = new Date().toISOString();

  moveIfExists(
    path.join(DIRS.base, item.processedName),
    path.join(DIRS.trashBase, item.processedName)
  );

  moveIfExists(
    path.join(DIRS.baseOriginal, item.originalName),
    path.join(DIRS.trashBaseOriginal, item.originalName)
  );

  saveJSON(files.bases, bases);

  send(res, 200, { ok: true });
}

function restoreBase(req, res, idv) {
  const bases = readJSON(files.bases, []);
  const item = bases.find(x => x.id === idv);

  if (!item) {
    return send(res, 404, { error: 'Base no encontrada' });
  }

  item.deleted = false;
  delete item.deletedAt;

  moveIfExists(
    path.join(DIRS.trashBase, item.processedName),
    path.join(DIRS.base, item.processedName)
  );

  moveIfExists(
    path.join(DIRS.trashBaseOriginal, item.originalName),
    path.join(DIRS.baseOriginal, item.originalName)
  );

  saveJSON(files.bases, bases);

  send(res, 200, { ok: true });
}

function deleteAnalysis(req, res, idv) {
  const hist = readJSON(files.history, []);
  const h = hist.find(x => x.id === idv);

  if (!h) {
    return send(res, 404, { error: 'Análisis no encontrado' });
  }

  h.deleted = true;
  h.deletedAt = new Date().toISOString();

  saveJSON(files.history, hist);

  send(res, 200, { ok: true });
}

function restoreAnalysis(req, res, idv) {
  const hist = readJSON(files.history, []);
  const h = hist.find(x => x.id === idv);

  if (!h) {
    return send(res, 404, { error: 'Análisis no encontrado' });
  }

  h.deleted = false;
  delete h.deletedAt;

  saveJSON(files.history, hist);

  send(res, 200, { ok: true });
}

function emptyItem(req, res, type, idv) {
  if (type === 'base') {
    let bases = readJSON(files.bases, []);
    const item = bases.find(x => x.id === idv);

    if (item) {
      try {
        fs.unlinkSync(path.join(DIRS.trashBase, item.processedName));
      } catch {}

      try {
        fs.unlinkSync(path.join(DIRS.trashBaseOriginal, item.originalName));
      } catch {}
    }

    bases = bases.filter(x => x.id !== idv);
    saveJSON(files.bases, bases);

    return send(res, 200, { ok: true });
  }

  if (type === 'analisis') {
    let hist = readJSON(files.history, []);
    hist = hist.filter(x => x.id !== idv);
    saveJSON(files.history, hist);

    return send(res, 200, { ok: true });
  }

  send(res, 400, { error: 'Tipo no válido' });
}

async function router(req, res) {
  if (req.method === 'OPTIONS') {
    return send(res, 200, { ok: true });
  }

  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;

  try {
    if (req.method === 'GET' && p === '/api/health') {
      return send(res, 200, {
        estado: 'activo',
        nombre: `${getConfig().appName} Backend`
      });
    }

    if (req.method === 'GET' && p === '/api/auth/status') {
      const auth = getAuth();
      const remainingSeconds = auth && Number(auth.lockUntil || 0) > Date.now()
        ? Math.max(1, Math.ceil((Number(auth.lockUntil) - Date.now()) / 1000))
        : 0;

      return send(res, 200, {
        setupRequired: !auth,
        locked: remainingSeconds > 0,
        remainingSeconds,
        config: getConfig()
      });
    }

    if (req.method === 'POST' && p === '/api/auth/setup') {
      return await setupAccount(req, res);
    }

    if (req.method === 'POST' && p === '/api/auth/login') {
      return await login(req, res);
    }

    if (req.method === 'POST' && p === '/api/auth/logout') {
      return logout(req, res);
    }
    if (req.method === 'GET' && p === '/') {
      return send(res, 200, {
        nombre: `${getConfig().appName} Backend`,
        estado: 'activo',
        sinDependenciasNode: true,
        formatos: allowed
      });
    }

    if (p.startsWith('/api/')) {
      const session = requireAuth(req, res);
      if (!session) return;
    }

    if (req.method === 'GET' && p === '/api/auth/me') {
      const auth = getAuth();
      return send(res, 200, { user: publicUser(auth), config: getConfig() });
    }

    if (req.method === 'GET' && p === '/api/config') {
      return send(res, 200, getConfig());
    }

    if (req.method === 'PUT' && p === '/api/config') {
      return await updateConfig(req, res);
    }

    if (req.method === 'GET' && p === '/api/documentos-base') {
      return send(res, 200, listActiveBases());
    }

    if (req.method === 'POST' && p === '/api/documentos-base') {
      return await uploadBase(req, res);
    }

    let m;

    if ((m = /^\/api\/documentos-base\/([^/]+)$/.exec(p)) && req.method === 'DELETE') {
      return deleteBase(req, res, m[1]);
    }

    if ((m = /^\/api\/documentos-base\/([^/]+)\/restaurar$/.exec(p)) && req.method === 'POST') {
      return restoreBase(req, res, m[1]);
    }

    if (req.method === 'POST' && p === '/api/analizar') {
      return await analyze(req, res);
    }

    if (req.method === 'GET' && p === '/api/historial') {
      return send(res, 200, readJSON(files.history, []).filter(x => !x.deleted));
    }

    if ((m = /^\/api\/historial\/([^/]+)$/.exec(p)) && req.method === 'DELETE') {
      return deleteAnalysis(req, res, m[1]);
    }

    if ((m = /^\/api\/historial\/([^/]+)\/restaurar$/.exec(p)) && req.method === 'POST') {
      return restoreAnalysis(req, res, m[1]);
    }

    if (req.method === 'GET' && p === '/api/estadisticas') {
      return send(res, 200, stats());
    }

    if (req.method === 'GET' && p === '/api/papelera') {
      return send(res, 200, {
        bases: readJSON(files.bases, []).filter(x => x.deleted),
        analisis: readJSON(files.history, []).filter(x => x.deleted)
      });
    }

    if (req.method === 'GET' && p === '/api/analisis-borrados') {
      return send(res, 200, readJSON(files.history, []).filter(x => x.deleted));
    }

    if ((m = /^\/api\/papelera\/(base|analisis)\/([^/]+)\/restaurar$/.exec(p)) && req.method === 'POST') {
      return m[1] === 'base'
        ? restoreBase(req, res, m[2])
        : restoreAnalysis(req, res, m[2]);
    }

    if ((m = /^\/api\/papelera\/(base|analisis)\/([^/]+)$/.exec(p)) && req.method === 'DELETE') {
      return emptyItem(req, res, m[1], m[2]);
    }

    return send(res, 404, { error: 'Ruta no encontrada' });

  } catch (e) {
    console.error(e);
    return send(res, 500, {
      error: e.message || 'Error interno'
    });
  }
}

http.createServer(router).listen(PORT, () => {
  console.log(`PlagioScan backend activo en http://localhost:${PORT}`);
});
