// Simulated phone call: plays the part of Twilio ConversationRelay, a fake AI and fake Twilio SMS.
// No real keys or money needed. Run: npm test
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { spawn } = require('child_process');
const WS = require('ws');

const TOKEN = 'test-auth-token';
const CALLER = '+15551234567';
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-test-'));
const smsSent = [];
let longAnswerCutOff = false;
let readBackToolResult = '';
let lastSystem = '', offeredEndCall = false;

// ---- Fake AI (OpenAI-style streaming) + fake Twilio SMS API ----
function stream(res, deltas, delay = 0) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  let i = 0;
  res.on('close', () => { if (i < deltas.length) longAnswerCutOff = true; });
  const next = () => {
    if (res.destroyed) return;
    if (i < deltas.length) { res.write('data: ' + JSON.stringify({ choices: [{ delta: deltas[i++] }] }) + '\n\n'); setTimeout(next, delay); }
    else res.end('data: [DONE]\n\n');
  };
  next();
}
const words = s => s.split(/(?<= )/).map(content => ({ content }));
const mock = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  if (req.url.startsWith('/v1/forecast')) { res.writeHead(200); return res.end(JSON.stringify({ daily: { time: ['2030-01-07'], weather_code: [73], temperature_2m_max: [-6], snowfall_sum: [5], precipitation_sum: [4] } })); }
  if (req.url.includes('/Messages.json')) { smsSent.push(Object.fromEntries(new URLSearchParams(body))); res.writeHead(201); return res.end('{}'); }
  const { messages, tools } = JSON.parse(body);
  const last = messages.at(-1);
  if (tools) { lastSystem = messages[0].content; offeredEndCall = tools.some(t => t.function.name === 'end_call'); }
  if (!req.url.startsWith('/cerebras') && /limit test/.test(last.content)) { res.writeHead(429); return res.end('{"error":"rate limit"}'); }
  if (req.url.startsWith('/cerebras') && /limit test/.test(last.content)) return stream(res, words('Backup brain here: fence repair starts from USD 200.'));
  if (!tools) return stream(res, [{ content: '{"name":"Sam","topic":"fence repair quote","summary":"Sam wants a fence repair estimate."}' }]);
  if (last.role === 'tool' && last.content.includes('confirm_first')) readBackToolResult = last.content;
  if (last.role === 'tool' && last.content.includes('confirm_first')) return stream(res, words('Just to confirm, Sam, Monday January 7 at 10 AM?'));
  if (last.role === 'tool') return stream(res, words("You're all set, Sam. Reigan will see you then."));
  if (/book/i.test(last.content)) return stream(res, [{ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'book_appointment', arguments: '{"name":"Sam","when":"2030-01-07T10:00","kind":"estimate","reason":"fence repair"}' } }] }]);
  if (/everything/i.test(last.content)) return stream(res, words('We build decks, fences, repairs, and a lot more besides that I could go on about for ages END-OF-LONG'), 80);
  return stream(res, words('Fence repair starts from USD 200.'));
});

const sign = (url, params) => crypto.createHmac('sha1', TOKEN).update(url + Object.keys(params).sort().map(k => k + params[k]).join('')).digest('base64');
async function webhook(port, route, params) {
  const r = await fetch(`http://localhost:${port}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sign(`http://localhost:${port}${route}`, params) }, body: new URLSearchParams(params) });
  return { status: r.status, text: await r.text() };
}
// Opens the live-call WebSocket signed the way Twilio signs it.
const relay = (port, signed = true) => new WS(`ws://localhost:${port}/relay`, { headers: signed ? { 'X-Twilio-Signature': sign(`ws://localhost:${port}/relay`, {}) } : {} });
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms = 5000, what = 'condition') {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (fn()) return;
  throw new Error('Timed out waiting for ' + what);
}

