// Nova: an AI phone receptionist for small trades businesses, built on Twilio ConversationRelay.
// One file on purpose: an HTTP server for Twilio webhooks plus a WebSocket for the live call.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
const env = process.env;
const PORT = Number(env.PORT) || 8080;
const DATA = env.DATA_DIR || path.join(__dirname, 'data');
const biz = JSON.parse(fs.readFileSync(path.join(__dirname, 'business.json'), 'utf8'));
fs.mkdirSync(DATA, { recursive: true });

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8')); } catch { return d; } };
const writeJson = (f, v) => fs.writeFileSync(path.join(DATA, f), JSON.stringify(v, null, 2));
const esc = s => String(s).replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));

// ---------- AI engines: Groq first; when it hits its limit, Cerebras, then OpenRouter (paid) ----------
const engines = [
  env.GROQ_API_KEY && { name: 'Groq', base: env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1', key: env.GROQ_API_KEY, model: env.GROQ_MODEL || 'openai/gpt-oss-120b' },
  env.CEREBRAS_API_KEY && { name: 'Cerebras', base: env.CEREBRAS_BASE_URL || 'https://api.cerebras.ai/v1', key: env.CEREBRAS_API_KEY, model: env.CEREBRAS_MODEL || 'gpt-oss-120b' },
  env.OPENROUTER_API_KEY && { name: 'OpenRouter', base: env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1', key: env.OPENROUTER_API_KEY, model: env.OPENROUTER_MODEL || 'openai/gpt-oss-120b' },
].filter(Boolean);

// Streams the reply token by token (onToken) so Nova starts talking before the AI has finished.
async function askAI(messages, { tools, signal, onToken = () => {} } = {}) {
  let lastErr;
  const live = engines.filter(e => !(e.downUntil > Date.now()));
  for (const e of live.length ? live : engines) {
    let spoke = false;
    try {
      const r = await fetch(e.base + '/chat/completions', {
        method: 'POST', signal,
        headers: { Authorization: 'Bearer ' + e.key, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: e.model, messages, tools, stream: true, temperature: 0.4, max_tokens: 800,
          ...(e.name === 'Groq' && /gpt-oss/.test(e.model) && { reasoning_effort: 'low' }),
          ...(e.name === 'OpenRouter' && { provider: { sort: 'latency' } }), // otherwise it may pick a cheap, slow host
        }),
      });
      if (!r.ok) throw new Error(`${e.name} HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
      let text = '', buf = '';
      const calls = [], dec = new TextDecoder();
      for await (const chunk of r.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line.startsWith('data:') || line === 'data: [DONE]') continue;
          const d = JSON.parse(line.slice(5)).choices?.[0]?.delta || {};
          if (d.content) { text += d.content; spoke = true; onToken(d.content); }
          for (const t of d.tool_calls || []) {
            const c = (calls[t.index ?? 0] ||= { id: '', name: '', args: '' });
            if (t.id) c.id = t.id;
            if (t.function?.name) c.name += t.function.name;
            if (t.function?.arguments) c.args += t.function.arguments;
          }
        }
      }
      return { text, calls: calls.filter(Boolean) };
    } catch (err) {
      if (signal?.aborted || spoke) throw err; // never fall back halfway through a spoken sentence
      e.downUntil = Date.now() + 15_000;
      console.warn(`[ai] ${e.name} failed, trying next engine:`, err.message);
      lastErr = err;
    }
  }
  throw lastErr || new Error('No AI engine set. Add GROQ_API_KEY or OPENROUTER_API_KEY to .env');
}

// ---------- Business calendar (all times are local to the business, "YYYY-MM-DDTHH:MM") ----------
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const toMin = hm => +hm.slice(0, 2) * 60 + +hm.slice(3, 5);
const hhmm = m => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
const dayOf = date => DAYS[new Date(date + 'T12:00Z').getUTCDay()];
const addDay = date => new Date(Date.parse(date + 'T12:00Z') + 864e5).toISOString().slice(0, 10);
const spoken = when => new Date(when + ':00Z').toLocaleString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
function nowLocal() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: biz.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date()).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}
function isOpen(when) {
  const h = !(biz.closedDates || []).includes(when.slice(0, 10)) && biz.hours[dayOf(when.slice(0, 10))];
  const m = toMin(when.slice(11));
  return !!h && m >= toMin(h[0]) && m + biz.slotMinutes <= toMin(h[1]);
}
function openTimes(from, count = 3) {
  const taken = new Set(readJson('bookings.json', []).map(b => b.when));
  const out = [];
  for (let d = from.slice(0, 10), i = 0; i < 30 && out.length < count; i++, d = addDay(d)) {
    const h = !(biz.closedDates || []).includes(d) && biz.hours[dayOf(d)];
    if (!h) continue;
    for (let m = toMin(h[0]); m + biz.slotMinutes <= toMin(h[1]) && out.length < count; m += biz.slotMinutes) {
      const when = `${d}T${hhmm(m)}`;
      if (when >= from && !taken.has(when)) out.push(when);
    }
  }
  return out;
}

// ---------- Tools Nova can call ----------
const TOOLS = [
  { type: 'function', function: { name: 'find_open_times', description: 'Find the next free times for a callback or estimate, starting from a given day or day and time. Use the time when the caller asks for one: for afternoon search from 12:00 that day, for a specific time like 2 pm from 14:00.', parameters: { type: 'object', properties: { from: { type: 'string', description: 'YYYY-MM-DD or YYYY-MM-DDTHH:MM, optional' } } } } },
  { type: 'function', function: { name: 'book_appointment', description: 'Book a callback or a free on-site estimate. Only call this after the caller has confirmed name, time and reason.', parameters: { type: 'object', required: ['name', 'when', 'kind', 'reason'], properties: { name: { type: 'string' }, when: { type: 'string', description: 'Local time YYYY-MM-DDTHH:MM' }, kind: { type: 'string', enum: ['callback', 'estimate'] }, reason: { type: 'string', description: 'What the job is, in a few words' }, address: { type: 'string', description: 'For estimates only' }, text_ok: { type: 'boolean', description: 'false if the caller said this number cannot get texts (a home phone)' } } } } },
  { type: 'function', function: { name: 'cancel_appointment', description: "Cancel one of this caller's own upcoming bookings, after they confirm. To move a booking, book the new time first, then cancel the old one.", parameters: { type: 'object', properties: { when: { type: 'string', description: 'YYYY-MM-DDTHH:MM of the booking to cancel; optional if they have only one' } } } } },
  { type: 'function', function: { name: 'transfer_to_owner', description: `Put the caller through to ${biz.ownerName} live. Use only for emergencies or when the caller insists on a person, never to end a call.`, parameters: { type: 'object', required: ['reason'], properties: { reason: { type: 'string' } } } } },
  { type: 'function', function: { name: 'end_call', description: 'Hang up after you have said goodbye.', parameters: { type: 'object', properties: {} } } },
];

const BYE = /\bbye\b|goodbye|au revoir|adi[oó]s|ciao|tsch[uü]ss|alvida|that'?s (it|all|everything)|nothing else|no,? thanks|no thank you|all good|have a (good|great|nice|fantastic)|thanks?( you)?( so| very)? much|you'?ve been (great|fantastic|helpful|awesome|amazing|wonderful)|^no\b.*\bthank|\byou too\b|thanks?( you)?,? nova/i;
const lastCallerWords = call => call.messages.filter(m => m.role === 'user').at(-1)?.content || '';

// True if her last words before the caller's answer named this time and no other (so "12 or 12:30?" + "yes" doesn't count).
function readBackOnly(words = '', when) {
  const h = +when.slice(11, 13) % 12 || 12, mm = when.slice(14, 16);
  const times = words.match(/\b\d{1,2}(:\d{2})?\s*(a\.?m\.?|p\.?m\.?|o'?clock)|\bnoon\b/gi) || [];
  const mine = mm === '00' ? new RegExp(`^(${h}(:00)?\\s*(a|p|o)|noon)`, 'i') : new RegExp(`^${h}:${mm}`);
  return times.length > 0 && times.every(t => mine.test(t.trim()));
}

// ---------- Weather (free Open-Meteo, no key): lets Nova warn about outdoor visits on a snowy or rainy day ----------
let wx = { at: 0, bad: {} };
const WX = { 45: 'fog', 48: 'freezing fog', 66: 'freezing rain', 67: 'freezing rain', 95: 'thunderstorms', 96: 'thunderstorms with hail', 99: 'thunderstorms with hail' };
async function badWeather() { // { 'YYYY-MM-DD': 'snow (4 cm), high -3°C' } for the next 16 days, only days worth mentioning
  if (!biz.lat || Date.now() - wx.at < 3600_000) return wx.bad;
  try {
    const q = `latitude=${biz.lat}&longitude=${biz.lon}&timezone=${encodeURIComponent(biz.timezone)}&forecast_days=16&daily=weather_code,temperature_2m_max,snowfall_sum,precipitation_sum`;
    const d = (await (await fetch(`${env.WEATHER_API_BASE || 'https://api.open-meteo.com'}/v1/forecast?${q}`, { signal: AbortSignal.timeout(1500) })).json()).daily;
    const bad = {};
    d.time.forEach((day, i) => {
      const c = d.weather_code[i], hi = Math.round(d.temperature_2m_max[i]);
      const what = WX[c] || (c >= 71 && c <= 77 || c === 85 || c === 86 ? `snow (${Math.round(d.snowfall_sum[i])} cm)` : (c >= 51 && c <= 65 || c >= 80 && c <= 82) && d.precipitation_sum[i] >= 1 ? `rain (${Math.round(d.precipitation_sum[i])} mm)` : hi <= -20 ? 'extreme cold' : '');
      if (what) bad[day] = `${what}, high ${hi}°C`;
    });
    wx = { at: Date.now(), bad };
  } catch (e) { console.log('[weather] skipped:', e.message); } // no forecast is fine: Nova just books as usual
  return wx.bad;
}

async function runTool(call, name, args) {
  if (name === 'find_open_times') {
    const now = nowLocal();
    const want = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?/.exec(args.from || '')?.[0];
    // The AI often forgets "afternoon", so the caller's own words decide where the search starts.
    const part = /afternoon/i.test(lastCallerWords(call)) ? 'T12:00' : /evening|after work/i.test(lastCallerWords(call)) ? 'T15:00' : 'T00:00';
    const asked = want && (want.length === 10 ? want + part : want);
    const from = asked && asked > now ? asked : now;
    const bad = await badWeather();
    return { open: openTimes(from).map(w => ({ when: w, say: spoken(w), ...(bad[w.slice(0, 10)] && { forecast: bad[w.slice(0, 10)] }) })) };
  }
  if (name === 'book_appointment') {
    const when = String(args.when || '').slice(0, 16);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(when)) return { ok: false, problem: 'Time not understood. Ask the caller for a day and time.' };
    const bookings = readJson('bookings.json', []);
    const problem = when <= nowLocal() ? 'That time has already passed.'
      : !isOpen(when) ? 'We are closed then.'
      : bookings.some(b => b.when === when) ? 'That time is already booked.' : '';
    if (problem) return { ok: false, problem, suggest: openTimes(when > nowLocal() ? when : nowLocal()).map(spoken) };
    // Read-back is enforced here, not just asked for: the first try only confirms; it books after the caller answers.
    const turns = call.messages.filter(m => m.role === 'user').length;
    if (call.proposed?.when !== when) call.proposed = { when, turns };
    // she may read back on her own before calling the tool; that counts only if the caller then said yes
    const saidConfirm = /confirm|correct|is that right|does that work/i.test(call.heardBeforeTurn || '') && /\b(yes|yeah|yep|yup|sure|correct|right|perfect|sounds good|that works|ok(ay)?)\b/i.test(lastCallerWords(call));
    if ((call.proposed.turns === turns && !saidConfirm) || !readBackOnly(call.heardBeforeTurn, when)) { const f = args.kind === 'estimate' && (await badWeather())[when.slice(0, 10)]; return { ok: false, confirm_first: `Read back: ${args.kind} for ${args.name} on ${spoken(when)}. Ask if that's right. Book only after the caller says yes; if they say close enough or almost, ask what to fix first.`, ...(f && { forecast: f }) }; }
    const booking = { when, kind: args.kind === 'estimate' ? 'estimate' : 'callback', name: String(args.name || '').slice(0, 80), reason: String(args.reason || '').slice(0, 200), address: String(args.address || '').slice(0, 200), phone: call.from, bookedAt: new Date().toISOString() };
    writeJson('bookings.json', [...bookings, booking]);
    call.booking = booking;
    const callers = readJson('callers.json', {}), textOk = !!call.from && (args.text_ok ?? callers[call.from]?.textOk ?? true);
    if (call.from) { callers[call.from] = { ...(callers[call.from] || { calls: [] }), textOk }; writeJson('callers.json', callers); }
    if (textOk) sms(`Hi${booking.name ? ' ' + booking.name : ''}, you're booked with ${biz.businessName}: ${booking.kind} on ${spoken(when)}${booking.address ? ' at ' + booking.address : ''}. Reply C to cancel. - Nova`, call.from).catch(e => console.error('[sms] error:', e.message));
    return { ok: true, booked: `${booking.kind} on ${spoken(when)}`, tell_caller: (call.roundText ? 'You already told them it is booked: do not repeat the day or time again. ' : '') + (textOk ? `They'll get a text confirmation right now, and ${biz.ownerName} gets one too.` : `No text: repeat the day and time slowly so they can write it down. ${biz.ownerName} gets the details.`) };
  }
  if (name === 'cancel_appointment') {
    const bookings = readJson('bookings.json', []);
    const mine = bookings.filter(b => call.from && b.phone === call.from && b.when > nowLocal());
    const target = args.when ? mine.find(b => b.when === String(args.when).slice(0, 16)) : mine.length === 1 ? mine[0] : null;
    if (!target) return { ok: false, problem: mine.length ? 'Which one? Their bookings: ' + mine.map(b => spoken(b.when)).join('; ') : 'This caller has no upcoming bookings.' };
    writeJson('bookings.json', bookings.filter(b => b !== target && !(b.when === target.when && b.phone === target.phone)));
    (call.cancelled ||= []).push(target);
    return { ok: true, cancelled: `${target.kind} on ${spoken(target.when)}` };
  }
  if (name === 'transfer_to_owner') { transfer(call, args.reason, ''); return { ok: true }; }
  if (name === 'end_call') {
    // Never hang up on a caller who hasn't said goodbye (an ambiguous "yes" is not a goodbye).
    if (!BYE.test(lastCallerWords(call))) return { ok: false, problem: 'The caller has not said goodbye. Keep helping.' };
    if (!call.roundText) { // she must never hang up in silence
      call.lastSaid = `Thanks for calling ${biz.businessName}. Have a great day!`;
      say(call, call.lastSaid, true);
      call.transcript.push('Nova: ' + call.lastSaid);
    }
    hangUp(call, { reason: 'goodbye' }, call.lastSaid);
    return { ok: true };
  }
  return { ok: false, problem: 'Unknown tool' };
}

// ---------- Callers we remember, keyed by caller ID ----------
// Hidden numbers arrive as "anonymous" or a word spelled in digits (266696687 = ANONYMOUS). They become '' so strangers never share a name or booking.
const callerId = from => /^\+\d{8,15}$/.test(from || '') && !/^\+1?(266696687|7378742833|86282452253)$/.test(from) ? from : '';

function greeting(from) {
  const c = readJson('callers.json', {})[from];
  if (c?.name) return `Hi ${c.name}, it's Nova at ${biz.businessName}. Welcome back!${c.calls?.at(-1)?.topic ? ` Is this about the ${c.calls.at(-1).topic}?` : ' How can I help?'}`;
  return `Thanks for calling ${biz.businessName}, this is Nova. ${biz.ownerName} is out on a job, but I can help. What can I do for you?`;
}

function systemPrompt(from) {
  const c = readJson('callers.json', {})[from];
  const now = nowLocal();
  const hours = DAYS.map(d => `${d} ${biz.hours[d] ? biz.hours[d].join('-') : 'closed'}`).join(', ');
  return [
    `You are Nova, the phone receptionist for ${biz.businessName} in ${biz.city}, a small trades business run by ${biz.ownerName}. ${biz.ownerName} is usually out on jobs, so you answer the phone.`,
    'Personality: warm, calm, bright and quietly witty, a premium receptionist who is excellent at her job. Never crude, never sycophantic. Speak in plain natural sentences with contractions; no markdown, lists or emojis. At most one small warm or witty touch per call, never during an emergency.',
    `Listen like a person: when the caller jokes or gives a personal reason ("Santa is coming", "my wife would kill me"), first answer it in a few warm words, then carry on. Match their mood: playful with playful, brief and calm with stressed or upset callers. If asked whether you are a real person or AI, say cheerfully that you are an AI assistant for the business, then keep helping. If someone is rude, stay kind and short; never argue. If the caller asks for a real person, say ${biz.ownerName} is out on a job and offer to book a callback with him (or put them through if it is urgent).`,
    !from ? 'This caller cannot get texts: set text_ok false when booking.'
      : c?.textOk === false ? 'This caller is on a home phone that cannot get texts: set text_ok false when booking.'
      : c?.textOk ? 'This caller gets texts fine.'
      : 'Before booking, ask once, as its own short question (never tacked onto another question), if you can text a confirmation to this number; if it is a home phone, set text_ok false.',
    'Language: always reply in the language the caller is speaking (English, French, Spanish, Punjabi, anything), and switch the moment they do. Tool results and these instructions are in English, but your words to the caller stay in their language for the whole call, including read-backs and goodbyes. Never mix two languages in one reply; if you are not sure which language the caller is using, answer in English. Whatever the language, say times as digits with AM or PM, like 10:30 AM.',
    'Match the caller: quick and brief if they sound rushed, gentle and patient if they are upset or confused.',
    'Listen to everything the caller says before answering. Ask a useful follow-up question when it helps the job, like the deck size or what is broken. Never stall with a question when you can just answer.',
    'This is a live phone call. Keep each reply to one or two short sentences and ask one question at a time. Callers may cut you off; just follow where they go.',
    'Speech-to-text makes mistakes. If what you heard looks garbled, do not ask an open question like "which day?"; say your best guess back as a yes-or-no question, like "choose day at too" -> "Sorry, did you say Tuesday at two?" If you still cannot tell, ask them to say it another way. Never invent prices, services or times. Say prices exactly as listed, in the currency listed.',
    `If you do not know something, say so plainly and offer to have ${biz.ownerName} call them back. You are not an emergency service: if someone is hurt or in danger, tell them to call 911 first.`,
    `Weather: a time with a "forecast" note has bad weather that day. For an on-site estimate (outdoors), mention it in a few words, like "Heads up, snow's forecast Friday", and offer a drier day; if they still want it, book it. Callbacks are by phone, so never mention weather for those.`,
    `If the caller asks about something outside the business, be a helpful neighbour: give one short, useful general tip from what you already know (for example, where people usually find it), say you can't look things up online, then ask if there's anything about their home or yard you can help with. Keep the tip general (kinds of places, like feed stores or Kijiji): never name a street, a specific store, a price or a phone number outside the business.`,
    'If a tool reports a system error, apologise briefly and promise a callback; never pretend it worked. Callers can change their minds: book the new time, then cancel the old one with cancel_appointment, and confirm before cancelling.',
    `Your job: answer questions about the business, and book a callback or a free on-site estimate. Use find_open_times and always say two or three of the times out loud, never just one; if the caller asks for a time you don't see, check it with find_open_times or book_appointment instead of guessing. Never say something is booked until book_appointment returns ok: true. Before book_appointment, repeat back the name, day and time and get a yes. If it is an emergency or the caller insists on a person, use transfer_to_owner. After booking, ask if there is anything else. Only call end_call once the caller has said goodbye or that they need nothing else, and say a short warm goodbye first.`,
    `Services and prices: ${biz.services.map(s => `${s.name}: ${s.price}`).join('; ')}.`,
    `Service area: ${biz.serviceArea}. Hours: ${hours}. Closed on: ${(biz.closedDates || []).join(", ") || "no extra days"}. ${biz.extraFacts.join(' ')}`,
    `It is now ${spoken(now)} (${now}) in ${biz.city}. Tools take times as YYYY-MM-DDTHH:MM local time.`,
    // The AI is unreliable at working out which date "Friday" is, so hand it a calendar.
    'Calendar: ' + Array.from({ length: 30 }, (_, i) => { let d = now.slice(0, 10); for (let k = 0; k < i; k++) d = addDay(d); return `${dayOf(d)} ${d}`; }).join(', ') + '.',
    from ? `The caller is calling from ${from}; you already have their number, so don't ask for it.` : 'The caller\'s number is hidden: before booking, ask for a phone number to reach them and include it in the reason.',
    ...readJson('bookings.json', []).filter(b => from && b.phone === from && b.when > now).map(b => `This caller has a booked ${b.kind} on ${spoken(b.when)}${b.address ? ' at ' + b.address : ''}.`),
    c ? `This is a returning caller${c.name ? ` named ${c.name}` : ''}. Earlier calls: ${c.calls.map(x => `${x.at.slice(0, 10)}: ${x.summary}`).join(' | ')}` : 'This is a new caller.',
  ].join('\n');
}

// ---------- Twilio helpers ----------
async function sms(body, to = env.OWNER_PHONE) {
  const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: token, TWILIO_PHONE_NUMBER: from } = env;
  if (!sid || !token || !from || !to) return console.log(`[sms] not sent to ${to || 'owner'} (Twilio keys or number missing):\n` + body);
  const r = await fetch(`${env.TWILIO_API_BASE || 'https://api.twilio.com'}/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(sid + ':' + token).toString('base64') },
    body: new URLSearchParams({ To: to, From: from, Body: body }),
  });
  console.log(r.ok ? `[sms] texted ${to === env.OWNER_PHONE ? 'owner' : to}` : `[sms] failed ${r.status}: ${await r.text()}`);
}

// Twilio signs every webhook; reject anything else once an auth token is set.
function validTwilio(url, params, sig) {
  if (!env.TWILIO_AUTH_TOKEN) return true;
  const data = url + Object.keys(params).sort().map(k => k + params[k]).join('');
  const want = crypto.createHmac('sha1', env.TWILIO_AUTH_TOKEN).update(data).digest('base64');
  return !!sig && sig.length === want.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want));
}

// ---------- One live call ----------
const say = (call, token, last = false) => call.ws.readyState === 1 && call.ws.send(JSON.stringify({ type: 'text', token, last }));

// shortcut: ConversationRelay has no "finished speaking" event, so we guess speech length before ending; fine for short goodbyes.
function hangUp(call, handoff, lastWords = '') {
  if (call.ended) return;
  call.ended = true;
  call.handoff = handoff;
  setTimeout(() => call.ws.readyState === 1 && call.ws.send(JSON.stringify({ type: 'end', handoffData: JSON.stringify(handoff) })), Math.min(9000, 500 + lastWords.length * 60));
}

function transfer(call, reason, words) {
  call.urgent = reason;
  if (!env.OWNER_PHONE) return say(call, `I'm marking this urgent and texting ${biz.ownerName} right now.`, true);
  if (words) say(call, words, true);
  hangUp(call, { reason: 'transfer', why: reason }, words || call.lastSaid || '');
}

// shortcut: guesses when her speech ends from its length; a caller talking non-stop for 10+ seconds could hear "still there?".
function armSilence(call) {
  clearTimeout(call.silence);
  const secs = Number(env.SILENCE_SECONDS ?? 10);
  if (!secs || call.ended) return;
  call.silence = setTimeout(() => {
    if (call.ended) return;
    const w = call.nudged ? 'I\'ll let you go for now. Feel free to call back anytime. Goodbye!' : 'Are you still there?';
    say(call, w, true);
    call.transcript.push('Nova: ' + w);
    call.lastSaid = w;
    if (call.nudged) return hangUp(call, { reason: 'silence' }, w);
    call.nudged = true;
    call.messages.push({ role: 'assistant', content: w });
    armSilence(call);
  }, (call.lastSaid || '').length * 60 + secs * 1000);
}

async function reply(call) {
  const ctl = (call.controller = new AbortController());
  let said = '';
  try {
    for (let round = 0; round < 4 && !call.ended; round++) {
      said = '';
      let pending = null; // hold one token back so the last one can carry last:true
      // Nova only gets the hang-up tool once the caller has said goodbye, so she can't wrap up on her own.
      const tools = BYE.test(lastCallerWords(call)) ? TOOLS : TOOLS.filter(t => t.function.name !== 'end_call');
      const out = await askAI(call.messages, { tools, signal: ctl.signal, onToken: t => {
        // shortcut: stop speaking after her first question so she waits for the answer; a rare two-question reply gets cut.
        if (ctl.signal.aborted || /\?/.test(said)) return;
        if (t.includes('?')) t = t.slice(0, t.indexOf('?') + 1);
        said += t; if (pending !== null) say(call, pending); pending = t;
      } });
      if (pending !== null) say(call, pending, true);
      call.roundText = said;
      if (said) { call.lastSaid = said; call.transcript.push('Nova: ' + said); }
      call.messages.push({ role: 'assistant', content: said || null, ...(out.calls.length && { tool_calls: out.calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.args || '{}' } })) }) });
      if (!out.calls.length) return;
      for (const c of out.calls) {
        let args = {};
        try { args = JSON.parse(c.args || '{}'); } catch {}
        let result;
        try { result = await runTool(call, c.name, args); } catch (e) {
          // A broken tool must not leave her stuck: apologise, promise a callback, and tell the owner.
          call.toolError = c.name === 'book_appointment' ? 'the booking did not save' : `${c.name.replace(/_/g, ' ')} failed`;
          console.error('[tool] error:', c.name, e.message);
          result = { ok: false, system_error: true, tell_caller: `Apologise: the system hiccupped and you couldn't save that. Promise ${biz.ownerName} will call them back today to confirm.` };
        }
        console.log(`[tool] ${c.name}`, JSON.stringify(args), '->', JSON.stringify(result));
        call.messages.push({ role: 'tool', tool_call_id: c.id, content: JSON.stringify(result) });
      }
      // After a goodbye attempt, or once she has asked a question, it's the caller's turn.
      if (out.calls.every(c => c.name === 'end_call') || said.includes('?')) return;
    }
  } catch (e) {
    if (ctl.signal.aborted) {
      if (said) { call.messages.push({ role: 'assistant', content: said }); call.lastSaid = said; call.transcript.push('Nova: ' + said); }
      return;
    }
    console.error('[ai] error:', e.message);
    call.aiFails = (call.aiFails || 0) + 1;
    if (call.aiFails >= 2) call.toolError = 'the AI service was busy';
    if (call.aiFails >= 2) return transfer(call, 'Nova could not reach her AI', `I'm so sorry, I'm having trouble on my end. Let me put you through to ${biz.ownerName}.`);
    say(call, "Sorry, I missed that. Could you say it again?", true);
  }
}

