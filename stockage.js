
'use strict';

/*
 * Stockage des paiements. Deux modes, choisis automatiquement :
 *
 *   upstash  (si UPSTASH_REDIS_REST_URL et UPSTASH_REDIS_REST_TOKEN sont définis)
 *            Base Redis hébergée (offre gratuite) : les données SURVIVENT aux redémarrages.
 *            Indispensable sur Render gratuit, dont les fichiers sont effacés à chaque veille.
 *   fichier  (sinon) paiements.json dans DATA_DIR. À réserver à un serveur avec disque
 *            permanent (VPS + volume Docker).
 *
 * Toutes les fonctions sont asynchrones. Les écritures sont sérialisées dans le processus
 * (un seul serveur) pour éviter qu'une écriture n'en écrase une autre.
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DATA_DIR, 'paiements.json');
// Nettoie une valeur collée à la main : guillemets, espaces, retours à la ligne, morceau de code…
function nettoyerUrl(v) {
  const m = String(v || '').match(/https?:\/\/[^\s'"`,;)]+/);
  return m ? m[0].replace(/\/$/, '') : '';
}
function nettoyerJeton(v) {
  let t = String(v || '');
  const m = t.match(/token['"]?\s*[:=]\s*['"]([^'"\s]+)['"]/i) || t.match(/TOKEN\s*=\s*"?([^"\s]+)"?/);
  if (m) t = m[1];
  return t.replace(/^[\s'"`]+|[\s'"`,;]+$/g, '').replace(/\s+/g, '');
}
const U_URL = nettoyerUrl(process.env.UPSTASH_REDIS_REST_URL);
const U_TOKEN = nettoyerJeton(process.env.UPSTASH_REDIS_REST_TOKEN);
const CLE = process.env.STOCKAGE_CLE || 'aeertt:paiements';

const MODE = U_URL && U_TOKEN ? 'upstash' : 'fichier';
if (MODE === 'upstash' && !/^https:\/\//.test(U_URL)) {
  throw new Error('UPSTASH_REDIS_REST_URL doit commencer par https://');
}

/* ---------- Verrou d'écriture ---------- */
let verrou = Promise.resolve();
function exclusif(tache) {
  const r = verrou.then(() => tache());
  verrou = r.catch(() => {});
  return r;
}

const parDate = (a, b) => String(a.date).localeCompare(String(b.date));

/* ---------- Mode fichier ---------- */
function lireFichier() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}
function ecrireFichier(liste) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(liste, null, 2));
  fs.renameSync(tmp, FILE);
}

const fichier = {
  async tous() {
    return lireFichier().sort(parDate);
  },
  async trouver(numero) {
    return lireFichier().find((p) => p.numero === numero) || null;
  },
  async ajouter(paiement) {
    return exclusif(async () => {
      const liste = lireFichier();
      liste.push(paiement);
      ecrireFichier(liste);
    });
  },
  async supprimer(numero) {
    return exclusif(async () => {
      const liste = lireFichier();
      const reste = liste.filter((x) => x.numero !== numero);
      if (reste.length === liste.length) return false;
      ecrireFichier(reste);
      return true;
    });
  },
  async maj(numero, fn) {
    return exclusif(async () => {
      const liste = lireFichier();
      const p = liste.find((x) => x.numero === numero);
      if (!p) return { trouve: false, modifie: false, p: null };
      if (fn(p) === false) return { trouve: true, modifie: false, p };
      ecrireFichier(liste);
      return { trouve: true, modifie: true, p };
    });
  },
};

/* ---------- Mode Upstash (Redis via HTTPS, sans dépendance) ---------- */
async function commande(args) {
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
  if (!res.ok || !json || json.error) {
    throw new Error('Upstash : ' + ((json && json.error) || 'HTTP ' + res.status));
  }
  return json.result;
}

function versListe(resultat) {
  const valeurs = Array.isArray(resultat)
    ? resultat.filter((_, i) => i % 2 === 1) // [champ, valeur, champ, valeur…]
    : Object.values(resultat || {});
  const liste = [];
  for (const v of valeurs) {
    try {
      liste.push(typeof v === 'string' ? JSON.parse(v) : v);
    } catch (e) {
      console.error('Enregistrement illisible ignoré');
    }
  }
  return liste;
}

