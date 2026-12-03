// netlify/functions/stt.js
// Tilraunaverkefni: skilur talgreinirinn hreiminn?
//
// Nemandi les setningu upphátt. Vafrinn sendir upptökuna sem WAV (16 kHz, mónó, PCM16).
// Fallið talgreinir hana með Azure (is-IS) og OpenAI samtímis, reiknar orðavilluhlutfall
// (WER) á móti setningunni og vistar niðurstöðuna í Firestore-safninu stt_pilot.
//
// Persónuvernd: hljóðið er EKKI geymt. Aðeins textinn sem talgreinarnir skila, móðurmál,
// búsetutími, hópur og tilviljanakennt þátttakandanúmer. Engin nöfn, netföng eða uid.
//
// Umhverfisbreytur: AZURE_SPEECH_KEY, AZURE_SPEECH_REGION, OPENAI_API_KEY (til fyrir),
// STT_PILOT_CODE (ný – aðgangskóði tilraunarinnar), STT_OPENAI_MODEL (valfrjáls, sjálfgefið whisper-1).
//
// Aðgerðir (POST, JSON):
//   { action: 'config', kodi }                         → { sentences }
//   { action: 'transcribe', kodi, sentence_id, audio_base64, participant, group,
//     l1, l1_other, years_in_iceland, device, attempt, duration_s } → { azure, openai, wer }

const { admin, db } = require('./_shared/firebase');

// v1.1: samsett orð („smá stund“ = „smástund“) teljast ekki lengur villa
const PILOT_VERSION = 'v1.1';

// Setningarnar eru geymdar hér svo nemandi geti ekki sent annan „réttan texta“ en þann sem hann las.
// Hver setning prófar eitthvað í framburði sem L2-nemendum reynist oft erfitt.
const SENTENCES = [
  { id: 's01', text: 'Vinur minn vinnur í búðinni.',        focus: 'sérhljóðalengd (vinur/vinnur)' },
  { id: 's02', text: 'Ég á heima í Reykjavík.',             focus: 'grunnsetning, ey' },
  { id: 's03', text: 'Það er kalt úti í dag.',              focus: 'þ, ð, fráblástur (kalt)' },
  { id: 's04', text: 'Ég þekki hann ekki.',                 focus: 'aðblástur (kk)' },
  { id: 's05', text: 'Mig langar að fá kaffi og köku.',     focus: 'ng, ö, ff' },
  { id: 's06', text: 'Við förum í sund á laugardaginn.',    focus: 'ð, au, ö' },
  { id: 's07', text: 'Hvað kostar þessi peysa?',            focus: 'hv, þ, ss' },
  { id: 's08', text: 'Bróðir minn er mjög þreyttur.',       focus: 'þr, aðblástur (tt), ó' },
  { id: 's09', text: 'Ég þarf að hringja í lækninn.',       focus: 'rf, ng, æ, kn' },
  { id: 's10', text: 'Strætóinn kemur eftir smá stund.',    focus: 'str, ft, æ' },
];
const SENTENCE_BY_ID = Object.fromEntries(SENTENCES.map(s => [s.id, s]));

const MAX_AUDIO_BYTES = 16000 * 2 * 30 + 44; // 30 sekúndur af 16 kHz PCM16 + WAV-haus

