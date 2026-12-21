'use strict';

const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const QRCode = require('qrcode');
const { envoyerSms } = require('./sms');
const paytech = require('./paytech');
const saspay = require('./saspay');
const stockage = require('./stockage');

const app = express();
const PORT = process.env.PORT || 3000;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
// URL publique du site (avec le chemin GitHub Pages), ex : https://nom.github.io/depot
const PUBLIC_SITE_URL = (process.env.PUBLIC_SITE_URL || '').replace(/\/$/, '');
// Numéro du trésorier, prévenu par SMS à chaque nouveau paiement (optionnel)
const ADMIN_PHONE = process.env.ADMIN_PHONE || '';
const fcfa = (n) => n.toLocaleString('fr-FR').replace(/\s/g, ' ') + ' FCFA';

const REGIONS = [
  'Dakar', 'Diourbel', 'Fatick', 'Kaffrine', 'Kaolack', 'Kédougou', 'Kolda',
  'Louga', 'Matam', 'Saint-Louis', 'Sédhiou', 'Tambacounda', 'Thiès',
  'Ziguinchor', 'Autre',
];
const MOYENS = ['PayTech', 'SasPay', 'Wave', 'Orange Money', 'Espèces'];
const STATUTS = ['en_attente', 'valide', 'rejete'];

// Render (offre gratuite) efface les fichiers à chaque veille : sans base Upstash, les paiements seraient perdus
const STOCKAGE_FRAGILE = stockage.MODE === 'fichier' && Boolean(process.env.RENDER);
if (STOCKAGE_FRAGILE) {
  console.warn(
    '⚠ ATTENTION : stockage par fichier sur Render. Les paiements seront PERDUS au prochain redémarrage. ' +
      'Définissez UPSTASH_REDIS_REST_URL et UPSTASH_REDIS_REST_TOKEN.'
  );
}

// Les gestionnaires asynchrones transmettent leurs erreurs à Express
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

app.set('trust proxy', 1);
app.use(helmet());
app.use(cors({ origin: ALLOWED_ORIGIN }));
app.use(express.json({ limit: '20kb', verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: false, limit: '20kb' }));

/* ---------- Validation ---------- */
const texte = (v, min = 2, max = 80) =>
  typeof v === 'string' && v.trim().length >= min && v.trim().length <= max;

function telephoneValide(t) {
  if (typeof t !== 'string' || !/^[+\d][\d\s().-]*$/.test(t.trim())) return false;
  const n = t.replace(/\D/g, '').length;
  return n >= 8 && n <= 15;
}
function normaliser(t) {
  let d = String(t).replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('221')) d = d.slice(3);
  return d;
}
const publicView = (p) => ({
  numero: p.numero,
  mois: p.mois,
  montant: p.montant,
  moyen: p.moyen,
  statut: p.statut,
  date: p.date,
});

/* ---------- Notification PayTech (IPN) ----------
 * Appelée par les serveurs de PayTech : placée avant la limitation de débit.
 * Seule une notification correctement signée peut valider un paiement. */
app.post(
  '/api/paytech/ipn',
  wrap(async (req, res) => {
    const b = req.body || {};
    let p = null;
    const r = await paytech.evaluerIpn(b, async (ref) => {
      p = await stockage.trouver(ref);
      return p;
    });
    if (r.log) console.warn('IPN PayTech :', r.log);

    if (p && r.action === 'valider') {
      // fn est exécutée de façon atomique : une notification en double ne valide (et ne notifie) qu'une fois
      const { modifie, p: maj } = await stockage.maj(p.numero, (x) => {
        if (x.statut === 'valide') return false;
        x.statut = 'valide';
        x.dateStatut = new Date().toISOString();
        x.methodePaytech = r.moyen;
        delete x.note;
      });
      if (modifie) {
        envoyerSms(maj.telephone, `AEERTT : votre paiement ${maj.numero} (${fcfa(maj.montant)}, ${maj.mois}) est valide. Merci !`);
        if (ADMIN_PHONE) {
          envoyerSms(ADMIN_PHONE, `AEERTT : paiement PayTech ${maj.numero} valide - ${maj.prenom} ${maj.nom}, ${fcfa(maj.montant)}.`);
        }
      }
    } else if (p && r.action === 'rejeter') {
      await stockage.maj(p.numero, (x) => {
        if (x.statut !== 'en_attente') return false;
        x.statut = 'rejete';
        x.dateStatut = new Date().toISOString();
      });
    } else if (p && r.action === 'noter') {
      await stockage.maj(p.numero, (x) => {
        x.note = r.note;
      });
    }

    res.status(r.http).type('text/plain').send(r.texte);
  })
);

