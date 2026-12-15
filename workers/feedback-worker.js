export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, x-feedback-token',
    };
    if (request.method === 'OPTIONS') return new Response(null, {headers: cors});
    const j = (obj, status=200) => Response.json(obj, {status, headers: cors});
    let items = JSON.parse(await env.FEEDBACK.get('items') || '[]');
    if (request.method === 'POST' && url.pathname === '/feedback') {
      const b = await request.json().catch(() => null);
      if (!b || typeof b.message !== 'string' || !b.message.trim()) return j({error:'message required'}, 400);
      if (b.message.length > 2000) return j({error:'message too long (max 2000)'}, 400);
      const item = {id: Date.now() + '-' + Math.floor(Math.random()*1e6), name: String(b.name || '').slice(0,50), message: b.message.slice(0,2000), ua: String(b.ua || '').slice(0,200), at: b.at || new Date().toISOString()};
      items.push(item); items = items.slice(-500);
      await env.FEEDBACK.put('items', JSON.stringify(items));
      return j({ok:true, id: item.id});
    }
    if (request.method === 'GET' && url.pathname === '/feedback') {
      if (request.headers.get('x-feedback-token') !== env.TOKEN) return j({error:'unauthorized'}, 401);
      return j({items});
    }
    if (request.method === 'DELETE' && url.pathname === '/feedback') {
      if (request.headers.get('x-feedback-token') !== env.TOKEN) return j({error:'unauthorized'}, 401);
      const id = url.searchParams.get('id');
      items = items.filter(i => i.id !== id);
      await env.FEEDBACK.put('items', JSON.stringify(items));
      return j({ok:true});
    }
    return j({error:'not found'}, 404);
  }
};