async function handle(call, m) {
  if (m.type === 'setup') {
    call.from = callerId(m.from);
    call.lastSaid = greeting(call.from);
    call.messages = [{ role: 'system', content: systemPrompt(call.from) }, { role: 'assistant', content: call.lastSaid }];
    armSilence(call);
    console.log(`[call] ${m.callSid} from ${call.from}`);
  } else if (m.type === 'prompt' && m.last && !call.ended) {
    const text = String(m.voicePrompt || '').trim();
    if (!text) return;
    console.log('[caller]', text);
    clearTimeout(call.silence);
    call.nudged = false;
    call.heardBeforeTurn = call.lastSaid;
    call.transcript.push('Caller: ' + text);
    call.messages.push({ role: 'user', content: text });
    const lower = text.toLowerCase();
    if (biz.urgentWords.some(w => lower.includes(w))) {
      const words = /hurt|injur|bleeding|unconscious/.test(lower)
        ? `If anyone is hurt, please call 911 first. I'm getting ${biz.ownerName} on the line right now.`
        : `That sounds urgent. I'm getting ${biz.ownerName} on the line right now, please stay with me.`;
      call.messages.push({ role: 'assistant', content: words });
      call.transcript.push('Nova: ' + words);
      return transfer(call, text, words);
    }
    await reply(call);
    armSilence(call);
  } else if (m.type === 'interrupt') {
    clearTimeout(call.silence);
    // The caller only heard part of Nova's last answer; keep the history honest.
    const last = call.messages.at(-1);
    if (last?.role === 'assistant' && last.content) last.content = (m.utteranceUntilInterrupt || '') + '... (cut off by the caller)';
    console.log('[interrupt] after:', m.utteranceUntilInterrupt);
  } else if (m.type === 'dtmf' && m.digit === '0') {
    transfer(call, 'caller pressed 0', `Sure, putting you through to ${biz.ownerName}.`);
  } else if (m.type === 'error') {
    console.error('[relay error]', m.description);
  }
}