(async () => {
  await new Promise(r => mock.listen(0, r));
  const mockUrl = `http://localhost:${mock.address().port}`;
  const port = 18000 + Math.floor(Math.random() * 1000);
  const server = spawn(process.execPath, ['server.js'], {
    cwd: __dirname,
    env: { ...process.env, PORT: String(port), DATA_DIR: data, PUBLIC_URL: `http://localhost:${port}`, SILENCE_SECONDS: '0', GROQ_API_KEY: 'test', GROQ_BASE_URL: mockUrl, CEREBRAS_API_KEY: 'test', CEREBRAS_BASE_URL: mockUrl + '/cerebras', OPENROUTER_API_KEY: '', TWILIO_ACCOUNT_SID: 'ACtest', TWILIO_AUTH_TOKEN: TOKEN, TWILIO_PHONE_NUMBER: '+15550000000', TWILIO_API_BASE: mockUrl, WEATHER_API_BASE: mockUrl, TTS_PROVIDER: 'ElevenLabs', MULTILINGUAL: '', OWNER_PHONE: '+15550001111' },
  });
  let log = '';
  server.stdout.on('data', d => (log += d));
  server.stderr.on('data', d => (log += d));
  const check = async (name, fn) => { await fn(); console.log('  ok  ' + name); };

  try {
    await waitFor(() => log.includes('listening'), 5000, 'server start');

    await check('unsigned webhook is rejected', async () => {
      const r = await fetch(`http://localhost:${port}/voice`, { method: 'POST', body: 'From=x' });
      assert.equal(r.status, 403);
    });

    await check('incoming call gets ConversationRelay TwiML: Nova greeting, any-language mode', async () => {
      const r = await webhook(port, '/voice', { From: CALLER, CallSid: 'CA1' });
      assert.equal(r.status, 200);
      assert.match(r.text, /<ConversationRelay url="ws:\/\/localhost:\d+\/relay"/);
      assert.match(r.text, /this is Nova/);
      assert.match(r.text, /transcriptionLanguage="multi" ttsLanguage="multi"/, 'any-language mode is on');
    });

    await check('live-call connection without a Twilio signature is refused', async () => {
      const bad = relay(port, false);
      await new Promise(r => { bad.onerror = r; bad.onopen = () => assert.fail('unsigned connection was accepted'); });
    });

    const ws = relay(port);
    const got = [];
    ws.onmessage = e => got.push(JSON.parse(e.data));
    await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail; });
    const send = m => ws.send(JSON.stringify(m));
    const spoken = () => got.filter(m => m.type === 'text').map(m => m.token).join('');
    send({ type: 'setup', callSid: 'CA1', from: CALLER, to: '+15550000000' });

    await check('answers a price question, streaming tokens ending with last:true', async () => {
      send({ type: 'prompt', voicePrompt: 'How much is fence repair?', last: true });
      await waitFor(() => got.some(m => m.type === 'text' && m.last), 5000, 'reply');
      assert.match(spoken(), /USD 200/);
      assert.ok(got.filter(m => m.type === 'text').length > 1, 'should stream more than one token');
    });

    await check('caller cuts in: Nova stops the old answer and answers the new question', async () => {
      got.length = 0;
      send({ type: 'prompt', voicePrompt: 'Tell me everything you do', last: true });
      await waitFor(() => got.length >= 2, 5000, 'long answer to start');
      send({ type: 'interrupt', utteranceUntilInterrupt: 'We build decks', durationUntilInterruptMs: 900 });
      send({ type: 'prompt', voicePrompt: 'Sorry, how much for fence repair?', last: true });
      await waitFor(() => /USD 200/.test(spoken()), 5000, 'new answer');
      await sleep(1200);
      assert.ok(!spoken().includes('END-OF-LONG'), 'old answer kept talking after the cut-in');
      assert.ok(longAnswerCutOff, 'AI stream was not cancelled');
    });

    await check('books an estimate only after read-back and yes, with a snow heads-up', async () => {
      got.length = 0;
      send({ type: 'prompt', voicePrompt: 'Please book Sam for Monday January 7th at 10', last: true });
      await waitFor(() => /Just to confirm/.test(spoken()) && got.some(m => m.type === 'text' && m.last), 5000, 'read-back');
      assert.ok(!fs.existsSync(path.join(data, 'bookings.json')), 'booked before the caller said yes');
      assert.match(readBackToolResult, /"forecast":"snow \(5 cm\), high -6°C"/, 'weather heads-up for an outdoor estimate');
      send({ type: 'prompt', voicePrompt: 'Yes, book it', last: true });
      await waitFor(() => /all set/.test(spoken()), 5000, 'booking confirmation');
      const bookings = JSON.parse(fs.readFileSync(path.join(data, 'bookings.json'), 'utf8'));
      assert.equal(bookings.length, 1);
      assert.equal(bookings[0].when, '2030-01-07T10:00');
      assert.equal(bookings[0].phone, CALLER);
    });

    await check('caller gets a text confirming the booking', async () => {
      await waitFor(() => smsSent.some(s => s.To === CALLER), 5000, 'caller SMS');
      assert.match(smsSent.find(s => s.To === CALLER).Body, /Hi Sam, you're booked with Dolen Decks & Fences: estimate on Monday, January 7 at 10:00 AM\. Reply C to cancel/);
    });

    await check('urgent words trigger a live transfer (end + handoffData)', async () => {
      got.length = 0;
      send({ type: 'prompt', voicePrompt: 'Oh no, my basement is flooding!', last: true });
      await waitFor(() => got.some(m => m.type === 'end'), 10000, 'end message');
      assert.match(spoken(), /getting Reigan on the line/);
      assert.equal(JSON.parse(got.find(m => m.type === 'end').handoffData).reason, 'transfer');
    });

    await check('after-call webhook dials the owner on transfer', async () => {
      const r = await webhook(port, '/after-call', { CallSid: 'CA1', HandoffData: JSON.stringify({ reason: 'transfer' }) });
      assert.match(r.text, /<Dial timeout="25">\+15550001111<\/Dial>/);
      const r2 = await webhook(port, '/after-call', { CallSid: 'CA1' });
      assert.match(r2.text, /<Hangup\/>/);
    });

    await check('owner gets an SMS summary when the call ends', async () => {
      ws.close();
      await waitFor(() => smsSent.some(s => s.To === '+15550001111'), 5000, 'SMS');
      const s = smsSent.find(s => s.To === '+15550001111');
      assert.equal(s.To, '+15550001111');
      assert.match(s.Body, /URGENT call from Sam/);
      assert.match(s.Body, /Booked: estimate Monday, January 7 at 10:00 AM/);
    });

    await check('remembers the returning caller by caller ID', async () => {
      const r = await webhook(port, '/voice', { From: CALLER, CallSid: 'CA2' });
      assert.match(r.text, /Hi Sam, it&apos;s Nova .*Welcome back! Is this about the fence repair quote\?/);
    });

    await check('caller texts C: booking is cancelled and the owner is told', async () => {
      const r = await webhook(port, '/sms', { From: CALLER, Body: 'C' });
      assert.match(r.text, /<Message>Done, your estimate on Monday, January 7 at 10:00 AM is cancelled/);
      assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'bookings.json'), 'utf8')).length, 0);
      await waitFor(() => smsSent.some(s => /Cancelled by text: Sam/.test(s.Body)), 5000, 'owner cancel SMS');
    });

    await check('switches to the backup brain when Groq hits its limit', async () => {
      const ws2 = relay(port);
      let said = '';
      ws2.onmessage = e => { const m = JSON.parse(e.data); if (m.type === 'text') said += m.token; };
      await new Promise(r => (ws2.onopen = r));
      ws2.send(JSON.stringify({ type: 'setup', callSid: 'CA3', from: '+15559990000' }));
      ws2.send(JSON.stringify({ type: 'prompt', voicePrompt: 'limit test: fence price?', last: true }));
      await waitFor(() => /Backup brain here/.test(said), 5000, 'backup answer');
      ws2.close();
    });

    await check('hidden numbers never share a name, a booking or a text', async () => {
      const hiddenCall = async prompts => {
        const w = relay(port);
        let said = '';
        w.onmessage = e => { const m = JSON.parse(e.data); if (m.type === 'text') said += m.token; };
        await new Promise(r => (w.onopen = r));
        w.send(JSON.stringify({ type: 'setup', callSid: 'CA4', from: 'anonymous' }));
        for (const [voicePrompt, wait] of prompts) { w.send(JSON.stringify({ type: 'prompt', voicePrompt, last: true })); await waitFor(() => wait.test(said), 5000, String(wait)); }
        w.close();
      };
      const before = smsSent.length;
      await hiddenCall([['Please book Sam for Monday January 7th at 10', /Just to confirm.*AM\?/], ['Yes, book it', /see you then/]]);
      assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'bookings.json'), 'utf8')).length, 1);
      await waitFor(() => smsSent.length > before, 5000, 'owner SMS');
      assert.ok(smsSent.slice(before).every(s => s.To === '+15550001111'), 'texted a hidden number');
      for (const From of ['anonymous', '+266696687']) assert.doesNotMatch((await webhook(port, '/voice', { From, CallSid: 'CA5' })).text, /Sam|Welcome back/);
      await hiddenCall([['How much is fence repair?', /USD 200/]]);
      assert.doesNotMatch(lastSystem, /has a booked|returning caller named/);
      assert.match(lastSystem, /number is hidden/);
      assert.ok(!offeredEndCall, 'can hang up before the caller says goodbye');
      await hiddenCall([['Yeah, you too. Thanks, Nova.', /USD 200/]]);
      assert.ok(offeredEndCall, '"you too, thanks Nova" counts as goodbye');
    });

    console.log('\nAll checks passed.');
  } catch (e) {
    console.error('\nFAILED:', e.message, '\n--- server log ---\n' + log);
    process.exitCode = 1;
  } finally {
    server.kill();
    mock.close();
    fs.rmSync(data, { recursive: true, force: true });
  }
})();
