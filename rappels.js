'use strict';

/*
 * Rappels de fin de mois par notification (Web Push) — sans service payant.
 *
 *  - L'étudiant installe le site sur son téléphone et active les rappels.
 *  - Chaque jour, une tâche automatique (GitHub Actions) appelle /api/cron/rappel.
 *  - Pendant les derniers jours du mois (RAPPEL_JOURS, 3 par défaut), le serveur envoie
 *    une notification à ceux qui n'ont pas encore de paiement pour le mois en cours.
 *
 * Les clés VAPID (identité du serveur auprès de Google/Mozilla) sont créées automatiquement
 * au premier démarrage et conservées dans la base. Aucune configuration manuelle.
 * Notification sans contenu chiffré : le texte est écrit dans sw.js, côté site.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FICHIER = path.join(DATA_DIR, 'rappels.json');
const JOURS = Math.max(1, Math.min(7, Number(process.env.RAPPEL_JOURS) || 3));
const MAX_ABONNES = 5000;
const SUJET = process.env.VAPID_SUBJECT || (process.env.PUBLIC_SITE_URL || '').replace(/\/$/, '') || 'mailto:contact@aeertt.sn';

/* ---------- Accès à la base (même logique de nettoyage que stockage.js) ---------- */
function nettoyerUrl(v) {
  const m = String(v || '').match(/https?:\/\/[^\s'"`,;)]+/);
  return m ? m[0].replace(/\/$/, '') : '';
}
function nettoyerJeton(v) {
  const t = String(v || '');
  const m = t.match(/token['"]?\s*[:=]\s*['"]([^'"\s]+)['"]/i) || t.match(/TOKEN\s*=\s*"?([^"\s]+)"?/);
  return (m ? m[1] : t).replace(/^[\s'"`]+|[\s'"`,;]+$/g, '').replace(/\s+/g, '');
}
const U_URL = nettoyerUrl(process.env.UPSTASH_REDIS_REST_URL);
const U_TOKEN = nettoyerJeton(process.env.UPSTASH_REDIS_REST_TOKEN);
const UPSTASH = Boolean(U_URL && U_TOKEN);

async function redis(args) {
  const res = await fetch(U_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${U_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(10000),
  });
  let json = null;
  try {
    json = await res.json();
  } catch (e) {
    /* réponse non JSON */
  }
  if (!res.ok || !json || json.error) throw new Error('Upstash : ' + ((json && json.error) || 'HTTP ' + res.status));
  return json.result;
}

function lireFichier() {
  try {
    const o = JSON.parse(fs.readFileSync(FICHIER, 'utf8'));
    return { kv: o.kv || {}, abonnes: o.abonnes || {} };
  } catch (e) {
    if (e.code === 'ENOENT') return { kv: {}, abonnes: {} };
    throw e;
  }
}
function ecrireFichier(o) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = FICHIER + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(o, null, 2));
  fs.renameSync(tmp, FICHIER);
}

const base = {
  async kvGet(cle) {
    if (UPSTASH) return redis(['GET', 'aeertt:' + cle]);
    return lireFichier().kv[cle] || null;
  },
  async kvSet(cle, valeur) {
    if (UPSTASH) return void (await redis(['SET', 'aeertt:' + cle, valeur]));
    const o = lireFichier();
    o.kv[cle] = valeur;
    ecrireFichier(o);
  },
  async abonnes() {
    if (UPSTASH) {
      const r = await redis(['HGETALL', 'aeertt:abonnes']);
      const valeurs = Array.isArray(r) ? r.filter((_, i) => i % 2 === 1) : Object.values(r || {});
      const liste = [];
      for (const v of valeurs) {
        try {
          liste.push(typeof v === 'string' ? JSON.parse(v) : v);
        } catch (e) {
          /* ligne illisible ignorée */
        }
      }
      return liste;
    }
    return Object.values(lireFichier().abonnes);
  },
  async ajouter(id, abonne) {
    if (UPSTASH) return void (await redis(['HSET', 'aeertt:abonnes', id, JSON.stringify(abonne)]));
    const o = lireFichier();
    o.abonnes[id] = abonne;
    ecrireFichier(o);
  },
  async retirer(id) {
    if (UPSTASH) return void (await redis(['HDEL', 'aeertt:abonnes', id]));
    const o = lireFichier();
    delete o.abonnes[id];
    ecrireFichier(o);
  },
};

/* ---------- Clés VAPID ---------- */
const b64u = (buf) => Buffer.from(buf).toString('base64url');
let promesseCles = null;

function cles() {
  if (!promesseCles) {
    promesseCles = (async () => {
      let jwk;
      let pub;
      const brut = await base.kvGet('vapid');
      if (brut) {
        ({ jwk, pub } = JSON.parse(brut));
      } else {
        const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const k = privateKey.export({ format: 'jwk' });
        jwk = { kty: k.kty, crv: k.crv, x: k.x, y: k.y, d: k.d };
        pub = b64u(Buffer.concat([Buffer.from([4]), Buffer.from(k.x, 'base64url'), Buffer.from(k.y, 'base64url')]));
        await base.kvSet('vapid', JSON.stringify({ jwk, pub }));
      }
      return { pub, privee: crypto.createPrivateKey({ key: jwk, format: 'jwk' }) };
    })().catch((e) => {
      promesseCles = null; // nouvelle tentative à la prochaine demande
      throw e;
    });
  }
  return promesseCles;
}

function jwt(privee, audience) {
  const entete = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const corps = b64u(JSON.stringify({ aud: audience, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SUJET }));
  const signature = crypto.sign('sha256', Buffer.from(`${entete}.${corps}`), { key: privee, dsaEncoding: 'ieee-p1363' });
  return `${entete}.${corps}.${b64u(signature)}`;
}

/* ---------- Envoi d'une notification ---------- */
// Seuls les services de notification connus sont acceptés (évite qu'on fasse appeler n'importe quelle adresse au serveur)
const HOTES_AUTORISES = [
  /^fcm\.googleapis\.com$/,
  /^android\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^[\w-]+\.push\.services\.mozilla\.com$/,
  /^[\w.-]+\.push\.apple\.com$/,
  /^[\w.-]+\.notify\.windows\.com$/,
];
const HOTES_EXTRA = String(process.env.PUSH_HOTES_EXTRA || '').split(',').map((s) => s.trim()).filter(Boolean); // tests

function endpointValide(endpoint) {
  try {
    const u = new URL(endpoint);
    if (HOTES_EXTRA.includes(u.hostname)) return true;
    return u.protocol === 'https:' && HOTES_AUTORISES.some((r) => r.test(u.hostname)) && endpoint.length < 1000;
  } catch (e) {
    return false;
  }
}

/** Retourne le code HTTP du service de notification (201 = envoyé ; 404/410 = abonnement périmé). */
async function envoyerPush(endpoint) {
  const { pub, privee } = await cles();
  const origine = new URL(endpoint).origin;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: `vapid t=${jwt(privee, origine)}, k=${pub}`, TTL: '86400', Urgency: 'normal' },
    signal: AbortSignal.timeout(10000),
  });
  return res.status;
}