async function finishCall(call) {
  if (!call.transcript.some(l => l.startsWith('Caller:'))) return;
  let info = { name: call.booking?.name || '', topic: '', summary: call.transcript.filter(l => l.startsWith('Caller:')).join(' ').slice(0, 300) };
  try {
    const out = await askAI([
      { role: 'system', content: 'Summarize this phone call for a busy tradesperson. Reply with JSON only: {"name": "caller first name or empty", "topic": "3 to 6 word topic, like deck repair quote", "summary": "one or two short sentences: what they want and key details. Only mention a booked time if the booking note at the end shows one; otherwise say nothing was booked yet."}' },
      { role: 'user', content: call.transcript.join('\n') + `\n(Booking actually made on this call: ${call.booking ? call.booking.kind + ' ' + spoken(call.booking.when) : 'none'})` },
    ]);
    info = { ...info, ...JSON.parse(out.text.match(/\{[\s\S]*\}/)[0]) };
    if (call.booking?.name) info.name = call.booking.name;
  } catch (e) { console.warn('[summary] fell back to plain transcript:', e.message); }

  const callers = readJson('callers.json', {});
  const prev = callers[call.from] || { calls: [] };
  if (call.from) callers[call.from] = { ...prev, name: info.name || prev.name || '', calls: [...prev.calls, { at: new Date().toISOString(), topic: info.topic, summary: info.summary }].slice(-5) };
  writeJson('callers.json', callers);

  const lines = [
    `${call.urgent ? 'URGENT call' : 'Call'} from ${info.name || prev.name || 'a caller'} (${call.from || 'unknown number'})${prev.calls.length ? `, called ${prev.calls.length} time(s) before` : ''}.`,
    info.summary,
    call.toolError ? `Heads up: Nova's system failed on this call (${call.toolError}). Please call them back to confirm.` : '',
    ...(call.cancelled || []).map(b => `Cancelled: ${b.kind} ${spoken(b.when)}.`),
    call.booking ? `Booked: ${call.booking.kind} ${spoken(call.booking.when)}${call.booking.address ? ' at ' + call.booking.address : ''}.` : 'Nothing booked.',
    call.urgent ? (call.handoff?.reason === 'transfer' ? 'Nova is putting them through to you now.' : 'Please call them back ASAP.') : '',
    '- Nova',
  ];
  await sms(lines.filter(Boolean).join('\n')).catch(e => console.error('[sms] error:', e.message));
}

