'use strict';

/*
 * Intégration SasPay (https://docs.saspay.me) — Wave, Orange Money, carte… sur la page de paiement SasPay.
 *
 * Fonctionnement :
 *   1. Le serveur crée une « session de checkout » chez SasPay et renvoie son adresse au membre.
 *   2. Le membre paie sur la page SasPay (il choisit Wave, Orange Money, etc.).
 *   3. SasPay prévient le serveur par un webhook signé (HMAC-SHA256). Le serveur NE FAIT PAS confiance au contenu :
 *      il redemande lui-même à SasPay l'état de la session (avec la clé secrète) avant de valider.
 *   4. En secours, l'état est aussi vérifié quand le membre ouvre son reçu ou son historique.
 *
 * Variables d'environnement (Render) :
 *   SASPAY_API_KEY         clé secrète (sk_live_… ou sk_test_…)            — obligatoire
 *   SASPAY_WEBHOOK_SECRET  secret de signature du webhook                 — recommandé
 *   SASPAY_EMAIL           e-mail transmis à SasPay (obligatoire chez eux) — conseillé (e-mail du trésorier)
 *   SASPAY_API_URL         adresse de l'API (facultatif)
 */

const crypto = require('crypto');

const CLE = (process.env.SASPAY_API_KEY || '').trim();
const SECRET = (process.env.SASPAY_WEBHOOK_SECRET || '').trim();
const EMAIL = (process.env.SASPAY_EMAIL || '').trim();
const BASE = (
  process.env.SASPAY_API_URL ||
  (CLE.startsWith('sk_test_') ? 'https://sandbox-api.saspay.me/api/v1' : 'https://api.saspay.me/api/v1')
).replace(/\/$/, '');

function etat() {
  if (!/^sk_(live|test)_\S{10,}$/.test(CLE)) return { ok: false, raison: 'SASPAY_API_KEY absente ou invalide' };
  return { ok: true, webhook: Boolean(SECRET), mode: CLE.startsWith('sk_test_') ? 'test' : 'live' };
}

