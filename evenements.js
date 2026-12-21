'use strict';
/* Événements de l'amicale, publiés par le trésorier depuis admin.html (sans passer par GitHub).
   - Liste : GET /api/evenements (publique, événements à venir)
   - Affiche : GET /api/evenements/:id/affiche (image JPEG publique)
   - Trésorier (jeton requis) : GET/POST /api/admin/evenements, PUT/DELETE /api/admin/evenements/:id,
     PUT/DELETE /api/admin/evenements/:id/affiche (image JPEG ≤ 350 Ko, envoyée telle quelle). */

const crypto = require('crypto');

const CLE_LISTE = 'evenements';
const MAX_EVENEMENTS = 60;
const MAX_AFFICHE = 350 * 1024;
const ID = /^[0-9a-f]{8}$/;
const cleAffiche = (id) => 'affiche:' + id;

function dateValide(d) {
  if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const t = new Date(d + 'T12:00:00Z');
  return !isNaN(t) && t.toISOString().slice(0, 10) === d && d >= '2020-01-01' && d <= '2100-12-31';
}
const propre = (v, max) => String(v === undefined || v === null ? '' : v).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);

function lire(stockage) {
  return stockage.kvGet(CLE_LISTE).then((t) => {
    try { const l = JSON.parse(t || '[]'); return Array.isArray(l) ? l : []; } catch (e) { return []; }
  });
}
const ecrire = (stockage, liste) => stockage.kvSet(CLE_LISTE, JSON.stringify(liste));
const parDate = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : String(a.heure).localeCompare(String(b.heure)));
const vue = (e) => ({ id: e.id, titre: e.titre, date: e.date, heure: e.heure, lieu: e.lieu, description: e.description, affiche: Boolean(e.affiche) });

function lireChamps(b) {
  const desc = typeof b.description === 'string'
    ? b.description.replace(/\r/g, '').replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ').trim().slice(0, 1000)
    : '';
  const o = { titre: propre(b.titre, 100), date: propre(b.date, 10), heure: propre(b.heure, 20), lieu: propre(b.lieu, 100), description: desc };
  const erreurs = [];
  if (o.titre.length < 2) erreurs.push('titre (2 caractères minimum)');
  if (!dateValide(o.date)) erreurs.push('date (format AAAA-MM-JJ)');
  return { o, erreurs };
}

module.exports = function installer(app, { stockage, admin, wrap, express }) {
  const raw = express.raw({ type: 'image/jpeg', limit: MAX_AFFICHE });

  /* ---------- Public ---------- */
  app.get('/api/evenements', wrap(async (req, res) => {
    const auj = new Date().toISOString().slice(0, 10);
    const liste = (await lire(stockage)).filter((e) => e.date >= auj).sort(parDate).map(vue);
    res.set('Cache-Control', 'public, max-age=60');
    res.json({ evenements: liste });
  }));

  app.get('/api/evenements/:id/affiche', wrap(async (req, res) => {
    if (!ID.test(req.params.id)) return res.status(404).json({ error: 'Introuvable' });
    const b64 = await stockage.kvGet(cleAffiche(req.params.id));
    if (!b64) return res.status(404).json({ error: 'Introuvable' });
    res.set('Content-Type', 'image/jpeg');
    res.set('Cross-Origin-Resource-Policy', 'cross-origin'); // le site (autre adresse) doit pouvoir l'afficher
    res.set('Cache-Control', 'public, max-age=300');
    res.send(Buffer.from(b64, 'base64'));
  }));

  /* ---------- Trésorier ---------- */
  app.get('/api/admin/evenements', admin, wrap(async (req, res) => {
    res.json({ evenements: (await lire(stockage)).sort(parDate).map(vue) });
  }));

  app.post('/api/admin/evenements', admin, wrap(async (req, res) => {
    const { o, erreurs } = lireChamps(req.body || {});
    if (erreurs.length) return res.status(400).json({ error: 'Champ invalide : ' + erreurs.join(', ') });
    const e = await stockage.exclusif(async () => {
      const liste = await lire(stockage);
      if (liste.length >= MAX_EVENEMENTS) return null;
      const ev = { id: crypto.randomBytes(4).toString('hex'), ...o, affiche: false, cree: new Date().toISOString() };
      liste.push(ev);
      await ecrire(stockage, liste);
      return ev;
    });
    if (!e) return res.status(400).json({ error: `Limite de ${MAX_EVENEMENTS} événements atteinte : supprimez les anciens.` });
    res.status(201).json({ evenement: vue(e) });
  }));

  app.put('/api/admin/evenements/:id', admin, wrap(async (req, res) => {
    if (!ID.test(req.params.id)) return res.status(404).json({ error: 'Événement introuvable' });
    const { o, erreurs } = lireChamps(req.body || {});
    if (erreurs.length) return res.status(400).json({ error: 'Champ invalide : ' + erreurs.join(', ') });
    const e = await stockage.exclusif(async () => {
      const liste = await lire(stockage);
      const ev = liste.find((x) => x.id === req.params.id);
      if (!ev) return null;
      Object.assign(ev, o);
      await ecrire(stockage, liste);
      return ev;
    });
    if (!e) return res.status(404).json({ error: 'Événement introuvable' });
    res.json({ evenement: vue(e) });
  }));

  app.delete('/api/admin/evenements/:id', admin, wrap(async (req, res) => {
    if (!ID.test(req.params.id)) return res.status(404).json({ error: 'Événement introuvable' });
    const trouve = await stockage.exclusif(async () => {
      const liste = await lire(stockage);
      const reste = liste.filter((x) => x.id !== req.params.id);
      if (reste.length === liste.length) return false;
      await ecrire(stockage, reste);
      return true;
    });
    if (!trouve) return res.status(404).json({ error: 'Événement introuvable' });
    await stockage.kvDel(cleAffiche(req.params.id));
    res.json({ ok: true });
  }));

  app.put('/api/admin/evenements/:id/affiche', admin, raw, wrap(async (req, res) => {
    if (!ID.test(req.params.id)) return res.status(404).json({ error: 'Événement introuvable' });
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || buf.length < 100) return res.status(400).json({ error: 'Envoyez une image JPEG.' });
    if (!(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)) return res.status(400).json({ error: 'Le fichier n’est pas une image JPEG.' });
    const ok = await stockage.exclusif(async () => {
      const liste = await lire(stockage);
      const ev = liste.find((x) => x.id === req.params.id);
      if (!ev) return false;
      await stockage.kvSet(cleAffiche(ev.id), buf.toString('base64'));
      ev.affiche = true;
      await ecrire(stockage, liste);
      return true;
    });
    if (!ok) return res.status(404).json({ error: 'Événement introuvable' });
    res.json({ ok: true });
  }));

  app.delete('/api/admin/evenements/:id/affiche', admin, wrap(async (req, res) => {
    if (!ID.test(req.params.id)) return res.status(404).json({ error: 'Événement introuvable' });
    const ok = await stockage.exclusif(async () => {
      const liste = await lire(stockage);
      const ev = liste.find((x) => x.id === req.params.id);
      if (!ev) return false;
      ev.affiche = false;
      await ecrire(stockage, liste);
      return true;
    });
    if (!ok) return res.status(404).json({ error: 'Événement introuvable' });
    await stockage.kvDel(cleAffiche(req.params.id));
    res.json({ ok: true });
  }));
};
