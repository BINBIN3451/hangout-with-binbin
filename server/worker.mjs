const zone = 'America/Toronto';
const foodOptions = new Set(['火锅', '烤肉', '寿司', '拉面', '甜品', '你决定']);
const dateFormat = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
const timePattern = /^(?:(?:1[0-9]|2[0-2]):(?:00|30)|23:00)$/;
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

const noCache = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff'
};

function json(data, status = 200) {
  return Response.json(data, { status, headers: noCache });
}

function html(page) {
  return new Response(page, {
    headers: { ...noCache, 'Content-Type': 'text/html; charset=utf-8' }
  });
}

function isOwner(request, env) {
  const email = request.headers.get('oai-authenticated-user-email');
  return Boolean(env.OWNER_EMAIL && request.headers.get('oai-authenticated-user-id')
    && email?.toLowerCase() === env.OWNER_EMAIL.toLowerCase());
}

function validateBooking(input) {
  if (!input || typeof input !== 'object') return null;
  const { id, date, start, end, food } = input;
  const activity = typeof input.activity === 'string' ? input.activity.trim() : '';
  if (typeof id !== 'string' || !idPattern.test(id)) return null;
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const day = new Date(date + 'T00:00:00Z');
  if (!Number.isFinite(+day) || day.toISOString().slice(0, 10) !== date) return null;
  if (typeof start !== 'string' || typeof end !== 'string'
    || !timePattern.test(start) || !timePattern.test(end) || end <= start) return null;
  if (!activity || activity.length > 120 || /[\u0000-\u001f\u007f]/.test(activity) || !foodOptions.has(food)) return null;
  return { id, date, start, end, activity, food };
}

async function sendMail(email, origin, subject, message) {
  const response = await fetch('https://formsubmit.co/ajax/' + encodeURIComponent(email), {
    method: 'POST',
    redirect: 'error',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', Referer: origin + '/inbox' },
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify({ _subject: subject, message })
  });
  const result = await response.json();
  if (/activat|confirm your email/i.test(String(result.message))) return 'activation';
  return response.ok && (result.success === true || result.success === 'true') ? 'sent' : 'failed';
}

async function notify(env, origin, booking) {
  let status = 'off';
  if (env.NOTIFY_EMAIL) {
    try {
      status = await sendMail(env.NOTIFY_EMAIL, origin, '彬彬有一条新预约 ✨',
        '有朋友提交了新的预约。登录收件箱查看详情：' + origin + '/inbox');
    } catch {
      status = 'failed';
    }
  }
  await env.DB.prepare('UPDATE bookings SET mail_status = ? WHERE id = ?').bind(status, booking.id).run();
}

async function submit(request, env, ctx, origin) {
  if (request.headers.get('Origin') !== origin) return json({ error: '请从预约页面提交。' }, 403);
  if (!/^application\/json(?:;|$)/i.test(request.headers.get('Content-Type') || '')) {
    return json({ error: '无法读取预约资料。' }, 415);
  }
  if (Number(request.headers.get('Content-Length')) > 4096) return json({ error: '预约资料太长。' }, 413);

  let booking;
  try {
    const raw = await request.text();
    if (raw.length > 4096) return json({ error: '预约资料太长。' }, 413);
    booking = validateBooking(JSON.parse(raw));
  } catch {
    return json({ error: '无法读取预约资料。' }, 400);
  }
  if (!booking) return json({ error: '请检查日期、时间和活动后再发送。' }, 400);
  const { id, date, start, end, activity, food } = booking;
  const today = dateFormat.formatToParts(new Date());
  const localDate = ['year', 'month', 'day'].map(type =>
    today.find(part => part.type === type).value.padStart(2, '0')).join('-');
  if (date < localDate) {
    const existing = await env.DB.prepare('SELECT id FROM bookings WHERE id = ?').bind(id).first();
    return existing ? json({ id }) : json({ error: '请选今天或之后的日期。' }, 400);
  }

  const result = await env.DB.prepare(
    'INSERT INTO bookings (id, appointment_date, start_time, end_time, activity, food, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING'
  ).bind(id, date, start, end, activity, food, new Date().toISOString()).run();
  if (result.meta.changes === 1) {
    ctx.waitUntil(notify(env, origin, booking).catch(() => console.error('Could not record email notification status.')));
  }
  return json({ id }, result.meta.changes === 1 ? 201 : 200);
}

async function inbox(request, env, url) {
  if (!isOwner(request, env)) return json({ error: '请用网站所有者的 ChatGPT 账号登录。' }, 401);
  const before = url.searchParams.get('before');
  const beforeId = url.searchParams.get('beforeId');
  const select = 'SELECT id, appointment_date, start_time, end_time, activity, food, created_at, mail_status FROM bookings';
  const order = ' ORDER BY created_at DESC, id DESC LIMIT 31';
  const query = before && beforeId
    ? env.DB.prepare(select + ' WHERE (created_at, id) < (?, ?)' + order).bind(before, beforeId)
    : env.DB.prepare(select + order);
  const { results } = await query.all();
  return json({ bookings: results.slice(0, 30), more: results.length > 30, mailConfigured: Boolean(env.NOTIFY_EMAIL) });
}

async function testMail(request, env, origin) {
  if (!isOwner(request, env) || request.headers.get('Origin') !== origin) {
    return json({ error: '请用网站所有者的 ChatGPT 账号登录。' }, 403);
  }
  if (!env.NOTIFY_EMAIL) return json({ error: '尚未设置收件邮箱。' }, 503);
  try {
    const status = await sendMail(env.NOTIFY_EMAIL, origin, '彬彬预约网站 · 邮件测试',
      '如果你收到了这封测试邮件，以后的预约提醒也会发到这个地址。预约收件箱：' + origin + '/inbox');
    if (status === 'activation') return json({ message: '请到邮箱打开 FormSubmit 验证信，点击启用后再发一次测试。' });
    if (status === 'sent') return json({ message: '邮件服务已接受测试请求，请到收件箱查收。首次使用请留意验证邮件。' });
  } catch {
    // The provider may be temporarily unavailable.
  }
  return json({ error: '邮件服务没有接受此请求，请稍后再试。' }, 502);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname, origin } = url;
    try {
      if (pathname === '/' && request.method === 'GET') return html(bookingPage);
      if (pathname === '/inbox' && request.method === 'GET') return html(inboxPage);
      if (pathname === '/api/bookings' && request.method === 'POST') return await submit(request, env, ctx, origin);
      if (pathname === '/api/inbox' && request.method === 'GET') return await inbox(request, env, url);
      if (pathname === '/api/inbox/test-email' && request.method === 'POST') return await testMail(request, env, origin);
      return json({ error: '页面不存在。' }, 404);
    } catch (error) {
      console.error('Booking request failed:', error.message);
      return json({ error: '预约服务暂时不可用，请稍后再试。' }, 503);
    }
  }
};
