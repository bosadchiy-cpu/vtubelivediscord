// npm run release -- "what changed"   (one line: npm on Windows drops the rest; edit release/notes.md for more)
// Builds the signed installer and latest.json (what installed copies read to find an update) into release/.
// Needs VITE_SERVER (the default server address baked into the app) and the signing key.
import { execSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const REPO = 'bosadchiy-cpu/vtubelivediscord';
const fail = (m) => { console.error(m); process.exit(1); };
const notes = process.argv[2] || fail('Опишите изменения: npm run release -- "что нового"');
if (!/^https:\/\//.test(process.env.VITE_SERVER || '')) fail('Задайте VITE_SERVER: адрес сервера https://…, он зашивается в программу');
const key = process.env.AVATAR_LINK_KEY || join(homedir(), '.tauri', 'avatar-link.key');
if (!existsSync(key)) fail('Нет ключа подписи: ' + key + '. Без него установленные программы не примут обновление.');

const root = join(import.meta.dirname, '..');
const { version, productName } = JSON.parse(readFileSync(join(root, 'src-tauri/tauri.conf.json'), 'utf8'));
const target = process.env.CARGO_TARGET_DIR || join(root, 'src-tauri/target');
execSync('npx tauri build', { cwd: root, stdio: 'inherit', env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY: readFileSync(key, 'utf8').trim(), TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD || '' } });

const built = join(target, 'release/bundle/nsis', `${productName}_${version}_x64-setup.exe`);
const out = join(root, '../release'), name = `AvatarLink_${version}_x64-setup.exe`;
mkdirSync(out, { recursive: true });
copyFileSync(built, join(out, name));
writeFileSync(join(out, 'latest.json'), JSON.stringify({
  version, notes, pub_date: new Date().toISOString(),
  platforms: { 'windows-x86_64': { signature: readFileSync(built + '.sig', 'utf8').trim(), url: `https://github.com/${REPO}/releases/download/v${version}/${name}` } },
}, null, 2));
writeFileSync(join(out, 'notes.md'), notes);
console.log(`Готово: release/${name} и release/latest.json. Публикация (оба файла обязательны):
gh release create v${version} "release/${name}" release/latest.json --title "Avatar Link ${version}" --notes-file release/notes.md`);