function json(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

// ── Stöðlun og orðavilluhlutfall ───────────────────────────────
function normalize(text) {
  return String(text || '')
    .normalize('NFC')
    .toLocaleLowerCase('is')
    .replace(/[.,!?;:„“”"'‘’»«()\[\]\-–—…]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function words(text) {
  const n = normalize(text);
  return n ? n.split(' ') : [];
}

// Levenshtein á orðum með bakrakningu: skilar fjölda útskiptinga, brottfalla og innskota
// ásamt röðun (ref/hyp/op) sem nýtist í villugreiningu eftir framburðaratriðum.
// Samsett orð: „smá stund“ og „smástund“ eru sama svarið, bara ólík stafsetning.
// Ef orð í uppskriftinni er tvö samliggjandi orð úr setningunni skrifuð saman er því skipt,
// og ef tvö samliggjandi orð í uppskriftinni mynda saman eitt orð úr setningunni eru þau sameinuð.
// Annars telur útreikningurinn tvær villur (brottfall + útskipti) fyrir eitthvað sem heyrðist rétt.
function alignCompounds(r, h) {
  const splits = new Map();   // „smástund“ → ['smá', 'stund']
  for (let i = 0; i + 1 < r.length; i++) splits.set(r[i] + r[i + 1], [r[i], r[i + 1]]);
  const refWords = new Set(r);
  const out = [];
  for (let j = 0; j < h.length; j++) {
    if (!refWords.has(h[j]) && splits.has(h[j])) { out.push(...splits.get(h[j])); continue; }
    if (j + 1 < h.length && !refWords.has(h[j]) && refWords.has(h[j] + h[j + 1])) { out.push(h[j] + h[j + 1]); j++; continue; }
    out.push(h[j]);
  }
  return out;
}

function wordErrorRate(reference, hypothesis) {
  const r = words(reference);
  const h = alignCompounds(r, words(hypothesis));
  const rows = r.length + 1, cols = h.length + 1;
  const d = Array.from({ length: rows }, () => new Array(cols).fill(0));
  for (let i = 0; i < rows; i++) d[i][0] = i;
  for (let j = 0; j < cols; j++) d[0][j] = j;
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const cost = r[i - 1] === h[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
    }
  }
  const alignment = [];
  let i = r.length, j = h.length, subs = 0, dels = 0, ins = 0;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && d[i][j] === d[i - 1][j - 1] + (r[i - 1] === h[j - 1] ? 0 : 1)) {
      const same = r[i - 1] === h[j - 1];
      if (!same) subs++;
      alignment.unshift({ ref: r[i - 1], hyp: h[j - 1], op: same ? 'ok' : 'sub' });
      i--; j--;
    } else if (i > 0 && d[i][j] === d[i - 1][j] + 1) {
      dels++;
      alignment.unshift({ ref: r[i - 1], hyp: null, op: 'del' });
      i--;
    } else {
      ins++;
      alignment.unshift({ ref: null, hyp: h[j - 1], op: 'ins' });
      j--;
    }
  }
  const n = r.length;
  return {
    wer: n ? Math.round(((subs + dels + ins) / n) * 1000) / 1000 : null,
    subs, dels, ins, n,
    alignment,
  };
}

// ── Talgreinar ─────────────────────────────────────────────────
async function transcribeAzure(wav) {
  const region = process.env.AZURE_SPEECH_REGION;
  const url = `https://${region}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1` +
              `?language=is-IS&format=detailed&profanity=raw`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': process.env.AZURE_SPEECH_KEY,
        'Content-Type': 'audio/wav; codecs=audio/pcm; samplerate=16000',
        'Accept': 'application/json',
        'User-Agent': 'Malstodin',
      },
      body: wav,
    });
    const raw = await res.text();
    if (!res.ok) return { status: 'HttpError', error: `Azure ${res.status}: ${raw.slice(0, 300)}` };
    const data = JSON.parse(raw);
    const best = (data.NBest && data.NBest[0]) || {};
    return {
      status: data.RecognitionStatus || 'Unknown',
      // Lexical er notað í WER: orð eins og þau heyrðust, án tölustafa- eða greinarmerkjavinnslu
      lexical: best.Lexical ?? '',
      display: data.DisplayText ?? best.Display ?? '',
      confidence: typeof best.Confidence === 'number' ? Math.round(best.Confidence * 1000) / 1000 : null,
    };
  } catch (e) {
    return { status: 'Exception', error: String(e.message || e) };
  }
}

async function transcribeOpenAI(wav) {
  const model = process.env.STT_OPENAI_MODEL || 'whisper-1';
  try {
    const form = new FormData();
    form.append('file', new Blob([wav], { type: 'audio/wav' }), 'upptaka.wav');
    form.append('model', model);
    form.append('language', 'is');
    form.append('response_format', 'json');
    if (model === 'whisper-1') form.append('temperature', '0');
    // Ekkert „prompt“ sent: það myndi ýta talgreininum í átt að réttu setningunni og skekkja mælinguna.
    const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
      body: form,
    });
    const raw = await res.text();
    if (!res.ok) return { model, error: `OpenAI ${res.status}: ${raw.slice(0, 300)}` };
    const data = JSON.parse(raw);
    return { model, text: data.text ?? '' };
  } catch (e) {
    return { model, error: String(e.message || e) };
  }
}

