// Checks what CI cannot see from the engine tests: every skill folder can be used on its own, the marketplace lists
// exactly the folders that exist, and links inside the repository point at files. Run: node scripts/check-repo.mjs
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');
const problems = [];
const check = (ok, message) => ok || problems.push(message);

const { plugins } = JSON.parse(read('.claude-plugin/marketplace.json'));
const folders = readdirSync(join(ROOT, 'skills')).sort();
const readme = existsSync(join(ROOT, 'README.md')) ? read('README.md') : '';
check(JSON.stringify(plugins.map((p) => p.name).sort()) === JSON.stringify(folders), `marketplace.json lists ${plugins.map((p) => p.name)}, skills/ holds ${folders}`);

for (const name of folders) {
  const dir = `skills/${name}`;
  const entry = plugins.find((p) => p.name === name);
  check(entry?.source === `./${dir}`, `${name}: source in marketplace.json must be ./${dir}`);
  check(existsSync(join(ROOT, dir, 'LICENSE')) && read(`${dir}/LICENSE`) === read('LICENSE'), `${dir}/LICENSE is not a copy of LICENSE`);
  check(readme.includes(`(skills/${name}`), `README.md does not link to ${dir}`);

  const front = /^---\n([\s\S]*?)\n---\n/.exec(read(`${dir}/SKILL.md`))?.[1] ?? '';
  // Descriptions are double-quoted strings on one line, so JSON reads them.
  const field = (key) => {
    const raw = new RegExp(`^${key}: *(.+)$`, 'm').exec(front)?.[1] ?? '';
    return raw.startsWith('"') ? JSON.parse(raw) : raw;
  };
  // Limits of the Agent Skills format, https://agentskills.io/specification
  check(field('name') === name, `${dir}/SKILL.md: name must be ${name}`);
  check(/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) && name.length <= 64, `${name} is not a valid skill name`);
  check(field('description').length > 0 && field('description').length <= 1024, `${dir}/SKILL.md: description must have 1 to 1024 characters`);
  check(field('compatibility').length <= 500, `${dir}/SKILL.md: compatibility is longer than 500 characters`);
}

const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '*.md'], { cwd: ROOT, encoding: 'utf8' });
for (const file of files.trim().split('\n').filter((f) => existsSync(join(ROOT, f)))) {
  for (const [, target] of read(file).matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^(https?:|mailto:|#)/.test(target)) continue;
    const path = resolve(ROOT, dirname(file), target.split('#')[0]);
    check(existsSync(path), `${file}: ${target} does not exist`);
    // An installed skill is only its own folder, so SKILL.md may not point outside it.
    const skill = /^skills\/[^/]+/.exec(file)?.[0];
    if (skill && file.endsWith('SKILL.md')) check(!relative(join(ROOT, skill), path).startsWith('..'), `${file}: ${target} is outside the skill`);
  }
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`${folders.length} skills checked`);
