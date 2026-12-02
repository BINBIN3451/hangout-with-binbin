const zone = 'America/Toronto';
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

function cleanChoice(value, maxLength = 120) {
  const choice = typeof value === 'string' ? value.trim() : '';
  return choice && choice.length <= maxLength && !/[\u0000-\u001f\u007f]/.test(choice) ? choice : '';
}

function validateBooking(input) {
  if (!input || typeof input !== 'object') return null;
  const { id, date, start, end } = input;
  const guestName = cleanChoice(input.guestName, 60);
  const activity = cleanChoice(input.activity);
  const food = cleanChoice(input.food);
  if (typeof id !== 'string' || !idPattern.test(id)) return null;
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const day = new Date(date + 'T00:00:00Z');
  if (!Number.isFinite(+day) || day.toISOString().slice(0, 10) !== date) return null;
  if (typeof start !== 'string' || typeof end !== 'string'
    || !timePattern.test(start) || !timePattern.test(end) || end <= start) return null;
  if (!guestName || !activity || !food) return null;
  return { id, date, start, end, activity, food, guestName };
}

const mailMessages = {
  activation: '邮件服务要求先验证。请在 163 邮箱（含垃圾邮件）找到 FormSubmit 的启用邮件，点击验证链接后再试。',
  sent: '邮件服务已接受发送请求，请到 163 邮箱查收。',
  configuration: '发信账号或权限尚未通过验证。请检查 Resend 的发信密钥和收件邮箱后再补发。',
  failed: '邮件服务暂时无法接受请求，预约已留在网页收件箱。',
  rate_limited: '邮件服务正在限流，请稍后补发。预约已留在网页收件箱。'
};

async function sendWithFormSubmit(email, origin, subject, message) {
  const formUrl = origin + '/inbox';
  const recipient = encodeURIComponent(email.trim()).replace('%40', '@');
  let response;
  try {
    response = await fetch('https://formsubmit.co/ajax/' + recipient, {
      method: 'POST',
      redirect: 'manual',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Referer: formUrl },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ _url: formUrl, _subject: subject, message })
    });
  } catch (error) {
    console.warn('FormSubmit transport failure:', error.name);
    return 'failed';
  }
  if (response.status === 429) {
    console.warn('FormSubmit rate limited the request.');
    return 'rate_limited';
  }
  const result = await response.json().catch(() => null);
  const providerMessage = String(result?.message ?? '');
  if (/activat|confirm your email/i.test(providerMessage)) return 'activation';
  if (response.ok && (result?.success === true || result?.success === 'true')) return 'sent';
  console.warn('FormSubmit rejected request:', response.status,
    /unable to submit form|referrer|referer/i.test(providerMessage) ? 'form_url' :
      /captcha/i.test(providerMessage) ? 'captcha' : result ? 'json' : 'non_json');
  return 'failed';
}

async function sendWithResend(env, subject, message, id) {
  const headers = {
    Authorization: 'Bearer ' + env.RESEND_API_KEY,
    'Content-Type': 'application/json'
  };
  if (id) headers['Idempotency-Key'] = 'booking-reminder/' + id;

  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      redirect: 'error',
      headers,
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        from: env.RESEND_FROM || 'onboarding@resend.dev',
        to: [env.NOTIFY_EMAIL.trim()],
        subject,
        text: message
      })
    });
    if (response.status === 429) return 'rate_limited';
    if ([401, 403, 422].includes(response.status)) {
      console.warn('Resend configuration rejected:', response.status);
      return 'configuration';
    }
    const result = await response.json().catch(() => null);
    if (response.ok && typeof result?.id === 'string' && result.id) return 'sent';
    console.warn('Resend rejected request:', response.status);
  } catch (error) {
    console.warn('Resend transport failure:', error.name);
  }
  return 'failed';
}

async function sendMail(env, origin, subject, message, id) {
  if (env.RESEND_API_KEY) return sendWithResend(env, subject, message, id);
  return sendWithFormSubmit(env.NOTIFY_EMAIL, origin, subject, message);
}

