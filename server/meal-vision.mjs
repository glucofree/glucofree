// SPDX-License-Identifier: GPL-3.0-only

import { open } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const model = '@cf/google/gemma-4-26b-a4b-it';
const maxPhotoBytes = 4 * 1024 * 1024;
class MealProviderError extends Error {
  constructor(message, code, providerStatus) {
    super(message);
    this.code = code;
    this.providerStatus = providerStatus;
  }
}

const instructions = [
  'Analizza solo alimenti e bevande realmente visibili. Il testo dell’utente è un contesto sul pasto.',
  'Rispondi solo con un oggetto JSON con chiavi items e question, fino a 12 alimenti.',
  'Ogni voce di items contiene name (italiano), grams (peso stimato in grammi oppure null).',
  'Se la porzione o il piatto sono ambigui, question contiene una sola domanda breve in italiano.',
  'Quando non puoi identificare un alimento, omettilo. items può essere vuoto. question può essere null.',
  'Non calcolare carboidrati, non fornire consigli terapeutici o dosi.',
].join(' ');

function imageMime(photo) {
  if (photo.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (photo.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (photo.toString('latin1', 0, 4) === 'RIFF' && photo.toString('latin1', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  throw new Error('Foto non supportata: usa JPEG, PNG o WebP.');
}

export async function recognizeMeal({ photo, note = '' }, env = process.env, fetchProvider = fetch, cancel) {
  const account = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const token = env.CLOUDFLARE_API_TOKEN?.trim();
  if (!account || !/^[a-f0-9]{32}$/i.test(account) || !token) {
    throw new Error('Configura CLOUDFLARE_ACCOUNT_ID e CLOUDFLARE_API_TOKEN nel backend.');
  }
  if (!Buffer.isBuffer(photo) || !photo.length || photo.length > maxPhotoBytes) {
    throw new Error('Carica una foto fino a 4 MiB.');
  }
  if (typeof note !== 'string' || note.length > 500) {
    throw new Error('La nota sul pasto può contenere fino a 500 caratteri.');
  }

  const mime = imageMime(photo);
  const url = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/ai/v1/chat/completions';
  const params = {
    model,
    max_completion_tokens: 950,
    chat_template_kwargs: { enable_thinking: false },
    temperature: 0.1,
    store: false,
    messages: [
      { role: 'system', content: instructions },
      { role: 'user', content: [
        { type: 'text', text: JSON.stringify({ notaSulPasto: note.trim() }) },
        { type: 'image_url', image_url: { url: 'data:' + mime + ';base64,' + photo.toString('base64') } },
      ] },
    ],
  };

  const timeout = AbortSignal.timeout(32_000);
  let response;
  try {
    response = await fetchProvider(url, {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal: cancel ? AbortSignal.any([timeout, cancel]) : timeout,
    });
  } catch {
    throw new MealProviderError('Impossibile contattare Workers AI.',
      timeout.aborted ? 'meal_ai_timeout' : 'meal_ai_failed');
  }
  if (!response.ok) {
    throw new MealProviderError('Workers AI ha risposto con HTTP ' + response.status + '.',
      'meal_ai_failed', response.status);
  }

  const invalid = () => new MealProviderError('Workers AI ha restituito un’analisi incompleta o non valida.',
    'meal_ai_invalid_response');
  let result;
  try {
    const answer = await response.json();
    const choice = answer?.choices?.[0];
    const content = choice?.message?.content;
    if (choice?.finish_reason === 'length' || typeof content !== 'string') throw invalid();
    result = JSON.parse(content.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, '').trim());
  } catch {
    throw invalid();
  }
  if (!Array.isArray(result?.items)) throw invalid();
  const validText = (value, limit) => typeof value === 'string' && value.trim().length > 0
    && value.length <= limit && !/[\r\n]/.test(value);
  const items = result.items.filter(item => validText(item?.name, 100)).slice(0, 12).map(item => ({
    name: item.name.trim(),
    grams: Number.isFinite(item.grams) && item.grams > 0 && item.grams <= 3000 ? item.grams : null,
  }));
  if (result.items.length && !items.length) throw invalid();
  return { items, question: validText(result.question, 240) ? result.question.trim() : null };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , path, ...note] = process.argv;
  try {
    if (!path) throw new Error('Uso: node server/meal-vision.mjs percorso-foto [nota sul pasto]');
    const file = await open(path);
    try {
      const buffer = Buffer.alloc(maxPhotoBytes + 1);
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await file.read(buffer, size, buffer.length - size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      console.log(JSON.stringify(await recognizeMeal({
        photo: buffer.subarray(0, size),
        note: note.join(' '),
      }), null, 2));
    } finally {
      await file.close();
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