/* ---------- Dates ---------- */
function etatDuMois(maintenant = new Date()) {
  const annee = maintenant.getUTCFullYear();
  const mois = maintenant.getUTCMonth();
  const dernier = new Date(Date.UTC(annee, mois + 1, 0)).getUTCDate();
  const jour = maintenant.getUTCDate();
  return {
    jour,
    dernier,
    restants: dernier - jour,
    mois: `${annee}-${String(mois + 1).padStart(2, '0')}`,
    date: maintenant.toISOString().slice(0, 10),
  };
}

function normaliser(t) {
  let d = String(t || '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('221')) d = d.slice(3);
  return d;
}

/* ---------- Routes ---------- */
module.exports = function installer(app, { stockage, admin, wrap }) {
  // Clé publique, nécessaire au navigateur pour s'abonner
  app.get(
    '/api/push/cle',
    wrap(async (req, res) => {
      res.json({ cle: (await cles()).pub });
    })
  );

  app.post(
    '/api/push/abonner',
    wrap(async (req, res) => {
      const b = req.body || {};
      const s = b.subscription || {};
      if (!endpointValide(s.endpoint)) {
        return res.status(400).json({ error: 'Abonnement non reconnu par ce serveur.' });
      }
      const tel = normaliser(b.telephone);
      if (b.telephone && (tel.length < 8 || tel.length > 15)) {
        return res.status(400).json({ error: 'Numéro de téléphone invalide.' });
      }
      const id = crypto.createHash('sha256').update(s.endpoint).digest('hex').slice(0, 32);
      const existants = await base.abonnes();
      if (existants.length >= MAX_ABONNES && !existants.some((a) => a.id === id)) {
        return res.status(503).json({ error: 'Trop d’abonnements pour le moment.' });
      }
      await base.ajouter(id, { id, endpoint: s.endpoint, tel, date: new Date().toISOString() });
      res.status(201).json({ ok: true });
    })
  );

  app.post(
    '/api/push/desabonner',
    wrap(async (req, res) => {
      const endpoint = req.body && req.body.endpoint;
      if (typeof endpoint === 'string') {
        await base.retirer(crypto.createHash('sha256').update(endpoint).digest('hex').slice(0, 32));
      }
      res.json({ ok: true });
    })
  );

  // Appelée chaque jour par la tâche automatique (jeton d'administration obligatoire)
  async function rappel(req, res) {
    const force = req.query.force === '1';
    const essai = req.query.essai === '1';
    const etat = etatDuMois();
    if (!force && etat.restants >= JOURS) {
      return res.json({ ok: true, envoye: false, raison: `Pas dans les ${JOURS} derniers jours du mois`, ...etat });
    }
    const dejaFait = (await base.kvGet('dernier-rappel')) === etat.date;
    if (!force && !essai && dejaFait) {
      return res.json({ ok: true, envoye: false, raison: 'Déjà envoyé aujourd’hui', ...etat });
    }

    // Les étudiants ayant déjà un paiement (validé ou en attente) pour le mois n'ont pas besoin du rappel
    const paiements = await stockage.tous();
    const aJour = new Set(paiements.filter((p) => p.mois === etat.mois && p.statut !== 'rejete').map((p) => p.tel));
    const abonnes = await base.abonnes();
    const cibles = abonnes.filter((a) => !a.tel || !aJour.has(a.tel));

    if (essai) {
      return res.json({ ok: true, envoye: false, essai: true, abonnes: abonnes.length, cibles: cibles.length, ...etat });
    }

    let envoyes = 0;
    let supprimes = 0;
    let echecs = 0;
    for (const a of cibles) {
      try {
        const code = await envoyerPush(a.endpoint);
        if (code >= 200 && code < 300) envoyes++;
        else if (code === 404 || code === 410) {
          await base.retirer(a.id); // abonnement expiré ou application désinstallée
          supprimes++;
        } else {
          echecs++;
          console.warn('Push refusé, code', code);
        }
      } catch (err) {
        echecs++;
        console.warn('Push en échec :', err.message);
      }
    }
    if (!force) await base.kvSet('dernier-rappel', etat.date);
    res.json({ ok: true, envoye: true, abonnes: abonnes.length, cibles: cibles.length, envoyes, supprimes, echecs, ...etat });
  }
  app.post('/api/cron/rappel', admin, wrap(rappel));
  app.get('/api/cron/rappel', admin, wrap(rappel));
};

module.exports._interne = { etatDuMois, endpointValide, normaliser, envoyerPush, cles, jwt };
