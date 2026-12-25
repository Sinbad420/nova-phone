// Talk to Nova by typing, as if you were a caller. Uses the real AI from .env.
// Texts are only printed here unless Twilio keys are set. Run: npm run chat
const path = require('path');
const readline = require('readline');
process.env.DATA_DIR ||= path.join(__dirname, 'data-chat'); // keep test bookings out of the real ones
process.env.SILENCE_SECONDS ??= '0'; // typing is slower than talking
process.env.PORT = process.env.CHAT_PORT || '8090';
process.env.PUBLIC_URL = `http://localhost:${process.env.PORT}`; // local only; the signature below matches it
const { server, greeting } = require('./server');
const from = process.argv[2] || '+15550009999';

server.on('listening', async () => {
  const url = `ws://localhost:${process.env.PORT}/relay`, token = process.env.TWILIO_AUTH_TOKEN;
  const ws = new (require('ws'))(url, { headers: token ? { 'X-Twilio-Signature': require('crypto').createHmac('sha1', token).update(url).digest('base64') } : {} });
  let done = () => {}, quiet;
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.type === 'text') { process.stdout.write(m.token); if (m.last) process.stdout.write('\n'); }
    if (m.type === 'end') { console.log(`\n[call ended: ${m.handoffData}]`); done(); }
    clearTimeout(quiet);
    quiet = setTimeout(() => done(), 2500); // Nova may speak, use a tool, then speak again
  };
  await new Promise(r => (ws.onopen = r));
  ws.send(JSON.stringify({ type: 'setup', callSid: 'CA-chat', from }));
  console.log(`Calling from ${from}. Type what the caller says; an empty line hangs up.\n\nNova: ${greeting(from)}`);
  for await (const line of readline.createInterface({ input: process.stdin })) {
    if (!line.trim()) break;
    console.log('You: ' + line);
    process.stdout.write('Nova: ');
    await new Promise(r => { done = r; ws.send(JSON.stringify({ type: 'prompt', voicePrompt: line, last: true })); });
    if (ws.readyState !== 1) break;
  }
  ws.close();
  setTimeout(() => process.exit(0), 8000); // let the summary text go out
});
