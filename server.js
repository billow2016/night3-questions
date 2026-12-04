#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 3456;
const SETTINGS_PATH = process.env.HOME + '/.claude/settings.json';
const HTML_PATH = path.join(__dirname, 'index.html');
const USERS_FILE = path.join(__dirname, 'users.json');
const AI_CONFIG_FILE = path.join(__dirname, 'ai-key.json'); // 页面内主人改的 Key（覆盖 config.env，免重启）
const SESSION_TTL = 30 * 24 * 3600 * 1000; // 会话有效期 30 天
const sessions = new Map(); // token -> { phone, admin, expires }
const STATIC_FILES = {
  '/manifest.json': { file: 'manifest.json', type: 'application/manifest+json; charset=utf-8' },
  '/sw.js': { file: 'sw.js', type: 'application/javascript; charset=utf-8', noCache: true },
  '/icon-192.png': { file: 'icon-192.png', type: 'image/png' },
  '/icon-512.png': { file: 'icon-512.png', type: 'image/png' },
  '/apple-touch-icon.png': { file: 'apple-touch-icon.png', type: 'image/png' },
  '/favicon.ico': { file: 'icon-192.png', type: 'image/png' }
};

// ==================== DATA FILE BACKUP ====================
function dataFileFor(phone) {
  return path.join(__dirname, 'data_' + phone + '.json');
}

function readDataFile(phone) {
  try {
    var file = dataFileFor(phone);
    if (fs.existsSync(file)) {
      const raw = fs.readFileSync(file, 'utf-8');
      return JSON.parse(raw);
    }
  } catch (e) {
    console.error('  \x1b[31m✗\x1b[0m 读取备份文件失败:', e.message);
  }
  return {};
}

