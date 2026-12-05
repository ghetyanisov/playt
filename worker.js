export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // الشريط الإخباري: عدّل الرسائل كما تريد
    if (url.pathname === '/api/ticker') {
      return Response.json({
        every: 5, stay: 30, first: 10,
        messages: [{ label: 'أبو أحمد', text: 'مرحباً بكم' }]
      });
    }

    // عدّاد المشاهدات
    if (url.pathname === '/api/hit') {
      return new Response('ok');
    }

    // بقية المسارات الخلفية تُمرَّر إلى خادمك الأصلي
    const backend = ['/api/', '/grab', '/watch'];
    if (backend.some(p => url.pathname.startsWith(p)) && env.ORIGIN) {
      const target = new URL(url.pathname + url.search, env.ORIGIN);
      return fetch(new Request(target, request));
    }

    // الملفات الثابتة (index.html)
    return env.ASSETS.fetch(request);
  }
};
