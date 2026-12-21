const test = require('node:test');
const assert = require('node:assert/strict');
const Track = require('../src/services/trackLinks');

test('trackLinks: bot ignored, unique/repeat clicks counted, devices/browsers parsed, signup attributed', () => {
  const res = Track.createLink({ name: 'Jaipur WA Group', slug: 'jaipur-wa-test', sourceTag: 'WhatsApp Group' });
  assert.equal(res.ok, true);
  const link = res.link;
  assert.equal(Track.buildDestination(link), 'https://scanplate.pages.dev/?ref=jaipur-wa-test');

  // Preview bot should be ignored
  const botRes = Track.recordClick(link, {
    headers: { 'user-agent': 'WhatsApp/2.23.20 A', 'x-forwarded-for': '1.2.3.4' },
    query: {},
  });
  assert.equal(botRes.ignored, true);
  assert.equal(link.clicks, 0);

  // Real Android Chrome click
  const c1 = Track.recordClick(link, {
    headers: {
      'user-agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/128.0.0.0 Mobile Safari/537.36',
      'x-forwarded-for': '49.36.1.10',
      'cf-ipcountry': 'IN',
    },
    query: {},
  });
  assert.equal(c1.ignored, false);
  assert.equal(c1.event.deviceLabel, 'Android Phone');
  assert.equal(c1.event.browser, 'Chrome');
  assert.equal(c1.event.unique, true);

  // Same visitor repeat click
  const c2 = Track.recordClick(link, {
    headers: {
      'user-agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/128.0.0.0 Mobile Safari/537.36',
      'x-forwarded-for': '49.36.1.10',
    },
    query: {},
  });
  assert.equal(c2.event.unique, false);

  // Real iPhone Safari click
  const c3 = Track.recordClick(link, {
    headers: {
      'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1',
      'x-forwarded-for': '103.50.2.20',
      referer: 'https://instagram.com/',
    },
    query: {},
  });
  assert.equal(c3.event.deviceLabel, 'iPhone');
  assert.equal(c3.event.browser, 'Safari');
  assert.equal(c3.event.source, 'Instagram');

  // Signup attribution
  Track.recordSignup('jaipur-wa-test', { id: 'rest-test', name: 'Chai Corner', city: 'Jaipur' });

  const view = Track.viewLink(link);
  assert.equal(view.clicks, 3);
  assert.equal(view.uniqueClicks, 2);
  assert.equal(view.signups, 1);
  assert.equal(view.conversionRate, 33.3);
  assert.equal(view.devices['Android Phone'], 2);
  assert.equal(view.devices['iPhone'], 1);
  assert.equal(view.browsers['Chrome'], 2);
  assert.equal(view.browsers['Safari'], 1);
  assert.equal(view.signupList[0].name, 'Chai Corner');

  // Duplicate slug rejected
  assert.equal(Track.createLink({ name: 'Dup', slug: 'jaipur-wa-test' }).ok, false);
});