const egal = (a, b) => {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/** Appel à l'API SasPay. Le message d'erreur ne contient jamais la clé. */
async function appel(chemin, { method = 'GET', body } = {}) {
  const res = await fetch(BASE + chemin, {
    method,
    headers: { Authorization: `Bearer ${CLE}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  let json = null;
  try {
    json = await res.json();
  } catch (e) {
    /* réponse non JSON */
  }
  if (!res.ok || (json && json.success === false)) {
    // Détail de l'erreur (champ refusé, etc.) pour les journaux : jamais la clé, jamais l'en-tête d'autorisation
    let msg = '';
    if (json) {
      const e = json.error || json.errors || json.detail || json.message;
      msg = typeof e === 'string' ? e : JSON.stringify(e || json);
    }
    throw new Error(`SasPay HTTP ${res.status}${msg ? ' : ' + String(msg).replace(/sk_(live|test)_\S+/g, '[clé]').slice(0, 300) : ''}`);
  }
  return (json && json.data) || json || {};
}

/** Crée la page de paiement. Retourne { id, url }. */
async function creerSession({ numero, montant, prenom, nom, returnUrl }) {
  const body = {
    amount: `${montant}.00`,
    currency: 'XOF',
    country: 'SN',
    description: `Cotisation AEERTT ${numero}`,
    customer_name: `${prenom} ${nom}`.trim().slice(0, 80),
    customer_email: EMAIL || `${numero.toLowerCase()}@example.com`,
    metadata: { numero },
  };
  if (returnUrl) body.return_url = returnUrl;
  const d = await appel('/checkout-sessions/', { method: 'POST', body });
  const url = String(d.checkout_url || '');
  if (!d.id || !/^https:\/\//.test(url)) throw new Error('SasPay : réponse inattendue (pas d’adresse de paiement)');
  return { id: String(d.id), url };
}

const encode = (id) => encodeURIComponent(String(id));

/**
 * Décide quoi faire d'un paiement SasPay en attente en interrogeant SasPay.
 * Ne touche à aucune donnée : retourne { action, ... } que l'appelant applique.
 */
async function evaluer(p) {
  if (!p || p.moyen !== 'SasPay' || !p.saspayId) return { action: 'rien' };
  const s = await appel(`/checkout-sessions/${encode(p.saspayId)}/status/`);
  const reussi = String(s.status || '').toUpperCase() === 'PAID' && String(s.transaction_status || 'SUCCESS').toUpperCase() === 'SUCCESS';
  if (!reussi) return { action: 'rien' };

  if (s.transaction_id) {
    // Double contrôle sur la transaction elle-même (statut et montant)
    const v = await appel(`/payments/${encode(s.transaction_id)}/verify/`);
    if (v.status && String(v.status).toUpperCase() !== 'SUCCESS') return { action: 'rien' };
    if (v.requested_amount !== undefined && v.requested_amount !== null && Math.round(Number(v.requested_amount)) !== p.montant) {
      return { action: 'noter', note: `Montant SasPay ${v.requested_amount} ≠ ${p.montant} FCFA attendu : à vérifier` };
    }
  }
  return { action: 'valider', ref: String(s.transaction_reference || s.transaction_id || '').slice(0, 60) };
}

/** Évalue puis applique. Retourne le paiement à jour. Une validation en double n'envoie qu'un SMS. */
async function reconcilier(p, deps) {
  const { stockage, envoyerSms, fcfa, adminPhone } = deps;
  try {
    const r = await evaluer(p);
    if (r.action === 'valider') {
      const { modifie, p: maj } = await stockage.maj(p.numero, (x) => {
        if (x.statut === 'valide') return false;
        x.statut = 'valide';
        x.dateStatut = new Date().toISOString();
        x.methodeSaspay = r.ref;
        delete x.note;
      });
      if (modifie) {
        envoyerSms(maj.telephone, `AEERTT : votre paiement ${maj.numero} (${fcfa(maj.montant)}, ${maj.mois}) est valide. Merci !`);
        if (adminPhone) {
          envoyerSms(adminPhone, `AEERTT : paiement SasPay ${maj.numero} valide - ${maj.prenom} ${maj.nom}, ${fcfa(maj.montant)}.`);
        }
      }
      return maj || p;
    }
    if (r.action === 'noter') {
      const { p: maj } = await stockage.maj(p.numero, (x) => {
        x.note = r.note;
      });
      return maj || p;
    }
  } catch (err) {
    console.warn('SasPay, vérification impossible :', p.numero, err.message);
  }
  return p;
}

// Évite de questionner SasPay en boucle pour le même paiement (ex. page rechargée plusieurs fois)
const dernier = new Map();
function peutVerifier(numero, delaiMs = 8000) {
  const t = Date.now();
  if (t - (dernier.get(numero) || 0) < delaiMs) return false;
  dernier.set(numero, t);
  if (dernier.size > 2000) dernier.clear();
  return true;
}

/** Vérifie les paiements SasPay en attente d'une liste (reçu, historique). Retourne la liste mise à jour. */
async function reconcilierListe(liste, deps, max = 5) {
  if (!etat().ok) return liste;
  const attente = liste.filter((p) => p.moyen === 'SasPay' && p.statut === 'en_attente' && p.saspayId).slice(0, max);
  const maj = new Map();
  for (const p of attente) {
    if (peutVerifier(p.numero)) maj.set(p.numero, await reconcilier(p, deps));
  }
  return liste.map((p) => maj.get(p.numero) || p);
}

/** Webhook SasPay : placé avant la limitation de débit. Seule une signature correcte déclenche la vérification. */
function installer(app, deps) {
  const { stockage, wrap } = deps;

  app.post(
    '/api/saspay/webhook',
    wrap(async (req, res) => {
      if (!SECRET) return res.status(503).json({ error: 'Webhook non configuré (SASPAY_WEBHOOK_SECRET).' });
      const ts = String(req.get('x-webhook-timestamp') || '');
      const sig = String(req.get('x-webhook-signature') || '').toLowerCase();
      const brut = req.rawBody;
      if (!/^\d{9,12}$/.test(ts) || !sig || !Buffer.isBuffer(brut)) return res.status(401).json({ error: 'Signature absente.' });
      if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return res.status(401).json({ error: 'Horodatage trop ancien.' });
      const attendu = crypto.createHmac('sha256', SECRET).update(`${ts}.`).update(brut).digest('hex');
      if (!egal(sig, attendu)) {
        console.warn('Webhook SasPay : signature invalide');
        return res.status(401).json({ error: 'Signature invalide.' });
      }

      const evenement = String((req.body && req.body.event) || '');
      res.status(200).json({ ok: true }); // réponse rapide : SasPay attend 15 s au maximum

      if (!evenement.startsWith('transaction.')) return;
      try {
        const liste = (await stockage.tous())
          .filter((p) => p.moyen === 'SasPay' && p.statut === 'en_attente' && p.saspayId)
          .sort((a, b) => String(b.date).localeCompare(String(a.date)))
          .slice(0, 15);
        for (const p of liste) await reconcilier(p, deps);
      } catch (err) {
        console.warn('Webhook SasPay, traitement en échec :', err.message);
      }
    })
  );
}

module.exports = { etat, creerSession, evaluer, reconcilier, reconcilierListe, installer };

