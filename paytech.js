'use strict';

/*
 * Intégration PayTech (https://paytech.sn) — Wave, Orange Money, Free Money, carte bancaire.
 *
 * Fonctionnement :
 *   1. Le serveur appelle PayTech (request-payment) et reçoit une adresse de paiement.
 *   2. L'étudiant est redirigé vers la page sécurisée de PayTech et paie.
 *   3. PayTech appelle le serveur (IPN) : si la signature est valide et le montant correct,
 *      le paiement passe automatiquement à « validé ».
 *
 * Seule l'IPN signée peut valider un paiement : la redirection du navigateur ne prouve rien.
 */

const crypto = require('crypto');

const API_KEY = process.env.PAYTECH_API_KEY || '';
const API_SECRET = process.env.PAYTECH_API_SECRET || '';
const ENV = String(process.env.PAYTECH_ENV || 'test').toLowerCase() === 'prod' ? 'prod' : 'test';
const API_URL = process.env.PAYTECH_API_URL || 'https://paytech.sn/api/payment/request-payment';
const TARGET = process.env.PAYTECH_TARGET || '';
const PUBLIC_API_URL = (process.env.PUBLIC_API_URL || '').replace(/\/$/, '');
// Signature HMAC obligatoire par défaut (les empreintes SHA-256 seules sont identiques à chaque notification)
const REQUIRE_HMAC = process.env.PAYTECH_REQUIRE_HMAC !== 'false';

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function egal(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** PayTech est-il utilisable ? (clés présentes et adresse HTTPS pour recevoir la notification) */
function etat() {
  if (!API_KEY || !API_SECRET) {
    return { ok: false, raison: 'PAYTECH_API_KEY / PAYTECH_API_SECRET manquants' };
  }
  if (!/^https:\/\/[^/]+/.test(PUBLIC_API_URL)) {
    return { ok: false, raison: 'PUBLIC_API_URL (en https://) manquant : PayTech ne pourrait pas notifier le serveur' };
  }
  return { ok: true };
}

/** Crée une demande de paiement chez PayTech. Retourne { token, redirect_url } ou lève une erreur. */
async function creerPaiement({ numero, montant, mois, prenom, nom, successUrl, cancelUrl }) {
  const body = {
    item_name: `Cotisation AEERTT ${mois}`,
    item_price: montant,
    currency: 'XOF',
    ref_command: numero,
    command_name: `Cotisation AEERTT ${mois} - ${prenom} ${nom}`.slice(0, 200),
    env: ENV,
    ipn_url: `${PUBLIC_API_URL}/api/paytech/ipn`,
    success_url: successUrl,
    cancel_url: cancelUrl,
    custom_field: JSON.stringify({ numero }),
  };
  if (TARGET) body.target_payment = TARGET;

  const res = await fetch(API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      API_KEY,
      API_SECRET,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });

  let json = null;
  try {
    json = await res.json();
  } catch (e) {
    /* réponse non JSON */
  }

  // PayTech indique le succès par le champ "success" (1), pas par le code HTTP
  if (!res.ok || !json || Number(json.success) !== 1 || !json.token || !json.redirect_url) {
    const detail = json && (json.message || json.errors) ? JSON.stringify(json.message || json.errors) : `HTTP ${res.status}`;
    throw new Error('PayTech a refusé la demande : ' + String(detail).slice(0, 200));
  }
  if (!/^https:\/\//.test(String(json.redirect_url))) {
    throw new Error('Adresse de paiement PayTech non sécurisée');
  }
  return { token: String(json.token), redirect_url: String(json.redirect_url) };
}

/**
 * Vérifie qu'une notification vient bien de PayTech.
 *  - empreintes SHA-256 de la clé et du secret (nécessaire mais pas suffisant) ;
 *  - signature HMAC-SHA256 « montant|ref_command|clé » avec le secret (qui couvre le montant).
 * Retourne { ok, paye, raison }.
 */
function verifierIpn(b) {
  if (!API_KEY || !API_SECRET) return { ok: false, raison: 'PayTech non configuré' };

  if (!egal(b.api_key_sha256, sha256(API_KEY)) || !egal(b.api_secret_sha256, sha256(API_SECRET))) {
    return { ok: false, raison: 'empreintes SHA-256 invalides' };
  }

  const paye = Number(b.final_item_price || b.item_price);

  if (b.hmac_compute) {
    const recu = String(b.hmac_compute).toLowerCase();
    // La documentation parle de item_price, son exemple de code de final_item_price : on accepte les deux
    const candidats = [b.final_item_price, b.item_price].filter((v) => v !== undefined && v !== null && v !== '');
    const valide = candidats.some((montant) => {
      const attendu = crypto
        .createHmac('sha256', API_SECRET)
        .update(`${montant}|${b.ref_command}|${API_KEY}`)
        .digest('hex');
      return egal(recu, attendu);
    });
    if (!valide) return { ok: false, raison: 'signature HMAC invalide' };
    return { ok: true, paye };
  }

  if (REQUIRE_HMAC) return { ok: false, raison: 'signature HMAC absente (hmac_compute)' };
  return { ok: true, paye };
}

/**
 * Décide quoi faire d'une notification IPN. Ne touche à aucune donnée :
 * retourne { http, texte, action, ... } que le serveur applique.
 * `trouver(ref)` est appelé seulement après la vérification de signature.
 */
async function evaluerIpn(b, trouver) {
  const v = verifierIpn(b);
  if (!v.ok) return { http: 401, texte: 'IPN KO NOT FROM PAYTECH', log: v.raison };

  if (String(b.env || '').toLowerCase() !== ENV) {
    return { http: 200, texte: 'IPN IGNORED', log: `environnement reçu "${b.env}" ≠ "${ENV}"` };
  }

  const p = await trouver(String(b.ref_command || ''));
  if (!p || p.moyen !== 'PayTech') {
    return { http: 404, texte: 'IPN KO UNKNOWN REF', log: `référence inconnue ${String(b.ref_command).slice(0, 30)}` };
  }
  if (b.token && p.reference && !egal(b.token, p.reference)) {
    return { http: 400, texte: 'IPN KO TOKEN', log: `jeton différent pour ${p.numero}` };
  }

  const evenement = b.type_event || 'sale_complete';
  const ok = { http: 200, texte: 'IPN OK' };

  if (evenement === 'sale_canceled') {
    return { ...ok, action: p.statut === 'en_attente' ? 'rejeter' : 'rien' };
  }
  if (evenement !== 'sale_complete') return { ...ok, action: 'rien' }; // remboursement, transfert…

  if (p.statut === 'valide') return { ...ok, action: 'rien' };

  // En production, le montant réellement payé doit être celui enregistré (en test PayTech débite 100-150 FCFA au hasard)
  if (ENV === 'prod' && v.paye !== p.montant) {
    return {
      ...ok,
      action: 'noter',
      note: `Montant payé ${v.paye} FCFA ≠ ${p.montant} FCFA attendu : à vérifier`,
      log: `montant incohérent pour ${p.numero}`,
    };
  }

  return { ...ok, action: 'valider', moyen: String(b.payment_method || '').slice(0, 40) };
}

module.exports = { etat, creerPaiement, verifierIpn, evaluerIpn, ENV };
