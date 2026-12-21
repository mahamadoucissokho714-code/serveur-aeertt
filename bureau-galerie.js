'use strict';
/* Bureau de l'amicale et galerie photos, gérés par le trésorier depuis admin.html (sans passer par GitHub).
   Public  : GET /api/bureau, GET /api/bureau/:id/photo, GET /api/galerie, GET /api/galerie/:id/image
   Trésorier (jeton requis) : /api/admin/bureau… et /api/admin/galerie… (images JPEG envoyées telles quelles). */

const crypto = require('crypto');

const ID = /^[0-9a-f]{8}$/;
const nouvelId = () => crypto.randomBytes(4).toString('hex');
const propre = (v, max) => String(v === undefined || v === null ? '' : v).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
const estJpeg = (b) => Buffer.isBuffer(b) && b.length >= 100 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;

module.exports = function installer(app, { stockage, admin, wrap, express }) {
  const lire = async (cle) => {
    try { const l = JSON.parse((await stockage.kvGet(cle)) || '[]'); return Array.isArray(l) ? l : []; } catch (e) { return []; }
  };
  const ecrire = (cle, liste) => stockage.kvSet(cle, JSON.stringify(liste));
  const introuvable = (res) => res.status(404).json({ error: 'Élément introuvable' });

  /* Envoi / lecture / retrait d'une image JPEG liée à un élément d'une liste */
  function routesImage({ publicChemin, adminChemin, cleListe, cleImage, drapeau, max }) {
    const raw = express.raw({ type: 'image/jpeg', limit: max });
    app.get(publicChemin, wrap(async (req, res) => {
      if (!ID.test(req.params.id)) return introuvable(res);
      const b64 = await stockage.kvGet(cleImage(req.params.id));
      if (!b64) return introuvable(res);
      res.set('Content-Type', 'image/jpeg');
      res.set('Cross-Origin-Resource-Policy', 'cross-origin'); // le site (autre adresse) doit pouvoir l'afficher
      res.set('Cache-Control', 'public, max-age=300');
      res.send(Buffer.from(b64, 'base64'));
    }));
    app.put(adminChemin, admin, raw, wrap(async (req, res) => {
      if (!ID.test(req.params.id)) return introuvable(res);
      if (!Buffer.isBuffer(req.body)) return res.status(400).json({ error: 'Envoyez une image JPEG.' });
      if (!estJpeg(req.body)) return res.status(400).json({ error: 'Le fichier n’est pas une image JPEG.' });
      const ok = await stockage.exclusif(async () => {
        const liste = await lire(cleListe);
        const x = liste.find((e) => e.id === req.params.id);
        if (!x) return false;
        await stockage.kvSet(cleImage(x.id), req.body.toString('base64'));
        x[drapeau] = true;
        await ecrire(cleListe, liste);
        return true;
      });
      if (!ok) return introuvable(res);
      res.json({ ok: true });
    }));
    app.delete(adminChemin, admin, wrap(async (req, res) => {
      if (!ID.test(req.params.id)) return introuvable(res);
      const ok = await stockage.exclusif(async () => {
        const liste = await lire(cleListe);
        const x = liste.find((e) => e.id === req.params.id);
        if (!x) return false;
        x[drapeau] = false;
        await ecrire(cleListe, liste);
        return true;
      });
      if (!ok) return introuvable(res);
      await stockage.kvDel(cleImage(req.params.id));
      res.json({ ok: true });
    }));
  }

  /* ===================== BUREAU ===================== */
  const CLE_B = 'bureau';
  const MAX_B = 40;
  const vueB = (m) => ({ id: m.id, poste: m.poste, nom: m.nom, telephone: m.telephone, photo: Boolean(m.photo) });
  function champsB(b) {
    const o = { poste: propre(b.poste, 60), nom: propre(b.nom, 80), telephone: propre(b.telephone, 25) };
    const erreurs = [];
    if (o.nom.length < 2) erreurs.push('nom (2 caractères minimum)');
    if (o.telephone && !/^[\d\s+().-]+$/.test(o.telephone)) erreurs.push('téléphone (chiffres seulement)');
    return { o, erreurs };
  }

  app.get('/api/bureau', wrap(async (req, res) => {
    res.set('Cache-Control', 'public, max-age=60');
    res.json({ membres: (await lire(CLE_B)).map(vueB) });
  }));
  app.get('/api/admin/bureau', admin, wrap(async (req, res) => res.json({ membres: (await lire(CLE_B)).map(vueB) })));

  app.post('/api/admin/bureau', admin, wrap(async (req, res) => {
    const { o, erreurs } = champsB(req.body || {});
    if (erreurs.length) return res.status(400).json({ error: 'Champ invalide : ' + erreurs.join(', ') });
    const m = await stockage.exclusif(async () => {
      const liste = await lire(CLE_B);
      if (liste.length >= MAX_B) return null;
      const x = { id: nouvelId(), ...o, photo: false };
      liste.push(x);
      await ecrire(CLE_B, liste);
      return x;
    });
    if (!m) return res.status(400).json({ error: `Limite de ${MAX_B} membres atteinte.` });
    res.status(201).json({ membre: vueB(m) });
  }));

  app.put('/api/admin/bureau/:id', admin, wrap(async (req, res) => {
    if (!ID.test(req.params.id)) return introuvable(res);
    const { o, erreurs } = champsB(req.body || {});
    if (erreurs.length) return res.status(400).json({ error: 'Champ invalide : ' + erreurs.join(', ') });
    const m = await stockage.exclusif(async () => {
      const liste = await lire(CLE_B);
      const x = liste.find((e) => e.id === req.params.id);
      if (!x) return null;
      Object.assign(x, o);
      await ecrire(CLE_B, liste);
      return x;
    });
    if (!m) return introuvable(res);
    res.json({ membre: vueB(m) });
  }));

  app.delete('/api/admin/bureau/:id', admin, wrap(async (req, res) => {
    if (!ID.test(req.params.id)) return introuvable(res);
    const ok = await stockage.exclusif(async () => {
      const liste = await lire(CLE_B);
      const reste = liste.filter((e) => e.id !== req.params.id);
      if (reste.length === liste.length) return false;
      await ecrire(CLE_B, reste);
      return true;
    });
    if (!ok) return introuvable(res);
    await stockage.kvDel('photo:' + req.params.id);
    res.json({ ok: true });
  }));

  // Changer l'ordre : le président en premier, etc.
  for (const [sens, delta] of [['monter', -1], ['descendre', 1]]) {
    app.post(`/api/admin/bureau/:id/${sens}`, admin, wrap(async (req, res) => {
      if (!ID.test(req.params.id)) return introuvable(res);
      const ok = await stockage.exclusif(async () => {
        const liste = await lire(CLE_B);
        const i = liste.findIndex((e) => e.id === req.params.id);
        if (i < 0) return false;
        const j = i + delta;
        if (j >= 0 && j < liste.length) { [liste[i], liste[j]] = [liste[j], liste[i]]; await ecrire(CLE_B, liste); }
        return true;
      });
      if (!ok) return introuvable(res);
      res.json({ membres: (await lire(CLE_B)).map(vueB) });
    }));
  }

  routesImage({
    publicChemin: '/api/bureau/:id/photo', adminChemin: '/api/admin/bureau/:id/photo',
    cleListe: CLE_B, cleImage: (id) => 'photo:' + id, drapeau: 'photo', max: 160 * 1024,
  });

  /* ===================== GALERIE ===================== */
  const CLE_G = 'galerie';
  const MAX_G = 80;
  const vueG = (p) => ({ id: p.id, legende: p.legende, image: Boolean(p.image) });

  app.get('/api/galerie', wrap(async (req, res) => {
    res.set('Cache-Control', 'public, max-age=60');
    res.json({ photos: (await lire(CLE_G)).filter((p) => p.image).map(vueG).reverse() }); // plus récentes d'abord
  }));
  app.get('/api/admin/galerie', admin, wrap(async (req, res) => res.json({ photos: (await lire(CLE_G)).map(vueG).reverse() })));

  app.post('/api/admin/galerie', admin, wrap(async (req, res) => {
    const legende = propre((req.body || {}).legende, 100);
    const p = await stockage.exclusif(async () => {
      const liste = await lire(CLE_G);
      if (liste.length >= MAX_G) return null;
      const x = { id: nouvelId(), legende, image: false, cree: new Date().toISOString() };
      liste.push(x);
      await ecrire(CLE_G, liste);
      return x;
    });
    if (!p) return res.status(400).json({ error: `Limite de ${MAX_G} photos atteinte : supprimez les anciennes.` });
    res.status(201).json({ photo: vueG(p) });
  }));

  app.put('/api/admin/galerie/:id', admin, wrap(async (req, res) => {
    if (!ID.test(req.params.id)) return introuvable(res);
    const legende = propre((req.body || {}).legende, 100);
    const p = await stockage.exclusif(async () => {
      const liste = await lire(CLE_G);
      const x = liste.find((e) => e.id === req.params.id);
      if (!x) return null;
      x.legende = legende;
      await ecrire(CLE_G, liste);
      return x;
    });
    if (!p) return introuvable(res);
    res.json({ photo: vueG(p) });
  }));

  app.delete('/api/admin/galerie/:id', admin, wrap(async (req, res) => {
    if (!ID.test(req.params.id)) return introuvable(res);
    const ok = await stockage.exclusif(async () => {
      const liste = await lire(CLE_G);
      const reste = liste.filter((e) => e.id !== req.params.id);
      if (reste.length === liste.length) return false;
      await ecrire(CLE_G, reste);
      return true;
    });
    if (!ok) return introuvable(res);
    await stockage.kvDel('img:' + req.params.id);
    res.json({ ok: true });
  }));

  // Image d'une photo de la galerie (une photo sans image n'est pas affichée au public)
  routesImage({
    publicChemin: '/api/galerie/:id/image', adminChemin: '/api/admin/galerie/:id/image',
    cleListe: CLE_G, cleImage: (id) => 'img:' + id, drapeau: 'image', max: 350 * 1024,
  });
};
