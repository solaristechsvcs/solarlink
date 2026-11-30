import * as oidc from 'openid-client';

const callbackPath = '/auth/solaris-id/callback';
const transactionLifetime = 5 * 60_000;

const asyncRoute = handler => (req, res, next) => {
  Promise.resolve(handler(req, res)).catch(next);
};

const save = req => new Promise((resolve, reject) => {
  req.session.save(error => error ? reject(error) : resolve());
});

const regenerate = req => new Promise((resolve, reject) => {
  req.session.regenerate(error => error ? reject(error) : resolve());
});

async function findOrCreateUser(pool, issuer, subject, name) {
  const lookup = 'SELECT u.id, u.suspended FROM solaris_id_accounts a JOIN users u ON u.id=a.user_id WHERE a.issuer=? AND a.subject=?';
  const [[existing]] = await pool.execute(lookup, [issuer, subject]);
  if (existing) return existing;

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [created] = await connection.execute('INSERT INTO users (display_name) VALUES (?)', [name]);
    const [[user]] = await connection.execute('SELECT id, suspended FROM users WHERE id=LAST_INSERT_ID()');
    if (created.affectedRows !== 1 || !user) throw new Error('Could not create SolarLink account');
    await connection.execute('INSERT INTO solaris_id_accounts (issuer, subject, user_id) VALUES (?, ?, ?)', [issuer, subject, user.id]);
    await connection.commit();
    return user;
  } catch (error) {
    await connection.rollback();
    if (error.code === 'ER_DUP_ENTRY') {
      const [[winner]] = await connection.execute(lookup, [issuer, subject]);
      if (winner) return winner;
    }
    throw error;
  } finally {
    connection.release();
  }
}

async function linkUser(pool, issuer, subject, userId) {
  try {
    const [result] = await pool.execute(
      'INSERT INTO solaris_id_accounts (issuer, subject, user_id) SELECT ?, ?, id FROM users WHERE id=? AND suspended=0',
      [issuer, subject, userId]
    );
    return result.affectedRows === 1;
  } catch (error) {
    if (error.code !== 'ER_DUP_ENTRY') throw error;
    const [[existing]] = await pool.execute(
      'SELECT user_id FROM solaris_id_accounts WHERE issuer=? AND subject=?',
      [issuer, subject]
    );
    return existing?.user_id === userId;
  }
}

export function installSolarisId(app, {settings, base, pool, auth, csrf}) {
  const enabled = settings?.enabled === true;
  app.get('/api/auth/providers', (_req, res) => res.json({solarisId: enabled}));
  if (!enabled) return;

  const issuer = new URL(settings.issuer);
  if (issuer.protocol !== 'https:' || issuer.href.length > 255 || issuer.username || issuer.password || issuer.search || issuer.hash ||
      !settings.clientId || typeof settings.clientSecret !== 'string' || !settings.clientSecret ||
      settings.clientSecret.startsWith('CHANGE_ME')) {
    throw new Error('Invalid Solaris ID configuration');
  }

  const redirectUri = new URL(callbackPath, base);
  let discovery;
  const provider = () => {
    discovery ??= oidc.discovery(issuer, settings.clientId, {}, oidc.ClientSecretBasic(settings.clientSecret), {
      execute: [oidc.enableNonRepudiationChecks]
    }).catch(error => {
      discovery = undefined;
      throw error;
    });
    return discovery;
  };

  app.use('/auth/solaris-id', (_req, res, next) => {
    res.set({'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer'});
    next();
  });

  const start = linking => asyncRoute(async (req, res) => {
    if (!linking && req.session.userId) return res.redirect('/#editor');
    const config = await provider();
    const transaction = {
      state: oidc.randomState(),
      nonce: oidc.randomNonce(),
      verifier: oidc.randomPKCECodeVerifier(),
      expiresAt: Date.now() + transactionLifetime,
      userId: linking ? req.account.id : null
    };
    req.session.solarisId = transaction;
    const url = oidc.buildAuthorizationUrl(config, {
      redirect_uri: redirectUri.href,
      scope: 'openid profile email',
      code_challenge: await oidc.calculatePKCECodeChallenge(transaction.verifier),
      code_challenge_method: 'S256',
      state: transaction.state,
      nonce: transaction.nonce,
      ...(linking ? {prompt: 'login'} : {})
    });
    await save(req);
    res.redirect(303, url.href);
  });

  app.get('/auth/solaris-id', start(false));
  app.post('/auth/solaris-id/link', csrf, auth, start(true));
  app.get('/api/auth/solaris-id/status', auth, asyncRoute(async (req, res) => {
    const [[account]] = await pool.execute(
      'SELECT 1 FROM solaris_id_accounts WHERE user_id=?',
      [req.account.id]
    );
    res.json({ linked: Boolean(account) });
  }));

  app.get(callbackPath, asyncRoute(async (req, res) => {
    const transaction = req.session.solarisId;
    if (!transaction || transaction.expiresAt < Date.now() || transaction.state !== req.query.state ||
        (req.session.userId ?? null) !== transaction.userId) {
      return res.status(400).send('Solaris ID sign-in expired or the account changed. Return to SolarLink and try again.');
    }

    delete req.session.solarisId;
    await save(req);
    const callback = new URL(redirectUri);
    callback.search = new URL(req.originalUrl, base).search;
    let claims;
    try {
      const tokens = await oidc.authorizationCodeGrant(await provider(), callback, {
        expectedState: transaction.state,
        expectedNonce: transaction.nonce,
        pkceCodeVerifier: transaction.verifier,
        idTokenExpected: true
      });
      claims = tokens.claims();
    } catch {
      return res.status(400).send('Solaris ID sign-in could not be verified. Return to SolarLink and try again.');
    }

    if (claims?.iss !== issuer.href || typeof claims.sub !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(claims.sub) ||
        claims.email_verified !== true) {
      return res.status(403).send('Solaris ID requires a verified email address.');
    }

    if (transaction.userId !== null) {
      if (!await linkUser(pool, claims.iss, claims.sub, transaction.userId)) {
        return res.status(409).send('This Solaris ID or SolarLink account is already linked, or the account is unavailable.');
      }
      return res.redirect('/?solarisId=linked#editor');
    }

    const name = typeof claims.name === 'string' ? Array.from(claims.name.trim()).slice(0, 60).join('') : '';
    const user = await findOrCreateUser(pool, claims.iss, claims.sub, name);
    if (user.suspended) return res.status(403).send('Account suspended');
    await regenerate(req);
    req.session.userId = user.id;
    await save(req);
    res.redirect('/#editor');
  }));
}
