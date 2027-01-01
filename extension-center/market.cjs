'use strict';
module.exports = async function search(query, request = fetch) {
  if (typeof query !== 'string' || query.length > 80 || /[^a-z0-9@./ _-]/i.test(query)) throw Error('Invalid search');
  const url = new URL('https://registry.npmjs.org/-/v1/search');
  url.searchParams.set('text', `keywords:pi-package ${query.trim()}`.trim());
  url.searchParams.set('size', '20');
  const response = await request(url, {redirect:'error', signal: AbortSignal.timeout(10000)});
  if (!response.ok) throw Error(`npm ${response.status}`);
  const {objects} = await response.json();
  return objects.map(row => row.package).filter(p => Array.isArray(p?.keywords) && p.keywords.includes('pi-package') && typeof p.name === 'string' && typeof p.version === 'string').slice(0,20).map(p => ({name:p.name.slice(0,214),version:p.version.slice(0,64),description:String(p.description ?? '').slice(0,240)}));
};
