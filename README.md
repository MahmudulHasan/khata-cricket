# খাতা ক্রিকেট

ছোটবেলার খাতার সেই ক্রিকেট খেলা, এখন ব্রাউজারে। খাতা ঘোরাও, ঢাকা ঘরে আঙুল রাখো, রান তোলো।

খেলুন: https://khata-cricket.vercel.app

- `index.html`: পুরো গেম। একই ফোনে দুজন বা কম্পিউটারের সাথে খেলতে শুধু এটাই যথেষ্ট।
- `api/room.js`: অনলাইন রুমের সার্ভার (Vercel Function)। Redis যুক্ত না থাকলে গেমে অনলাইন অপশন দেখা যায় না।

## Vercel-এ চালু করা

1. Vercel-এ এই রিপোজিটরি Import করুন (Framework: Other)।
2. প্রজেক্টের Storage থেকে Upstash for Redis যুক্ত করুন। `KV_REST_API_URL` আর `KV_REST_API_TOKEN` নিজে থেকেই বসে যাবে।
3. Redeploy করুন।
