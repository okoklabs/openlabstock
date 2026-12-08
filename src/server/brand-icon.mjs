import { createHash } from 'node:crypto';

const brandIconPattern = /^data:image\/(png|jpeg|webp);base64,([a-z0-9+/]+={0,2})$/i;
const brandIconUrlPattern = /^\/api\/brand-icon\?v=[a-f0-9]{16}$/i;

export function brandIconUrl(version) {
  return `/api/brand-icon?v=${version}`;
}

export function isBrandIconUrl(value) {
  return brandIconUrlPattern.test(value);
}

export function brandIconResource(value) {
  const match = String(value ?? '').match(brandIconPattern);
  if (!match) return null;
  const body = Buffer.from(match[2], 'base64');
  if (!body.length) return null;
  const contentType = `image/${match[1].toLowerCase()}`;
  const version = createHash('sha256').update(body).digest('hex').slice(0, 16);
  return { body, contentType, version, etag: `"${version}"` };
}

export function normalizeBrandIcon(value) {
  const brandIcon = String(value ?? '').trim();
  if (!brandIcon) return '';
  const match = brandIcon.match(brandIconPattern);
  if (!match) throw Object.assign(new Error('图标仅支持 PNG、JPG 或 WebP 图片'), { statusCode: 400 });
  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length || bytes.length > 512 * 1024) throw Object.assign(new Error('图标大小不能超过 512 KB'), { statusCode: 400 });
  const type = match[1].toLowerCase();
  const validSignature = type === 'png'
    ? bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    : type === 'jpeg'
      ? bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
      : bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP';
  if (!validSignature) throw Object.assign(new Error('图标文件内容无效'), { statusCode: 400 });
  return `data:image/${type};base64,${match[2]}`;
}
