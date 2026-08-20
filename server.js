#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const http = require('http');

const PORT = process.env.PORT || 3456;
const SETTINGS_PATH = process.env.HOME + '/.claude/settings.json';
const HTML_PATH = path.join(__dirname, 'index.html');
const DATA_FILE = path.join(__dirname, 'data.json');
const STATIC_FILES = {
  '/manifest.json': { file: 'manifest.json', type: 'application/manifest+json; charset=utf-8' },
  '/sw.js': { file: 'sw.js', type: 'application/javascript; charset=utf-8', noCache: true },
  '/icon-192.png': { file: 'icon-192.png', type: 'image/png' },
  '/icon-512.png': { file: 'icon-512.png', type: 'image/png' },
  '/apple-touch-icon.png': { file: 'apple-touch-icon.png', type: 'image/png' },
  '/favicon.ico': { file: 'icon-192.png', type: 'image/png' }
};

// ==================== DATA FILE BACKUP ====================
function readDataFile() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf-8');
      return JSON.parse(raw);
    }
  } catch (e) {
    console.error('  \x1b[31m✗\x1b[0m 读取备份文件失败:', e.message);
  }
  return {};
}

function writeDataFile(data) {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf-8');
    return true;
  } catch (e) {
    console.error('  \x1b[31m✗\x1b[0m 写入备份文件失败:', e.message);
    return false;
  }
}

// Merge incoming entries with existing backup — later updatedAt wins
function mergeEntries(existing, incoming) {
  var merged = JSON.parse(JSON.stringify(existing));
  var changed = false;
  Object.keys(incoming).forEach(function(k) {
    var inc = incoming[k];
    var ext = merged[k];
    if (!ext || (inc.updatedAt && (!ext.updatedAt || inc.updatedAt >= ext.updatedAt))) {
      merged[k] = inc;
      changed = true;
    }
  });
  return { merged: merged, changed: changed };
}

function loadClaudeConfig() {
  // Prefer environment variables (used on cloud server)
  if (process.env.ANTHROPIC_API_KEY) {
    return {
      apiKey: process.env.ANTHROPIC_API_KEY || '',
      baseUrl: process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
      model: process.env.ANTHROPIC_MODEL || ''
    };
  }
  // Fallback: local Claude settings.json
  try {
    const data = fs.readFileSync(SETTINGS_PATH, 'utf-8');
    const config = JSON.parse(data);
    const env = config.env || {};
    return {
      apiKey: env.ANTHROPIC_AUTH_TOKEN || '',
      baseUrl: env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
      model: env.ANTHROPIC_MODEL || ''
    };
  } catch (e) {
    return { apiKey: '', baseUrl: 'https://api.anthropic.com', model: '' };
  }
}