function writeDataFile(phone, data) {
  try {
    fs.writeFileSync(dataFileFor(phone), JSON.stringify(data, null, 2), 'utf-8');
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

// ==================== AUTH（手机号+密码登录） ====================
function readUsers() {
  try {
    if (fs.existsSync(USERS_FILE)) {
      return JSON.parse(fs.readFileSync(USERS_FILE, 'utf-8'));
    }
  } catch (e) {
    console.error('读取用户文件失败:', e.message);
  }
  return {};
}

function verifyPassword(password, user) {
  if (!user || !user.salt || !user.hash) return false;
  var hash = crypto.scryptSync(password, user.salt, 64).toString('hex');
  var a = Buffer.from(hash, 'hex');
  var b = Buffer.from(user.hash, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function writeUsers(users) {
  try {
    fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), 'utf-8');
    return true;
  } catch (e) {
    console.error('写入用户文件失败:', e.message);
    return false;
  }
}

function hashPassword(password) {
  var salt = crypto.randomBytes(16).toString('hex');
  return { salt: salt, hash: crypto.scryptSync(password, salt, 64).toString('hex') };
}

// 首个登录/注册该手机号时，若旧版 data.json 还在，自动迁移为该用户的私有数据
function ensureMigrated(phone) {
  var perUser = dataFileFor(phone);
  var legacy = path.join(__dirname, 'data.json');
  if (!fs.existsSync(perUser) && fs.existsSync(legacy)) {
    try {
      fs.copyFileSync(legacy, perUser);
      fs.renameSync(legacy, legacy + '.bak');
      console.log('  迁移旧 data.json → ' + path.basename(perUser));
    } catch (e) {
      console.error('  迁移 data.json 失败:', e.message);
    }
  }
}

function isValidPhone(p) { return /^\d{5,20}$/.test(p); }
function isValidPassword(p) { return typeof p === 'string' && p.length >= 6 && p.length <= 64; }

function isHttpsReq(req) {
  var fwd = req.headers['x-forwarded-proto'];
  if (fwd) return String(fwd).split(',')[0].trim() === 'https';
  return !!req.socket.encrypted;
}
function cookieHeader(req, token, maxAgeSec) {
  var h = 'night3_session=' + token + '; HttpOnly; Path=/; SameSite=Lax; Max-Age=' + maxAgeSec;
  // 走 HTTPS（反代 X-Forwarded-Proto 或直连 TLS）时加 Secure，兼容主流浏览器会话策略
  if (isHttpsReq(req)) h += '; Secure';
  return h;
}
function startSession(res, req, phone, admin) {
  var token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { phone: phone, admin: !!admin, expires: Date.now() + SESSION_TTL });
  res.setHeader('Set-Cookie', cookieHeader(req, token, Math.floor(SESSION_TTL / 1000)));
}

function isAdmin(req) {
  var s = getSession(req);
  if (!s) return false;
  var u = readUsers()[s.phone];
  return !!(u && u.admin);
}

function readBody(req, cb) {
  var b = '';
  req.on('data', function(c) { b += c; });
  req.on('end', function() { cb(b); });
}

function parseCookies(req) {
  var cookies = {};
  var header = req.headers.cookie;
  if (header) {
    header.split(';').forEach(function(part) {
      var idx = part.indexOf('=');
      if (idx > -1) cookies[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    });
  }
  return cookies;
}

function getSession(req) {
  var token = parseCookies(req)['night3_session'];
  if (!token) return null;
  var s = sessions.get(token);
  if (!s) return null;
  if (Date.now() > s.expires) { sessions.delete(token); return null; }
  return s;
}

function loadClaudeConfig() {
  var cfg;
  // Prefer environment variables (used on cloud server)
  if (process.env.ANTHROPIC_API_KEY) {
    cfg = {
      apiKey: process.env.ANTHROPIC_API_KEY || '',
      baseUrl: process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
      model: process.env.ANTHROPIC_MODEL || ''
    };
  } else {
    // Fallback: local Claude settings.json
    try {
      const data = fs.readFileSync(SETTINGS_PATH, 'utf-8');
      const config = JSON.parse(data);
      const env = config.env || {};
      cfg = {
        apiKey: env.ANTHROPIC_AUTH_TOKEN || '',
        baseUrl: env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
        model: env.ANTHROPIC_MODEL || ''
      };
    } catch (e) {
      cfg = { apiKey: '', baseUrl: 'https://api.anthropic.com', model: '' };
    }
  }
  // 页面内主人保存的 Key（ai-key.json）优先于 config.env，免重启生效
  try {
    if (fs.existsSync(AI_CONFIG_FILE)) {
      const ov = JSON.parse(fs.readFileSync(AI_CONFIG_FILE, 'utf-8'));
      if (ov.apiKey && ov.apiKey.length >= 8) cfg.apiKey = ov.apiKey;
      if (ov.model) cfg.model = ov.model;
    }
  } catch (e) { /* 忽略损坏的 ai-key.json */ }
  return cfg;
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

  // POST /api/login — 手机号+密码登录
  if (req.url === '/api/login' && req.method === 'POST') {
    var loginBody = '';
    req.on('data', function(chunk) { loginBody += chunk; });
    req.on('end', function() {
      try {
        var cred = JSON.parse(loginBody);
        var phone = String(cred.phone || '').replace(/\s+/g, '');
        var user = readUsers()[phone];
        if (user && verifyPassword(cred.password, user)) {
          ensureMigrated(phone);
          startSession(res, req, phone, user.admin);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true }));
        } else {
          res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '手机号或密码错误' }));
        }
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '请求格式错误' }));
      }
    });
    return;
  }

  // POST /api/register — 创建主人账号（仅当还没有任何账号时）
  if (req.url === '/api/register' && req.method === 'POST') {
    readBody(req, function(regBody) {
      try {
        var cred = JSON.parse(regBody);
        var phone = String(cred.phone || '').replace(/\s+/g, '');
        var users = readUsers();
        if (Object.keys(users).length > 0) {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '已有主人账号。请让主人在其账号的「账号管理」里添加你。' }));
          return;
        }
        if (!isValidPhone(phone)) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '请输入正确的手机号（纯数字）' }));
          return;
        }
        if (!isValidPassword(cred.password)) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '密码至少 6 位' }));
          return;
        }
        var salt = crypto.randomBytes(16).toString('hex');
        users[phone] = { salt: salt, hash: crypto.scryptSync(cred.password, salt, 64).toString('hex'), admin: true, createdAt: Date.now() };
        writeUsers(users);
        ensureMigrated(phone);
        startSession(res, req, phone, true);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '请求格式错误' }));
      }
    });
    return;
  }

  // GET /api/accounts — 主人查看账号列表
  if (req.url === '/api/accounts' && req.method === 'GET') {
    if (!isAdmin(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '无权限' }));
      return;
    }
    var accUsers = readUsers();
    var accList = Object.keys(accUsers).map(function(p) { return { phone: p, admin: !!accUsers[p].admin }; });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ accounts: accList }));
    return;
  }

  // POST /api/account — 主人添加成员账号
  if (req.url === '/api/account' && req.method === 'POST') {
    if (!isAdmin(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '无权限' }));
      return;
    }
    readBody(req, function(ab) {
      try {
        var cred = JSON.parse(ab);
        var phone = String(cred.phone || '').replace(/\s+/g, '');
        var users = readUsers();
        if (!isValidPhone(phone)) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: '请输入正确的手机号（纯数字）' })); return; }
        if (!isValidPassword(cred.password)) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: '密码至少 6 位' })); return; }
        if (users[phone]) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: '该手机号已注册' })); return; }
        var salt = crypto.randomBytes(16).toString('hex');
        users[phone] = { salt: salt, hash: crypto.scryptSync(cred.password, salt, 64).toString('hex'), admin: false, createdAt: Date.now() };
        writeUsers(users);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '请求格式错误' }));
      }
    });
    return;
  }

  // DELETE /api/account — 主人删除成员账号
  if (req.url === '/api/account' && req.method === 'DELETE') {
    var sessForDel = getSession(req);
    if (!sessForDel || !isAdmin(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '无权限' }));
      return;
    }
    readBody(req, function(db) {
      try {
        var body = JSON.parse(db);
        var phone = String(body.phone || '').replace(/\s+/g, '');
        var users = readUsers();
        if (!users[phone]) { res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: '账号不存在' })); return; }
        if (users[phone].admin) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: '不能删除主人账号' })); return; }
        delete users[phone];
        writeUsers(users);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '请求格式错误' }));
      }
    });
    return;
  }

  // POST /api/password — 修改自己的密码（需验证旧密码）
  if (req.url === '/api/password' && req.method === 'POST') {
    var pwSess = getSession(req);
    if (!pwSess) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '未登录' }));
      return;
    }
    readBody(req, function(pb) {
      try {
        var body = JSON.parse(pb);
        var users = readUsers();
        var user = users[pwSess.phone];
        // 任何账号修改自己的登录密码都需验证旧密码（主人/成员一致）
        if (!user || !verifyPassword(String(body.oldPassword || ''), user)) {
          res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '当前密码不正确' }));
          return;
        }
        var np = String(body.newPassword || '');
        if (!isValidPassword(np)) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '新密码至少 6 位' }));
          return;
        }
        users[pwSess.phone] = Object.assign({}, user, hashPassword(np));
        writeUsers(users);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '请求格式错误' }));
      }
    });
    return;
  }

  // POST /api/phone — 主人修改自己的登录手机号（同时迁移该号码的日记数据文件）
  if (req.url === '/api/phone' && req.method === 'POST') {
    var phSess = getSession(req);
    if (!phSess || !phSess.admin) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '仅主人可修改自己的登录手机号' }));
      return;
    }
    readBody(req, function(phb) {
      try {
        var body = JSON.parse(phb);
        var oldPhone = phSess.phone;
        var newPhone = String(body.newPhone || '').replace(/\s+/g, '');
        var users = readUsers();
        if (!users[oldPhone]) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '账号不存在' }));
          return;
        }
        if (!isValidPhone(newPhone)) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '请输入正确的手机号（纯数字）' }));
          return;
        }
        if (newPhone === oldPhone) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '新手机号与当前相同' }));
          return;
        }
        if (users[newPhone] || fs.existsSync(dataFileFor(newPhone))) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '该手机号已被使用' }));
          return;
        }
        // 先迁移日记数据文件，再换用户键名；任一失败则整体不生效
        if (fs.existsSync(dataFileFor(oldPhone))) {
          fs.renameSync(dataFileFor(oldPhone), dataFileFor(newPhone));
        }
        users[newPhone] = users[oldPhone];
        delete users[oldPhone];
        writeUsers(users);
        // 清掉旧号码的所有会话，强制用新号码重新登录
        sessions.forEach(function(s, tk) { if (s.phone === oldPhone) sessions.delete(tk); });
        console.log('  \x1b[33m!\x1b[0m 主人登录手机号已改为 ' + newPhone);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, phone: newPhone }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '请求格式错误' }));
      }
    });
    return;
  }

  // POST /api/reset-password — 主人重置成员密码
  if (req.url === '/api/reset-password' && req.method === 'POST') {
    if (!isAdmin(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '无权限' }));
      return;
    }
    readBody(req, function(rb) {
      try {
        var body = JSON.parse(rb);
        var phone = String(body.phone || '').replace(/\s+/g, '');
        var users = readUsers();
        if (!users[phone]) { res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: '账号不存在' })); return; }
        if (users[phone].admin) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: '主人请用「修改我的密码」' })); return; }
        var np = String(body.newPassword || '');
        if (!isValidPassword(np)) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: '新密码至少 6 位' })); return; }
        users[phone] = Object.assign({}, users[phone], hashPassword(np));
        writeUsers(users);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '请求格式错误' }));
      }
    });
    return;
  }

  // POST /api/logout
  if (req.url === '/api/logout' && req.method === 'POST') {
    var logoutToken = parseCookies(req)['night3_session'];
    if (logoutToken) sessions.delete(logoutToken);
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Set-Cookie': cookieHeader(req, '', 0)
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // GET /api/ai-config — 查看当前 AI 配置状态（已登录可用，不含明文 Key）
  if (req.url === '/api/ai-config' && req.method === 'GET') {
    if (!getSession(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '未登录' }));
      return;
    }
    var aiCfg = loadClaudeConfig();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      keySet: !!(aiCfg.apiKey && aiCfg.apiKey.length > 8),
      hasCustom: fs.existsSync(AI_CONFIG_FILE),
      model: aiCfg.model || ''
    }));
    return;
  }

  // POST /api/ai-config — 主人更新共享 AI Key（写入 ai-key.json，免重启）
  if (req.url === '/api/ai-config' && req.method === 'POST') {
    if (!isAdmin(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '无权限' }));
      return;
    }
    readBody(req, function(b) {
      try {
        var body = JSON.parse(b);
        var apiKey = String(body.apiKey || '').trim();
        var model = String(body.model || '').trim();
        if (apiKey.length < 8) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '请粘贴完整的 API Key（至少 8 位）' }));
          return;
        }
        var out = { apiKey: apiKey };
        if (model && model.length <= 120) out.model = model;
        try {
          fs.writeFileSync(AI_CONFIG_FILE, JSON.stringify(out, null, 2), { mode: 0o600, encoding: 'utf-8' });
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '保存失败: ' + e.message }));
          return;
        }
        console.log('  \x1b[32m✓\x1b[0m AI Key 已由主人更新（ai-key.json）');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '请求格式错误' }));
      }
    });
    return;
  }

  // DELETE /api/ai-config — 主人清除自定义 Key，恢复 config.env 默认
  if (req.url === '/api/ai-config' && req.method === 'DELETE') {
    if (!isAdmin(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '无权限' }));
      return;
    }
    try {
      if (fs.existsSync(AI_CONFIG_FILE)) fs.unlinkSync(AI_CONFIG_FILE);
      console.log('  \x1b[33m!\x1b[0m AI Key 已恢复为服务器默认（config.env）');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  // GET /api/session — 是否已登录
  if (req.url === '/api/session' && req.method === 'GET') {
    var s = getSession(req);
    if (s) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ loggedIn: true, isOwner: !!s.admin }));
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ loggedIn: false, hasAccount: Object.keys(readUsers()).length > 0 }));
    }
    return;
  }

  // POST /api/entries/delete — 删除指定日期的记录（需登录，作用于本账号）
  if (req.url === '/api/entries/delete' && req.method === 'POST') {
    var delSess = getSession(req);
    if (!delSess) {
      res.writeHead(401, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, corsHeaders));
      res.end(JSON.stringify({ ok: false, error: '未登录' }));
      return;
    }
    readBody(req, function(db) {
      try {
        var body = JSON.parse(db);
        var keys = Array.isArray(body.keys) ? body.keys : [];
        var data = readDataFile(delSess.phone);
        var removed = 0;
        keys.forEach(function(k) {
          if (data[k]) { delete data[k]; removed++; }
        });
        if (removed > 0) writeDataFile(delSess.phone, data);
        console.log('  \x1b[32m✓\x1b[0m 已删除 ' + removed + ' 条记录 (' + delSess.phone + ')');
        res.writeHead(200, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, corsHeaders));
        res.end(JSON.stringify({ ok: true, removed: removed }));
      } catch (e) {
        res.writeHead(400, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, corsHeaders));
        res.end(JSON.stringify({ ok: false, error: '请求格式错误' }));
      }
    });
    return;
  }

  // POST /api/entries/clear — 清空本账号全部日记（含服务器备份）
  if (req.url === '/api/entries/clear' && req.method === 'POST') {
    var clrSess = getSession(req);
    if (!clrSess) {
      res.writeHead(401, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, corsHeaders));
      res.end(JSON.stringify({ ok: false, error: '未登录' }));
      return;
    }
    writeDataFile(clrSess.phone, {});
    console.log('  \x1b[33m!\x1b[0m 已清空本账号全部日记 (' + clrSess.phone + ')');
    res.writeHead(200, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, corsHeaders));
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // GET /api/entries — return backup data（需登录，按手机号隔离）
  if (req.url === '/api/entries' && req.method === 'GET') {
    var sess = getSession(req);
    if (!sess) {
      res.writeHead(401, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, corsHeaders));
      res.end(JSON.stringify({ error: '未登录' }));
      return;
    }
    ensureMigrated(sess.phone);
    const data = readDataFile(sess.phone);
    res.writeHead(200, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, corsHeaders));
    res.end(JSON.stringify(data));
    return;
  }

  // POST /api/entries — merge & save（需登录，按手机号隔离）
  if (req.url === '/api/entries' && req.method === 'POST') {
    var sess = getSession(req);
    if (!sess) {
      res.writeHead(401, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, corsHeaders));
      res.end(JSON.stringify({ error: '未登录' }));
      return;
    }
    ensureMigrated(sess.phone);
    var body = '';
    req.on('data', function(chunk) { body += chunk; });
    req.on('end', function() {
      try {
        var incoming = JSON.parse(body);
        var existing = readDataFile(sess.phone);
        var result = mergeEntries(existing, incoming);
        if (result.changed) {
          var ok = writeDataFile(sess.phone, result.merged);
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
    const session = getSession(req);
    let html = fs.readFileSync(HTML_PATH, 'utf-8');
    let injectScript = '';

    if (session) {
      const config = loadClaudeConfig();
      const apiUrl = config.baseUrl.replace(/\/+$/, '') + '/v1/messages';
      const model = config.model || 'claude-sonnet-4-20250514';

      // Inject config into localStorage on page load（仅登录后）
      injectScript = '<script>\n' +
        'window.__AUTHED__ = true;\n' +
        'window.__IS_OWNER__ = ' + (!!session.admin) + ';\n' +
        'window.__USER_PHONE__ = ' + JSON.stringify(session.phone) + ';\n' +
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
    } else {
      injectScript = '<script>window.__AUTHED__ = false;\n' +
        'window.__HAS_ACCOUNT__ = ' + (Object.keys(readUsers()).length > 0) + ';</script>\n';
    }

    html = html.replace('</head>', injectScript + '</head>');

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  }
  else if (req.url === '/api/config') {
    if (!getSession(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '未登录' }));
      return;
    }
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
  if (fs.existsSync(path.join(__dirname, 'data.json'))) {
    console.log('  \x1b[33m!\x1b[0m 检测到旧版 data.json（需迁移为 data_<手机号>.json）');
  } else {
    console.log('  \x1b[90m◌\x1b[0m 数据按手机号分文件存储（data_<手机号>.json）');
  }
  const users = readUsers();
  console.log('  ' + (Object.keys(users).length > 0 ? '\x1b[32m✓\x1b[0m 登录账号: ' + Object.keys(users).length + ' 个' : '\x1b[33m!\x1b[0m 未设置登录账号（users.json）'));
  console.log('');
  console.log('  \x1b[1m  http://localhost:' + PORT + '\x1b[0m');
  console.log('');
  console.log('  \x1b[90m  手机：http://<本机IP>:' + PORT + '\x1b[0m');
  console.log('  \x1b[90m  Ctrl+C 停止\x1b[0m');
  console.log('');
});
