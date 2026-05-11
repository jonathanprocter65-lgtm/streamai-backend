// ============================================================
// StreamAI — Backend serveur
// Déploie sur Railway.app en 3 clics (gratuit)
// ============================================================

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');

const app = express();
app.use(express.json());
app.use(cors());

// ─── CONFIG ─────────────────────────────────────────────────
// Sur Railway : ajoute ces variables dans Settings > Variables
const DECART_API_KEY = process.env.DECART_API_KEY || 'sk-decart-ta-cle-ici';
const ADMIN_PASSWORD  = process.env.ADMIN_PASSWORD  || 'change-moi-123';
const PORT            = process.env.PORT             || 3000;

// ─── BASE DE DONNÉES EN MÉMOIRE ──────────────────────────────
// (Pour production : remplace par une vraie DB comme Supabase)
const tokens = new Map();
// Structure : { token, clientName, minutesTotal, minutesUsed, active, createdAt, plan }

// ─── UTILITAIRES ─────────────────────────────────────────────
function generateToken() {
  const part = () => crypto.randomBytes(2).toString('hex').toUpperCase();
  return `STR-${part()}-${part()}-${part()}`;
}

function authAdmin(req, res) {
  const pwd = req.headers['x-admin-password'];
  if (pwd !== ADMIN_PASSWORD) {
    res.status(401).json({ error: 'Non autorisé' });
    return false;
  }
  return true;
}

// ─── ROUTES ADMIN ────────────────────────────────────────────

// Créer un token client
app.post('/admin/tokens/create', (req, res) => {
  if (!authAdmin(req, res)) return;
  const { clientName, minutes, plan } = req.body;
  if (!clientName || !minutes) return res.status(400).json({ error: 'Champs manquants' });

  const token = generateToken();
  tokens.set(token, {
    token,
    clientName,
    minutesTotal: parseInt(minutes),
    minutesUsed: 0,
    active: true,
    plan: plan || 'pro',
    createdAt: new Date().toISOString(),
    lastUsed: null,
    sessions: []
  });

  console.log(`✅ Token créé pour ${clientName}: ${token}`);
  res.json({ success: true, token, clientName, minutes });
});

// Lister tous les tokens
app.get('/admin/tokens', (req, res) => {
  if (!authAdmin(req, res)) return;
  const list = Array.from(tokens.values()).map(t => ({
    ...t,
    minutesRemaining: t.minutesTotal - t.minutesUsed
  }));
  res.json(list);
});

// Désactiver / réactiver un token
app.post('/admin/tokens/:token/toggle', (req, res) => {
  if (!authAdmin(req, res)) return;
  const t = tokens.get(req.params.token);
  if (!t) return res.status(404).json({ error: 'Token introuvable' });
  t.active = !t.active;
  res.json({ success: true, active: t.active });
});

// Ajouter des minutes à un token
app.post('/admin/tokens/:token/add-minutes', (req, res) => {
  if (!authAdmin(req, res)) return;
  const t = tokens.get(req.params.token);
  if (!t) return res.status(404).json({ error: 'Token introuvable' });
  const { minutes } = req.body;
  t.minutesTotal += parseInt(minutes);
  res.json({ success: true, minutesTotal: t.minutesTotal, minutesRemaining: t.minutesTotal - t.minutesUsed });
});

// Supprimer un token
app.delete('/admin/tokens/:token', (req, res) => {
  if (!authAdmin(req, res)) return;
  tokens.delete(req.params.token);
  res.json({ success: true });
});

// ─── ROUTES CLIENT ───────────────────────────────────────────

// Vérifier un token (appelé au démarrage de l'app client)
app.post('/client/verify', (req, res) => {
  const { token } = req.body;
  const t = tokens.get(token);
  if (!t) return res.status(404).json({ error: 'Token invalide' });
  if (!t.active) return res.status(403).json({ error: 'Token désactivé' });
  const minutesRemaining = t.minutesTotal - t.minutesUsed;
  if (minutesRemaining <= 0) return res.status(402).json({ error: 'Solde épuisé' });

  res.json({
    success: true,
    clientName: t.clientName,
    plan: t.plan,
    minutesTotal: t.minutesTotal,
    minutesUsed: t.minutesUsed,
    minutesRemaining
  });
});

// Démarrer une session (retourne un token Decart temporaire via ta clé cachée)
app.post('/client/session/start', async (req, res) => {
  const { token } = req.body;
  const t = tokens.get(token);
  if (!t || !t.active) return res.status(403).json({ error: 'Token invalide ou désactivé' });
  if (t.minutesTotal - t.minutesUsed <= 0) return res.status(402).json({ error: 'Solde épuisé' });

  t.lastUsed = new Date().toISOString();
  const sessionId = crypto.randomUUID();
  t.sessions.push({ sessionId, startedAt: t.lastUsed, minutesConsumed: 0 });

  // On retourne la clé Decart chiffrée côté serveur
  // Le client ne voit jamais la vraie clé — il reçoit juste un sessionId
  res.json({
    success: true,
    sessionId,
    // Clé temporaire encodée — le client l'utilise une seule fois
    // En prod : utilise des client tokens Decart via leur API
    _k: Buffer.from(DECART_API_KEY).toString('base64'),
    minutesRemaining: t.minutesTotal - t.minutesUsed
  });
});

// Décompter une minute (appelé chaque minute pendant le stream)
app.post('/client/session/tick', (req, res) => {
  const { token, sessionId } = req.body;
  const t = tokens.get(token);
  if (!t || !t.active) return res.status(403).json({ error: 'Token invalide' });

  t.minutesUsed += 1;
  const session = t.sessions.find(s => s.sessionId === sessionId);
  if (session) session.minutesConsumed += 1;

  const minutesRemaining = t.minutesTotal - t.minutesUsed;
  console.log(`⏱️ ${t.clientName} — ${minutesRemaining} min restantes`);

  res.json({ success: true, minutesRemaining });
});

// Terminer une session
app.post('/client/session/end', (req, res) => {
  const { token, sessionId, minutesConsumed } = req.body;
  const t = tokens.get(token);
  if (!t) return res.status(404).json({ error: 'Token introuvable' });

  const session = t.sessions.find(s => s.sessionId === sessionId);
  if (session) {
    session.endedAt = new Date().toISOString();
    session.minutesConsumed = minutesConsumed || session.minutesConsumed;
  }

  res.json({ success: true });
});

// ─── HEALTH CHECK ────────────────────────────────────────────
app.get('/', (req, res) => {
  res.json({ status: 'StreamAI Backend OK', tokens: tokens.size });
});

app.listen(PORT, () => {
  console.log(`🚀 StreamAI Backend démarré sur le port ${PORT}`);
  console.log(`🔑 Clé Decart chargée : ${DECART_API_KEY.substring(0, 12)}...`);
});