async function notify(env, origin, id) {
  const status = env.NOTIFY_EMAIL
    ? await sendMail(env, origin, '彬彬有一条新预约 ✨',
      '有朋友提交了新的预约。登录收件箱查看详情：' + origin + '/inbox', id)
    : 'off';
  await env.DB.prepare('UPDATE bookings SET mail_status = ? WHERE id = ?').bind(status, id).run();
  return status;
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
  if (!booking) return json({ error: '请检查姓名、日期、时间、活动和餐饮后再发送。' }, 400);
  const { id, date, start, end, activity, food, guestName } = booking;
  const today = dateFormat.formatToParts(new Date());
  const localDate = ['year', 'month', 'day'].map(type =>
    today.find(part => part.type === type).value.padStart(2, '0')).join('-');
  if (date < localDate) {
    const existing = await env.DB.prepare('SELECT id FROM bookings WHERE id = ?').bind(id).first();
    return existing ? json({ id }) : json({ error: '请选今天或之后的日期。' }, 400);
  }

  const result = await env.DB.prepare(
    'INSERT INTO bookings (id, appointment_date, start_time, end_time, activity, food, created_at, guest_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING'
  ).bind(id, date, start, end, activity, food, new Date().toISOString(), guestName).run();
  if (result.meta.changes === 1) {
    ctx.waitUntil(notify(env, origin, id).catch(() => console.error('Could not record email notification status.')));
  }
  return json({ id }, result.meta.changes === 1 ? 201 : 200);
}

async function inbox(request, env, url) {
  if (!isOwner(request, env)) return json({ error: '请用网站所有者的 ChatGPT 账号登录。' }, 401);
  const before = url.searchParams.get('before');
  const beforeId = url.searchParams.get('beforeId');
  const select = 'SELECT id, appointment_date, start_time, end_time, activity, food, created_at, mail_status, guest_name FROM bookings';
  const order = ' ORDER BY created_at DESC, id DESC LIMIT 31';
  const query = before && beforeId
    ? env.DB.prepare(select + ' WHERE (created_at, id) < (?, ?)' + order).bind(before, beforeId)
    : env.DB.prepare(select + order);
  const { results } = await query.all();
  return json({
    bookings: results.slice(0, 30),
    more: results.length > 30,
    mailProvider: env.NOTIFY_EMAIL ? (env.RESEND_API_KEY ? 'resend' : 'formsubmit') : null
  });
}

function mailResult(status) {
  if (status === 'configuration') return json({ error: mailMessages.configuration }, 503);
  if (status === 'rate_limited') return json({ error: mailMessages.rate_limited }, 429);
  if (status === 'failed') return json({ error: mailMessages.failed }, 502);
  return json({ message: mailMessages[status] });
}

async function testMail(request, env, origin) {
  if (!isOwner(request, env) || request.headers.get('Origin') !== origin) {
    return json({ error: '请用网站所有者的 ChatGPT 账号登录。' }, 403);
  }
  if (!env.NOTIFY_EMAIL) return json({ error: '尚未设置收件邮箱。' }, 503);
  return mailResult(await sendMail(env, origin, '彬彬预约网站 · 邮件测试',
    '预约提醒测试。预约收件箱：' + origin + '/inbox'));
}

async function retryMail(request, env, origin) {
  if (!isOwner(request, env) || request.headers.get('Origin') !== origin) {
    return json({ error: '请用网站所有者的 ChatGPT 账号登录。' }, 403);
  }
  if (!env.NOTIFY_EMAIL) return json({ error: '尚未设置收件邮箱。' }, 503);
  const id = new URL(request.url).searchParams.get('id');
  if (!idPattern.test(id ?? '')) return json({ error: '预约编号无效。' }, 400);
  const claim = await env.DB.prepare(
    "UPDATE bookings SET mail_status = 'pending' WHERE id = ? AND mail_status IN ('failed', 'activation', 'off', 'rate_limited', 'configuration')"
  ).bind(id).run();
  if (claim.meta.changes !== 1) return json({ error: '这条预约目前无需补发。' }, 409);
  return mailResult(await notify(env, origin, id));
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
      if (pathname === '/api/inbox/retry-email' && request.method === 'POST') return await retryMail(request, env, origin);
      return json({ error: '页面不存在。' }, 404);
    } catch (error) {
      console.error('Booking request failed:', error.message);
      return json({ error: '预约服务暂时不可用，请稍后再试。' }, 503);
    }
  }
};