const upstash = {
  async tous() {
    return versListe(await commande(['HGETALL', CLE])).sort(parDate);
  },
  async trouver(numero) {
    const v = await commande(['HGET', CLE, numero]);
    return v ? JSON.parse(v) : null;
  },
  async ajouter(paiement) {
    return exclusif(async () => {
      await commande(['HSET', CLE, paiement.numero, JSON.stringify(paiement)]);
    });
  },
  async supprimer(numero) {
    return exclusif(async () => Number(await commande(['HDEL', CLE, numero])) > 0);
  },
  async maj(numero, fn) {
    return exclusif(async () => {
      const v = await commande(['HGET', CLE, numero]);
      if (!v) return { trouve: false, modifie: false, p: null };
      const p = JSON.parse(v);
      if (fn(p) === false) return { trouve: true, modifie: false, p };
      await commande(['HSET', CLE, numero, JSON.stringify(p)]);
      return { trouve: true, modifie: true, p };
    });
  },
};

/* ---------- Valeurs libres (événements, affiches) ---------- */
// Clés internes seulement (jamais fournies par un visiteur) : lettres, chiffres, deux-points, tirets.
const cleKv = (k) => {
  if (!/^[a-z0-9:_-]{1,60}$/i.test(k)) throw new Error('clé invalide');
  return k;
};
const KV_DIR = path.join(DATA_DIR, 'kv');
const kvFichier = {
  async get(k) {
    try { return fs.readFileSync(path.join(KV_DIR, cleKv(k).replace(/:/g, '_')), 'utf8'); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  },
  async set(k, v) {
    fs.mkdirSync(KV_DIR, { recursive: true });
    const f = path.join(KV_DIR, cleKv(k).replace(/:/g, '_'));
    fs.writeFileSync(f + '.tmp', String(v));
    fs.renameSync(f + '.tmp', f);
  },
  async del(k) {
    try { fs.unlinkSync(path.join(KV_DIR, cleKv(k).replace(/:/g, '_'))); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  },
};
const kvUpstash = {
  async get(k) { const v = await commande(['GET', 'aeertt:' + cleKv(k)]); return v === null || v === undefined ? null : String(v); },
  async set(k, v) { await commande(['SET', 'aeertt:' + cleKv(k), String(v)]); },
  async del(k) { await commande(['DEL', 'aeertt:' + cleKv(k)]); },
};
const kv = MODE === 'upstash' ? kvUpstash : kvFichier;

const base = MODE === 'upstash' ? upstash : fichier;

/** Teste la connexion à la base (sans rien écrire). Ne révèle aucun secret. */
async function verifier() {
  if (MODE !== 'upstash') return { mode: MODE, ok: true };
  try {
    await commande(['PING']);
    return { mode: MODE, ok: true, jeton_longueur: U_TOKEN.length };
  } catch (e) {
    return { mode: MODE, ok: false, erreur: String(e.message).slice(0, 160), jeton_longueur: U_TOKEN.length, url_ok: /^https:\/\/[\w.-]+$/.test(U_URL) };
  }
}

module.exports = {
  MODE,
  /** Valeurs texte libres : kvGet(cle), kvSet(cle, texte), kvDel(cle). exclusif(fn) sérialise une lecture-écriture. */
  kvGet: kv.get,
  kvSet: kv.set,
  kvDel: kv.del,
  exclusif,
  verifier,
  tous: base.tous,
  trouver: base.trouver,
  ajouter: base.ajouter,
  /** Applique fn(paiement) de façon atomique. Si fn retourne false, rien n'est écrit. */
  maj: base.maj,
  /** Supprime définitivement un paiement. Retourne true s'il existait. */
  supprimer: base.supprimer,
  async existeReference(moyen, reference) {
    return (await base.tous()).some((p) => p.moyen === moyen && p.reference === reference);
  },
};
