import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const textPrefix = 'enc1:';
const bufferPrefix = Buffer.from('ENC1:', 'ascii');
const nonceSize = 12;
const tagSize = 16;

export const PURPOSES = Object.freeze({
  sourceUrl: 'sources.upstream_url',
  sourceBody: 'sources.body',
  appSecret: 'app_settings.secret',
  legacySourceUrl: 'np_sources.url',
  legacySourceContent: 'np_sources.content',
  legacyNodeConfig: 'np_nodes.config',
  legacyNodeServer: 'np_nodes.server'
});

export class DataKeyError extends Error {
  constructor(message = '数据库中存在加密数据，请配置正确的 MCII_DATA_KEY 后重启') {
    super(message);
    this.name = 'DataKeyError';
    this.status = 503;
  }
}

export function parseDataKey(raw) {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  let key = null;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    key = Buffer.from(trimmed, 'hex');
  } else {
    const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
    const pad = normalized.length % 4 === 0 ? normalized : normalized + '='.repeat(4 - (normalized.length % 4));
    try {
      const buf = Buffer.from(pad, 'base64');
      if (buf.length === 32) key = buf;
    } catch {
      key = null;
    }
  }
  if (!key || key.length !== 32) {
    throw new Error('MCII_DATA_KEY 必须是 32 字节密钥的 Base64 或 64 位十六进制');
  }
  return key;
}

export function isSealedText(value) {
  return typeof value === 'string' && value.startsWith(textPrefix);
}

export function isSealedBuffer(value) {
  return Buffer.isBuffer(value) && value.length >= bufferPrefix.length + nonceSize + tagSize && value.subarray(0, bufferPrefix.length).equals(bufferPrefix);
}