const server = http.createServer((req, res) => {
  // CORS headers for API
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  };

  // OPTIONS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders);
    res.end();
    return;
  }

  // GET /api/entries — return backup data
  if (req.url === '/api/entries' && req.method === 'GET') {
    const data = readDataFile();
    res.writeHead(200, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, corsHeaders));
    res.end(JSON.stringify(data));
    return;
  }

  // POST /api/entries — merge & save
  if (req.url === '/api/entries' && req.method === 'POST') {
    var body = '';
    req.on('data', function(chunk) { body += chunk; });
    req.on('end', function() {
      try {
        var incoming = JSON.parse(body);
        var existing = readDataFile();
        var result = mergeEntries(existing, incoming);
        if (result.changed) {
          var ok = writeDataFile(result.merged);
          res.writeHead(200, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, corsHeaders));
          res.end(JSON.stringify({ ok: ok, merged: true, count: Object.keys(result.merged).length }));
          console.log('  \x1b[32m✓\x1b[0m 备份已更新 (' + Object.keys(result.merged).length + ' 条记录)');
        } else {
          res.writeHead(200, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, corsHeaders));
          res.end(JSON.stringify({ ok: true, merged: false, count: Object.keys(result.merged).length }));
        }
      } catch (e) {
        res.writeHead(400, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, corsHeaders));
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  if (req.url === '/') {
    const config = loadClaudeConfig();
    let html = fs.readFileSync(HTML_PATH, 'utf-8');

    const apiUrl = config.baseUrl.replace(/\/+$/, '') + '/v1/messages';
    const model = config.model || 'claude-sonnet-4-20250514';

    // Inject config into localStorage on page load
    // Always update URL/model even if key unchanged (fix stale config)
    const injectScript = '<script>\n' +
      '(function(){\n' +
      '  var k = ' + JSON.stringify(config.apiKey) + ';\n' +
      '  var u = ' + JSON.stringify(apiUrl) + ';\n' +
      '  var m = ' + JSON.stringify(model) + ';\n' +
      '  if (k && k.length > 8) {\n' +
      '    if (localStorage.getItem("anthropic_api_key") !== k) {\n' +
      '      localStorage.setItem("anthropic_api_key", k);\n' +
      '      localStorage.setItem("anthropic_key_source", "claude_settings");\n' +
      '    }\n' +
      '    if (localStorage.getItem("anthropic_api_url") !== u) {\n' +
      '      localStorage.setItem("anthropic_api_url", u);\n' +
      '    }\n' +
      '    if (localStorage.getItem("anthropic_model") !== m) {\n' +
      '      localStorage.setItem("anthropic_model", m);\n' +
      '    }\n' +
      '  }\n' +
      '})();\n' +
      '</script>\n';

    html = html.replace('</head>', injectScript + '</head>');

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  }
  else if (req.url === '/api/config') {
    const config = loadClaudeConfig();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({
      keyAvailable: !!config.apiKey,
      baseUrl: config.baseUrl,
      model: config.model
    }));
  }
  else if (STATIC_FILES[req.url]) {
    const s = STATIC_FILES[req.url];
    try {
      const data = fs.readFileSync(path.join(__dirname, s.file));
      const headers = { 'Content-Type': s.type };
      if (s.noCache) headers['Cache-Control'] = 'no-cache';
      res.writeHead(200, headers);
      res.end(data);
    } catch (e) {
      res.writeHead(404);
      res.end('Not Found');
    }
  }
  else {
    res.writeHead(404);
    res.end('Not Found');
  }
});

server.listen(PORT, () => {
  console.log('');
  console.log('  ' + '\x1b[33m' + '★' + '\x1b[0m 睡前三问 \xb7 9.5 \x1b[90m- 日记服务器\x1b[0m');
  console.log('');
  const config = loadClaudeConfig();
  if (config.apiKey) {
    console.log('  \x1b[32m✓\x1b[0m 已自动读取 Claude 配置');
    console.log('  \x1b[90m  → ' + config.baseUrl + '\x1b[0m');
    console.log('  \x1b[90m  → Model: ' + (config.model || 'claude-sonnet-4-20250514') + '\x1b[0m');
    console.log('  \x1b[90m  → Key: ' + config.apiKey.slice(0,8) + '...\x1b[0m');
  } else {
    console.log('  \x1b[33m!\x1b[0m 未找到 API Key（检查 ~/.claude/settings.json 中的 ANTHROPIC_AUTH_TOKEN）');
  }
  // Backup file status
  const backup = readDataFile();
  const backupCount = Object.keys(backup).length;
  if (backupCount > 0) {
    console.log('  \x1b[32m✓\x1b[0m 备份文件: data.json (' + backupCount + ' 条记录)');
  } else {
    console.log('  \x1b[90m◌\x1b[0m 备份文件: 尚无记录');
  }
  console.log('');
  console.log('  \x1b[1m  http://localhost:' + PORT + '\x1b[0m');
  console.log('');
  console.log('  \x1b[90m  手机：http://<本机IP>:' + PORT + '\x1b[0m');
  console.log('  \x1b[90m  Ctrl+C 停止\x1b[0m');
  console.log('');
});
