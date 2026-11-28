# النشر على Cloudflare

```
npm i -g wrangler
cd abu-live
npx wrangler login
npx wrangler secret put SIG_KEY      # اختياري لكنه موصى به
npx wrangler deploy
```

الاستخدام:
https://abu-live.<حسابك>.workers.dev/?رابط=https://example.com/live.m3u8&sig=SIG_KEY
