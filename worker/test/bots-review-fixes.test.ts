// B2R: shared slug rules, siteSlugFree/uniqueSiteSlug know about bots, and the
// 0071 triggers really abort both directions on insert and rename.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { cleanSiteSlug, siteSlugFree, uniqueSiteSlug } from '../src/sites.ts';

function fakeEnv(siteSlugs: string[], botSlugs: string[]) {
  const sites = new Set(siteSlugs);
  const bots = new Set(botSlugs);
  const env = {
    DB: {
      prepare(sql: string) {
        return {
          bind(value: string) {
            return {
              async first() {
                if (sql.includes('FROM bots')) return bots.has(value) ? { 1: 1 } : null;
                if (sql.includes('FROM sites')) return sites.has(value) ? { 1: 1 } : null;
                return null;
              },
            };
          },
        };
      },
    },
  };
  return env as never;
}

test('site slug availability refuses bot slugs; uniqueSiteSlug skips them', async () => {
  const env = fakeEnv([], ['poppy', 'poppy-2']);
  assert.equal(await siteSlugFree(env, 'poppy'), false);
  assert.equal(await siteSlugFree(env, 'free-one'), true);
  assert.equal(await siteSlugFree(env, 'poppy--preview'), false);
  assert.equal(await siteSlugFree(env, 'www'), false);
  assert.equal(await uniqueSiteSlug(env, 'poppy'), 'poppy-3');
  assert.equal(await uniqueSiteSlug(env, 'brand-new'), 'brand-new');
});

test('cleanSiteSlug is the shared rule: min 3, no --, reserved labels', () => {
  assert.equal(cleanSiteSlug('poppy'), 'poppy');
  assert.equal(cleanSiteSlug('ab'), null);
  assert.equal(cleanSiteSlug('poppy--preview'), null);
  for (const reserved of ['www', 'api', 'admin', 'portal', 'mail', 'preview', 'sites']) {
    assert.equal(cleanSiteSlug(reserved), null, reserved);
  }
});

test('0071 slug triggers abort site↔bot collisions on insert and update (both directions)', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE sites (slug TEXT PRIMARY KEY, name TEXT)');
  db.exec(readFileSync(new URL('../migrations/0071_bots.sql', import.meta.url), 'utf8'));
  db.prepare("INSERT INTO bots (slug, name, manifest, state, created_at, updated_at) VALUES ('poppy','Poppy','{}','ready',1,1)").run();
  assert.throws(() => db.prepare("INSERT INTO sites (slug, name) VALUES ('poppy','x')").run(), /slug is already a bot/);
  db.prepare("INSERT INTO sites (slug, name) VALUES ('plain','x')").run();
  assert.throws(() => db.prepare("UPDATE sites SET slug = 'poppy' WHERE slug = 'plain'").run(), /slug is already a bot/);

  db.prepare("INSERT INTO sites (slug, name) VALUES ('taken','x')").run();
  assert.throws(() => db.prepare("INSERT INTO bots (slug, name, manifest, state, created_at, updated_at) VALUES ('taken','x','{}','ready',1,1)").run(), /slug is already a site/);
  assert.throws(() => db.prepare("UPDATE bots SET slug = 'taken' WHERE slug = 'poppy'").run(), /slug is already a site/);
  db.close();
});
