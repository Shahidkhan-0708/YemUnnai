// 1. Sabse pehle zaroori cheezein mangwa rahe hai
import 【entity-express¦canonical_name=Express】 from '【entity-express¦canonical_name=Express】';
import { createClient } from '@supabase/supabase-js';
import Redis from 'ioredis';

const app = 【entity-express¦canonical_name=Express】();
app.use(【entity-express¦canonical_name=Express】.json());

// Redis - fast register, 2ms me batayega key pehle aayi thi ya nahi
const redis = new Redis(process.env.REDIS_URL);

// Supabase - pakka register, agar Redis band bhi ho gaya to ye bachega
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

// 2. Webhook wala API - yahan payment gateway webhook bhejega
app.post('/webhook/payment', async (req, res) => {
  
  // Idempotency Key header se nikal rahe hai
  // Payment gateway har webhook ke saath ek unique key bhejega
  const idempotencyKey = req.headers['idempotency-key'];
  const { order_id, payment_id, amount } = req.body;

  // Agar key hi nahi bheji to error bhej do
  if (!idempotencyKey) {
    return res.status(400).json({ error: 'Idempotency-Key missing hai' });
  }

  // 3. STEP 1 - Redis me check karo, kya ye key pehle aayi thi?
  const cachedResult = await redis.get(`idempotency:${idempotencyKey}`);
  
  // Agar Redis me mil gayi, matlab kaam ho chuka hai
  // Dobara kaam mat karo, wahi purana result wapas bhej do
  if (cachedResult) {
    console.log('Duplicate webhook - Redis se pakda gaya');
    return res.status(200).json(JSON.parse(cachedResult));
  }

  // 4. STEP 2 - Supabase me check karo, agar Redis band tha to?
  const { data: existingEvent } = await supabase
    .from('webhook_events')
    .select('*')
    .eq('idempotency_key', idempotencyKey)
    .single();

  // Agar Supabase me mil gaya, matlab kaam ho chuka hai
  if (existingEvent) {
    console.log('Duplicate webhook - Supabase se pakda gaya');
    // Redis me phir se likh do taaki agli baar fast mile
    await redis.set(`idempotency:${idempotencyKey}`, JSON.stringify(existingEvent.result), 'EX', 86400);
    return res.status(200).json(existingEvent.result);
  }

  // 5. STEP 3 - Pehli baar aaya hai, ab asli kaam karo
  // Yahan order banao - yehi tera YemUnnai wala order table hai
  const { data: newOrder, error } = await supabase
    .from('orders')
    .insert({
      id: order_id,
      payment_id: payment_id,
      amount: amount,
      status: 'paid',
      idempotency_key: idempotencyKey
    })
    .select()
    .single();

  if (error) {
    // Agar order banane me error aaya, to key ko save mat karo
    // Taaki gateway dobara bhej sake
    return res.status(500).json({ error: 'Order nahi bana' });
  }

  // 6. STEP 4 - Kaam ho gaya, ab dono jagah likh do - "Ho gaya"
  const result = { success: true, order: newOrder };

  // Supabase me pakka record - webhook_events table me
  await supabase.from('webhook_events').insert({
    idempotency_key: idempotencyKey,
    order_id: order_id,
    result: result
  });

  // Redis me fast record - 24 ghante ke liye, 86400 second
  await redis.set(`idempotency:${idempotencyKey}`, JSON.stringify(result), 'EX', 86400);

  // 7. Vendor ko notification yahan bhejoge - realtime se
  console.log('Naya order bana:', order_id);

  return res.status(200).json(result);
});

app.listen(3000, () => console.log('Webhook server chal raha hai - port 3000'));