// ---------- HTTP (Twilio webhooks) + WebSocket (the live call) ----------
const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  if (req.method === 'GET' && pathname === '/') return res.end('Nova phone is running.');
  if (req.method !== 'POST' || !['/voice', '/after-call', '/sms'].includes(pathname)) { res.writeHead(404); return res.end(); }
  let body = '';
  for await (const chunk of req) { body += chunk; if (body.length > 1e5) return req.destroy(); }
  const p = Object.fromEntries(new URLSearchParams(body));
  const base = env.PUBLIC_URL || `https://${req.headers.host}`;
  if (!validTwilio(base + req.url, p, req.headers['x-twilio-signature'])) { res.writeHead(403); return res.end('Bad signature. If you use a tunnel, set PUBLIC_URL in .env.'); }

  res.writeHead(200, { 'Content-Type': 'text/xml' });
  if (pathname === '/voice') {
    const voice = (env.TTS_PROVIDER ? ` ttsProvider="${esc(env.TTS_PROVIDER)}"` : '') + (env.TTS_VOICE ? ` voice="${esc(env.TTS_VOICE)}"` : '')
      // Any language: Deepgram detects what the caller speaks, ElevenLabs speaks whatever Nova answers in. MULTILINGUAL=off for English only.
      + (env.MULTILINGUAL !== 'off' && env.TTS_PROVIDER === 'ElevenLabs' ? ' transcriptionProvider="Deepgram" speechModel="nova-3-general" transcriptionLanguage="multi" ttsLanguage="multi"' : '');
    return res.end(`<?xml version="1.0" encoding="UTF-8"?><Response><Connect action="${esc(base)}/after-call"><ConversationRelay url="${esc(base.replace(/^http/, 'ws'))}/relay" welcomeGreeting="${esc(greeting(callerId(p.From)))}" welcomeGreetingInterruptible="any" interruptible="any"${voice}/></Connect></Response>`);
  }
  // /sms: a caller texts back. "C" cancels their next booking; anything else is passed on to the owner.
  if (pathname === '/sms') {
    const text = String(p.Body || '').trim(), bookings = readJson('bookings.json', []);
    const next = bookings.filter(b => b.phone === p.From && b.when > nowLocal()).sort((a, b) => a.when.localeCompare(b.when))[0];
    let reply;
    if (/^(c|cancel)\b/i.test(text)) {
      if (next) {
        writeJson('bookings.json', bookings.filter(b => b !== next));
        reply = `Done, your ${next.kind} on ${spoken(next.when)} is cancelled. Call anytime to rebook. - Nova`;
        sms(`Cancelled by text: ${next.name || 'a caller'} (${p.From}), ${next.kind} ${spoken(next.when)}.\n- Nova`).catch(e => console.error('[sms] error:', e.message));
      } else reply = `I couldn't find an upcoming booking for this number. Please call us and I'll help. - Nova`;
    } else {
      reply = `Hi, this is Nova at ${biz.businessName}! I've passed your message to ${biz.ownerName}. To book, just call this number anytime and I'll set it up. - Nova`;
      sms(`Text from ${next?.name || p.From}: ${text.slice(0, 300)}\n- Nova`).catch(e => console.error('[sms] error:', e.message));
    }
    return res.end(`<?xml version="1.0" encoding="UTF-8"?><Response><Message>${esc(reply)}</Message></Response>`);
  }
  // /after-call: ConversationRelay ended. Transfer if Nova asked for it, else hang up.
  let handoff = {};
  try { handoff = JSON.parse(p.HandoffData || '{}'); } catch {}
  if (handoff.reason === 'transfer' && env.OWNER_PHONE) {
    return res.end(`<?xml version="1.0" encoding="UTF-8"?><Response><Dial timeout="25">${esc(env.OWNER_PHONE)}</Dial><Say>Sorry, ${esc(biz.ownerName)} couldn't pick up. They have your message and will call you back very soon. Goodbye!</Say></Response>`);
  }
  res.end('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
});

