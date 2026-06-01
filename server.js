#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const http = require('http');

const PORT = process.env.PORT || 3456;
const SETTINGS_PATH = process.env.HOME + '/.claude/settings.json';
const HTML_PATH = path.join(__dirname, 'index.html');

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
  if (req.url === '/') {
    const config = loadClaudeConfig();
    let html = fs.readFileSync(HTML_PATH, 'utf-8');

    const apiUrl = config.baseUrl.replace(/\/+$/, '') + '/v1/messages';
    const model = config.model || 'claude-sonnet-4-20250514';

    // Inject config into localStorage on page load
    const injectScript = '<script>\n' +
      '(function(){\n' +
      '  var k = ' + JSON.stringify(config.apiKey) + ';\n' +
      '  if (k && k.length > 8 && localStorage.getItem("anthropic_api_key") !== k) {\n' +
      '    localStorage.setItem("anthropic_api_key", k);\n' +
      '    localStorage.setItem("anthropic_api_url", ' + JSON.stringify(apiUrl) + ');\n' +
      '    localStorage.setItem("anthropic_model", ' + JSON.stringify(model) + ');\n' +
      '    localStorage.setItem("anthropic_key_source", "claude_settings");\n' +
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
  console.log('');
  console.log('  \x1b[1m  http://localhost:' + PORT + '\x1b[0m');
  console.log('');
  console.log('  \x1b[90m  手机：http://<本机IP>:' + PORT + '\x1b[0m');
  console.log('  \x1b[90m  Ctrl+C 停止\x1b[0m');
  console.log('');
});
