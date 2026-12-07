'use strict';

/*
 * Envoi de SMS — fournisseur choisi par la variable SMS_PROVIDER :
 *   console       (défaut) n'envoie rien, affiche le SMS dans les journaux (pour tester)
 *   orange        API SMS Orange Developer (opérateur local au Sénégal)
 *   africastalking  Africa's Talking
 *   twilio        Twilio
 * L'envoi ne bloque jamais l'API : en cas d'échec, l'erreur est seulement journalisée.
 */

const PROVIDER = (process.env.SMS_PROVIDER || 'console').toLowerCase();
const COUNTRY = process.env.SMS_DEFAULT_COUNTRY_CODE || '221'; // Sénégal
const TIMEOUT = 10000;

// Convertit un numéro saisi par l'étudiant au format international (+221771234567)
function versE164(tel) {
  const brut = String(tel || '').trim();
  const d = brut.replace(/\D/g, '');
  if (!d) return null;
  if (brut.startsWith('+')) return '+' + d;
  if (d.startsWith('00')) return '+' + d.slice(2);
  if (d.startsWith(COUNTRY) && d.length === COUNTRY.length + 9) return '+' + d;
  if (d.length === 9) return '+' + COUNTRY + d;
  return null;
}

const masque = (n) => n.slice(0, 4) + '****' + n.slice(-3);

async function lire(res) {
  const txt = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${txt.slice(0, 200)}`);
  return txt;
}

/* ----- Twilio ----- */
async function twilio(to, message) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM;
  if (!sid || !token || !from) throw new Error('Variables TWILIO_* manquantes');
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ To: to, From: from, Body: message }),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  await lire(res);
}

/* ----- Africa's Talking ----- */
async function africastalking(to, message) {
  const username = process.env.AT_USERNAME;
  const apiKey = process.env.AT_API_KEY;
  if (!username || !apiKey) throw new Error('Variables AT_* manquantes');
  const host = username === 'sandbox' ? 'api.sandbox.africastalking.com' : 'api.africastalking.com';
  const params = { username, to, message };
  if (process.env.AT_SENDER_ID) params.from = process.env.AT_SENDER_ID;
  const res = await fetch(`https://${host}/version1/messaging`, {
    method: 'POST',
    headers: {
      apiKey,
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  await lire(res);
}

/* ----- Orange (SMS API, Orange Developer) ----- */
let orangeToken = { value: '', expire: 0 };

async function orangeJeton() {
  if (orangeToken.value && Date.now() < orangeToken.expire) return orangeToken.value;
  const id = process.env.ORANGE_CLIENT_ID;
  const secret = process.env.ORANGE_CLIENT_SECRET;
  if (!id || !secret) throw new Error('Variables ORANGE_* manquantes');
  const res = await fetch('https://api.orange.com/oauth/v3/token', {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${id}:${secret}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(TIMEOUT),
  });
  const json = JSON.parse(await lire(res));
  orangeToken = {
    value: json.access_token,
    expire: Date.now() + (Number(json.expires_in) - 60) * 1000,
  };
  return orangeToken.value;
}

async function orange(to, message) {
  const sender = process.env.ORANGE_SENDER; // ex. +221XXXXXXXXX, tel que déclaré sur Orange Developer
  if (!sender) throw new Error('ORANGE_SENDER manquant');
  const jeton = await orangeJeton();
  const res = await fetch(
    `https://api.orange.com/smsmessaging/v1/outbound/${encodeURIComponent('tel:' + sender)}/requests`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${jeton}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        outboundSMSMessageRequest: {
          address: 'tel:' + to,
          senderAddress: 'tel:' + sender,
          senderName: process.env.ORANGE_SENDER_NAME || undefined,
          outboundSMSTextMessage: { message },
        },
      }),
      signal: AbortSignal.timeout(TIMEOUT),
    }
  );
  await lire(res);
}

const FOURNISSEURS = { twilio, africastalking, orange };

/** Envoie un SMS. Ne lève jamais d'exception. Retourne true si envoyé. */
async function envoyerSms(telephone, message) {
  const to = versE164(telephone);
  if (!to) {
    console.warn('SMS ignoré : numéro non reconnu');
    return false;
  }
  try {
    if (PROVIDER === 'console') {
      console.log(`[SMS simulé → ${masque(to)}] ${message}`);
      return true;
    }
    const f = FOURNISSEURS[PROVIDER];
    if (!f) throw new Error(`SMS_PROVIDER inconnu : ${PROVIDER}`);
    await f(to, message);
    return true;
  } catch (err) {
    console.error(`Échec SMS (${PROVIDER}) vers ${masque(to)} :`, err.message);
    return false;
  }
}

module.exports = { envoyerSms, versE164 };