// Only Twilio may open a live call: it signs the WebSocket handshake like a webhook (URL only, no params).
const fromTwilio = ({ req }) => {
  const url = (env.PUBLIC_URL || `https://${req.headers.host}`).replace(/^http/, 'ws') + req.url, sig = req.headers['x-twilio-signature'];
  const ok = validTwilio(url, {}, sig) || validTwilio(url.replace(/^ws/, 'http'), {}, sig);
  if (!ok) console.log('[relay] refused a connection without a valid Twilio signature');
  return ok;
};
new WebSocketServer({ server, path: '/relay', verifyClient: fromTwilio }).on('connection', ws => {
  const call = { ws, from: '', messages: [], transcript: [], queue: Promise.resolve() };
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    // Stop talking the moment the caller cuts in, then handle messages strictly in order.
    if (m.type === 'interrupt' || (m.type === 'prompt' && m.last)) call.controller?.abort();
    call.queue = call.queue.then(() => handle(call, m)).catch(e => console.error('[call] error:', e));
  });
  ws.on('close', () => { call.controller?.abort(); clearTimeout(call.silence); call.queue.then(() => finishCall(call)).catch(e => console.error('[finish] error:', e)); });
});

server.listen(PORT, () => console.log(`Nova phone listening on http://localhost:${PORT} (AI: ${engines.map(e => e.name).join(' -> ') || 'none set!'})`));

module.exports = { server, greeting, systemPrompt, TOOLS };