// SasPay : webhook signé + vérification auprès de SasPay (avant la limitation de débit)
const depsSaspay = { stockage, wrap, envoyerSms, fcfa, adminPhone: ADMIN_PHONE };
saspay.installer(app, depsSaspay);

app.use(
  '/api',
  rateLimit({ windowMs: 15 * 60 * 1000, max: 150, standardHeaders: true, legacyHeaders: false })
);

/* ---------- Routes publiques ---------- */require('./rappels')(app, { stockage, admin, wrap }); // rappels de fin de mois
require('./evenements')(app, { stockage, admin, wrap, express }); // événements publiés par le trésorier
require('./bureau-galerie')(app, { stockage, admin, wrap, express }); // bureau et galerie publiés par le trésorier
app.get('/api/health', wrap(async (req, res) => {
  const out = { status: 'ok', uptime: process.uptime(), time: new Date().toISOString(), stockage: stockage.MODE };
  if (STOCKAGE_FRAGILE) out.avertissement = 'stockage temporaire : les données seront perdues au redémarrage';
  out.base = await stockage.verifier();
  res.json(out);
}));

// Fonctions disponibles (le site masque PayTech s'il n'est pas configuré)
app.get('/api/config', (req, res) => {
  res.json({ paytech: paytech.etat().ok, saspay: saspay.etat().ok });
});

// Enregistrer un paiement. PayTech : renvoie l'adresse de paiement ; autres moyens : reçu avec QR code
app.post(
  '/api/paiements',
  wrap(async (req, res) => {
    const b = req.body || {};
    const erreurs = [];

    if (!texte(b.nom, 2, 60)) erreurs.push('nom');
    if (!texte(b.prenom, 2, 60)) erreurs.push('prénom');
    if (!telephoneValide(b.telephone)) erreurs.push('téléphone (8 à 15 chiffres)');
    if (!texte(b.etablissement, 2, 100)) erreurs.push('établissement à Thiès');
    if (!REGIONS.includes(b.region)) erreurs.push("région d'origine");
    if (typeof b.mois !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(b.mois)) erreurs.push('mois');
    const montant = Number(b.montant);
    if (!Number.isInteger(montant) || montant < 100 || montant > 1000000) erreurs.push('montant');
    if (!MOYENS.includes(b.moyen)) erreurs.push('moyen de paiement');

    const enLigne = b.moyen === 'PayTech';
    const auto = b.moyen === 'SasPay' && saspay.etat().ok; // SasPay configuré : paiement et validation automatiques
    const reference = typeof b.reference === 'string' ? b.reference.trim() : '';
    if (b.moyen !== 'Espèces' && !enLigne && !auto && !/^[\w.-]{4,40}$/.test(reference)) {
      erreurs.push('référence de la transaction');
    }

    if (erreurs.length) {
      return res.status(400).json({ error: 'Champs invalides : ' + erreurs.join(', ') + '.' });
    }

    if (enLigne) {
      const etat = paytech.etat();
      if (!etat.ok) {
        console.error('PayTech indisponible :', etat.raison);
        return res.status(503).json({
          error: 'Le paiement en ligne est momentanément indisponible. Choisissez un autre moyen de paiement.',
        });
      }
    }

    if (!enLigne && !auto && reference && (await stockage.existeReference(b.moyen, reference))) {
      return res.status(409).json({ error: 'Cette référence de transaction a déjà été utilisée.' });
    }

    let numero;
    do {
      numero = 'REC-' + crypto.randomBytes(4).toString('hex').toUpperCase();
    } while (await stockage.trouver(numero));

    const base = PUBLIC_SITE_URL || req.get('origin') || '';
    const verifierUrl = `${base}/verifier.html?n=${numero}`;

    // PayTech : on crée d'abord la demande chez PayTech ; rien n'est enregistré si elle échoue
    let token = '';
    let redirectUrl = '';
    if (enLigne) {
      try {
        const r = await paytech.creerPaiement({
          numero,
          montant,
          mois: b.mois,
          prenom: b.prenom.trim(),
          nom: b.nom.trim(),
          successUrl: verifierUrl,
          cancelUrl: `${base}/index.html#payer`,
        });
        token = r.token;
        redirectUrl = r.redirect_url;
      } catch (err) {
        console.error('Erreur PayTech :', err.message);
        return res.status(502).json({
          error: 'Impossible de contacter PayTech pour le moment. Réessayez dans quelques minutes.',
        });
      }
    }

    // SasPay : on crée d'abord la page de paiement ; rien n'est enregistré si elle échoue
    let saspayId = '';
    if (auto) {
      try {
        const r = await saspay.creerSession({
          numero,
          montant,
          prenom: b.prenom.trim(),
          nom: b.nom.trim(),
          returnUrl: verifierUrl,
        });
        saspayId = r.id;
        redirectUrl = r.url;
      } catch (err) {
        console.error('Erreur SasPay :', err.message);
        return res.status(502).json({
          error: 'Impossible de contacter SasPay pour le moment. Réessayez dans quelques minutes.',
        });
      }
    }

    const paiement = {
      numero,
      nom: b.nom.trim(),
      prenom: b.prenom.trim(),
      telephone: b.telephone.trim(),
      tel: normaliser(b.telephone),
      etablissement: b.etablissement.trim(),
      region: b.region,
      mois: b.mois,
      montant,
      moyen: b.moyen,
      reference: enLigne ? token : auto ? saspayId : reference,
      ...(auto ? { saspayId } : {}),
      statut: 'en_attente',
      date: new Date().toISOString(),
    };
    await stockage.ajouter(paiement);

    if (enLigne || auto) {
      return res.status(201).json({
        ok: true,
        message: 'Redirection vers la page de paiement sécurisée…',
        numero,
        redirect_url: redirectUrl,
        statut: paiement.statut,
      });
    }

    // SMS de confirmation à l'étudiant (et alerte au trésorier), sans bloquer la réponse
    envoyerSms(
      paiement.telephone,
      `AEERTT : paiement de ${fcfa(montant)} (${paiement.mois}) recu. Recu ${numero}, en attente de validation par le tresorier.`
    );
    if (ADMIN_PHONE) {
      envoyerSms(
        ADMIN_PHONE,
        `AEERTT : nouveau paiement ${numero} - ${paiement.prenom} ${paiement.nom}, ${fcfa(montant)} (${paiement.moyen}).`
      );
    }

    const qr = await QRCode.toDataURL(verifierUrl, { margin: 1, width: 240 });

    res.status(201).json({
      ok: true,
      message: 'Paiement enregistré. Il sera confirmé par le trésorier.',
      numero,
      verifierUrl,
      qr,
      statut: paiement.statut,
    });
  })
);

