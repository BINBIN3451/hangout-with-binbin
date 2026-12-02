// Keep guest submissions on the existing booking backend. Owner access stays on Sites.
const bookingOrigin = 'https://hangout-with-binbin-cg2zl8.damptrillium64.chatgpt.site';
const maxRequestBytes = 4096;
const responseHeaders = {
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json; charset=utf-8',
  'X-Content-Type-Options': 'nosniff'
};

function errorResponse(message, status) {
  return new Response(JSON.stringify({ error: message }), { status, headers: responseHeaders });
}

export async function onRequestPost({ request }) {
  if (request.headers.get('Origin') !== new URL(request.url).origin) {
    return errorResponse('请从预约页面提交。', 403);
  }
  const contentType = request.headers.get('Content-Type') || '';
  if (!/^application\/json(?:;|$)/i.test(contentType)) {
    return errorResponse('无法读取预约资料。', 415);
  }
  if (Number(request.headers.get('Content-Length')) > maxRequestBytes) {
    return errorResponse('预约资料太长。', 413);
  }

  try {
    const body = await request.arrayBuffer();
    if (body.byteLength > maxRequestBytes) {
      return errorResponse('预约资料太长。', 413);
    }
    const upstream = await fetch(bookingOrigin + '/api/bookings', {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json', Origin: bookingOrigin },
      body
    });
    if (!upstream.headers.get('Content-Type')?.startsWith('application/json')) {
      return errorResponse('预约服务暂时不可用，请稍后再试。', 502);
    }
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
  } catch {
    return errorResponse('预约服务暂时不可用，请稍后再试。', 502);
  }
}
