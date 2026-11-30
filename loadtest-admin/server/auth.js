import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';

const COOKIE = 'lt_admin';

export function createAuth(cfg) {
  if (!cfg.jwtSecret || cfg.jwtSecret.length < 16) throw new Error('JWT_SECRET (>=16 chars) is required');
  if (!cfg.adminUser || !cfg.adminPassword) throw new Error('ADMIN_USER and ADMIN_PASSWORD are required');
  const hash = bcrypt.hashSync(cfg.adminPassword, 10);
  const same = (a, b) => a.length === b.length && a.split('').reduce((x, c, i) => x | (c.charCodeAt(0) ^ b.charCodeAt(i)), 0) === 0;

  const cookieOpts = { httpOnly: true, sameSite: 'strict', secure: cfg.secureCookies, maxAge: 8 * 3600 * 1000, path: '/' };

  return {
    login(req, res) {
      const { username, password } = req.body || {};
      const ok = typeof username === 'string' && typeof password === 'string' && same(username, cfg.adminUser) && bcrypt.compareSync(password, hash);
      if (!ok) return res.status(401).json({ error: 'Invalid credentials' });
      res.cookie(COOKIE, jwt.sign({ sub: cfg.adminUser, role: 'admin' }, cfg.jwtSecret, { expiresIn: '8h' }), cookieOpts);
      res.json({ ok: true, user: cfg.adminUser });
    },
    logout(req, res) { res.clearCookie(COOKIE, { path: '/' }); res.json({ ok: true }); },
    me(req, res) { res.json({ user: req.admin.sub }); },
    requireAdmin(req, res, next) {
      try {
        const p = jwt.verify(req.cookies[COOKIE] || '', cfg.jwtSecret);
        if (p.role !== 'admin') throw new Error('role');
        req.admin = p; next();
      } catch { res.status(401).json({ error: 'Admin authentication required' }); }
    },
    // CSRF defence for cookie auth: SameSite=Strict + require a custom header on state-changing requests.
    requireCsrfHeader(req, res, next) {
      if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
      if (req.get('x-requested-with') !== 'loadtest-admin') return res.status(403).json({ error: 'Missing CSRF header' });
      next();
    },
  };
}