// Historique d'un étudiant : il faut le numéro de téléphone ET le numéro d'un de ses reçus (REC-XXXXXXXX).
// Sans le reçu, connaître le numéro de quelqu'un ne suffit pas pour voir ses paiements.
const echecsHist = new Map(); // ip -> { n, debut }
const HIST_ESSAIS_MAX = 10;
setInterval(() => {
  const t = Date.now();
  for (const [ip, e] of echecsHist) if (t - e.debut > 15 * 60 * 1000) echecsHist.delete(ip);
}, 15 * 60 * 1000).unref();

app.get(
  '/api/historique',
  wrap(async (req, res) => {
    const ip = req.ip || 'inconnue';
    const t = Date.now();
    let e = echecsHist.get(ip);
    if (e && t - e.debut > 15 * 60 * 1000) { echecsHist.delete(ip); e = undefined; }
    if (e && e.n >= HIST_ESSAIS_MAX) {
      return res.status(429).json({ error: 'Trop d\'essais. Réessayez dans quelques minutes.' });
    }
    const tel = normaliser(req.query.telephone || '');
    const recu = String(req.query.recu || '').trim().toUpperCase();
    if (tel.length < 8) return res.status(400).json({ error: 'Numéro de téléphone invalide.' });
    if (!/^REC-[0-9A-F]{8}$/.test(recu)) {
      return res.status(400).json({ error: 'Saisissez le numéro d\'un de vos reçus (REC- suivi de 8 caractères).' });
    }
    const siens = (await stockage.tous()).filter((p) => p.tel === tel);
    // Même réponse si le téléphone est inconnu ou si le reçu n'est pas le sien : rien n'est révélé
    if (!siens.some((p) => p.numero === recu)) {
      if (echecsHist.size > 10000) echecsHist.clear();
      if (!e) { e = { n: 0, debut: t }; echecsHist.set(ip, e); }
      e.n += 1;
      return res.status(403).json({ error: 'Téléphone ou numéro de reçu incorrect.' });
    }
    const paiements = (await saspay.reconcilierListe(siens, depsSaspay)).map(publicView).reverse();
    const totalValide = paiements.filter((p) => p.statut === 'valide').reduce((s, p) => s + p.montant, 0);
    res.json({ paiements, totalValide });
  })
);