export function sealText(key, purpose, plain, { forcePlain = false } = {}) {
  if (!key || plain === null || plain === undefined || plain === '') return plain;
  const str = String(plain);
  if (!forcePlain && isAlreadySealedForKey(key, purpose, str)) return str;
  const nonce = randomBytes(nonceSize);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(purpose, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(str, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const payload = Buffer.concat([nonce, encrypted, tag]).toString('base64').replace(/=+$/g, '');
  return textPrefix + payload;
}

export function unsealText(key, purpose, value) {
  if (value === null || value === undefined || value === '') return value;
  const str = String(value);
  if (!isSealedText(str)) return str;
  if (!key) throw new DataKeyError();
  let raw;
  try {
    const b64 = str.slice(textPrefix.length);
    const pad = b64.length % 4 === 0 ? b64 : b64 + '='.repeat(4 - (b64.length % 4));
    raw = Buffer.from(pad, 'base64');
  } catch {
    throw new DataKeyError('数据密文格式无效或 MCII_DATA_KEY 不正确');
  }
  if (raw.length < nonceSize + tagSize) {
    throw new DataKeyError('数据密文格式无效或 MCII_DATA_KEY 不正确');
  }
  try {
    const nonce = raw.subarray(0, nonceSize);
    const tag = raw.subarray(raw.length - tagSize);
    const ciphertext = raw.subarray(nonceSize, raw.length - tagSize);
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(Buffer.from(purpose, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new DataKeyError('MCII_DATA_KEY 与数据库已有密文不匹配');
  }
}

export function sealBuffer(key, purpose, plainBuf) {
  if (!key || !plainBuf || !plainBuf.length) return plainBuf;
  const buf = Buffer.isBuffer(plainBuf) ? plainBuf : Buffer.from(plainBuf);
  if (isSealedBuffer(buf)) return buf;
  const nonce = randomBytes(nonceSize);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(purpose, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(buf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([bufferPrefix, nonce, encrypted, tag]);
}

export function unsealBuffer(key, purpose, value) {
  if (!value) return value;
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
  if (!isSealedBuffer(buf)) return buf;
  if (!key) throw new DataKeyError();
  try {
    const payload = buf.subarray(bufferPrefix.length);
    const nonce = payload.subarray(0, nonceSize);
    const tag = payload.subarray(payload.length - tagSize);
    const ciphertext = payload.subarray(nonceSize, payload.length - tagSize);
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(Buffer.from(purpose, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new DataKeyError('MCII_DATA_KEY 与数据库已有密文不匹配');
  }
}

export function isAlreadySealedForKey(key, purpose, value) {
  if (!key || !isSealedText(value)) return false;
  try {
    unsealText(key, purpose, value);
    return true;
  } catch {
    return false;
  }
}

export function sealAppSecrets(key, obj) {
  if (!key || !obj || typeof obj !== 'object') return obj;
  const clone = structuredClone(obj);
  if (clone.github?.clientSecret && !isAlreadySealedForKey(key, PURPOSES.appSecret, clone.github.clientSecret)) {
    clone.github.clientSecret = sealText(key, PURPOSES.appSecret, clone.github.clientSecret);
  }
  if (clone.linuxdo?.clientSecret && !isAlreadySealedForKey(key, PURPOSES.appSecret, clone.linuxdo.clientSecret)) {
    clone.linuxdo.clientSecret = sealText(key, PURPOSES.appSecret, clone.linuxdo.clientSecret);
  }
  if (typeof clone.password === 'string' && clone.password && !isAlreadySealedForKey(key, PURPOSES.appSecret, clone.password)) {
    clone.password = sealText(key, PURPOSES.appSecret, clone.password);
  }
  if (typeof clone.upstreamToken === 'string' && clone.upstreamToken && !isAlreadySealedForKey(key, PURPOSES.appSecret, clone.upstreamToken)) {
    clone.upstreamToken = sealText(key, PURPOSES.appSecret, clone.upstreamToken);
  }
  if (typeof clone.upstreamPassword === 'string' && clone.upstreamPassword && !isAlreadySealedForKey(key, PURPOSES.appSecret, clone.upstreamPassword)) {
    clone.upstreamPassword = sealText(key, PURPOSES.appSecret, clone.upstreamPassword);
  }
  if (typeof clone.wecom?.webhookUrl === 'string' && clone.wecom.webhookUrl && !isAlreadySealedForKey(key, PURPOSES.appSecret, clone.wecom.webhookUrl)) {
    clone.wecom.webhookUrl = sealText(key, PURPOSES.appSecret, clone.wecom.webhookUrl);
  }
  if (typeof clone.wecom?.secret === 'string' && clone.wecom.secret && !isAlreadySealedForKey(key, PURPOSES.appSecret, clone.wecom.secret)) {
    clone.wecom.secret = sealText(key, PURPOSES.appSecret, clone.wecom.secret);
  }
  return clone;
}

export function unsealAppSecrets(key, obj) {
  if (!obj || typeof obj !== 'object') return obj;
  const clone = structuredClone(obj);
  if (clone.github?.clientSecret && isSealedText(clone.github.clientSecret)) {
    clone.github.clientSecret = unsealText(key, PURPOSES.appSecret, clone.github.clientSecret);
  }
  if (clone.linuxdo?.clientSecret && isSealedText(clone.linuxdo.clientSecret)) {
    clone.linuxdo.clientSecret = unsealText(key, PURPOSES.appSecret, clone.linuxdo.clientSecret);
  }
  if (typeof clone.password === 'string' && isSealedText(clone.password)) {
    clone.password = unsealText(key, PURPOSES.appSecret, clone.password);
  }
  if (typeof clone.upstreamToken === 'string' && isSealedText(clone.upstreamToken)) {
    clone.upstreamToken = unsealText(key, PURPOSES.appSecret, clone.upstreamToken);
  }
  if (typeof clone.upstreamPassword === 'string' && isSealedText(clone.upstreamPassword)) {
    clone.upstreamPassword = unsealText(key, PURPOSES.appSecret, clone.upstreamPassword);
  }
  if (typeof clone.wecom?.webhookUrl === 'string' && isSealedText(clone.wecom.webhookUrl)) {
    clone.wecom.webhookUrl = unsealText(key, PURPOSES.appSecret, clone.wecom.webhookUrl);
  }
  if (typeof clone.wecom?.secret === 'string' && isSealedText(clone.wecom.secret)) {
    clone.wecom.secret = unsealText(key, PURPOSES.appSecret, clone.wecom.secret);
  }
  return clone;
}

export function unsealLegacyText(key, purpose, value) {
  return unsealText(key, purpose, value);
}

export async function ensureEncryption(db, key) {
  const encryptedUrls = await db.query("SELECT id, upstream_url FROM sources WHERE upstream_url LIKE 'enc1:%' LIMIT 1");
  const encryptedBodies = await db.query("SELECT id, body FROM sources WHERE octet_length(body) >= 5 AND substring(body from 1 for 5) = decode('454e43313a','hex') LIMIT 1");
  const settingsRows = await db.query("SELECT key, value FROM app_settings WHERE key IN ('oauth_providers','smtp_settings','upstream_sync')");
  const hasSecretCipher = settingsRows.rows.some(r => {
    const v = r.value || {};
    return isSealedText(v.github?.clientSecret) || isSealedText(v.linuxdo?.clientSecret) || isSealedText(v.password)
      || isSealedText(v.upstreamToken) || isSealedText(v.upstreamPassword) || isSealedText(v.wecom?.webhookUrl) || isSealedText(v.wecom?.secret);
  });

  if (!key) {
    if (encryptedUrls.rowCount || encryptedBodies.rowCount || hasSecretCipher) {
      throw new DataKeyError();
    }
    return { encrypted: false, upgradedSources: 0, upgradedSettings: 0 };
  }

  if (encryptedUrls.rowCount) {
    unsealText(key, PURPOSES.sourceUrl, encryptedUrls.rows[0].upstream_url);
  }
  if (encryptedBodies.rowCount) {
    unsealBuffer(key, PURPOSES.sourceBody, encryptedBodies.rows[0].body);
  }
  for (const row of settingsRows.rows) {
    unsealAppSecrets(key, row.value);
  }

  let upgradedSources = 0;
  for (;;) {
    const { rows } = await db.query(
      `SELECT id, upstream_url, body FROM sources
       WHERE (upstream_url IS NOT NULL AND upstream_url <> '' AND upstream_url NOT LIKE 'enc1:%')
          OR (octet_length(body) > 0 AND (octet_length(body) < 5 OR substring(body from 1 for 5) <> decode('454e43313a','hex')))
       ORDER BY id LIMIT 100`
    );
    if (!rows.length) break;
    for (const row of rows) {
      const nextUrl = row.upstream_url ? sealText(key, PURPOSES.sourceUrl, row.upstream_url) : row.upstream_url;
      const nextBody = sealBuffer(key, PURPOSES.sourceBody, row.body);
      await db.query('UPDATE sources SET upstream_url=$2, body=$3 WHERE id=$1', [row.id, nextUrl, nextBody]);
      upgradedSources++;
    }
  }

  let upgradedSettings = 0;
  for (const row of settingsRows.rows) {
    const sealed = sealAppSecrets(key, row.value);
    if (JSON.stringify(sealed) !== JSON.stringify(row.value)) {
      await db.query('UPDATE app_settings SET value=$2, updated_at=now() WHERE key=$1', [row.key, JSON.stringify(sealed)]);
      upgradedSettings++;
    }
  }

  return { encrypted: true, upgradedSources, upgradedSettings };
}