// ── Hjálparföll ───────────────────────────────────────────────
const clip = (v, max = 60) => String(v ?? '').slice(0, max);

function checkCode(kodi) {
  const expected = process.env.STT_PILOT_CODE;
  if (!expected) return 'STT_PILOT_CODE vantar í umhverfisbreytur á Netlify.';
  if (String(kodi || '').trim().toLowerCase() !== expected.trim().toLowerCase()) return 'Rangur aðgangskóði.';
  return null;
}

function isWav16kMono(buf) {
  return buf.length > 44 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WAVE' &&
    buf.readUInt16LE(22) === 1 &&        // mónó
    buf.readUInt32LE(24) === 16000 &&    // 16 kHz
    buf.readUInt16LE(34) === 16;         // 16 bita
}

// ── Handler ───────────────────────────────────────────────────
exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method not allowed' });

  let body;
  try { body = JSON.parse(event.body || '{}'); }
  catch { return json(400, { error: 'Ógild beiðni' }); }

  const codeError = checkCode(body.kodi);
  if (codeError) return json(codeError.startsWith('STT_') ? 500 : 403, { error: codeError });

  if (body.action === 'config') {
    return json(200, { sentences: SENTENCES.map(({ id, text }) => ({ id, text })), version: PILOT_VERSION });
  }

  if (body.action !== 'transcribe') return json(400, { error: 'Óþekkt aðgerð' });

  for (const key of ['AZURE_SPEECH_KEY', 'AZURE_SPEECH_REGION', 'OPENAI_API_KEY']) {
    if (!process.env[key]) return json(500, { error: `${key} vantar í umhverfisbreytur.` });
  }

  const sentence = SENTENCE_BY_ID[body.sentence_id];
  if (!sentence) return json(400, { error: 'Óþekkt setning' });

  const wav = Buffer.from(String(body.audio_base64 || ''), 'base64');
  if (!isWav16kMono(wav)) return json(400, { error: 'Upptakan er ekki á réttu sniði (WAV 16 kHz mónó).' });
  if (wav.length > MAX_AUDIO_BYTES) return json(413, { error: 'Upptakan er of löng (hámark 30 sekúndur).' });

  const [azure, openai] = await Promise.all([transcribeAzure(wav), transcribeOpenAI(wav)]);

  const wer = {
    azure: azure.error ? null : wordErrorRate(sentence.text, azure.lexical),
    openai: openai.error ? null : wordErrorRate(sentence.text, openai.text),
  };

  const record = {
    pilot: PILOT_VERSION,
    created_at: admin.firestore.FieldValue.serverTimestamp(),
    participant: clip(body.participant, 16),
    group: clip(body.group, 20),
    l1: clip(body.l1, 40),
    l1_other: clip(body.l1_other, 60),
    years_in_iceland: clip(body.years_in_iceland, 30),
    device: clip(body.device, 40),
    attempt: Number.isInteger(body.attempt) ? body.attempt : 1,
    duration_s: typeof body.duration_s === 'number' ? Math.round(body.duration_s * 10) / 10 : null,
    sentence_id: sentence.id,
    prompt: sentence.text,
    focus: sentence.focus,
    azure,
    openai,
    wer_azure: wer.azure,
    wer_openai: wer.openai,
  };

  let saved = true;
  try {
    await db.collection('stt_pilot').add(record);
  } catch (e) {
    console.error('Gat ekki vistað í stt_pilot:', e);
    saved = false;
  }

  return json(200, {
    saved,
    azure: { status: azure.status, text: azure.lexical ?? '', error: azure.error ? true : undefined },
    openai: { text: openai.text ?? '', error: openai.error ? true : undefined },
    wer: { azure: wer.azure && wer.azure.wer, openai: wer.openai && wer.openai.wer },
  });
};

// Fyrir prófanir
exports._internal = { normalize, wordErrorRate, SENTENCES, isWav16kMono };