// Vérification d'un reçu (page ouverte par le QR code ou au retour de PayTech)
app.get(
  '/api/verifier/:numero',
  wrap(async (req, res) => {
    let p = await stockage.trouver(req.params.numero.toUpperCase());
    if (!p) return res.status(404).json({ error: 'Reçu introuvable.' });
    if (p.moyen === 'SasPay' && p.statut === 'en_attente') [p] = await saspay.reconcilierListe([p], depsSaspay);
    const out = {
      ...publicView(p),
      titulaire: `${p.prenom} ${p.nom.charAt(0).toUpperCase()}.`,
    };
    if (PUBLIC_SITE_URL) {
      out.qr = await QRCode.toDataURL(`${PUBLIC_SITE_URL}/verifier.html?n=${p.numero}`, { margin: 1, width: 200 });
    }
    res.json(out);
  })
);

/* ---------- Administration (trésorier) ---------- */
// Limitation des essais de mot de passe : 3 échecs par adresse IP, puis blocage de 15 minutes
// (même avec le bon jeton, pour que personne ne puisse deviner le mot de passe).
const ESSAIS_MAX = 3;
const BLOCAGE_MS = 15 * 60 * 1000;
const essais = new Map(); // ip -> { n, debut }
setInterval(() => {
  const maintenant = Date.now();
  for (const [ip, e] of essais) if (maintenant - e.debut > BLOCAGE_MS) essais.delete(ip);
}, BLOCAGE_MS).unref();

function admin(req, res, next) {
  if (!ADMIN_TOKEN) {
    return res.status(503).json({ error: 'Administration désactivée : définir ADMIN_TOKEN.' });
  }
  const ip = req.ip || 'inconnue';
  const maintenant = Date.now();
  let e = essais.get(ip);
  if (e && maintenant - e.debut > BLOCAGE_MS) {
    essais.delete(ip);
    e = undefined;
  }
  if (e && e.n >= ESSAIS_MAX) {
    const minutes = Math.max(1, Math.ceil((e.debut + BLOCAGE_MS - maintenant) / 60000));
    res.set('Retry-After', String(minutes * 60));
    return res.status(429).json({ error: `Trop d'essais. Réessayez dans ${minutes} minute(s).` });
  }
  const a = Buffer.from(String(req.get('x-admin-token') || ''));
  const b = Buffer.from(ADMIN_TOKEN);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    if (essais.size > 10000) essais.clear(); // garde-fou mémoire
    if (!e) {
      e = { n: 0, debut: maintenant };
      essais.set(ip, e);
    }
    e.n += 1;
    const restants = ESSAIS_MAX - e.n;
    console.warn(`Admin : jeton invalide (essai ${e.n}/${ESSAIS_MAX})`);
    return res.status(401).json({
      error: restants > 0 ? `Jeton invalide. Essais restants : ${restants}.` : `Jeton invalide. Accès bloqué pendant 15 minutes.`,
    });
  }
  essais.delete(ip);
  next();
}

app.get(
  '/api/admin/paiements',
  admin,
  wrap(async (req, res) => {
    const list = (await stockage.tous()).map(({ tel, ...reste }) => reste).reverse();
    res.json({ paiements: list });
  })
);

app.post(
  '/api/admin/paiements/:numero/statut',
  admin,
  wrap(async (req, res) => {
    const { statut } = req.body || {};
    if (!STATUTS.includes(statut)) return res.status(400).json({ error: 'Statut invalide.' });
    const { trouve, p } = await stockage.maj(req.params.numero, (x) => {
      x.statut = statut;
      x.dateStatut = new Date().toISOString();
      if (statut === 'valide') delete x.note;
    });
    if (!trouve) return res.status(404).json({ error: 'Paiement introuvable.' });

    if (statut === 'valide') {
      envoyerSms(p.telephone, `AEERTT : votre paiement ${p.numero} (${fcfa(p.montant)}, ${p.mois}) est valide. Merci !`);
    } else if (statut === 'rejete') {
      envoyerSms(p.telephone, `AEERTT : votre paiement ${p.numero} n'a pas pu etre valide. Contactez le tresorier.`);
    }
    res.json({ ok: true, numero: p.numero, statut });
  })
);

app.post(
  '/api/admin/paiements/:numero/supprimer',
  admin,
  wrap(async (req, res) => {
    const numero = String(req.params.numero || '').toUpperCase();
    if (!/^REC-[0-9A-F]{8}$/.test(numero)) return res.status(400).json({ error: 'Numéro invalide.' });
    const existait = await stockage.supprimer(numero);
    if (!existait) return res.status(404).json({ error: 'Paiement introuvable.' });
    console.log(`Admin : paiement ${numero} supprimé`);
    res.json({ ok: true, numero });
  })
);

app.get(
  '/api/admin/stats',
  admin,
  wrap(async (req, res) => {
    const list = await stockage.tous();
    const moisCourant = new Date().toISOString().slice(0, 7);
    const valides = list.filter((p) => p.statut === 'valide');
    const somme = (arr) => arr.reduce((s, p) => s + p.montant, 0);

    const parMois = {};
    const parMoyen = {};
    valides.forEach((p) => {
      parMois[p.mois] = (parMois[p.mois] || 0) + p.montant;
      parMoyen[p.moyen] = (parMoyen[p.moyen] || 0) + p.montant;
    });

    const membres = new Map();
    list.forEach((p) => membres.set(p.tel, { nom: `${p.prenom} ${p.nom}`, telephone: p.telephone }));
    const aJour = new Set(valides.filter((p) => p.mois === moisCourant).map((p) => p.tel));
    const retards = [...membres.entries()].filter(([t]) => !aJour.has(t)).map(([, m]) => m);

    res.json({
      moisCourant,
      totalValide: somme(valides),
      enAttente: list.filter((p) => p.statut === 'en_attente').length,
      nbMembres: membres.size,
      parMois,
      parMoyen,
      retards,
    });
  })
);

// Rappel SMS aux étudiants sans paiement validé pour le mois en cours
app.post(
  '/api/admin/rappels',
  admin,
  wrap(async (req, res) => {
    const list = await stockage.tous();
    const moisCourant = new Date().toISOString().slice(0, 7);
    const aJour = new Set(list.filter((p) => p.statut === 'valide' && p.mois === moisCourant).map((p) => p.tel));
    const membres = new Map();
    list.forEach((p) => membres.set(p.tel, p));
    const cibles = [...membres.values()].filter((p) => !aJour.has(p.tel));

    let envoyes = 0;
    for (const p of cibles) {
      const ok = await envoyerSms(
        p.telephone,
        `AEERTT : rappel, la cotisation du mois ${moisCourant} n'est pas encore reglee. Merci de payer sur le site de l'amicale.`
      );
      if (ok) envoyes++;
    }
    res.json({ ok: true, cibles: cibles.length, envoyes });
  })
);

app.get(
  '/api/admin/export.csv',
  admin,
  wrap(async (req, res) => {
    const cols = ['numero', 'date', 'nom', 'prenom', 'telephone', 'etablissement', 'region', 'mois', 'montant', 'moyen', 'reference', 'statut'];
    const esc = (v) => {
      let s = String(v ?? '');
      if (/^[=+\-@]/.test(s)) s = "'" + s; // protège contre l'injection de formules Excel
      return '"' + s.replace(/"/g, '""') + '"';
    };
    const lignes = [cols.join(';')].concat((await stockage.tous()).map((p) => cols.map((c) => esc(p[c])).join(';')));
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.send('\uFEFF' + lignes.join('\n'));
  })
);

app.use('/api', (req, res) => res.status(404).json({ error: 'Route introuvable' }));

app.use((err, req, res, next) => {
  const st = err && (err.status || err.statusCode);
  if (st >= 400 && st < 500) {
    return res.status(st).json({ error: st === 413 ? 'Fichier trop volumineux.' : 'Requête invalide.' });
  }
  console.error(err);
  res.status(500).json({ error: 'Erreur interne du serveur' });
});

const server = app.listen(PORT, () =>
  console.log(`API AEERTT démarrée sur le port ${PORT} (stockage : ${stockage.MODE})`)
);
['SIGTERM', 'SIGINT'].forEach((sig) => process.on(sig, () => server.close(() => process.exit(0))));



